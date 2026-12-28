import pathlib
import socket
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "tools"))
import lan_echo


RUN = 0x04030201
START = 10_000_000_000
ROW = dict(frames=249, echoes=250, p50_us=1000, p95_us=1500, max_us=3000, gap_us=39000)


class WindowTests(unittest.TestCase):
    @unittest.skipUnless(sys.platform == "win32" and sys.getwindowsversion().build >= 15063,
                         "SIO_TCP_INFO requires Windows 10 version 1703 or later")
    def test_tcp_counters_distinguish_sent_and_received_bytes_on_loopback(self):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
            listener.bind(("127.0.0.1", 0))
            listener.settimeout(2)
            listener.listen(1)
            with socket.create_connection(listener.getsockname(), timeout=2) as client, listener.accept()[0] as peer:
                peer.settimeout(2)
                before = lan_echo._tcp_counters(client)
                client.sendall(b"request")
                with peer.makefile("rb") as reader:
                    self.assertEqual(reader.read(7), b"request")
                peer.sendall(b"ok")
                with client.makefile("rb") as reader:
                    self.assertEqual(reader.read(2), b"ok")
                after = lan_echo._tcp_counters(client)
                self.assertEqual((after[0] - before[0], after[1] - before[1]), (7, 2))

    def test_reported_gap_requires_enough_consecutive_empty_seconds(self):
        for fps, impossible in (([40] * 5, 2_000_000), ([40, 0, 40, 0, 40], 3_000_000),
                                ([40, 0, 0, 40, 40], 4_000_000)):
            row = dict(ROW, frames=sum(fps), echoes=sum(fps), fast=True, fps=fps, gap_us=impossible)
            with self.subTest(fps=fps), self.assertRaisesRegex(ValueError, "gap"):
                lan_echo.check_window([row], 5_000_000)
        # A gap may straddle a second boundary without leaving a whole empty second.
        row = dict(ROW, frames=200, echoes=200, fast=True, fps=[40] * 5, gap_us=1_100_000)
        self.assertEqual(lan_echo.check_window([row], 5_000_000), 0.32768)

    def test_per_second_counts_share_one_outstanding_request_and_the_measured_gap(self):
        for seconds in (5, 90):
            row = dict(ROW, frames=seconds * 50, echoes=seconds * 50)
            for head in ([48, 51, 51], [50, 0, 50], [50, 20, 50]):
                fps = head + [50] * (seconds - len(head))
                sample = dict(row, fps=fps, frames=sum(fps), echoes=sum(fps))
                with self.subTest(seconds=seconds, head=head), self.assertRaises(ValueError):
                    lan_echo.check_window([sample], seconds * 1_000_000, seconds=seconds)

    def test_long_window_and_paced_second_boundaries(self):
        row = dict(ROW, frames=4500, echoes=4500, fps=[49, 51] + [50] * 88, max_us=20000)
        self.assertEqual(lan_echo.check_window([row], 89_500_000, seconds=90), 0.4096)
        for fps in (None, [50] * 89, [51, 49] + [50] * 88, [48, 52] + [50] * 88, [49] * 90):
            with self.subTest(fps=fps), self.assertRaises(ValueError):
                lan_echo.check_window([dict(row, fps=fps)], 90_000_000, seconds=90)
        for seconds, overlap in ((90, 89_499_999), (90, 90_000_001), (5, 5_000_000), (15, 15_000_000)):
            with self.assertRaises(ValueError):
                lan_echo.check_window([row], overlap, seconds=seconds)

    def test_mixed_rates_have_independent_limits(self):
        fast = dict(ROW, fast=True, frames=4095, echoes=4096)
        self.assertEqual(lan_echo.check_window([fast, ROW], 4_900_000), (4095 + 249) * 8192 / 5_000_000)
        for bad in (dict(fast, frames=4096), dict(fast, echoes=4097), dict(fast, fast=False),
                    dict(fast, fast=1), dict(ROW, echoes=251, frames=251)):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                lan_echo.check_window([fast, bad], 4_900_000)

    def test_counts_one_payload_per_on_time_echo_per_stream(self):
        full = dict(ROW, frames=250, gap_us=20000)
        self.assertEqual(lan_echo.check_window([full], 5_000_000), 0.4096)
        self.assertEqual(lan_echo.check_window([full, ROW, ROW], 4_500_000), 748 * 8192 / 5_000_000)
        sparse = dict(ROW, frames=20, echoes=20, gap_us=5_000_000 // 21)
        self.assertEqual(lan_echo.check_window([sparse], 4_500_000), 20 * 8192 / 5_000_000)

    def test_each_stream_must_fit_its_own_five_second_rtt_budget(self):
        row = dict(ROW, p50_us=20000, p95_us=20000, max_us=20000, gap_us=20000)
        self.assertEqual(lan_echo.check_window([row, row], 4_900_000), 498 * 8192 / 5_000_000)
        for n, rtt in ((249, 40000), (200, 100000)):
            bad = dict(frames=n, echoes=n, p50_us=rtt, p95_us=rtt, max_us=rtt, gap_us=rtt)
            with self.subTest(frames=n), self.assertRaisesRegex(ValueError, "RTT budget"):
                lan_echo.check_window([row, bad], 4_900_000)

    def test_rejects_invalid_window_or_any_inconsistent_stream(self):
        for rows, overlap in (([], 5_000_000), ([ROW] * 4, 5_000_000), ([ROW], 4_499_999),
                              ([ROW], 5_000_001), ([ROW], 4_500_000.0), ([{}], 5_000_000)):
            with self.subTest(rows=rows, overlap=overlap), self.assertRaises(ValueError):
                lan_echo.check_window(rows, overlap)
        for bad in (dict(frames=19, echoes=19), dict(frames=251, echoes=251), dict(frames=250, echoes=251),
                    dict(echoes=248), dict(frames=248), dict(p50_us=True), dict(p50_us=0), dict(p50_us=1600),
                    dict(p95_us=3001), dict(max_us=39001), dict(gap_us=19999), dict(gap_us=5_000_000),
                    dict(max_us=1_000_000, gap_us=1_000_001)):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                lan_echo.check_window([ROW, {**ROW, **bad}], 4_600_000)

    def test_paced_window_must_fit_both_rtt_and_spacing(self):
        row = dict(ROW, p50_us=21000, p95_us=21000, max_us=21000)
        with self.assertRaisesRegex(ValueError, "paced"):
            lan_echo.check_window([row], 5_000_000)
        self.assertEqual(lan_echo.check_window([dict(row, fast=True)], 5_000_000), 249 * 8192 / 5_000_000)


class LanEchoTests(unittest.TestCase):
    def setUp(self):
        self.now = START
        self.sent = []
        self.delay_us = lambda seq: 1000
        self.sock = Mock(sendall=self.send, recv=self.recv)
        self.connect = self.enterContext(patch("lan_echo.socket.create_connection", return_value=self.sock))
        self.enterContext(patch("lan_echo.time", self))

    def monotonic_ns(self):
        return self.now

    def sleep(self, seconds):
        self.now += round(seconds * 1e9)

    def send(self, frame):
        seq = len(self.sent)
        self.assertEqual(frame, seq.to_bytes(4, "little") + b"\x01\x02\x03\x04" + b"Z" * 1016)
        self.sent.append(self.now)
        self.reply = frame
        self.now += self.delay_us(seq) * 1000

    def recv(self, size):
        self.assertEqual(size, len(self.reply))
        data, self.reply = self.reply[:512], self.reply[512:]
        return data

    def prepare(self):
        return lan_echo.prepare("192.0.2.1", "192.0.2.2", RUN)

    def test_bound_connection_and_paced_fragmented_echoes(self):
        sock = self.prepare()
        self.connect.assert_called_once_with(("192.0.2.2", 45451), timeout=1, source_address=("192.0.2.1", 0))
        sock.setsockopt.assert_called_once_with(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self.delay_us = lambda seq: seq * 10
        start = START + 100_000_000
        result = lan_echo.measure(sock, RUN, start)
        self.assertEqual(self.sent[1:], [start + i * 20_000_000 for i in range(250)])
        self.assertEqual(result, {"frames": 250, "echoes": 250, "p50_us": 1250, "p95_us": 2380, "max_us": 2500,
                                  "gap_us": 20010, "first_ns": start + 10000, "last_ns": start + 4_982_500_000,
                                  "slow_seq": 250, "slow_send_us": 2500, "slow_start_ns": start + 4_980_000_000,
                                  "fps": [50] * 5})
        sock.close.assert_not_called()

    def test_late_start_no_catchup_and_exact_boundary_echo(self):
        sock = self.prepare()
        self.now = START + 50_000_000
        self.delay_us = lambda seq: 30000 if seq == 1 else 20000
        result = lan_echo.measure(sock, RUN, START)
        self.assertEqual((result["frames"], result["echoes"]), (246, 247))
        self.assertEqual((result["gap_us"], result["max_us"]), (80000, 30000))
        self.assertTrue(all(b - a >= 20_000_000 for a, b in zip(self.sent[1:], self.sent[2:])))

    def test_fast_waits_for_shared_start_and_sends_on_reply(self):
        sock = self.prepare()
        self.delay_us = lambda seq: 10000
        start = START + 100_000_000
        result = lan_echo.measure(sock, RUN, start, fast=True)
        self.assertEqual(self.sent[1:], [start + i * 10_000_000 for i in range(500)])
        self.assertEqual((result["frames"], result["echoes"], result["gap_us"]), (499, 500, 10000))
        self.assertEqual(result["fps"], [99, 100, 100, 100, 100])
        self.assertNotIn("fast", result)

    def test_soak_reuses_one_connection_and_excludes_the_last_echo(self):
        sock = self.prepare()
        self.delay_us = lambda seq: 20000
        start = self.now
        with patch.object(lan_echo, "_tcp_counters", side_effect=[(1024, 1024, 0, 0, 0, 1, 0),
                                                                (4609024, 4609024, 0, 1024, 1, 3, 0)]) as info:
            result = lan_echo.measure(sock, RUN, start, True, seconds=90)
        self.assertEqual(info.call_count, 2)
        self.assertEqual(result["tcp"], dict(bytes_out=4608000, bytes_in=4608000, reordered=0, retrans=1024,
                                             fast_retrans=1, dup_acks=2, timeouts=0))
        self.connect.assert_called_once()
        self.assertEqual((result["frames"], result["echoes"]), (4499, 4500))
        self.assertEqual(result["fps"], [49] + [50] * 89)
        self.assertEqual(result["start_ns"], start)
        self.assertEqual(result["idle_us"], [0] * 90)
        self.assertEqual(result["send_us"], [980000] + [1000000] * 89)
        self.assertEqual(result["rtt_us"], result["send_us"])
        self.assertEqual(lan_echo.check_window([dict(result, fast=True)], 89_960_000, seconds=90),
                         4499 * 8192 / 90_000_000)

    def test_soak_sums_inter_request_idle_and_wait_by_reply_second(self):
        def exchange(sock, run, seq, sent):
            self.now = sent + 95_000_000
            return sent + 90_000_000, 1000

        self.now += 10_000_000
        with patch.object(lan_echo, "_exchange", exchange), patch.object(lan_echo, "_tcp_counters", return_value=None):
            row = lan_echo.measure(self.sock, RUN, START, True, seconds=90)
        self.assertNotIn("tcp", row)
        self.assertEqual(row["idle_us"][0], 55000)
        for i, count in enumerate(row["fps"]):
            self.assertEqual(row["send_us"][i], count * 1000)
            self.assertEqual(row["rtt_us"][i], count * 90000)
            self.assertEqual(row["idle_us"][i], count * 5000 + (5000 if i == 0 else 0))
        self.assertEqual(sum(row["idle_us"]) + sum(row["rtt_us"]), (row["last_ns"] - START) // 1000)

    def test_fast_limit_fails_instead_of_reporting_a_short_window(self):
        sock = self.prepare()
        with self.assertRaises(ValueError):
            lan_echo.measure(sock, RUN, self.now, fast=1)
        with self.assertRaisesRegex(ValueError, "4096"):
            lan_echo.measure(sock, RUN, self.now, fast=True)
        self.assertEqual(len(self.sent), 4096 + 1)  # Includes warm-up.

    def test_late_final_reply_counts_only_as_echo_and_gap_includes_tail(self):
        sock = self.prepare()
        self.delay_us = lambda seq: 100000 if seq == 250 else 1000
        result = lan_echo.measure(sock, RUN, self.now)
        self.assertEqual((result["frames"], result["echoes"]), (249, 250))
        self.assertEqual((result["max_us"], result["gap_us"]), (1000, 39000))
        self.assertEqual((result["slow_seq"], result["slow_send_us"]), (1, 1000))

    def test_paced_last_send_must_start_before_deadline_even_if_reply_is_late(self):
        sock = self.prepare()
        self.delay_us = lambda seq: 39_999 if seq == 1 else 1000
        start = self.now
        row = lan_echo.measure(sock, RUN, start)
        self.assertEqual((row["frames"], row["echoes"]), (249, 250))
        self.assertEqual(self.sent[-1] - start, 4_999_999_000)
        self.assertEqual(lan_echo.check_window([row], 5_000_000), 249 * 8192 / 5_000_000)
        # One more microsecond would move the 250th send exactly to the deadline.
        self.sent = self.sent[:1]
        self.delay_us = lambda seq: 40_000 if seq == 1 else 1000
        boundary = lan_echo.measure(sock, RUN, self.now)
        self.assertEqual((boundary["frames"], boundary["echoes"]), (249, 249))
        self.assertEqual(lan_echo.check_window([boundary], 5_000_000), 249 * 8192 / 5_000_000)
        with self.assertRaisesRegex(ValueError, "paced"):
            lan_echo.check_window([dict(boundary, echoes=250)], 5_000_000)

    def test_short_window_and_stale_echo_fail(self):
        sock = self.prepare()
        with self.assertRaises(ValueError):
            lan_echo.measure(sock, RUN, START - 4_900_000_000)
        self.sent = self.sent[:1]
        sock.recv = lambda size: bytes(size)
        with self.assertRaises(ValueError):
            lan_echo.measure(sock, RUN, self.now)

    def test_failed_warmup_closes_and_partial_reads_share_one_deadline(self):
        def slow_recv(size):
            self.now += 600_000_000
            return self.recv(size)

        self.sock.recv = slow_recv
        with self.assertRaises(TimeoutError):
            self.prepare()
        self.sock.close.assert_called_once()
        self.assertAlmostEqual(self.sock.settimeout.call_args.args[0], 0.399)

    def test_invalid_run_does_not_connect(self):
        for run in (0, -1, 1 << 32, True):
            with self.assertRaises(ValueError):
                lan_echo.prepare("192.0.2.1", "192.0.2.2", run)
        self.connect.assert_not_called()


if __name__ == "__main__":
    unittest.main()
