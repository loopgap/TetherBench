import pathlib
import re
import unittest


SERVICE = pathlib.Path(__file__).resolve().parents[1] / "components/probe_service/probe_service.c"


class ServicePolicyTests(unittest.TestCase):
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

    def test_pin_changes_are_rejected_during_target_ota(self):
        source = SERVICE.read_text(encoding="utf-8")
        match = re.search(r"case TB_PINS:.*?case TB_DAP:", source, re.DOTALL)
        self.assertIsNotNone(match)
        self.assertRegex(match.group(), r"if \(tb_target_ota_busy\(\)\)\s*return TB_BUSY;")
        self.assertNotIn("pins.protocol != tb_target_ota_protocol()", match.group())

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
