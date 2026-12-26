import json
import pathlib
import struct
import sys
import unittest
import zlib
from unittest.mock import Mock, patch

ROOT = pathlib.Path(__file__).resolve().parents[1]
TBLK_VECTOR = ROOT.parents[1] / "contracts" / "test-vectors" / "tblk.json"
sys.path.insert(0, str(ROOT / "tools"))
import hil


class HilToolTests(unittest.TestCase):
    def test_only_opens_an_explicit_enumerated_non_jtag_port(self):
        serial = Mock()
        serial.tools.list_ports.comports.return_value = [
            Mock(device="COM9", vid=0x303A, pid=0x1001),
            Mock(device="COM10", vid=0x303A, pid=0x4001),
            Mock(device="COM11", vid=None, pid=None),
        ]
        with patch.dict(sys.modules, {"serial": serial, "serial.tools": serial.tools}):
            with self.assertRaisesRegex(ValueError, "USB Serial/JTAG"):
                hil.Bridge("COM9")
            with self.assertRaisesRegex(ValueError, "enumerated"):
                hil.Bridge("COM12")
            serial.Serial.assert_not_called()
            for name in ("COM10", "COM11"):
                bridge = hil.Bridge(name, timeout=7)
                serial.Serial.assert_called_with(port=None, baudrate=115200, timeout=0.020, write_timeout=7)
                self.assertEqual(bridge.port.port, name)
                self.assertFalse(bridge.port.dtr)
                self.assertFalse(bridge.port.rts)
                bridge.close()

    def test_partial_write_stops_without_read_or_replay(self):
        bridge = hil.Bridge.__new__(hil.Bridge)
        bridge.port = Mock()
        bridge.port.write.return_value = hil.FRAME_SIZE - 1
        bridge.timeout = 8
        with self.assertRaises(TimeoutError):
            bridge.exchange(1, 17)
        bridge.port.write.assert_called_once()
        bridge.port.read.assert_not_called()

    def test_short_reads_share_one_deadline_without_extra_sleep_or_replay(self):
        bridge = hil.Bridge.__new__(hil.Bridge)
        bridge.port = Mock()
        bridge.timeout = 8
        frame = hil.encode_frame(1, 17)
        bridge.port.write.return_value = len(frame)
        for end in (7.999, 8):
            bridge.port.reset_mock()
            bridge.port.read.side_effect = [frame[:20], b"", frame[20:]]
            with patch.object(hil, "time") as clock:
                clock.monotonic.side_effect = [0, 1, 2, 3, end]
                if end < 8:
                    self.assertEqual(bridge.exchange_wire(frame), frame)
                else:
                    with self.assertRaises(TimeoutError):
                        bridge.exchange_wire(frame)
                clock.sleep.assert_not_called()
            bridge.port.write.assert_called_once_with(frame)
            self.assertEqual([c.args[0] for c in bridge.port.read.call_args_list], [1024, 1004, 1004])

    def test_ping_validates_ap_profile_channel_and_signed_rssi(self):
        bridge = hil.Bridge.__new__(hil.Bridge)
        data = bytearray([1, 1, 1, 6, 129, 0, 0, 0])
        bridge.exchange = Mock(return_value={"total": 8, "offset": 0, "data": data})
        self.assertEqual(bridge.ping()["rssiDbm"], -127)
        data[4] = 0
        self.assertEqual(bridge.ping()["rssiDbm"], 0)
        for index, value in ((0, 0), (1, 0), (2, 0), (3, 0), (4, 1), (4, 128), (7, 1)):
            with self.subTest(index=index, value=value):
                original = data[index]
                data[index] = value
                with self.assertRaises(ValueError):
                    bridge.ping()
                data[index] = original

    def test_info_releases_cached_result_before_the_next_rpc(self):
        class FakeBridge(hil.Bridge):
            def __init__(self):
                self.cached = None
                self.cancellations = 0

            def exchange(self, op, sequence, total=0, offset=0, data=b""):
                if op == 2:
                    self.assert_no_cached_result()
                    magic, version, rpc_op, _, request_id, _, lease = hil.TBC5_HEADER.unpack(data)
                    body = b'{"id":"c5-test"}'
                    self.cached = hil.TBC5_HEADER.pack(magic, version, rpc_op, hil.RESPONSE, request_id, len(body), lease) + body
                    return {"total": total, "offset": offset + len(data), "data": b""}
                if op == 4:
                    return {"total": len(self.cached), "offset": offset, "data": self.cached[offset:]}
                if op == 5:
                    self.cached = None
                    self.cancellations += 1
                    return {"total": 0, "offset": 0, "data": b""}
                raise AssertionError(op)

            def assert_no_cached_result(self):
                if self.cached is not None:
                    raise AssertionError("Previous RPC response was not released")

        bridge = FakeBridge()
        self.assertEqual(bridge.local_info(), {"id": "c5-test"})
        self.assertEqual(bridge.local_info(), {"id": "c5-test"})
        self.assertEqual(bridge.cancellations, 2)

    def test_tblk_ping_frame_round_trip_and_fixed_size(self):
        wire = hil.encode_frame(1, 17)
        self.assertEqual(len(wire), hil.FRAME_SIZE)
        self.assertEqual(hil.decode_frame(wire), {
            "op": 1, "flags": 0, "sequence": 17, "total": 0, "offset": 0, "data": b"",
        })

    def test_tblk_codec_matches_shared_byte_level_golden_vector(self):
        vector = json.loads(TBLK_VECTOR.read_text(encoding="utf-8"))
        fields = vector["frame"]
        data = bytes.fromhex(vector["dataHex"])
        golden = bytes.fromhex(vector["wireHex"])
        self.assertEqual(len(golden), hil.FRAME_SIZE)
        self.assertEqual(struct.unpack_from("<I", golden, 1020)[0], int(vector["crc32"], 16))
        self.assertEqual(hil.encode_frame(fields["op"], fields["sequence"], fields["total"], fields["offset"], data), golden)
        self.assertEqual(hil.decode_frame(golden), {**fields, "data": data})

    def test_tblk_decoder_rejects_crc_and_padding_corruption(self):
        wire = bytearray(hil.encode_frame(1, 17))
        wire[30] = 1
        with self.assertRaisesRegex(ValueError, "CRC"):
            hil.decode_frame(bytes(wire))
        wire = bytearray(hil.encode_frame(1, 17))
        wire[20] = 1
        struct.pack_into("<I", wire, 1020, zlib.crc32(wire[:1020]))
        with self.assertRaisesRegex(ValueError, "fields"):
            hil.decode_frame(bytes(wire))

    def test_tblk_rejects_fragment_overflow(self):
        with self.assertRaisesRegex(ValueError, "bounds"):
            hil.encode_frame(2, 17, total=24, offset=23, data=b"xx")

    def test_read_requests_allow_bounded_offset_with_zero_total(self):
        wire = hil.encode_frame(4, 17, total=0, offset=1000)
        self.assertEqual(hil.decode_frame(wire), {
            "op": 4, "flags": 0, "sequence": 17, "total": 0, "offset": 1000, "data": b"",
        })
        with self.assertRaisesRegex(ValueError, "bounds"):
            hil.encode_frame(4, 17, total=0, offset=hil.MESSAGE_MAX + 1)
        with self.assertRaisesRegex(ValueError, "bounds"):
            hil.encode_frame(3, 17, total=0, offset=1)


if __name__ == "__main__":
    unittest.main()
