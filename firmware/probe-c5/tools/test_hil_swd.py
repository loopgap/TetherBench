"""Offline checks for the bounded read-only SWD acceptance tool."""
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
from hil_swd import (CPUID, DBGMCU_IDCODE, FLASH_SIZE, FLASH_BASE, UID_BASE,
                     SwdError, SwdReader, parse_ihex, verify)  # noqa: E402


class FakeInterface:
    def __init__(self, responses):
        self.responses = list(responses)
        self.writes = []
        self.closed = False

    def open(self):
        pass

    def close(self):
        self.closed = True

    def write(self, request):
        self.writes.append(bytes(request))

    def read(self):
        if not self.responses:
            raise AssertionError("unexpected read")
        return self.responses.pop(0)


class TargetFakeInterface(FakeInterface):
    """Small CMSIS-DAP responder for the read-only STM32 identity sequence."""
    def __init__(self):
        super().__init__([])
        self.selected, self.tar, self.csw = 0, 0, 0x23000052
        self.powered = False
        self.memory = {
            CPUID: 0x410FC241,
            DBGMCU_IDCODE: 0x10006413,
            UID_BASE: 0x11223344,
            UID_BASE + 4: 0x55667788,
            UID_BASE + 8: 0x99AABBCC,
            FLASH_SIZE & ~3: 0x04000000,
            FLASH_BASE: 0x20020000,
            FLASH_BASE + 4: 0x08000255,
        }

    def read(self):
        request = self.writes[-1]
        command = request[0]
        if command == 0:
            values = {0xF0: b"\x01", 0xFE: b"\x01", 0xFF: b"\x00\x04"}
            value = values.get(request[1], b"")
            return bytes((0, len(value))) + value
        if command in (2, 0x11, 4, 0x13, 0x12):
            return bytes((command, 1 if command == 2 else 0))
        if command == 3:
            return b"\x03\x00"
        if command != 5:
            raise AssertionError("unexpected command " + hex(command))
        count, offset, values = request[2], 3, []
        for _ in range(count):
            transfer = request[offset]
            offset += 1
            ap, read = bool(transfer & 1), bool(transfer & 2)
            address = transfer & 0x0C
            value = None
            if not read:
                value = int.from_bytes(request[offset:offset + 4], "little")
                offset += 4
                if ap and address == 0:
                    self.csw = value
                elif ap and address == 4:
                    self.tar = value
                elif not ap and address == 4:
                    self.powered = True
                elif not ap and address == 8:
                    self.selected = value
            elif ap:
                if address == 0x0C and self.selected == 0xF0:
                    value = 0x24770011
                elif address == 0 and self.selected == 0:
                    value = self.csw
                elif address == 0x0C:
                    value = self.memory.get(self.tar, 0)
                    self.tar += 4 if self.csw & 0x30 == 0x10 else 0
                else:
                    value = 0
            else:
                value = 0x2BA01477 if address == 0 else (0xA0000000 if self.powered else 0)
            if read:
                values.append(value)
        return bytes((5, count, 1)) + b"".join(struct.pack("<I", value) for value in values)


class FullDapInterface(TargetFakeInterface):
    responses_by_request = {
        b"\x00\xf0": b"\x00\x02\x31\x00",
        b"\x00\x01": b"\x00\x0cTetherBench\0",
        b"\x00\x02": b"\x00\x16C5 wireless CMSIS-DAP\0",
        b"\x00\x04": b"\x00\x062.1.2\0",
        b"\x01\x00\x01": b"\x01\x00",
        b"\x06\x00\x02\x00\x02": b"\x06\x02\x00\x01" + struct.pack("<II", 0x2BA01477, 0x2BA01477),
        b"\x08\x00\x00\x00\x00\x00": b"\x08\x00",
        b"\x09\x01\x00": b"\x09\x00",
        b"\x0a": b"\x0a\x00\x00",
        b"\x10\x00\x00\x00\x00\x00\x00": b"\x10\xa3",
        b"\x1d\x01\x88": b"\x1d\x00\x8a",
        b"\x7f\x03\x00\xff\x01\x00\x00\x09\x01\x00": b"\x7f\x03\x00\x02\x00\x04\x01\x00\x09\x00",
    }

    def read(self):
        request = self.writes[-1]
        if request in self.responses_by_request:
            return self.responses_by_request[request]
        return super().read()


class TimedTargetInterface(TargetFakeInterface):
    def __init__(self, clock, failure=None):
        super().__init__()
        self.clock, self.failure, self.comparisons = clock, failure, 0

    def read(self):
        request = self.writes[-1]
        comparison = request == b"\x05\x00\x02\x05" + struct.pack("<I", FLASH_BASE) + b"\x0f"
        if comparison:
            self.comparisons += 1
            self.clock[0] += 0.4
            if self.comparisons == 2 and isinstance(self.failure, Exception):
                raise self.failure
        response = super().read()
        if comparison and self.comparisons == 2:
            if self.failure == "malformed":
                return b"\x05\x01\x01\x00"
            if self.failure == "mismatch":
                return response[:-1] + bytes((response[-1] ^ 1,))
        return response


def info(command, payload):
    return bytes((command, len(payload))) + payload


def record(address, kind, data):
    body = bytes((len(data),)) + address.to_bytes(2, "big") + bytes((kind,)) + data
    return ":" + (body + bytes(((-sum(body)) & 0xFF,))).hex().upper()


class SwdToolTests(unittest.TestCase):
    def test_connect_routes_raw_cmsis_dap_commands(self):
        responses = [info(0, b"\x01"), info(0, b"\x01"), info(0, b"\x00\x04")]
        responses += [bytes((command, 0 if command != 2 else 1)) for command in (2, 0x11, 4, 0x13, 0x12, 0x12, 0x12, 0x12)]
        interface = FakeInterface(responses)
        evidence = {"trace": []}
        reader = SwdReader(interface, evidence)
        reader.connect(1_000_000)
        self.assertEqual([request[0] for request in interface.writes], [0, 0, 0, 2, 0x11, 4, 0x13, 0x12, 0x12, 0x12, 0x12])
        self.assertEqual(interface.writes[7][1], 56)
        self.assertEqual(interface.writes[8][1:4], b"\x10\x9e\xe7")
        self.assertTrue(evidence["targetIo"])

    def test_posted_ap_reads_are_returned_in_order(self):
        response = bytes((5, 2, 1)) + struct.pack("<II", 0x24770011, 0x23000052)
        interface = FakeInterface([response])
        reader = SwdReader(interface, {"trace": []})
        values = reader.transfer([(True, 0, None), (True, 0, None)], "posted AP reads")
        self.assertEqual(values, [0x24770011, 0x23000052])
        self.assertEqual(interface.writes, [b"\x05\x00\x02\x03\x03"])

    def test_identifies_f405_without_writes_or_halt(self):
        interface = TargetFakeInterface()
        evidence = {"trace": []}
        reader = SwdReader(interface, evidence)
        reader.connect(1_000_000)
        self.assertEqual(reader.identify_target(), 1024)
        self.assertEqual(evidence["dbgMcu"]["deviceId"], "0x413")
        self.assertEqual(evidence["flashKiB"], 1024)
        self.assertFalse(evidence.get("applicationWrites", False))
        self.assertTrue({request[0] for request in interface.writes} <= {0, 2, 4, 5, 0x11, 0x12, 0x13})
        for request in interface.writes:
            if request[0] != 5:
                continue
            offset = 3
            for _ in range(request[2]):
                transfer = request[offset]
                offset += 1
                if not transfer & 2:
                    self.assertIn(transfer, (0x01, 0x04, 0x05, 0x08))
                    offset += 4

    def test_ack_failure_stops_without_replay(self):
        interface = FakeInterface([b"\x05\x00\x02"])
        reader = SwdReader(interface, {"trace": []})
        with self.assertRaises(SwdError):
            reader.transfer([(False, 0, None)], "DP IDCODE")
        with self.assertRaisesRegex(SwdError, "previous DAP result"):
            reader.transfer([(False, 0, None)], "must not run")
        self.assertEqual(len(interface.writes), 1)
        self.assertTrue(reader.disconnect_allowed)

    def test_full_dap_covers_all_c5_commands_with_bounded_vectors(self):
        interface = FullDapInterface()
        result = verify("c5-sta", 12345, full_dap=True, interface_factory=lambda *_: interface)
        self.assertEqual(result["result"], "passed", result.get("error"))
        self.assertEqual(result["fullDap"], {
            "result": "passed", "swjPinState": 0xA3, "swdInputSample": 0x8A, "resetTargetExecuted": False,
            "opcodesSent": "00 01 02 03 04 05 06 08 09 0a 10 11 12 13 1d 7f".split(),
        })
        self.assertTrue(interface.responses_by_request.keys() <= set(interface.writes))
        self.assertLess(interface.writes.index(b"\x1d\x01\x88"), interface.writes.index(b"\x12\x38" + b"\xff" * 7))
        self.assertEqual(interface.writes[-1], b"\x03")
        self.assertEqual(result["disconnect"], "acknowledged")
        self.assertFalse(result["applicationWrites"] or result["haltRequested"] or result["resetRequested"])

    def test_full_dap_checks_probe_profile_before_target_io(self):
        interface = FullDapInterface()
        interface.responses_by_request = {**interface.responses_by_request, b"\x00\x02": b"\x00\x03bad"}
        result = verify("c5-sta", 12345, full_dap=True, interface_factory=lambda *_: interface)
        self.assertEqual(result["result"], "failed")
        self.assertFalse(result["targetIo"])
        self.assertTrue(all(request[0] == 0 for request in interface.writes))

    def test_full_dap_requires_explicit_enable(self):
        interface = FullDapInterface()
        result = verify("c5-sta", 12345, full_dap="false", interface_factory=lambda *_: interface)
        self.assertEqual(result["failedStage"], "input validation")
        self.assertEqual(interface.writes, [])
        result = verify("c5-sta", 12345, interface_factory=lambda *_: interface)
        self.assertEqual(result["result"], "passed")
        self.assertNotIn("fullDap", result)
        self.assertNotIn(b"\x0a", interface.writes)

    def test_full_dap_rejections_and_unknown_outcomes_stop_immediately(self):
        class FailedCommand(FullDapInterface):
            def read(self):
                if self.writes[-1][0] == command:
                    if isinstance(failure, OSError):
                        raise failure
                    return failure
                return super().read()

        for command, failure, known in (
                (0x10, b"\x10\xff", False), (0x1D, b"\x1d\x00", False),
                (0x0A, b"\x0a\x00\x01", False), (8, b"\x08\xff", True), (8, b"\x08\x01", False),
                (6, b"\x06\x01\x00\x02\x77\x14\xa0\x2b", True), (6, b"\x06\x00\x00\x04", True),
                (6, b"\x06\x01\x00\x01\x77\x14\xa0\x2b", False), (6, b"\x06\x00\x01\x08", False),
                (6, b"\x06\x02\x00\x01" + bytes(8), True), (6, OSError("lost response"), False),
                (0x7F, b"\x7f\x03\x00\x02\x00\x04\x01\x00\x09\xff", False), (3, b"\x03", False)):
            with self.subTest(command=command, failure=failure):
                interface = FailedCommand()
                result = verify("c5-sta", 12345, full_dap=True, interface_factory=lambda *_: interface)
                self.assertEqual(result["result"], "failed")
                self.assertEqual(result["fullDap"]["result"], "failed")
                self.assertEqual(result["outcomeKnown"], known)
                commands = [request[0] for request in interface.writes]
                self.assertEqual(commands[commands.index(command):], [command, 3] if known else [command])
                self.assertTrue(interface.closed)

    def test_unknown_outcome_closes_without_disconnect_or_replay(self):
        class BrokenTarget(TargetFakeInterface):
            def read(self):
                if self.writes[-1][0] == 5:
                    if isinstance(self.failure, Exception):
                        raise self.failure
                    return self.failure
                return super().read()

        for failure in (OSError("connection lost"), b"", b"\x05\x01\x01\x00", b"\x06\x00"):
            with self.subTest(failure=repr(failure)):
                interface = BrokenTarget()
                interface.failure = failure
                result = verify("c5-sta", 12345, interface_factory=lambda *_: interface)
                self.assertEqual(result["result"], "failed")
                self.assertFalse(result["outcomeKnown"])
                self.assertEqual(result["disconnect"], "not sent after unknown outcome")
                self.assertTrue(interface.closed)
                self.assertEqual(interface.writes[-1], b"\x05\x00\x01\x02")
                self.assertEqual(sum(request[0] == 5 for request in interface.writes), 1)

    def test_hex_checksum_ranges_and_overlap(self):
        text = "\n".join((
            record(0, 4, b"\x08\x00"),
            record(0, 0, bytes(range(16))),
            record(0, 1, b""),
        )) + "\n"
        self.assertEqual(parse_ihex(text), [(0x08000000, bytes(range(16)))])
        with self.assertRaisesRegex(ValueError, "checksum"):
            parse_ihex(text.replace("00", "01", 1))
        with self.assertRaisesRegex(ValueError, "outside"):
            parse_ihex("\n".join((record(0, 4, b"\x07\xff"), record(0, 0, b"\x00"), record(0, 1, b""))))
        with self.assertRaisesRegex(ValueError, "Overlapping"):
            parse_ihex("\n".join((record(0, 4, b"\x08\x00"), record(0, 0, b"\x01\x02"),
                                   record(1, 0, b"\x03"), record(0, 1, b""))))

    def test_timed_comparisons_complete_until_the_monotonic_duration(self):
        with tempfile.TemporaryDirectory() as folder:
            image = Path(folder) / "target.hex"
            image.write_text("\n".join((record(0, 4, b"\x08\x00"),
                                        record(0, 0, struct.pack("<I", 0x20020000)), record(0, 1, b""))), encoding="ascii")
            for duration, passes in ((0, 1), (1, 3)):
                with self.subTest(duration=duration):
                    clock = [0.0]
                    interface = TimedTargetInterface(clock)
                    with patch("hil_swd.time.monotonic", side_effect=lambda: clock[0]):
                        result = verify("c5-sta", 12345, hex_path=image, duration_seconds=duration,
                                        interface_factory=lambda *_: interface)
                    self.assertEqual(result["result"], "passed")
                    self.assertEqual(interface.comparisons, passes)
                    self.assertEqual(result["hexComparison"]["comparedBytes"], 4)
                    self.assertEqual(result["disconnect"], "acknowledged")
                    self.assertTrue(interface.closed)
                    if duration:
                        self.assertEqual(result["stability"], {"requestedSeconds": 1, "elapsedSeconds": 1.2,
                                                                "completedPasses": 3, "comparedBytesTotal": 12})
                    else:
                        self.assertNotIn("stability", result)

    def test_timed_comparison_failure_stops_without_retry(self):
        with tempfile.TemporaryDirectory() as folder:
            image = Path(folder) / "target.hex"
            image.write_text("\n".join((record(0, 4, b"\x08\x00"),
                                        record(0, 0, struct.pack("<I", 0x20020000)), record(0, 1, b""))), encoding="ascii")
            for failure in (OSError("connection lost"), "malformed", "mismatch"):
                with self.subTest(failure=str(failure)):
                    clock = [0.0]
                    interface = TimedTargetInterface(clock, failure)
                    with patch("hil_swd.time.monotonic", side_effect=lambda: clock[0]):
                        result = verify("c5-sta", 12345, hex_path=image, duration_seconds=1,
                                        interface_factory=lambda *_: interface)
                    self.assertEqual(result["result"], "failed")
                    self.assertEqual(interface.comparisons, 2)
                    self.assertEqual(result["stability"], {"requestedSeconds": 1, "elapsedSeconds": 0.8,
                                                            "completedPasses": 1, "comparedBytesTotal": 4})
                    self.assertTrue(interface.closed)
                    if failure == "mismatch":
                        self.assertTrue(result["outcomeKnown"])
                        self.assertEqual(result["disconnect"], "acknowledged")
                    else:
                        self.assertFalse(result["outcomeKnown"])
                        self.assertEqual(result["disconnect"], "not sent after unknown outcome")
                        self.assertNotIn(b"\x03", interface.writes)

    def test_invalid_duration_inputs_never_create_a_tcp_interface(self):
        def unexpected_interface(*_):
            self.fail("Invalid duration inputs must fail before TCP creation")

        for duration, hex_path in ((1, None), (-1, "unused.hex"), (1801, "unused.hex"),
                                   (1.5, "unused.hex"), (True, "unused.hex"), ("1", "unused.hex")):
            with self.subTest(duration=duration, hex_path=hex_path):
                result = verify("c5-sta", 12345, hex_path=hex_path, duration_seconds=duration,
                                interface_factory=unexpected_interface)
                self.assertEqual(result["result"], "failed")
                self.assertEqual(result["failedStage"], "input validation")
                self.assertEqual(result["trace"], [])
                self.assertFalse(result["targetIo"])
                self.assertEqual(result["disconnect"], "not connected")


if __name__ == "__main__":
    unittest.main()
