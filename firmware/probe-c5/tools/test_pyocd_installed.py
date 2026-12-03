"""Verify the installed pyOCD 0.46.1 stack can open the C5 TCP adapter.

This uses a bounded local CMSIS-DAP responder. It verifies pyOCD integration,
not radio, GPIO timing, or an attached target MCU.

pyOCD absence is a SKIP by default (a dev machine may legitimately lack it),
but CI must never see a silent green for a check it meant to run. Set
TB_REQUIRE_PYOCD=1 (as .github/workflows/ci.yml does) to turn the skip into
a failure.
"""
from collections import deque
from contextlib import contextmanager
import os
import socketserver
import struct
import sys
import threading
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from pyocd_probe import TcpInterface, register  # noqa: E402


class DapResponder(socketserver.BaseRequestHandler):
    def _read_exact(self, size):
        result = bytearray()
        while len(result) < size:
            chunk = self.request.recv(size - len(result))
            if not chunk:
                return None
            result.extend(chunk)
        return bytes(result)

    def handle(self):
        self.server.connections += 1
        try:
            while True:
                header = self._read_exact(8)
                if header is None:
                    return
                signature, length, kind, reserved = struct.unpack("<IHBB", header)
                assert signature == 0x00504144 and kind == 1 and reserved == 0 and 1 <= length <= 1024
                body = self._read_exact(length)
                assert body is not None, "truncated request"
                self.server.commands.append(body)
                response = self.server.respond(body)
                if response is None:
                    return
                assert 1 <= len(response) <= 1024
                frame = struct.pack("<IHBB", 0x00504144, len(response), 2, 0) + response
                for start, end in ((0, 1), (1, 5), (5, 8), (8, 13), (13, len(frame))):
                    self.request.sendall(frame[start:end])
        except AssertionError as error:
            self.server.errors.append(str(error))
        except OSError:
            pass  # The timeout test deliberately closes its client before the held response.


class DapServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, address, handler):
        super().__init__(address, handler)
        self.commands = []
        self.transfer_requests = []
        self.operations = []
        self.registers = {(0, 0): 0x2BA01477}
        self.read_values = None
        self.next_response = None
        self.close_next_transfer = False
        self.hold_next_transfer = False
        self.release_response = threading.Event()
        self.connections = 0
        self.errors = []

    def respond(self, body):
        command = body[0]
        if command == 0:
            assert len(body) == 2
            values = {
                1: b"TetherBench\0", 2: b"CMSIS-DAP TCP\0", 3: b"loopback\0", 4: b"2.1.2\0",
                5: b"TetherBench\0", 6: b"ESP32-C5\0", 7: b"TetherBench\0", 8: b"ESP32-C5\0",
                0xF0: b"\1", 0xFE: b"\1", 0xFF: struct.pack("<H", 1024),
            }
            value = values.get(body[1], b"")
            return bytes((0, len(value))) + value
        if command in (1, 2, 3, 4, 0x11, 0x13):
            assert len(body) == {1: 3, 2: 2, 3: 1, 4: 6, 0x11: 5, 0x13: 2}[command]
            if command == 1:
                assert body[1] in (0, 1) and body[2] in (0, 1)
            if command == 2:
                assert body[1] == 1, "only SWD is modelled"
                return b"\x02\x01"
            if command == 0x11:
                assert struct.unpack_from("<I", body, 1)[0] > 0
            if command == 0x13:
                assert body[1] & ~7 == 0
            return bytes((command, 0))
        assert command in (5, 6), f"unsupported command {body.hex()}"
        assert len(body) >= (3 if command == 5 else 5) and body[1] == 0
        count = body[2] if command == 5 else struct.unpack_from("<H", body, 2)[0]
        assert count > 0
        offset = 3 if command == 5 else 5
        transfers = []
        for _ in range(count):
            if command == 5:
                assert offset < len(body)
                request = body[offset]
                offset += 1
            else:
                request = body[4]
            assert request & ~0x0F == 0, "only normal register reads/writes are modelled"
            value = None
            if not request & 2:
                assert offset + 4 <= len(body)
                value = struct.unpack_from("<I", body, offset)[0]
                offset += 4
            transfers.append((request, value))
        assert offset == len(body), "unexpected request padding or trailing data"
        self.transfer_requests.append(body)
        if self.hold_next_transfer:
            self.hold_next_transfer = False
            self.release_response.wait(timeout=2)
        if self.close_next_transfer:
            self.close_next_transfer = False
            return None
        if self.next_response is not None:
            response, self.next_response = self.next_response, None
            return response
        values = bytearray()
        for request, value in transfers:
            register = (request & 1, request & 0x0C)
            if request & 2:
                if register == (1, 0x0C) and self.read_values is not None:
                    assert self.read_values, "read beyond supplied model values"
                    value = self.read_values.popleft()
                else:
                    value = self.registers.get(register, 0)
                values.extend(struct.pack("<I", value))
            else:
                self.registers[register] = value
            self.operations.append((request, value))
        header = bytes((5, count, 1)) if command == 5 else struct.pack("<BHB", 6, count, 1)
        return header + values


class InstalledPyOcdTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            import pyocd
        except ImportError as error:
            if os.environ.get("TB_REQUIRE_PYOCD") == "1":
                raise AssertionError(
                    "pyOCD is not installed but TB_REQUIRE_PYOCD=1 marks this "
                    "check as required (CI installs pyocd==0.46.1): " + str(error)
                ) from error
            raise unittest.SkipTest("pyOCD is not installed: " + str(error)) from error
        if pyocd.__version__ != "0.46.1":
            raise AssertionError("Use the validated pyOCD 0.46.1 environment")

    @contextmanager
    def server(self):
        server = DapServer(("127.0.0.1", 0), DapResponder)
        worker = threading.Thread(target=lambda: server.serve_forever(poll_interval=0.01), daemon=True)
        worker.start()
        try:
            yield server
        finally:
            server.release_response.set()
            server.shutdown()
            server.server_close()
            worker.join(timeout=2)
        self.assertEqual(server.errors, [])

    @contextmanager
    def probe(self):
        from pyocd.core.session import Session
        from pyocd.probe.debug_probe import DebugProbe

        with self.server() as server:
            plugin = register({"loopback": server.server_address[1]})
            probe = plugin.get_probe_with_id("loopback")
            probe.session = Session(None, auto_open=False, no_config=True)
            try:
                probe.open()
                probe.connect(DebugProbe.Protocol.SWD)
                yield probe, server
            finally:
                probe.close()

    def test_hil_opens_backend_without_target_commands(self):
        from hil_pyocd import verify

        with self.server() as server:
            result = verify("c5-hil", server.server_address[1])
            self.assertEqual(result["packetSize"], 1024)
            self.assertFalse(result["targetIo"])
            self.assertTrue(server.commands)
            self.assertTrue(all(command[0] == 0 for command in server.commands))

    def test_real_pyocd_opens_tcp_adapter(self):
        with self.probe() as (probe, server):
            interface = probe._link._interface
            self.assertEqual(interface.get_packet_count(), 1)
            self.assertEqual(interface.get_packet_size(), 1024)
            self.assertEqual(probe.read_dp(0), 0x2BA01477)
            self.assertEqual(server.transfer_requests, [b"\x06\x00\x01\x00\x02"])

    def test_sync_and_deferred_crossed_reads_writes_and_flush(self):
        results = []
        operations = []
        for deferred in (False, True):
            with self.subTest(deferred=deferred), self.probe() as (probe, server):
                probe._link.set_deferred_transfer(deferred)
                probe.write_dp(4, 0x10203040)
                first = probe.read_dp(4, now=False)
                probe.write_ap(0, 0xA1B2C3D4)
                second = probe.read_ap(0, now=False)
                probe.write_dp(4, 0x55667788)
                third = probe.read_dp(4, now=False)
                if deferred:
                    self.assertEqual(server.transfer_requests, [])
                    self.assertNotIn((0, 4), server.registers)
                current = probe.read_dp(4)
                results.append([third(), first(), second(), current])
                self.assertEqual(results[-1], [0x55667788, 0x10203040, 0xA1B2C3D4, 0x55667788])
                if deferred:
                    self.assertEqual(server.transfer_requests[0][0], 5)
                probe._link.set_deferred_transfer(True)
                probe.write_ap(4, 0xFEDCBA98)
                self.assertNotIn((1, 4), server.registers)
                probe._link.set_deferred_transfer(False)
                self.assertEqual(server.registers[(1, 4)], 0xFEDCBA98)
                probe.write_ap(8, 0x87654321)
                self.assertEqual(server.registers[(1, 8)], 0x87654321)
                probe._link.set_deferred_transfer(True)
                probe.write_ap(8, 0xDEADBEEF)
                probe.flush()
                self.assertEqual(server.registers[(1, 8)], 0xDEADBEEF)
                operations.append(server.operations)
                self.assertEqual(server.connections, 1)
        self.assertEqual(results[0], results[1])
        self.assertEqual(operations[0], operations[1])

    def test_block_boundaries_split_without_value_loss_or_reordering(self):
        for count in (1, 254, 255, 256, 511):
            for deferred in (False, True):
                with self.subTest(count=count, deferred=deferred), self.probe() as (probe, server):
                    probe._link.set_deferred_transfer(deferred)
                    values = [(0x10203040 + index * 0x01010101) & 0xFFFFFFFF for index in range(count)]
                    probe.write_ap_multiple(0x0C, values)
                    probe.flush()
                    self.assertEqual(server.operations, [(0x0D, value) for value in values])
                    expected = []
                    for offset in range(0, count, 254):
                        chunk = values[offset:offset + 254]
                        expected.append(struct.pack("<BBHB", 6, 0, len(chunk), 0x0D)
                                        + struct.pack("<" + "I" * len(chunk), *chunk))
                    self.assertEqual(server.transfer_requests, expected)
                    server.transfer_requests.clear()
                    server.read_values = deque(values)
                    result = probe.read_ap_multiple(0x0C, count, now=not deferred)
                    self.assertEqual(result() if deferred else result, values)
                    self.assertEqual(server.transfer_requests,
                                     [struct.pack("<BBHB", 6, 0, min(255, count - offset), 0x0F)
                                      for offset in range(0, count, 255)])
                    self.assertEqual(list(server.read_values), [])
                    self.assertEqual(server.connections, 1)

    def test_sync_and_deferred_transfer_errors_map_without_replay(self):
        from pyocd.core import exceptions

        failures = (
            (b"\x06\x00\x00\x02", exceptions.TransferTimeoutError),
            (b"\x06\x00\x00\x04", exceptions.TransferFaultError),
            (b"\x06\x00\x00\x09", exceptions.TransferProtocolError),
            (b"\x05\x01\x01\x00\x00\x00\x00", exceptions.TransferError),
            (b"\x06\x00\x00\x01", exceptions.TransferError),
        )
        for response, error_type in failures:
            for deferred in (False, True):
                with self.subTest(response=response.hex(), deferred=deferred), self.probe() as (probe, server):
                    probe._link.set_deferred_transfer(deferred)
                    server.next_response = response
                    with self.assertRaises(error_type):
                        result = probe.read_dp(4, now=not deferred)
                        if deferred:
                            result()
                    self.assertEqual(len(server.transfer_requests), 1)
                    self.assertEqual(server.operations, [])
                    self.assertEqual(probe.read_dp(4), 0)
                    self.assertEqual(len(server.transfer_requests), 2)
                    self.assertEqual(server.connections, 1)

    def test_disconnect_and_timeout_close_without_implicit_retry(self):
        from pyocd.core import exceptions

        for failure in ("disconnect", "timeout"):
            for deferred in (False, True):
                with self.subTest(failure=failure, deferred=deferred), self.probe() as (probe, server):
                    probe._link.set_deferred_transfer(deferred)
                    interface = probe._link._interface
                    interface.socket.settimeout(0.25)
                    server.close_next_transfer = True
                    server.hold_next_transfer = failure == "timeout"
                    with self.assertRaises(exceptions.ProbeError):
                        result = probe.read_dp(4, now=not deferred)
                        if deferred:
                            result()
                    self.assertIsNone(interface.socket)
                    self.assertFalse(interface.pending)
                    with self.assertRaisesRegex(exceptions.ProbeError, "Adapter is closed"):
                        probe.read_dp(4)
                    self.assertEqual(len(server.transfer_requests), 1)
                    self.assertEqual(server.connections, 1)

    def test_failed_explicit_flush_discards_callback_before_new_transfer(self):
        from pyocd.core import exceptions

        with self.probe() as (probe, server):
            probe._link.set_deferred_transfer(True)
            discarded_callback = probe.read_dp(4, now=False)
            server.next_response = b"\x06\x00\x00\x04"
            with self.assertRaises(exceptions.TransferFaultError):
                probe.flush()
            del discarded_callback
            self.assertEqual(server.transfer_requests, [b"\x06\x00\x01\x00\x06"])
            self.assertEqual(server.operations, [])
            self.assertEqual(probe.read_dp(0), 0x2BA01477)
            self.assertEqual(server.transfer_requests,
                             [b"\x06\x00\x01\x00\x06", b"\x06\x00\x01\x00\x02"])
            self.assertEqual(server.operations, [(2, 0x2BA01477)])
            self.assertEqual(server.connections, 1)


if __name__ == "__main__":
    unittest.main()
