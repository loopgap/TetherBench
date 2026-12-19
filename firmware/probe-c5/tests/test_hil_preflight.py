import copy
import json
import pathlib
import struct
import sys
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "tools"))
from client import CONFIG, OTA_STATUS
from hil import preflight, validate_preflight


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


class HilPreflightTests(unittest.TestCase):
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
