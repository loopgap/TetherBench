import contextlib
import functools
import io
import json
import pathlib
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "tools"))
import test_multi_link as pair
from hil_two_c5 import capture_and_verify, main
from verify_two_c5_link import LinkVerificationError


AP = (
    b"wifi:station: d0:cf:13:e7:8a:98 join, AID=1, ax, 20\n"
    b"esp_netif_lwip: DHCP server assigned IP to a client, IP is: 192.168.4.3\n"
)
STA = (
    b"wifi:connected with TetherBench-C5-912D58, aid = 1, channel 6, BW20(BELOW, C1)\n"
    b"wifi: c5-d0cf13e78a98 connected, IP=192.168.4.3, PHY=HE20\n"
)


class FakeClock:
    def __init__(self):
        self.now = 0.0
        self.wakes = 0

    def monotonic(self):
        return self.now

    def sleep(self, duration):
        assert duration >= 0
        self.wakes += 1
        self.now += duration


class FakePort:
    def __init__(self, owner):
        self.owner = owner
        self.data = b""
        self.closed = False

    def open(self):
        assert self.dtr is False and self.rts is False
        assert self.timeout == 0
        self.owner.opened.append(self.port)
        self.data = self.owner.logs[self.port]

    def read(self, size):
        data, self.data = self.data[:size], self.data[size:]
        return data

    def close(self):
        self.closed = True


class FakeSerialModule:
    def __init__(self):
        self.opened = []
        self.ports = []
        self.logs = {"COM7": AP, "COM8": STA}

    def Serial(self):
        port = FakePort(self)
        self.ports.append(port)
        return port


class TwoC5HILTests(unittest.TestCase):
    def test_cli_captures_three_ports_in_one_window_and_preserves_single_default(self):
        for dual in (False, True):
            clock = FakeClock()
            serial = FakeSerialModule()
            if dual:
                serial.logs = {"COM7": pair.AP.encode(), "COM8": pair.STA.encode(), "COM5": pair.STA2.encode()}
            capture = functools.partial(capture_and_verify, serial_module=serial,
                                        monotonic=clock.monotonic, sleep=clock.sleep)
            with self.subTest(dual=dual), tempfile.TemporaryDirectory() as output:
                args = ["hil_two_c5.py", "--ap-port", "COM7", "--output-dir", output]
                if dual:
                    args += ["--sta-port", "COM8", "--sta-port", "COM5", "--seconds", "1"]
                with patch.object(sys, "argv", args), patch("hil_two_c5.capture_and_verify", capture), \
                        contextlib.redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(main(), 0)
                result = json.loads(out.getvalue())
                self.assertEqual(result["staPort"], ["COM8", "COM5"] if dual else "COM8")
                self.assertEqual(serial.opened, list(serial.logs))
                self.assertEqual(clock.now, 1 if dual else 60)
                self.assertLessEqual(clock.wakes, clock.now * 50 + 2)
                self.assertTrue(all(port.closed for port in serial.ports))
                if dual:
                    self.assertEqual(len(result["stations"]), 2)
                    self.assertEqual([pathlib.Path(p).read_bytes() for p in result["logs"]["sta"]],
                                     [pair.STA.encode(), pair.STA2.encode()])

    def test_cli_requires_complete_tcp_in_one_shared_capture_window(self):
        for trace, seconds, duration, code, status in (
            (pair.TCP, None, 2, 0, "passed"), (pair.TCP, 60, 60, 0, "passed"),
            ("", None, 105, 1, "inconclusive"), (pair.TCP_START, 90, 90, 1, "inconclusive"),
            ("hil: TCP incomplete\n", None, 2, 1, "failed"), ("hil: ICMP incomplete\n", None, 2, 1, "failed"),
        ):
            clock, serial = FakeClock(), FakeSerialModule()
            serial.logs = {"COM7": (pair.AP + pair.ICMP + trace).encode(),
                           "COM8": pair.STA.encode(), "COM5": pair.STA2.encode()}
            capture = functools.partial(capture_and_verify, serial_module=serial,
                                        monotonic=clock.monotonic, sleep=clock.sleep)
            with self.subTest(trace=trace), tempfile.TemporaryDirectory() as output:
                args = ["hil_two_c5.py", "--ap-port", "COM7", "--sta-port", "COM8", "--sta-port", "COM5",
                        "--require-tcp", "--output-dir", output]
                if seconds is not None:
                    args += ["--seconds", str(seconds)]
                with patch.object(sys, "argv", args), patch("hil_two_c5.capture_and_verify", capture), \
                        contextlib.redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(main(), code)
                report = json.loads(out.getvalue())
                self.assertEqual(report["result"], status)
                self.assertEqual("tcp" in report, code == 0)
                self.assertEqual(report["durationSeconds"], duration)
                self.assertEqual(clock.now, report["durationSeconds"])
                self.assertTrue(all(port.closed for port in serial.ports))

    def test_auto_capture_waits_for_split_terminal_line_and_catches_late_disconnect(self):
        clock, serial = FakeClock(), FakeSerialModule()
        serial.logs = {"COM7": (pair.AP + pair.ICMP + pair.TCP.removesuffix("plete\n")).encode(),
                       "COM8": pair.STA.encode(), "COM5": pair.STA2.encode()}

        def tick(duration):
            clock.sleep(duration)
            if clock.wakes == 5:
                serial.ports[0].data = b"plete\x1b[0m\r"
            elif clock.wakes == 10:
                serial.ports[0].data = b"\n"
            elif clock.wakes == 108:
                serial.ports[2].data = b"wifi: Disconnected (reason=201)\n"

        with tempfile.TemporaryDirectory() as output, self.assertRaises(LinkVerificationError) as caught:
            capture_and_verify("COM7", "COM8", None, output, sta2_port="COM5", require_tcp=True,
                               serial_module=serial, monotonic=clock.monotonic, sleep=tick)
        self.assertEqual(caught.exception.report["result"], "failed")
        self.assertEqual(caught.exception.report["durationSeconds"], 2.2)
        self.assertAlmostEqual(clock.now, 2.2)

    def test_cli_rejects_invalid_sta_count_before_open(self):
        args = ["hil_two_c5.py", "--ap-port", "COM7", "--sta-port", "COM8"]
        for extra in (["--sta-port", "COM5", "--sta-port", "COM6"], ["--require-tcp"]):
            with patch.object(sys, "argv", args + extra), patch("hil_two_c5.capture_and_verify") as capture, \
                    contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as error:
                main()
            self.assertEqual(error.exception.code, 2)
            capture.assert_not_called()

    def test_captures_both_ports_without_reset_and_verifies_pair(self):
        clock = FakeClock()
        serial = FakeSerialModule()
        with tempfile.TemporaryDirectory() as output:
            result = capture_and_verify(
                "COM7",
                "COM8",
                seconds=1,
                output_dir=output,
                serial_module=serial,
                monotonic=clock.monotonic,
                sleep=clock.sleep,
                timestamp="test",
            )
            self.assertEqual(result["result"], "passed")
            self.assertEqual(result["logBytes"], {"ap": len(AP), "sta": len(STA)})
            self.assertEqual(serial.opened, ["COM7", "COM8"])
            self.assertTrue(all(port.closed for port in serial.ports))
            self.assertEqual(pathlib.Path(result["logs"]["ap"]).read_bytes(), AP)
            self.assertEqual(pathlib.Path(result["logs"]["sta"]).read_bytes(), STA)

    def test_rejects_invalid_duration_or_duplicate_port_before_open(self):
        serial = FakeSerialModule()
        with tempfile.TemporaryDirectory() as output:
            for args in (("COM7", "COM8", 0), ("COM7", "COM7", 1)):
                with self.subTest(args=args), self.assertRaises(ValueError):
                    capture_and_verify(*args, output_dir=output, serial_module=serial)
            with self.assertRaisesRegex(ValueError, "two STA ports"):
                capture_and_verify("COM7", "COM8", require_tcp=True, output_dir=output, serial_module=serial)
            for second in ("", "  ", "com7", " COM8 ", r"\\.\COM8"):
                with self.subTest(second=second), self.assertRaises(ValueError):
                    capture_and_verify("COM7", "COM8", sta2_port=second, output_dir=output, serial_module=serial)
        self.assertEqual(serial.opened, [])

    def test_reads_past_deadline_do_not_sleep_for_negative_time(self):
        clock = FakeClock()
        serial = FakeSerialModule()
        serial_factory = serial.Serial

        def slow_serial():
            port = serial_factory()
            original_read = port.read

            def slow_read(size):
                clock.now += 0.6
                return original_read(size)

            port.read = slow_read
            return port

        serial.Serial = slow_serial
        with tempfile.TemporaryDirectory() as output:
            result = capture_and_verify(
                "COM7", "COM8", seconds=1, output_dir=output,
                serial_module=serial, monotonic=clock.monotonic, sleep=clock.sleep,
                timestamp="deadline",
            )
        self.assertEqual(result["result"], "passed")
        self.assertTrue(all(port.closed for port in serial.ports))

    def test_open_failure_closes_all_ports(self):
        original = FakePort.open
        for failed, second in (("COM8", None), ("COM5", "COM5")):
            serial = FakeSerialModule()

            def failing_open(port):
                if port.port == failed:
                    raise OSError(f"{failed} unavailable")
                original(port)

            with self.subTest(failed=failed), tempfile.TemporaryDirectory() as output, \
                    patch.object(FakePort, "open", failing_open), self.assertRaisesRegex(OSError, failed):
                capture_and_verify("COM7", "COM8", sta2_port=second, output_dir=output, serial_module=serial)
            self.assertEqual(serial.opened, ["COM7", "COM8"] if second else ["COM7"])
            self.assertTrue(all(port.closed for port in serial.ports))

    def test_capture_error_closes_three_ports(self):
        serial = FakeSerialModule()
        serial.logs["COM5"] = b""
        with tempfile.TemporaryDirectory() as output, patch.object(FakePort, "read", side_effect=OSError("lost")), \
                self.assertRaisesRegex(OSError, "lost"):
            capture_and_verify("COM7", "COM8", sta2_port="COM5", output_dir=output, serial_module=serial)
        self.assertEqual(serial.opened, ["COM7", "COM8", "COM5"])
        self.assertTrue(all(port.closed for port in serial.ports))

    def test_empty_capture_is_inconclusive_and_keeps_both_logs(self):
        serial = FakeSerialModule()
        serial_factory = serial.Serial

        def empty_serial():
            port = serial_factory()
            original_open = port.open

            def open_empty():
                original_open()
                port.data = b""

            port.open = open_empty
            return port

        serial.Serial = empty_serial
        clock = FakeClock()
        with tempfile.TemporaryDirectory() as output:
            with self.assertRaises(LinkVerificationError) as caught:
                capture_and_verify(
                    "COM7", "COM8", seconds=1, output_dir=output,
                    serial_module=serial, monotonic=clock.monotonic, sleep=clock.sleep,
                    timestamp="empty",
                )
            self.assertEqual((pathlib.Path(output) / "two-c5-empty-ap.log").read_bytes(), b"")
            self.assertEqual((pathlib.Path(output) / "two-c5-empty-sta.log").read_bytes(), b"")
            stdout = io.StringIO()
            with patch.object(sys, "argv", ["hil_two_c5.py", "--ap-port", "COM7", "--sta-port", "COM8"]), \
                    patch("hil_two_c5.capture_and_verify", side_effect=caught.exception), contextlib.redirect_stdout(stdout):
                self.assertEqual(main(), 1)
            report = json.loads(stdout.getvalue())
            self.assertEqual(report["result"], "inconclusive")
            self.assertEqual(report["logBytes"], {"ap": 0, "sta": 0})
            for role in ("ap", "sta"):
                self.assertEqual(report["logs"][role], str(pathlib.Path(output) / f"two-c5-empty-{role}.log"))
        self.assertTrue(all(port.closed for port in serial.ports))

    def test_failed_link_keeps_logs_without_a_pass_result(self):
        serial = FakeSerialModule()
        serial_factory = serial.Serial

        def mismatched_serial():
            port = serial_factory()
            original_open = port.open

            def open_with_mismatch():
                original_open()
                if port.port == "COM8":
                    port.data = STA.replace(b"d0cf13e78a98", b"d0cf13e78a99")

            port.open = open_with_mismatch
            return port

        serial.Serial = mismatched_serial
        clock = FakeClock()
        with tempfile.TemporaryDirectory() as output:
            with self.assertRaisesRegex(LinkVerificationError, "AP saw") as caught:
                capture_and_verify(
                    "COM7",
                    "COM8",
                    seconds=1,
                    output_dir=output,
                    serial_module=serial,
                    monotonic=clock.monotonic,
                    sleep=clock.sleep,
                    timestamp="failure",
                )
            self.assertTrue((pathlib.Path(output) / "two-c5-failure-ap.log").exists())
            self.assertEqual(caught.exception.report["result"], "failed")
            self.assertEqual(caught.exception.report["logBytes"], {"ap": len(AP), "sta": len(STA)})
            self.assertFalse(list(pathlib.Path(output).glob("*.json")))
        self.assertTrue(all(port.closed for port in serial.ports))


if __name__ == "__main__":
    unittest.main()
