import http.client
import json
import pathlib
import ssl
import struct
import sys
import tempfile
import unittest
from unittest.mock import Mock, call, patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "tools"))
from client import (
    ACQUIRE,
    BOOT_CONFIRM,
    Client,
    HEADER,
    INFO,
    RELEASE,
    RpcError,
    SPI,
    TARGET_HELLO_SIZE,
    TARGET_INFO,
    TARGET_MANIFEST_SIZE,
    TARGET_OTA_ABORT,
    TARGET_OTA_ACTIVATE,
    TARGET_OTA_BEGIN,
    TARGET_OTA_FINISH,
    TARGET_OTA_STATUS,
    TARGET_OTA_WRITE,
    TARGET_STATUS_SIZE,
    UART,
    decode_response,
    main as client_main,
)


def device_info():
    return {
        "id": "c5-0123456789ab",
        "board": "esp32c5-n4",
        "version": "0.0.1-alpha",
        "idf": "v6.1.1",
        "protocol": 1,
        "maxPayload": 4096,
        "dapPacket": 1024,
        "leaseActive": False,
        "allowedPins": 0xFFFF,
        "freeHeap": 65536,
        "minHeap": 60000,
        "otaAvailable": True,
        "pendingBoot": True,
        "bandStage": 0,
        "capabilities": ["cmsis-dap", "ota"],
        "wifi": {"ip": "192.168.4.1", "ap": True, "channel": 6, "rssi": -40, "phy": 0, "he20": None},
    }


def target_manifest():
    manifest = bytearray(TARGET_MANIFEST_SIZE)
    struct.pack_into("<Q", manifest, 0, 7)
    manifest[8] = 1
    struct.pack_into("<I", manifest, 12, 1024)
    manifest[48:52] = b"v1\0\0"
    manifest[80:86] = b"board\0"
    struct.pack_into("<Q", manifest, 112, 1)
    return bytes(manifest)

class ClientTests(unittest.TestCase):
    def test_release_does_not_reconnect_after_unknown_rpc(self):
        client = Client.__new__(Client)
        client.lease = 123
        client.connection = None
        client.rpc = Mock()

        client.release()
        client.connection = Mock(sock=None)
        with self.assertRaises(ConnectionError):
            client.release()

        client.rpc.assert_not_called()
        self.assertEqual(client.lease, 123)

    def test_lease_state_requires_a_complete_matching_reply(self):
        client = Client.__new__(Client)
        client.connection = Mock()
        client.lease = 0
        for reply in (b"", struct.pack("<QI", 0, 30000), struct.pack("<QI", 123, 5000)):
            client.rpc = Mock(return_value=reply)
            with self.subTest(reply=reply), self.assertRaises(ValueError):
                client.acquire()
            self.assertEqual(client.lease, 0)
        client.lease = 123
        for operation in (client.renew, client.release):
            client.connection = Mock()
            client.rpc = Mock(return_value=b"unexpected")
            with self.subTest(operation=operation), self.assertRaises(ValueError):
                operation()
            self.assertEqual(client.lease, 123)
            self.assertIsNone(client.connection)
            client.release()
            with self.assertRaises(ConnectionError):
                client.renew()
            client.rpc.assert_called_once()

    def read_info(self, info):
        client = Client.__new__(Client)
        client.rpc = Mock(return_value=json.dumps(info).encode())
        result = client.info()
        client.rpc.assert_called_once_with(INFO, lease=0)
        return result

    def test_info_accepts_new_product_versions_and_unknown_fields(self):
        info = device_info()
        info.update(version="9.9.0-candidate", idf="v7.2-custom", future={"enabled": True})
        info["capabilities"].append("future-capability")
        info["wifi"]["future"] = "retained"
        self.assertEqual(self.read_info(info), info)

    def test_info_accepts_optional_he20_only_when_unknown_or_boolean(self):
        for he20 in (None, False, True):
            with self.subTest(he20=he20):
                info = device_info()
                info["wifi"]["he20"] = he20
                self.assertEqual(self.read_info(info), info)
        info = device_info()
        del info["wifi"]["he20"]
        self.assertEqual(self.read_info(info), info)
        for he20 in ("true", 0, 1, [], {}):
            with self.subTest(invalid_he20=he20), self.assertRaises(ValueError):
                info = device_info()
                info["wifi"]["he20"] = he20
                self.read_info(info)

    def test_info_requires_all_gateway_mandatory_fields(self):
        for field in device_info():
            with self.subTest(field=field), self.assertRaises(ValueError):
                info = device_info()
                del info[field]
                self.read_info(info)
        for field in ("ip", "ap", "channel", "rssi", "phy"):
            with self.subTest(wifi_field=field), self.assertRaises(ValueError):
                info = device_info()
                del info["wifi"][field]
                self.read_info(info)
        for malformed in (None, [], "info", 1, True, {"wifi": []}):
            with self.subTest(malformed=malformed), self.assertRaises(ValueError):
                self.read_info(malformed)

    def test_info_enforces_gateway_integer_ranges_and_types(self):
        bounds = {
            "protocol": (1, 1), "maxPayload": (4096, 4096), "dapPacket": (1024, 1024),
            "allowedPins": (0, 0xFFFFFFFF), "freeHeap": (0, 0xFFFFFFFF),
            "minHeap": (0, 0xFFFFFFFF), "bandStage": (0, 4),
        }
        wifi_bounds = {"channel": (0, 255), "rssi": (-128, 127), "phy": (-1, 0x7FFFFFFF)}
        for nested, fields in ((False, bounds), (True, wifi_bounds)):
            for field, (minimum, maximum) in fields.items():
                for value in (minimum, maximum, float(minimum)):
                    with self.subTest(field=field, valid=value):
                        info = device_info()
                        (info["wifi"] if nested else info)[field] = value
                        self.assertEqual(self.read_info(info), info)
                for value in (minimum - 1, maximum + 1, minimum + 0.5, True, None, "1", float("nan"), float("inf")):
                    with self.subTest(field=field, invalid=value), self.assertRaises(ValueError):
                        info = device_info()
                        (info["wifi"] if nested else info)[field] = value
                        self.read_info(info)

    def test_info_enforces_identity_text_capabilities_and_wifi(self):
        for field in ("leaseActive", "otaAvailable", "pendingBoot"):
            for value in (0, 1, None, "false"):
                with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                    info = device_info()
                    info[field] = value
                    self.read_info(info)
        invalid = {
            "id": ("c5-0123456789AB", "c5-0123456789ab\n", "other-0123456789ab", 1),
            "board": ("esp32p4", None),
            "version": ("", "x" * 33, "x\n", "x\x7f", 1),
            "idf": ("", "x" * 65, "x\t", None),
            "capabilities": (None, "ota", [""], [1], ["x\n"], ["x" * 129], ["ota"] * 65),
        }
        for field, values in invalid.items():
            for value in values:
                with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                    info = device_info()
                    info[field] = value
                    self.read_info(info)
        for field, values in {"ip": ("::1", "127.1", "192.168.004.1", "256.1.1.1", "", 1),
                              "ap": (0, 1, "true", None)}.items():
            for value in values:
                with self.subTest(wifi_field=field, value=value), self.assertRaises(ValueError):
                    info = device_info()
                    info["wifi"][field] = value
                    self.read_info(info)
        info = device_info()
        info.update(version="😀" * 16, idf="x" * 64, capabilities=["x" * 128] * 64)
        self.assertEqual(self.read_info(info), info)
        info["version"] += "x"
        with self.assertRaises(ValueError):
            self.read_info(info)

    def test_confirm_checks_compatibility_before_acquire_or_confirm(self):
        for change in ({"protocol": 2}, {"board": "other-board"}, {}):
            info = device_info()
            info.update(change)
            if not change:
                del info["bandStage"]
            client = Client.__new__(Client)
            client.lease = 0
            client.rpc = Mock(return_value=json.dumps(info).encode())
            client.close = Mock()
            with self.subTest(change=change), patch("client.Client", return_value=client), \
                    patch("pathlib.Path.read_text", return_value='{"token":"unused"}'), \
                    patch("sys.argv", ["client.py", "confirm", "--host", "127.0.0.1"]), \
                    self.assertRaises(ValueError):
                client_main()
            client.rpc.assert_called_once_with(INFO, lease=0)
            client.close.assert_called_once()

    def test_confirm_validates_then_confirms_and_reports_latest_info(self):
        before = device_info()
        before.update(version="2.0.0", idf="v7.2-custom")
        after = device_info()
        after.update(version="2.0.0", idf="v7.2-custom", pendingBoot=False)
        client = Client.__new__(Client)
        client.lease = 0
        client.connection = Mock()
        client.rpc = Mock(side_effect=[json.dumps(before).encode(), struct.pack("<QI", 7, 30000),
                                      b"", b"", json.dumps(after).encode()])
        client.close = Mock()
        with patch("client.Client", return_value=client), \
                patch("pathlib.Path.read_text", return_value='{"token":"unused"}'), \
                patch("sys.argv", ["client.py", "confirm", "--host", "127.0.0.1"]), \
                patch("builtins.print") as output:
            client_main()
        self.assertEqual(client.rpc.call_args_list, [
            call(INFO, lease=0), call(ACQUIRE, struct.pack("<I", 30000), lease=0),
            call(BOOT_CONFIRM), call(RELEASE), call(INFO, lease=0),
        ])
        self.assertEqual(client.lease, 0)
        self.assertEqual(json.loads(output.call_args.args[0]), after)
        client.close.assert_called_once()

    def test_response_boundaries(self):
        good = HEADER.pack(b"TBC5", 1, INFO, 0x8000, 42, 2, 0) + b"{}"
        self.assertEqual(decode_response(good, INFO, 42, 0), b"{}")
        for size in range(len(good)):
            with self.assertRaises(ValueError):
                decode_response(good[:size], INFO, 42, 0)
        for offset in (0, 4, 5, 7, 8, 12, 16):
            changed = bytearray(good)
            changed[offset] ^= 1
            with self.assertRaises(ValueError):
                decode_response(changed, INFO, 42, 0)
        bad = HEADER.pack(b"TBC5", 1, INFO, 0x8004, 42, 0, 0)
        with self.assertRaises(RpcError) as result:
            decode_response(bad, INFO, 42, 0)
        self.assertEqual(result.exception.status, 4)
        with self.assertRaises(ValueError):
            decode_response(HEADER.pack(b"TBC5", 1, INFO, 0x80ff, 42, 0, 0), INFO, 42, 0)

    def test_authentication_precedes_credentials(self):
        with tempfile.TemporaryDirectory() as folder:
            cert = pathlib.Path(folder) / "server.crt"
            cert.write_text("-----BEGIN CERTIFICATE-----\nYWJj\n-----END CERTIFICATE-----\n")
            client = Client("127.0.0.1", {"token": "a" * 64}, certificate=cert)
            connection = Mock()
            connection.sock.getpeercert.return_value = b"wrong peer"
            with patch("http.client.HTTPSConnection", return_value=connection):
                with self.assertRaises(ssl.SSLCertVerificationError):
                    client.rpc(INFO)
            connection.request.assert_not_called()
            connection.close.assert_called_once()
            self.assertIsNone(client.connection)

    def test_lost_reply_is_not_replayed(self):
        with tempfile.TemporaryDirectory() as folder:
            cert = pathlib.Path(folder) / "server.crt"
            cert.write_text("-----BEGIN CERTIFICATE-----\nYWJj\n-----END CERTIFICATE-----\n")
            client = Client("127.0.0.1", {"token": "a" * 64}, certificate=cert)
            connection = Mock()
            connection.sock.getpeercert.return_value = b"abc"
            connection.getresponse.side_effect = http.client.RemoteDisconnected()
            with patch("http.client.HTTPSConnection", return_value=connection):
                with self.assertRaises(http.client.RemoteDisconnected):
                    client.rpc(16, b"\x00\xf0")
            connection.request.assert_called_once()
            self.assertEqual(connection.auto_open, 0)
            self.assertIsNone(client.connection)

    def test_target_rpc_payloads(self):
        client = Client.__new__(Client)
        hello, status = bytes(TARGET_HELLO_SIZE), bytes(TARGET_STATUS_SIZE)
        client.rpc = Mock(side_effect=[hello, status, status, status, status, status, status, status])
        manifest = target_manifest()

        self.assertEqual(client.target_info(SPI), hello)
        self.assertEqual(client.target_ota_begin(UART, manifest), status)
        self.assertEqual(client.target_ota_write(0x0102030405060708, 9, b"abc"), status)
        self.assertEqual(client.target_ota_finish(7), status)
        self.assertEqual(client.target_ota_activate(7), status)
        self.assertEqual(client.target_ota_status(), status)
        self.assertEqual(client.target_ota_status(SPI), status)
        self.assertEqual(client.target_ota_abort(7), status)
        self.assertEqual(client.rpc.call_args_list, [
            ((TARGET_INFO, b"\x03"),),
            ((TARGET_OTA_BEGIN, b"\x02" + manifest),),
            ((TARGET_OTA_WRITE, struct.pack("<QI", 0x0102030405060708, 9) + b"abc"),),
            ((TARGET_OTA_FINISH, struct.pack("<Q", 7)),),
            ((TARGET_OTA_ACTIVATE, struct.pack("<Q", 7)),),
            ((TARGET_OTA_STATUS, b""),),
            ((TARGET_OTA_STATUS, b"\x03"),),
            ((TARGET_OTA_ABORT, struct.pack("<Q", 7)),),
        ])

    def test_target_rpc_rejects_invalid_requests_before_io(self):
        client = Client.__new__(Client)
        client.rpc = Mock(return_value=bytes(TARGET_STATUS_SIZE))
        manifest = target_manifest()
        invalid_manifests = [b"", bytes(TARGET_MANIFEST_SIZE - 1), bytes(TARGET_MANIFEST_SIZE + 1)]
        bad_target = bytearray(manifest)
        bad_target[8] = 0
        invalid_manifests.append(bytes(bad_target))
        bad_padding = bytearray(manifest)
        bad_padding[53] = 1
        invalid_manifests.append(bytes(bad_padding))

        for protocol in (0, 4, True):
            with self.subTest(protocol=protocol), self.assertRaises(ValueError):
                client.target_info(protocol)
            with self.subTest(status_protocol=protocol), self.assertRaises(ValueError):
                client.target_ota_status(protocol)
        for bad_manifest in invalid_manifests:
            with self.subTest(manifest_size=len(bad_manifest)), self.assertRaises(ValueError):
                client.target_ota_begin(UART, bad_manifest)
        for job_id in (0, -1, 1 << 64, True):
            with self.subTest(job_id=job_id), self.assertRaises(ValueError):
                client.target_ota_finish(job_id)
        invalid_writes = (
            (-1, b"x"),
            (1 << 32, b"x"),
            (False, b"x"),
            (0, b""),
            (0, bytes(984)),
            (0, "text"),
            (0xFFFFFFFF, b"x"),
        )
        for offset, data in invalid_writes:
            with self.subTest(offset=offset, data_length=len(data) if hasattr(data, "__len__") else None):
                with self.assertRaises(ValueError):
                    client.target_ota_write(1, offset, data)
        client.rpc.assert_not_called()

    def test_target_rpc_rejects_malformed_response_sizes(self):
        client = Client.__new__(Client)
        client.rpc = Mock(return_value=bytes(TARGET_HELLO_SIZE - 1))
        with self.assertRaises(ValueError):
            client.target_info(UART)
        client.rpc.return_value = bytes(TARGET_STATUS_SIZE + 1)
        with self.assertRaises(ValueError):
            client.target_ota_status()
        self.assertEqual(client.rpc.call_count, 2)

    def test_target_rpc_does_not_replay_lost_reply(self):
        client = Client.__new__(Client)
        client.rpc = Mock(side_effect=http.client.RemoteDisconnected())
        with self.assertRaises(http.client.RemoteDisconnected):
            client.target_ota_write(1, 0, b"image")
        client.rpc.assert_called_once_with(TARGET_OTA_WRITE, struct.pack("<QI", 1, 0) + b"image")

if __name__ == "__main__":
    unittest.main()
