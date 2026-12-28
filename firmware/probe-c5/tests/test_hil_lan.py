import io
import json
import pathlib
import sys
import unittest
from contextlib import ExitStack
from ipaddress import IPv4Interface
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, call, patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "tools"))
import hil_lan


BSSID = "02:00:00:00:00:01"
LEAVE = b"wifi: Disconnected (reason=8)\n"
STOPPED = b"hil: LAN stopped\n"
STOP = hil_lan.packet(b"X" + bytes(8))


class LanTrialsTests(unittest.TestCase):
    def test_isolation_after_warmup_and_uint32_wrap(self):
        boards = [Mock(ip=f"192.0.2.{i}", mac=str(i), events=[]) for i in (2, 3, 4)]
        sockets = [MagicMock() for _ in boards]
        for sock in sockets:
            sock.__enter__.return_value = sock
        sockets[1].recv.return_value = b""
        sockets[2].recv.side_effect = ConnectionResetError
        boards[0].expect.side_effect = [(), ("245", "12", "300"), ()]
        prior = {"streams": [{"stream_id": i} for i in range(0xfffffffd, 0x100000000)]}
        row = dict(frames=245, echoes=245, p50_us=2000, p95_us=4000, max_us=8000, gap_us=30000,
                   first_ns=5, last_ns=4_990_000_000)
        self.enterContext(patch.object(hil_lan, "_windows", return_value=prior))
        self.enterContext(patch.object(hil_lan.time, "sleep"))
        self.enterContext(patch.object(hil_lan.time, "monotonic_ns", side_effect=range(170_000_000, 170_000_005)))
        self.enterContext(patch.object(hil_lan.lan_echo, "measure", return_value=row))
        prepare = self.enterContext(patch.object(hil_lan.lan_echo, "prepare", side_effect=sockets))
        output = io.StringIO()
        hil_lan.run_trials(boards, [], BSSID, 6, output, "pc", load="isolation")
        self.assertEqual(prepare.call_args_list, [call("pc", b.ip, i) for i, b in enumerate(boards, 1)])
        result = json.loads(output.getvalue())
        self.assertEqual(result["ids"], [1, 2, 3])
        self.assertEqual(result["wrong"], [1, 0xffffffff])
        self.assertEqual(result["close_kind"], ["eof", "reset"])
        self.assertEqual(result["control"]["echo_max_us"], 300)
        self.assertEqual(sorted(result["send_ns"] + result["reject_ns"]), list(range(170_000_001, 170_000_005)))
        for sent, done in zip(result["send_ns"], result["reject_ns"]):
            self.assertLess(sent, done)
        for i, wrong in enumerate(result["wrong"], 1):
            sockets[i].sendall.assert_called_once_with(b"\x01\0\0\0" + wrong.to_bytes(4, "little") + b"Z" * 1016)
            self.assertEqual(boards[i].expect.call_args_list[-3:], [
                call(f"REJECT run={i+1} received={wrong} seq=1", 3),
                call(f"PEER_EOF run={i+1} seq=1", 3), call("LAN failed", 3)])
        boards[0].expect.assert_called_with("LAN stopped")

    def test_isolation_requires_the_whole_rejection_inside_control_replies(self):
        boards = [Mock(ip=f"192.0.2.{i}", mac=str(i), events=[]) for i in (2, 3, 4)]
        self.enterContext(patch.object(hil_lan, "_windows", return_value={"streams": [{}, {}, {"stream_id": 3}]}))
        self.enterContext(patch.object(hil_lan.time, "sleep"))
        self.enterContext(patch.object(hil_lan.lan_echo, "prepare"))
        self.enterContext(patch.object(hil_lan.lan_echo, "measure", return_value=dict(first_ns=10, last_ns=100)))
        for sent, done in [(10, 15), (40, 100), (30, 25)]:
            output = io.StringIO()
            with self.subTest(sent=sent, done=done), patch.object(hil_lan, "_reject_data", return_value=(sent, done, "eof")):
                with self.assertRaisesRegex(ValueError, "outside the control flow"):
                    hil_lan._isolation(boards, BSSID, 6, output, "pc", None)
                self.assertFalse(json.loads(output.getvalue())["isolation"])

    def test_buffered_reject_line_must_not_delay_the_peers_fin(self):
        sock = Mock(recv=Mock(return_value=b""))
        board = Mock()
        board.expect.side_effect = lambda *args: sock.close.assert_called_once()
        self.assertEqual(hil_lan._reject_data(board, sock, 8, 7)[2], "eof")
        self.assertEqual(board.expect.call_args_list, [call("REJECT run=8 received=7 seq=1", 3),
                                                      call("PEER_EOF run=8 seq=1", 3), call("LAN failed", 3)])

    def test_isolation_requires_the_return_eof_even_if_the_error_log_was_lost(self):
        lines = [b"hil: REJECT run=8 received=7 seq=1\n", b"hil: LAN failed\n"]
        board = hil_lan.Board(Mock(read_until=Mock(side_effect=lines)), "test")
        with self.assertRaisesRegex(RuntimeError, "PEER_EOF"):
            hil_lan._reject_data(board, Mock(recv=Mock(return_value=b"")), 8, 7)

    def test_isolation_rejects_partial_echo_or_unexplained_close(self):
        refusal = b"hil: REJECT run=8 received=7 seq=1\n"
        for line, reply, failure in [(refusal, b"Z", ValueError), (b"hil: LAN failed\n", b"", RuntimeError),
                                     (refusal, TimeoutError(), TimeoutError)]:
            board = hil_lan.Board(Mock(read_until=Mock(return_value=line)), "test")
            with self.subTest(reply=reply), self.assertRaises(failure):
                hil_lan._reject_data(board, Mock(recv=Mock(side_effect=[reply])), 8, 7)

    def test_no_stop_packet_after_device_already_failed_before_ready(self):
        port = Mock(read_until=Mock(return_value=b"hil: LAN failed\n"))
        board = hil_lan.Board(port, "test")
        with self.assertRaisesRegex(RuntimeError, "LAN failed"):
            board.ready(BSSID, 6)
        board.stop_on_error()
        port.write.assert_not_called()

    def test_tcp_failure_precedes_voluntary_disconnect(self):
        for expected, detail in [("RESULT", "run=8 stage=exchange seq=17 elapsed_us=1000813"),
                                 ("LISTEN run=8", "run=8 stage=bind seq=0 elapsed_us=73 errno=112")]:
            line = f"E (1210) lan_tcp: {detail}\x1b[0m\n".encode()
            port = Mock(port="COM1", read_until=Mock(side_effect=[line, LEAVE, b"hil: LAN failed\n"]))
            board = hil_lan.Board(port, "test")
            with self.subTest(detail=detail), self.assertRaisesRegex(RuntimeError, f"COM1 TCP failure {detail}$"):
                board.expect(expected)
            board.expect("LAN failed")
            self.assertEqual([event for _, event in board.events], [detail, "LAN failed"])

    def test_listener_diagnostic_rejects_malformed_errno(self):
        for suffix in ("errno=", "errno=-1", "errno=112x", "errno=1 errno=2"):
            line = f"lan_tcp: run=8 stage=bind seq=0 elapsed_us=73 {suffix}\n".encode()
            board = hil_lan.Board(Mock(read_until=Mock(return_value=line)), "test")
            with self.subTest(suffix=suffix), self.assertRaisesRegex(ValueError, "Malformed TCP failure"):
                board.expect("LISTEN run=8")

    def test_echo_timing_is_paired_and_bounded_by_the_server_frame_count(self):
        for suffix in (" echo_seq=201 echo_max_us=300", " echo_seq=0 echo_max_us=3", " echo_seq=2",
                       " echo_max_us=3", " echo_seq=2 echo_max_us=1000000", ""):
            line = f"hil: ECHO run=2 frames=200{suffix}\n".encode()
            board = hil_lan.Board(Mock(read_until=Mock(return_value=line)), "test")
            with self.subTest(suffix=suffix), self.assertRaises(ValueError):
                hil_lan.echo_result(board, 2, {"echoes": 200 if suffix else 201})

    def test_receiver_gaps_exclude_warmup_and_allow_tied_peaks(self):
        def parse(extra):
            line = f"hil: ECHO run=2 frames=200 echo_seq=3 echo_max_us=215 {extra}\n".encode()
            board = hil_lan.Board(Mock(read_until=Mock(return_value=line)), "test")
            row = {"echoes": 200}
            hil_lan.echo_result(board, 2, row)
            return row

        for seq, second in [(2, 999), (200, 1000)]:
            row = parse(f"gap_seq={seq} recv_gap_us=1000 recv_gap2_us={second}")
            self.assertEqual((row["gap_seq"], row["recv_gap_us"], row["recv_gap2_us"]), (seq, 1000, second))
        for bad in ("gap_seq=2", "gap_seq=1 recv_gap_us=1000 recv_gap2_us=10",
                    "gap_seq=201 recv_gap_us=1000 recv_gap2_us=10", "gap_seq=2 recv_gap_us=1000 recv_gap2_us=1001",
                    "gap_seq=2 recv_gap_us=5000000 recv_gap2_us=10"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                parse(bad)

    def test_continuous_client_and_server_use_the_same_rate(self):
        pc = "192.0.2.1"
        a, b, c = [Mock(ip=f"192.0.2.{i}") for i in (2, 3, 4)]
        for fast in ([a], [c], [a, b, c], []):
            with self.subTest(fast=fast), ExitStack() as stack:
                for board in (a, c):
                    board.expect.side_effect = [(), ("200", None, None)]
                b.expect.side_effect = [(), ("200", "1000", "3000", "4000", "30000", "2000", "10000", "5000000")]
                stack.enter_context(patch.object(hil_lan.secrets, "randbelow", return_value=4))
                stack.enter_context(patch.object(hil_lan.time, "monotonic_ns", side_effect=[0, 5010000000, 5010000000]))
                stack.enter_context(patch.object(hil_lan.lan_echo, "prepare", return_value=io.BytesIO()))
                measure = stack.enter_context(patch.object(hil_lan.lan_echo, "measure", return_value=dict(
                    frames=200, echoes=200, p50_us=1000, p95_us=3000, max_us=4000, gap_us=30000,
                    first_ns=30000000, last_ns=4970000000)))
                result = hil_lan.window(pc, [a], (b, c), fast)
                a.command.assert_called_with("s" if a in fast else "S", pc, 5)
                b.command.assert_called_with("c" if c in fast else "C", c.ip, 6)
                c.command.assert_called_with("s" if c in fast else "S", b.ip, 6)
                self.assertEqual(b.expect.call_args_list[0], call("START run=6", 3))
                self.assertTrue(b.expect.call_args.args[0].startswith("RESULT run=6 "))
                self.assertEqual(result["run"], 5)
                self.assertEqual([r["stream_id"] for r in result["streams"]], [5, 6])
                self.assertEqual(measure.call_args.args[-1], a in fast)
                self.assertEqual([r["fast"] for r in result["streams"]], [a in fast, c in fast])
                self.assertEqual(result["overlap_us"], 4940000)

    def test_soak_runs_one_ninety_second_window_on_the_selected_connections(self):
        pc = "192.0.2.1"
        for load, phase, receivers in (("soak1v3", "1v3", 3), ("soak2v2", "2v2", 1)):
            with self.subTest(load=load), ExitStack() as stack:
                boards = [Mock(ip=f"192.0.2.{i}", mac=str(i), events=[], rssi=-45, phy="HE20") for i in (2, 3, 4)]
                _, b, c = boards
                for board in boards[:receivers]:
                    board.expect.side_effect = [(), ("9000", None, None), ()]
                if phase == "2v2":
                    b.expect.side_effect = [(), ("3600", "1000", "3000", "4000", "30000", "4100", "10000",
                                                "90000000", "1", "120", "100", ",".join(["40"] * 90)), ()]
                    c.expect.side_effect = [(), ("3600", None, None), ()]
                stack.enter_context(patch.object(hil_lan.time, "sleep"))
                stack.enter_context(patch.object(hil_lan.time, "monotonic_ns",
                                                 side_effect=[0, 90_010_000_000, 90_010_000_000]))
                stack.enter_context(patch.object(hil_lan.secrets, "randbelow", return_value=4))
                sockets = [io.BytesIO() for _ in range(receivers)]
                prepare = stack.enter_context(patch.object(hil_lan.lan_echo, "prepare", side_effect=sockets))
                row = dict(frames=9000, echoes=9000, p50_us=8000, p95_us=14000, max_us=18000, gap_us=30000,
                           first_ns=30_000_000, last_ns=89_990_000_000, fps=[100] * 90)
                measure = stack.enter_context(patch.object(hil_lan.lan_echo, "measure",
                                                          side_effect=[row.copy() for _ in sockets]))
                output = io.StringIO()
                hil_lan.run_trials(boards, hil_lan.matrix(boards), BSSID, 6, output, pc, load=load)
                window, summary = map(json.loads, output.getvalue().splitlines())
                self.assertTrue(summary["complete"])
                self.assertEqual((window["phase"], window["seconds"], window["load"]), (phase, 90, load))
                self.assertEqual(window["overlap_us"], 89_960_000)
                frames = [9000] * 3 if phase == "1v3" else [9000, 3600]
                self.assertEqual([r["frames"] for r in window["streams"]], frames)
                self.assertAlmostEqual(window["mbps"], sum(frames) * 8192 / 90_000_000)
                self.assertEqual(prepare.call_args_list,
                                 [call(pc, board.ip, i + 5) for i, board in enumerate(boards[:receivers])])
                self.assertEqual(measure.call_count, receivers)
                for invocation in measure.call_args_list:
                    self.assertIs(invocation.args[-1], True)
                    self.assertEqual(invocation.kwargs, {"seconds": 90})
                self.assertTrue(all(sock.closed for sock in sockets))
                for i, board in enumerate(boards[:receivers]):
                    self.assertEqual(board.command.call_args_list, [call("L", pc, i + 5), call("X")])
                if phase == "2v2":
                    self.assertEqual(b.command.call_args_list, [call("D", c.ip, 6), call("X")])
                    self.assertEqual(c.command.call_args_list, [call("T", b.ip, 6), call("X")])
                    self.assertEqual(b.expect.call_args_list[1].args[1], 92)
                    self.assertEqual(window["streams"][1]["fps"], [40] * 90)

    def test_soak_rejects_fast_board_sender_before_starting_any_stream(self):
        a, b, c = [Mock(ip=f"192.0.2.{i}") for i in (2, 3, 4)]
        with self.assertRaisesRegex(ValueError, "paced"):
            hil_lan.window("192.0.2.1", [a], (b, c), fast=[a, c], soak=True)
        for board in (a, b, c):
            board.command.assert_not_called()

    def test_fanout_distinguishes_streams_even_at_uint32_limit(self):
        pc = "192.0.2.1"
        ids = [0xfffffffd, 0xfffffffe, 0xffffffff]
        boards, sockets = [], [io.BytesIO() for _ in ids]
        for i, stream_id in enumerate(ids):
            lines = [f"hil: LISTEN run={stream_id}\n".encode(), f"hil: ECHO run={stream_id} frames=200\n".encode()]
            board = hil_lan.Board(Mock(read_until=Mock(side_effect=lines), write=Mock(side_effect=len)), "test")
            board.ip = f"192.0.2.{i + 2}"
            boards.append(board)
        self.enterContext(patch.object(hil_lan.secrets, "randbelow", side_effect=lambda bound: bound - 1))
        prepare = self.enterContext(patch.object(hil_lan.lan_echo, "prepare", side_effect=sockets))

        def measure(sock, stream_id, start, fast, *, seconds=5):
            self.assertEqual(seconds, 5)
            self.assertEqual(stream_id, ids[sockets.index(sock)])
            return dict(frames=200, echoes=200, p50_us=1000, p95_us=3000, max_us=4000, gap_us=30000,
                        first_ns=start + 30000000, last_ns=start + 4970000000)

        with patch.object(hil_lan.lan_echo, "measure", measure):
            result = hil_lan.window(pc, boards)
        self.assertEqual(prepare.call_args_list, [call(pc, b.ip, sid) for b, sid in zip(boards, ids)])
        self.assertEqual(result["run"], ids[0])
        self.assertEqual([r["stream_id"] for r in result["streams"]], ids)

    def test_fanout_rejects_another_streams_warmup_reply(self):
        targets = [Mock(ip=f"192.0.2.{i}") for i in (2, 3, 4)]
        reply = bytes(4) + (1).to_bytes(4, "little") + b"Z" * 1016
        sockets = [MagicMock(recv=Mock(return_value=reply)) for _ in targets]
        with patch.object(hil_lan.secrets, "randbelow", return_value=0), \
                patch.object(hil_lan.lan_echo.socket, "create_connection", side_effect=sockets), \
                self.assertRaisesRegex(ValueError, "echo differs"):
            hil_lan.window("192.0.2.1", targets)
        sockets[0].__exit__.assert_called_once()
        sockets[1].close.assert_called_once()
        sockets[2].sendall.assert_not_called()

    def test_interior_stall_does_not_shorten_both_ends_of_the_remote_window(self):
        row = dict(first_us=10000, tail_us=12000, gap_us=320000, elapsed_us=5100000,
                   frames=200, p50_us=4000, p95_us=9000, max_us=20000)
        first, last = hil_lan.peer_bounds(row, 0, 5_150_000_000)
        self.assertEqual((first, last), (60_000_000, 4_988_000_000))
        for bad in (dict(first_us=320001), dict(tail_us=0), dict(elapsed_us=4999999), dict(elapsed_us=5150001)):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                hil_lan.peer_bounds({**row, **bad}, 0, 5_150_000_000)

    def test_peer_reply_span_must_fit_the_gaps_and_still_have_a_host_intersection(self):
        row = dict(first_us=5000, tail_us=20000, gap_us=25000, elapsed_us=5000000,
                   frames=200, p50_us=4000, p95_us=9000, max_us=20000)
        self.assertEqual(hil_lan.peer_bounds(row, 0, 5_010_000_000), (15_000_000, 4_980_000_000))
        for bad in (dict(gap_us=24999), dict(gap_us=4975001), dict(first_us=2500000, tail_us=2500000, gap_us=2500000),
                    dict(tail_us=4600000, gap_us=4600000), dict(gap_us=4600000), dict(slow_seq=1)):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                hil_lan.peer_bounds({**row, **bad}, 0, 5_010_000_000, fast=True)
        with self.assertRaises(ValueError):
            hil_lan.peer_bounds(row, 0, 9_975_000_000)
        for mode in (dict(seconds=0), dict(seconds=5.0), dict(fast=1)):
            with self.subTest(mode=mode), self.assertRaises(ValueError):
                hil_lan.peer_bounds(row, 0, 5_010_000_000, **mode)

    def test_peer_pacing_and_slowest_frame_use_the_actual_window(self):
        for seconds in (5, 90):
            duration = seconds * 1_000_000
            row = dict(frames=seconds * 40, first_us=4000, tail_us=21000, gap_us=30000,
                       elapsed_us=duration, p50_us=4000, p95_us=6000, max_us=10000,
                       slow_seq=150, slow_offset_us=3725000)
            done = (duration + 10000) * 1000
            first, last = hil_lan.peer_bounds(row, 0, done, seconds=seconds)
            self.assertEqual((first, last), (14_000_000, (duration - 21000) * 1000))
            for bad in (dict(slow_offset_us=4000), dict(slow_offset_us=4600000),
                        dict(slow_offset_us=duration - 31000), dict(tail_us=duration - 100000, gap_us=duration - 100000)):
                with self.subTest(seconds=seconds, bad=bad), self.assertRaises(ValueError):
                    hil_lan.peer_bounds({**row, **bad}, 0, done, seconds=seconds)

    def test_peer_slow_frame_must_allow_the_other_paced_requests(self):
        row = dict(frames=200, first_us=2000, tail_us=10000, gap_us=50000, elapsed_us=5000000,
                   p50_us=1000, p95_us=3000, max_us=4000, slow_seq=150)
        for changes in (dict(slow_offset_us=2979999), dict(slow_offset_us=3990001),
                        dict(first_us=1100000, gap_us=1100000), dict(tail_us=4500000, gap_us=4500000)):
            sample = {**row, **changes}
            hil_lan.peer_bounds(sample, 0, 5_010_000_000, fast=True)
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                hil_lan.peer_bounds(sample, 0, 5_010_000_000)

    def test_directions_use_paired_order_and_per_direction_baselines(self):
        boards = [Mock(ip=f"192.0.2.{i}", mac=str(i), events=[], rssi=-45, phy="HE20") for i in (2, 3, 4)]
        a, b, c = boards
        calls = []

        def measure(source, targets, peer, fast, *, soak):
            self.assertFalse(soak)
            self.assertEqual(fast, [b, c])
            self.assertIn(targets, ([], [a]))
            calls.append((bool(targets), peer))
            links = [(source, a.ip, 240)] if targets else []
            if peer:
                links.append((peer[0].ip, peer[1].ip, 600 if peer[0] is b else 500))
            return dict(mbps=1, overlap_us=4900000, streams=[dict(sender=s, receiver=t, fast=s != source,
                        frames=n, p95_us=10000, gap_us=30000) for s, t, n in links])

        output = io.StringIO()
        with patch.object(hil_lan.time, "sleep"), patch.object(hil_lan, "window", measure):
            hil_lan.run_trials(boards, [], BSSID, 6, output, "pc", load="directions")
        first = [(True, None), (False, (b, c)), (False, (c, b))]
        middle = [(True, (b, c) if i == 0 else (c, b)) for i in (0, 1, 1, 0, 1, 0, 0, 1)]
        self.assertEqual(calls, first + middle + first[::-1])
        *windows, final = map(json.loads, output.getvalue().splitlines())
        self.assertTrue(final["complete"])
        self.assertEqual([r["retained"] for w in windows[3:] for r in w["streams"]], [1] * 19)

    def test_matrix_pairs_each_direction_with_its_own_baseline(self):
        trials = hil_lan.matrix(["a", "b", "c"])
        self.assertEqual([phase for phase, _, _ in trials],
                         ["single"] * 3 + ["1v3", "single", "2v2", "2v2", "1v3"] + ["recovery"] * 4)
        self.assertEqual([(targets, peer) for _, targets, peer in trials], [
            (["a"], None), (["b"], None), (["c"], None), (["a", "b", "c"], None), ([], ("b", "c")),
            (["a"], ("b", "c")), (["a"], ("b", "c")), (["a", "b", "c"], None),
            ([], ("b", "c")), (["c"], None), (["b"], None), (["a"], None)])

        def stream(sender, frames, p95, gap):
            return dict(sender=sender, receiver="c", frames=frames, p95_us=p95, gap_us=gap)

        samples = [dict(phase="single", streams=[stream("pc", 200, 3000, 50000)]),
                   dict(phase="single", streams=[stream("b", 100, 5000, 60000)]),
                   dict(phase="2v2", streams=[stream("b", 75, 6000, 55000)]),
                   dict(phase="recovery", streams=[stream("pc", 210, 2000, 52000)])]
        baseline = {}
        for sample in samples:
            hil_lan.compare(sample, baseline)
        self.assertEqual(samples[2]["streams"][0], dict(stream("b", 75, 6000, 55000), retained=0.75,
                                                       p95_delta_us=1000, gap_delta_us=-5000))
        self.assertEqual(samples[3]["streams"][0]["retained"], 1.05)

    def test_missing_direction_baseline_is_not_an_accepted_measurement(self):
        row = dict(sender="b", receiver="c", frames=200, p95_us=3000, gap_us=50000)
        with self.assertRaises(ValueError):
            hil_lan.compare(dict(phase="2v2", streams=[row]), {})

    def test_mixed_load_matches_rate_as_well_as_direction(self):
        baseline = {}
        paced = dict(sender="pc", receiver="a", frames=200, p95_us=3000, gap_us=50000)
        fast = dict(paced, fast=True, frames=800)
        hil_lan.compare(dict(phase="single", streams=[paced]), baseline)
        with self.assertRaises(ValueError):
            hil_lan.compare(dict(phase="1v3", streams=[fast]), baseline)
        hil_lan.compare(dict(phase="single", streams=[fast]), baseline)
        for row in (dict(paced, frames=100), dict(fast, frames=400)):
            hil_lan.compare(dict(phase="2v2", streams=[row]), baseline)
            self.assertEqual(row["retained"], 0.5)

    def test_only_distinct_on_link_station_addresses_are_allowed(self):
        interface = IPv4Interface("192.0.2.2/24")
        first = SimpleNamespace(ip="192.0.2.3")
        hil_lan.check_addresses(interface, "192.0.2.1", [first, SimpleNamespace(ip="192.0.2.4")])
        for address in ("192.0.2.0", "192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.255", "192.0.3.5"):
            with self.subTest(address=address), self.assertRaises(ValueError):
                hil_lan.check_addresses(interface, "192.0.2.1", [first, SimpleNamespace(ip=address)])

    def test_voluntary_leave_allowed_only_during_acknowledged_stop(self):
        for pattern, event in (("LAN stopped", LEAVE.replace(b"8", b"201")), ("READY", LEAVE),
                               ("LAN stopped", b"hil: LAN failed\n")):
            with self.subTest(pattern=pattern, event=event), self.assertRaises(RuntimeError):
                hil_lan.Board(Mock(read_until=Mock(return_value=event)), "a").expect(pattern)

    def test_serial_timeout_inside_result_does_not_end_the_line(self):
        chunks = [b"hil: RESULT run=9 fra", b"", b"mes=200\n"]
        board = hil_lan.Board(Mock(read_until=Mock(side_effect=chunks)), "a")
        self.assertEqual(board.expect(r"RESULT run=9 frames=(\d+)"), ("200",))
        board.port.read_until.side_effect = [b"hil: RESULT run=9", b"0 frames=200\n"]
        with self.assertRaisesRegex(ValueError, "Unexpected event"):
            board.expect(r"RESULT run=9 frames=(\d+)")
        board.port.read_until.side_effect = [b"x" * 512]
        with self.assertRaisesRegex(ValueError, "line too long"):
            board.expect("READY")

    def test_serial_read_completing_at_or_after_the_deadline_is_not_accepted(self):
        for finish in (.1, .25):
            board = hil_lan.Board(Mock(port="COM1", read_until=Mock(return_value=STOPPED)), "a")
            with self.subTest(finish=finish), patch.object(hil_lan.time, "monotonic", side_effect=[0, 0, finish]):
                with self.assertRaises(TimeoutError):
                    board.expect("LAN stopped", .1)
                self.assertEqual(board.events, [])

    def test_ready_rejects_roaming_and_changed_address(self):
        ready = f"hil: READY ip=192.0.2.2 bssid={BSSID} channel=6 phy=HE20 rssi=-45\n"
        for changed in (ready.replace(BSSID, "02:00:00:00:00:11"), ready.replace("channel=6", "channel=11"),
                        ready.replace("HE20", "HE40"), ready.replace("192.0.2.2", "192.0.2.3")):
            board = hil_lan.Board(Mock(read_until=Mock(side_effect=[ready.encode(), changed.encode()])), "a")
            board.ready(BSSID, 6)
            with self.subTest(changed=changed), self.assertRaises(ValueError):
                board.ready(BSSID, 6)


class LanSerialTests(unittest.TestCase):
    def setUp(self):
        self.image = bytearray(208)
        self.image[80:92] = b"c5_wifi_pair"
        self.image[176:208] = bytes.fromhex("ab" * 32)
        self.stations = {f"COM{n}": f"02:00:00:00:00:0{n}" for n in (2, 3, 4)}
        self.ports = []
        for i, mac in enumerate(self.stations.values(), 2):
            ready = f"hil: READY ip=192.0.2.{i} bssid={BSSID} channel=6 phy=HE20 rssi=-45\n".encode()
            logs = [b"ELF file SHA256: ababababa...\n", f"hil: LAN mac={mac}\n".encode(), ready, ready, LEAVE, STOPPED]
            self.ports.append(Mock(read_until=Mock(side_effect=logs), write=Mock(side_effect=len)))
        devices = [SimpleNamespace(device=name, vid=0x303a, pid=0x1001) for name in self.stations]
        self.enterContext(patch.dict(sys.modules, {
            "serial": SimpleNamespace(Serial=Mock(side_effect=self.ports)),
            "serial.tools.list_ports": SimpleNamespace(comports=lambda: devices),
            "esptool.reset": SimpleNamespace(HardReset=Mock()),
        }))

    def join(self, stack, channel=6):
        return hil_lan.join(stack, self.stations, self.image, b"test-config", BSSID, channel)

    def use_ht20(self):
        for port in self.ports:
            logs = list(port.read_until.side_effect)
            logs[2] = logs[2].replace(b"HE20", b"HT20")
            port.read_until.side_effect = logs

    def test_hotspot_locks_initial_channel_and_negotiated_ht20(self):
        self.use_ht20()
        with ExitStack() as stack:
            boards = self.join(stack, channel=None)
            self.assertEqual([(b.channel, b.phy) for b in boards], [(6, "HT20")] * 3)
            with self.assertRaises(ValueError):
                boards[0].ready(BSSID, 6)  # Next report switches to HE20.

    def test_hotspot_rejects_a_second_channel_at_join(self):
        self.use_ht20()
        last = self.ports[-1].read_until
        last.side_effect = [line.replace(b"channel=6", b"channel=11") for line in last.side_effect]
        with self.assertRaises(ValueError), ExitStack() as stack:
            self.join(stack, channel=None)

    def test_retry_only_the_missing_station_before_hotspot_measurement(self):
        missed = self.ports[1]
        logs = list(missed.read_until.side_effect)
        missing = b"wifi: Disconnected (reason=201)\n"
        missed.read_until.side_effect = logs[:2] + [missing] + logs[:3] + [missing]
        with ExitStack() as stack, patch("builtins.print"):
            boards = self.join(stack, channel=None)
            self.assertEqual([port.write.call_count for port in self.ports], [1, 2, 1])
            with self.assertRaisesRegex(RuntimeError, "disconnected, reason 201"):
                boards[1].ready(BSSID, 6)

    def test_auth_expiry_can_only_retry_before_the_first_hotspot_ready(self):
        missed = self.ports[0]
        logs = list(missed.read_until.side_effect)
        expired = b"wifi: Disconnected (reason=2)\n"
        missed.read_until.side_effect = logs[:2] + [expired] + logs[:3] + [expired]
        with ExitStack() as stack, patch("builtins.print"):
            boards = self.join(stack, channel=None)
            self.assertEqual([port.write.call_count for port in self.ports], [2, 1, 1])
            with self.assertRaisesRegex(RuntimeError, "disconnected, reason 2"):
                boards[0].ready(BSSID, 6)

    def test_hotspot_retries_are_bounded_and_recheck_the_image(self):
        port = self.ports[0]
        boot = list(port.read_until.side_effect)[:2]
        port.read_until.side_effect = (boot + [b"wifi: Disconnected (reason=201)\n"]) * 3
        with self.assertRaises(hil_lan.NoAccessPoint), ExitStack() as stack, patch("builtins.print"):
            self.join(stack, channel=None)
        self.assertEqual(port.write.call_args_list, [call(b"test-config")] * 3 + [call(STOP)])

    def test_infrastructure_requires_he20_even_on_same_channel(self):
        self.use_ht20()
        with self.assertRaises(ValueError), ExitStack() as stack:
            self.join(stack)

    def test_wrong_final_elf_closes_every_port_before_any_configuration(self):
        self.ports[-1].read_until.side_effect = [b"ELF file SHA256: fffffffff...\n"]
        with self.assertRaisesRegex(ValueError, "ELF"), ExitStack() as stack:
            self.join(stack)
        for port in self.ports:
            port.write.assert_not_called()
            port.close.assert_called_once()

    def test_setup_failure_stops_configured_ports_even_when_one_stop_fails(self):
        self.ports[1].write.side_effect = [len(b"test-config"), OSError("closed")]
        self.ports[2].write.side_effect = [0]
        with self.assertRaisesRegex(OSError, "Incomplete serial write"), ExitStack() as stack:
            self.join(stack)
        for port in self.ports[:2]:
            self.assertEqual(port.write.call_args_list, [call(b"test-config"), call(STOP)])
        for port in self.ports:
            port.close.assert_called_once()

    def test_host_link_change_discards_the_window_and_stops_all_boards(self):
        output = io.StringIO()
        guard = Mock(side_effect=[None, RuntimeError("changed")])
        with self.assertRaisesRegex(RuntimeError, "changed"), ExitStack() as stack, \
                patch.object(hil_lan.time, "sleep"), patch.object(hil_lan, "window", return_value={}) as window:
            boards = self.join(stack)
            hil_lan.run_trials(boards, hil_lan.matrix(boards), BSSID, 6, output, guard=guard)
        self.assertEqual(output.getvalue(), "")
        window.assert_called_once()
        for port in self.ports:
            self.assertEqual(port.write.call_args_list[-1], call(STOP))
            port.close.assert_called_once()

    def test_normal_stop_waits_for_ack_and_cleanup_does_not_repeat_it(self):
        output = io.StringIO()
        with ExitStack() as stack, patch.object(hil_lan.time, "sleep"), patch.object(hil_lan, "window",
                return_value={"streams": [{"sender": "pc", "receiver": "192.0.2.2"}]}):
            boards = self.join(stack)
            hil_lan.run_trials(boards, [("single", boards[:1], None)], BSSID, 6, output)
        self.assertTrue(json.loads(output.getvalue().splitlines()[-1])["complete"])
        for port in self.ports:
            self.assertEqual(port.write.call_args_list.count(call(STOP)), 1)
            port.close.assert_called_once()


if __name__ == "__main__":
    unittest.main()
