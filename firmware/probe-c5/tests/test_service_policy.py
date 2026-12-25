import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[1]
SERVICE = ROOT / "components/probe_service/probe_service.c"


class ServicePolicyTests(unittest.TestCase):
    def test_normal_build_rejects_incomplete_board_profile(self):
        cmake = (ROOT / "main/CMakeLists.txt").read_text(encoding="utf-8")
        self.assertRegex(cmake, r'\bSRCS\b[^)]*"board_profile\.c"')
        compiler = os.environ.get("CC") or shutil.which("gcc") or shutil.which("clang")
        self.assertIsNotNone(compiler, "A host C compiler is required for board profile checks.")
        result = subprocess.run([
            compiler, "-std=c11", "-fsyntax-only", str(ROOT / "main/board_profile.c"),
        ], capture_output=True, text=True, timeout=5)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("board profile not configured", result.stderr)

        host_development = subprocess.run([
            compiler, "-std=c11", "-fsyntax-only", "-DPROBE_BOARD_PROFILE_REQUIRED=0",
            str(ROOT / "main/board_profile.c"),
        ], capture_output=True, text=True, timeout=5)
        self.assertEqual(host_development.returncode, 0, host_development.stderr)

        firmware_override = subprocess.run([
            compiler, "-std=c11", "-fsyntax-only", "-DESP_PLATFORM=1",
            "-DPROBE_BOARD_PROFILE_REQUIRED=0", str(ROOT / "main/board_profile.c"),
        ], capture_output=True, text=True, timeout=5)
        self.assertNotEqual(firmware_override.returncode, 0)
        self.assertIn("board profile not configured", firmware_override.stderr)

    def test_peer_candidates_share_one_deadline_and_cap_each_connection(self):
        source = SERVICE.read_text(encoding="utf-8")
        peer = source[source.index("static enum tb_link_status peer_rpc("):source.index("static enum tb_link_status link_rpc(")]
        self.assertLess(peer.index("const uint64_t deadline = now_ms() + TB_LINK_RPC_TIMEOUT_MS;"),
                        peer.index("for (size_t i = 0; !peer_connection.tls && i < host_count; i++)"))
        self.assertIn("if (now >= deadline)", peer)
        self.assertIn(".timeout_ms = (int)(remaining < 2000 ? remaining : 2000)", peer)
        self.assertNotIn(".tls_handshake_timeout_ms", peer)

    def test_peer_identity_verification_requires_the_retained_certificate(self):
        defaults = (SERVICE.parents[2] / "sdkconfig.defaults").read_text(encoding="utf-8")
        self.assertIn("CONFIG_MBEDTLS_SSL_KEEP_PEER_CERTIFICATE=y", defaults)
        self.assertIn("#if !CONFIG_MBEDTLS_SSL_KEEP_PEER_CERTIFICATE", SERVICE.read_text(encoding="utf-8"))

    def test_p4_link_requires_explicit_profile_and_checks_spi_conflicts(self):
        source = SERVICE.read_text(encoding="utf-8")
        self.assertIn("tb_service_start_with_link(enum tb_probe_link_profile profile)", source)
        self.assertIn("TB_PROBE_LINK_PROFILE_DISABLED", source)
        self.assertRegex(source, r"tb_probe_link_active\(\).*pins\.protocol == TB_SPI")
        self.assertRegex(source, r"tb_probe_link_active\(\).*p\[0\] == TB_SPI")

    def test_p4_link_task_retains_responses_and_stays_alive_after_transport_errors(self):
        source = SERVICE.read_text(encoding="utf-8")
        task = source[source.index("static void link_service_task("):source.index("static void control(")]
        self.assertNotIn("vTaskDelete", task)
        self.assertNotIn("tb_link_service_reset", task)
        self.assertRegex(task, r"if \(status == TB_LINK_TIMEOUT\)\s*continue;")
        self.assertRegex(task, r"if \(status == TB_LINK_IO \|\| status == TB_LINK_OFFLINE\) \{[^}]*vTaskDelay\([^;]+;\s*continue;")

    def test_link_task_reads_wifi_only_for_valid_ping(self):
        compiler = os.environ.get("CC") or shutil.which("gcc") or shutil.which("clang")
        self.assertIsNotNone(compiler, "A host C compiler is required for SPI task checks.")
        source = SERVICE.read_text(encoding="utf-8")
        task = source[source.index("static void link_service_task("):source.index("static void control(")]
        with tempfile.TemporaryDirectory(prefix="tetherbench-link-task-") as folder:
            directory = pathlib.Path(folder)
            (directory / "link_task_under_test.inc").write_text(task, encoding="utf-8")
            executable = directory / ("link_task.exe" if os.name == "nt" else "link_task")
            subprocess.run([
                compiler, "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
                "-I", str(directory), "-I", str(SERVICE.parent / "include"),
                "-I", str(ROOT.parents[1] / "contracts/include"),
                str(SERVICE.parent / "probe_link_service.c"), str(ROOT / "tests/link_task_test.c"),
                "-o", str(executable),
            ], check=True)
            subprocess.run([str(executable)], check=True, timeout=5)

    def test_start_failure_releases_partial_service_state(self):
        source = SERVICE.read_text(encoding="utf-8")
        self.assertIn("static void cleanup_start_failure(httpd_handle_t server)", source)
        self.assertRegex(
            source,
            r"if \(!mutex \|\| !rpc_mutex\) \{\s*release_service_mutexes\(\);",
        )
        self.assertRegex(
            source,
            r"if \(xTaskCreate\(discover,.*?\) != pdPASS\) \{\s*"
            r"vTaskDelete\(control_task\);\s*cleanup_start_failure\(server\);",
        )

    def test_http_rpc_disables_nagle_before_dispatch_and_fails_closed(self):
        compiler = os.environ.get("CC") or shutil.which("gcc") or shutil.which("clang")
        self.assertIsNotNone(compiler, "A host C compiler is required for HTTP RPC checks.")
        source = SERVICE.read_text(encoding="utf-8")
        start = source.index("static esp_err_t send_http_bytes(")
        end = source.index("#define TB_LINK_SPI_TIMEOUT_MS", start)
        with tempfile.TemporaryDirectory(prefix="tetherbench-http-rpc-") as folder:
            directory = pathlib.Path(folder)
            (directory / "probe_http_rpc_under_test.inc").write_text(source[start:end], encoding="utf-8")
            executable = directory / ("http_rpc_test.exe" if os.name == "nt" else "http_rpc_test")
            subprocess.run([
                compiler, "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
                "-I", str(directory), "-I", str(ROOT / "components/probe_core/include"),
                str(ROOT / "tests/http_rpc_test.c"), "-o", str(executable),
            ], check=True)
            subprocess.run([str(executable)], check=True, timeout=5)

    def test_lease_cleanup_during_band_recovery_and_target_ota(self):
        compiler = os.environ.get("CC") or shutil.which("gcc") or shutil.which("clang")
        self.assertIsNotNone(compiler, "A host C compiler is required for target OTA recovery checks.")
        source = SERVICE.read_text(encoding="utf-8")
        helpers = source[source.index("static enum tb_status io_busy_except("):
                         source.index("static enum tb_status dispatch(")]
        control = source[source.index("    if (f->op == TB_ACQUIRE) {"):
                         source.index("    case TB_DAP:")]
        band = source[source.index("    case TB_BAND_PREPARE:"):source.index("    case TB_BAND_FINALIZE:")]
        with tempfile.TemporaryDirectory(prefix="tetherbench-target-") as folder:
            directory = pathlib.Path(folder)
            (directory / "probe_control_under_test.inc").write_text(
                helpers + "\nstatic enum tb_status test_service_control(const struct tb_frame *f, uint64_t now)\n"
                "{\n    const uint8_t *p = f->data;\n    uint8_t out[12];\n    size_t reply_size, *size = &reply_size;\n"
                + control + band +
                "    default: return TB_UNSUPPORTED;\n    }\n}\n", encoding="utf-8")
            executable = directory / ("target_test.exe" if os.name == "nt" else "target_test")
            subprocess.run([
                compiler, "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
                "-I", str(directory), "-I", str(ROOT / "tests/stubs"),
                "-I", str(ROOT / "components/probe_core/include"),
                "-I", str(ROOT / "components/probe_target_ota/include"),
                "-I", str(ROOT / "components/probe_ota/include"),
                "-I", str(ROOT / "components/probe_link/include"),
                "-I", str(ROOT.parents[1] / "contracts/include"),
                str(ROOT / "components/probe_core/probe_core.c"),
                str(ROOT / "components/probe_target_ota/probe_target_ota.c"),
                str(ROOT / "tests/target_link_test.c"), "-o", str(executable),
            ], check=True)
            subprocess.run([str(executable)], check=True, timeout=15)

    def test_target_ota_status_is_not_cached(self):
        source = SERVICE.read_text(encoding="utf-8")
        match = re.search(
            r"if \(status == TB_OK && frame\.op != TB_INFO.*?\) \{",
            source,
            re.DOTALL,
        )
        self.assertIsNotNone(match)
        self.assertIn("frame.op != TB_TARGET_OTA_STATUS", match.group())


if __name__ == "__main__":
    unittest.main()
