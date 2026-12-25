import copy
import contextlib
import io
import json
import pathlib
import struct
import sys
import unittest
from unittest.mock import Mock, call, patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "tools"))
from client import ACQUIRE, CONFIG, DAP, OTA_STATUS, PINS, REBOOT, RELEASE, RENEW, Client, RpcError
from hil import cleanup_client, main, preflight, validate_preflight


ROOT = pathlib.Path(__file__).resolve().parents[3]
MATRIX = json.loads((ROOT / "contracts" / "test-vectors" / "hil-preflight.json").read_text())


def preflight_inputs(case):
    baseline = MATRIX["baseline"]
    info = {**baseline["info"], **case.get("info", {})}
    info.update({"board": "esp32c5-n4", "protocol": 1})
    wifi = {**baseline["wifi"], **case.get("wifi", {})}
    for key in case.get("wifiOmit", []):
        wifi.pop(key, None)
    info["wifi"] = wifi

    maps = copy.deepcopy(baseline["pinMaps"])
    for change in case.get("pinChanges", []):
        maps[change["index"]].update(change["values"])
    maps = maps[:case.get("pinMapCount", len(maps))]
    config = b"".join(struct.pack(
        "<BBHI4b", item["protocol"], item["count"], item["reserved"], item["hz"], *item["pins"]
    ) for item in maps)

    ota = {**baseline["ota"], **case.get("ota", {})}
    ota_status = struct.pack(
        "<QIIIII", int(ota["jobId"]), ota["phase"], ota["received"], ota["checkpoint"],
        ota["total"], int(ota["pendingBoot"]),
    )
    return info, config, ota_status


def hil_client():
    info, config, ota = preflight_inputs({})
    info.update(id="c5-0123456789ab", allowedPins=0xFFFF, freeHeap=65536, minHeap=60000)
    client = Client.__new__(Client)
    client.connection = Mock()
    client.lease = 0
    client.info = Mock(return_value=info)
    client.rpc = Mock()
    return client, config, ota


def run_hil(client, *args):
    output = io.StringIO()
    with patch("hil.Client", return_value=client), patch("pathlib.Path.read_text", return_value="{}"), \
            patch("sys.argv", ["hil.py", "--host", "127.0.0.1", *args]), contextlib.redirect_stdout(output):
        main()
    return json.loads(output.getvalue())


class HilPreflightTests(unittest.TestCase):
    def test_preflight_only_cli_stops_after_read_only_status(self):
        client, config, ota = hil_client()
        client.rpc.side_effect = [config, ota]
        result = run_hil(client, "--preflight-only")
        self.assertEqual(result["mode"], "preflight-only")
        self.assertIs(result["targetIo"], False)
        client.info.assert_called_once_with()
        self.assertEqual(client.rpc.call_args_list, [call(CONFIG, lease=0), call(OTA_STATUS, lease=0)])
        self.assertIsNone(client.connection)

    def test_bad_config_stops_before_ota_or_lease(self):
        for case in MATRIX["cases"]:
            if "pinChanges" not in case and "pinMapCount" not in case:
                continue
            client, _, _ = hil_client()
            client.rpc.return_value = preflight_inputs(case)[1]
            with self.subTest(case=case["name"]), self.assertRaises(RuntimeError):
                run_hil(client)
            client.rpc.assert_called_once_with(CONFIG, lease=0)
            self.assertIsNone(client.connection)

    def test_rejects_inconsistent_ota_records(self):
        info, config, _ = preflight_inputs({})
        for ota in (b"", bytes(29), struct.pack("<QIIIII", 1, 0, 0, 0, 0, 0),
                    struct.pack("<QIIIII", 0, 5, 0, 0, 1, 0), struct.pack("<QIIIII", 7, 5, 1, 2, 2, 0),
                    struct.pack("<QIIIII", 7, 5, 3, 2, 2, 0), struct.pack("<QIIIII", 7, 4, 2, 1, 2, 0)):
            with self.subTest(ota=ota), self.assertRaises(RuntimeError):
                validate_preflight(info, config, ota)

    def test_active_checks_require_reserved_pins_before_lease(self):
        client, config, ota = hil_client()
        client.info.return_value["allowedPins"] |= 1 << 16
        client.rpc.side_effect = [config, ota]
        with self.assertRaisesRegex(RuntimeError, "reserved"):
            run_hil(client)
        self.assertEqual(client.rpc.call_count, 2)

    def test_active_checks_revalidate_config_and_ota_before_renewing(self):
        client, config, ota = hil_client()
        client.rpc.side_effect = [config, ota, RpcError(4), struct.pack("<QI", 7, 30000), RpcError(3),
                                  RpcError(4), RpcError(1), RpcError(8), b"\x00\x02\x00\x04", RpcError(9),
                                  config, ota, b"", b"", RpcError(4)]
        self.assertEqual(run_hil(client)["result"], "passed")
        self.assertEqual([request.args[0] for request in client.rpc.call_args_list], [
            CONFIG, OTA_STATUS, RELEASE, ACQUIRE, ACQUIRE, DAP, DAP, DAP, DAP, PINS,
            CONFIG, OTA_STATUS, RENEW, RELEASE, REBOOT,
        ])
        self.assertEqual(client.lease, 0)
        self.assertIsNone(client.connection)

    def test_ambiguous_active_reply_stops_without_cleanup_rpc(self):
        _, config, ota = preflight_inputs({})
        before_dap = [config, ota, RpcError(4), struct.pack("<QI", 7, 30000), RpcError(3),
                      RpcError(4), RpcError(1), RpcError(8)]
        before_pins = [*before_dap, b"\x00\x02\x00\x04"]
        before_release = [*before_pins, RpcError(9), config, ota, b""]
        for replies, error in (([*before_dap, TimeoutError()], TimeoutError),
                               ([*before_dap, RpcError(10)], RpcError),
                               ([*before_pins, RpcError(10)], RpcError),
                               ([*before_dap, b"\x00\x02\x00\x04X"], ValueError),
                               ([*before_pins, RpcError(9, b"bad")], ValueError),
                               ([*before_pins, RpcError(9), config[:-1]], RuntimeError),
                               ([*before_release[:-1], b"bad"], ValueError),
                               ([*before_release, b"bad"], ValueError), ([*before_release, RpcError(4)], RpcError)):
            client, _, _ = hil_client()
            connection = client.connection
            client.rpc.side_effect = replies
            errors = io.StringIO()
            with self.subTest(reply=replies[-1]), contextlib.redirect_stderr(errors), self.assertRaises(error):
                run_hil(client)
            self.assertEqual(client.rpc.call_count, len(replies))
            self.assertIn("no cleanup RPC was sent", errors.getvalue())
            connection.close.assert_called_once_with()
            self.assertIsNone(client.connection)

    def test_unexpected_rejection_stops_and_releases_known_lease(self):
        for sock in (object(), None):
            client, config, ota = hil_client()
            client.connection.sock = sock
            client.rpc.side_effect = [config, ota, RpcError(4), struct.pack("<QI", 7, 30000), RpcError(1), b""]
            with self.subTest(sock=sock), contextlib.redirect_stderr(io.StringIO()), \
                    self.assertRaisesRegex(AssertionError, "expected 3"):
                run_hil(client)
            self.assertEqual(client.rpc.call_count, 6 if sock else 5)
            if sock:
                self.assertEqual(client.rpc.call_args_list[-1], call(RELEASE))
            self.assertEqual(client.lease, 0 if sock else 7)
            self.assertIsNone(client.connection)

    def test_cleanup_after_unknown_rpc_closes_locally_without_release(self):
        client = Mock(connection=None, lease=123)
        errors = io.StringIO()

        with contextlib.redirect_stderr(errors):
            cleanup_client(client)

        client.release.assert_not_called()
        client.close.assert_called_once_with()
        self.assertIn("no cleanup RPC was sent", errors.getvalue())

    def test_cleanup_releases_a_known_live_session(self):
        client = Mock(connection=Mock(), lease=123)

        cleanup_client(client)

        client.release.assert_called_once_with()
        client.close.assert_called_once_with()

    def test_shared_matrix_accepts_only_safe_states(self):
        for case in MATRIX["cases"]:
            if not case["accept"]:
                continue
            with self.subTest(case=case["name"]):
                info, config, ota = preflight_inputs(case)
                validate_preflight(info, config, ota)

    def test_preflight_reads_status_before_any_lease_operation(self):
        client = Mock()
        safe_case = next(case for case in MATRIX["cases"] if case["name"] == "STA with negotiated HE20")
        client.info.return_value = preflight_inputs(safe_case)[0]
        client.rpc.side_effect = [
            preflight_inputs(safe_case)[1],
            preflight_inputs(safe_case)[2],
        ]

        preflight(client)

        self.assertEqual(client.rpc.call_args_list[0].args, (CONFIG,))
        self.assertEqual(client.rpc.call_args_list[0].kwargs, {"lease": 0})
        self.assertEqual(client.rpc.call_args_list[1].args, (OTA_STATUS,))
        self.assertEqual(client.rpc.call_args_list[1].kwargs, {"lease": 0})
        client.acquire.assert_not_called()
        client.release.assert_not_called()

    def test_sta_without_he20_stops_before_further_rpc(self):
        client = Mock()
        case = next(case for case in MATRIX["cases"] if case["name"] == "STA without HE20 evidence")
        client.info.return_value = preflight_inputs(case)[0]

        with self.assertRaisesRegex(RuntimeError, "STA must negotiate HE20 before HIL"):
            preflight(client)

        client.info.assert_called_once_with()
        client.rpc.assert_not_called()
        client.acquire.assert_not_called()
        client.release.assert_not_called()

    def test_shared_matrix_rejects_unsafe_states(self):
        for case in MATRIX["cases"]:
            if case["accept"]:
                continue
            with self.subTest(case=case["name"]):
                info, config, ota = preflight_inputs(case)
                with self.assertRaises(RuntimeError):
                    validate_preflight(info, config, ota)


if __name__ == "__main__":
    unittest.main()
