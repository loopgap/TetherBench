"""Offline checks for authenticated direct USB Serial/JTAG DAP sessions."""
import hmac
import json
from pathlib import Path
import struct
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from client import ACQUIRE, CONFIG, DAP, HEADER, INFO, PINS, REBOOT, RELEASE, RENEW
from dap_com import ComInterface, _open_serial, probe
from hil_swd import verify
from test_hil_swd import FullDapInterface


ID = "c5-0123456789ab"
KEY = bytes(range(32))
EMPTY = b"".join(struct.pack("<BBHI4b", i, 0, 0, 0, -1, -1, -1, -1) for i in range(1, 5))


class SerialProbe:
    def __init__(self):
        self.target = FullDapInterface()
        self.ops, self.reply, self.lease, self.config = [], b"", 0, EMPTY
        self.closed = False
        self.info = {"id": ID, "board": "esp32c5-n4", "transport": "usb-serial-jtag",
                     "allowedPins": 768, "protocol": 1, "dapPacket": 1024}

    def write(self, wire):
        magic, version, op, flags, seq, size, lease = HEADER.unpack_from(wire)
        assert (magic, version, flags, lease) == (b"TBC5", 1, 0, self.lease)
        assert not self.closed and not self.reply
        assert not lease or seq == (self.seq + 1) & 0xFFFFFFFF
        assert wire[-32:] == hmac.digest(KEY, wire[:-32], "sha256")
        data = wire[HEADER.size:-32]
        assert len(data) == size <= 1024
        self.ops.append(op)
        self.seq = seq
        reply = self.dispatch(op, data)
        frame = HEADER.pack(magic, version, op, 0x8000, seq, len(reply), lease) + reply
        self.reply = frame + hmac.digest(KEY, frame, "sha256")
        return len(wire)

    def dispatch(self, op, data):
        if op == INFO:
            return json.dumps(dict(self.info, leaseActive=bool(self.lease))).encode()
        if op == CONFIG:
            return self.config
        if op in (ACQUIRE, RENEW):
            assert data == struct.pack("<I", 10000)
            if op == ACQUIRE:
                self.lease = 2345
                return struct.pack("<Q", self.lease) + data
        elif op == PINS:
            assert data == struct.pack("<BBHI4b", 1, 2, 0, 1000000, 9, 8, -1, -1)
            self.config = data + EMPTY[12:]
        elif op == DAP:
            self.target.write(data)
            return self.target.read()
        elif op in (RELEASE, REBOOT):
            self.lease, self.config = 0, EMPTY
        else:
            raise AssertionError(op)
        return b""

    def read(self, size):
        count = min(7, size)
        data, self.reply = self.reply[:count], self.reply[count:]
        return data

    def close(self):
        self.closed = True


class ComTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.key = Path(folder.name) / "com.key"
        self.key.write_bytes(KEY)
        self.port = SerialProbe()
        opened = patch("dap_com._open_serial", return_value=self.port)
        self.opened = opened.start()
        self.addCleanup(opened.stop)

    def test_usb_identity_checked_before_opening_with_reset_lines_low(self):
        device = SimpleNamespace(device="COM8", vid=0x303A, pid=0x1001, serial_number="01:23:45:67:89:AB")
        serial = Mock()
        with patch.dict(sys.modules, {"serial": serial, "serial.tools.list_ports": SimpleNamespace(comports=lambda: [device])}):
            for name, identity in (("COM9", ID), ("COM8", "c5-ffffffffffff")):
                with self.assertRaises(ValueError):
                    _open_serial(identity, name)
            device.pid = 0x4001
            with self.assertRaises(ValueError):
                _open_serial(ID, "COM8")
            serial.Serial.assert_not_called()
            device.pid = 0x1001
            port = _open_serial(ID, "com8")
            self.assertFalse(port.dtr or port.rts)
            port.open.assert_called_once()
            port.reset_input_buffer.assert_called_once()

    def test_preflight_and_release_without_pins(self):
        report = probe(ID, "COM8", self.key)
        self.assertTrue(report["configCleared"])
        self.assertFalse(report["targetIo"])
        self.assertEqual(self.port.ops, [INFO, CONFIG, ACQUIRE, INFO, CONFIG, DAP, DAP, DAP, RELEASE, INFO, CONFIG])
        self.assertTrue(self.port.closed)

    def test_return_to_flash_is_one_authenticated_request_after_preflight(self):
        report = probe(ID, "COM8", self.key, return_to_flash=True)
        self.assertEqual(report["result"], "acknowledged")
        self.assertFalse(report["flashBootVerified"])
        self.assertEqual(self.port.ops, [INFO, CONFIG, ACQUIRE, INFO, CONFIG, REBOOT])
        self.assertTrue(self.port.closed)

    def test_confirmed_target_runs_all_opcodes_then_releases(self):
        report = verify(ID, None, com="COM8", key=self.key, swd_f405=True, full_dap=True)
        self.assertEqual(report["result"], "passed", report.get("error"))
        self.assertEqual(len(report["fullDap"]["opcodesSent"]), 16)
        self.assertEqual(self.port.ops[5:7], [PINS, CONFIG])
        self.assertEqual(self.port.target.writes[-1], b"\x03")
        self.assertEqual(self.port.ops[-3:], [RELEASE, INFO, CONFIG])
        self.assertTrue(self.port.closed and report["configCleared"])

    def test_require_confirmation_key_and_only_one_transport_before_open(self):
        for port, confirm, key in ((1, True, self.key), (None, False, self.key), (None, True, None)):
            report = verify(ID, port, com="COM8", key=key, swd_f405=confirm)
            self.assertEqual(report["failedStage"], "input validation")
        for size in (31, 33):
            self.key.write_bytes(bytes(size))
            with self.assertRaises(ValueError):
                probe(ID, "COM8", self.key)
        self.opened.assert_not_called()

    def test_bad_identity_stops_before_acquire(self):
        self.port.info["id"] = "c5-bbbbbbbbbbbb"
        with self.assertRaises(ValueError):
            probe(ID, "COM8", self.key)
        self.assertEqual(self.port.ops, [INFO])
        self.assertTrue(self.port.closed)

    def test_pin_or_release_readback_mismatch_never_reports_success(self):
        for op in (PINS, RELEASE):
            with self.subTest(op=op):
                port = self.opened.return_value = SerialProbe()

                def mismatch(operation, data):
                    reply = SerialProbe.dispatch(port, operation, data)
                    if operation == CONFIG and op in port.ops:
                        return reply[:-1] + b"\x00"
                    return reply

                port.dispatch = mismatch
                report = verify(ID, None, com="COM8", key=self.key, swd_f405=True)
                self.assertFalse(report["outcomeKnown"])
                self.assertEqual(report["result"], "failed")
                self.assertNotIn("configCleared", report)
                self.assertTrue(port.closed)
                self.assertEqual(port.ops[port.ops.index(op):], [PINS, CONFIG] if op == PINS else [RELEASE, INFO, CONFIG])

    def test_renew_on_demand_and_bound_requests(self):
        interface = ComInterface(ID, "COM8", self.key)
        interface.open()
        interface.renew_at = 0
        with self.assertRaises(ValueError):
            interface.rpc(DAP, bytes(1025))
        self.assertEqual(interface.rpc(DAP, b"\x00\xff"), b"\x00\x02\x00\x04")
        self.assertEqual(self.port.ops[-2:], [RENEW, DAP])
        interface.release()
        interface.close()

    def test_unknown_transfer_never_replays_or_cleans_up_over_wire(self):
        for error in ("truncated", "hmac", "sequence", "oversize", "short write", "bad DAP"):
            with self.subTest(error=error):
                port = self.opened.return_value = SerialProbe()

                def corrupt(wire):
                    count = SerialProbe.write(port, wire)
                    if port.target.writes and port.target.writes[-1][0] == 5:
                        if error == "short write":
                            return count - 1
                        if error == "truncated":
                            port.reply = port.reply[:10]
                        elif error == "hmac":
                            port.reply = port.reply[:-1] + bytes((port.reply[-1] ^ 1,))
                        else:
                            frame = bytearray(port.reply[:-32])
                            if error == "sequence":
                                frame[8] ^= 1
                            elif error == "oversize":
                                struct.pack_into("<I", frame, 12, 1025)
                            else:
                                frame[HEADER.size] = 0xFF
                            port.reply = frame + hmac.digest(KEY, frame, "sha256")
                    return count

                port.write = corrupt
                report = verify(ID, None, com="COM8", key=self.key, swd_f405=True)
                self.assertFalse(report["outcomeKnown"])
                self.assertEqual(report["result"], "failed")
                self.assertEqual(port.ops[-1], DAP)
                self.assertEqual([p[0] for p in port.target.writes if p[0] in (3, 5)], [5])
                self.assertTrue(port.closed)


if __name__ == "__main__":
    unittest.main()
