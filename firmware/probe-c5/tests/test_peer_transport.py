"""Execute the firmware's peer RPC region against deterministic TLS/socket stubs."""
import os
import pathlib
import shutil
import subprocess
import tempfile
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[1]
SERVICE = ROOT / "components/probe_service/probe_service.c"


class PeerTransportTests(unittest.TestCase):
    def test_authenticated_persistent_rpc_and_failure_lifetime(self):
        compiler = os.environ.get("CC") or shutil.which("gcc") or shutil.which("clang")
        self.assertIsNotNone(compiler, "A host C compiler is required for peer transport checks.")
        source = SERVICE.read_text(encoding="utf-8")
        start = source.index("#if TB_PEER_ENABLED\n#define TB_PEER_HTTP_HEADER_MAX")
        end = source.index("static enum tb_link_status link_rpc(", start)
        scenarios = [
            "cold-hot", "max-frame", "pin-rejected", "verify-rejected", "handshake-failed", "allocation-failed", "socket-failed",
            "close", "http10", "write-failed", "read-failed", "partial-write", "partial-read",
            "deadline-candidates", "deadline-write", "deadline-read", "late-response", "idle", "wifi-lost", "host-gone",
            "duplicate-length", "signed-length", "overflow-length", "duplicate-type", "wrong-type", "transfer-encoding",
            "invalid-connection", "invalid-header-name", "short-body", "extra-body", "wrong-rpc", "remote-error",
        ]
        with tempfile.TemporaryDirectory(prefix="tetherbench-peer-") as folder:
            directory = pathlib.Path(folder)
            (directory / "probe_peer_under_test.inc").write_text(source[start:end], encoding="utf-8")
            for trace in (False, True):
                executable = directory / ("peer_test.exe" if os.name == "nt" else "peer_test")
                subprocess.run([
                    compiler, "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
                    *(["-DTB_PEER_TRACE"] if trace else []),
                    "-I", str(directory), "-I", str(ROOT / "tests"),
                    "-I", str(ROOT / "components/probe_core/include"),
                    "-I", str(ROOT.parents[1] / "contracts/include"),
                    str(ROOT / "tests/peer_transport_test.c"), str(ROOT / "components/probe_core/probe_core.c"),
                    "-o", str(executable),
                ], check=True)
                for scenario in (["cold-hot"] if trace else scenarios):
                    with self.subTest(trace=trace, scenario=scenario):
                        subprocess.run([str(executable), scenario], check=True, timeout=5)


if __name__ == "__main__":
    unittest.main()
