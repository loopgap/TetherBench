import io
import json
import pathlib
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "tools"))
import hil_lan


BSSID = "02:00:00:00:00:01"
FAILED = [b"wifi: Disconnected (reason=8)\n", b"hil: LAN failed\n"]
WARMUP = b"E (1130) lan_tcp: run=8 stage=warmupeof seq=0 elapsed_us=3981\x1b[0m\n"
STOP_ACK = b"hil: STOP run=8\n"
PEER_EOF = b"hil: PEER_EOF run=9 seq=0\n"


def board(index, lines):
    port = Mock(read_until=Mock(side_effect=lines), write=Mock(side_effect=len))
    sta = hil_lan.Board(port, f"02:00:00:00:00:0{index}")
    sta.ip = f"192.0.2.{index}"
    return sta


class PeerTrialsTests(unittest.TestCase):
    def test_peer_cli_does_not_query_host_wifi(self):
        args = ["hil_lan.py", "--peer-ap", BSSID, "--channel", "6", "--sta", "COM2=02:00:00:00:00:02",
                "--sta", "COM3=02:00:00:00:00:03", "--profile", "test.json", "--image", "test.bin",
                "--output", "test.jsonl", "--reject-first-frame"]
        self.enterContext(patch.object(sys, "argv", args))
        profile = json.dumps({"ssid": "test", "password": "x" * 8})
        self.enterContext(patch.object(pathlib.Path, "read_text", return_value=profile))
        self.enterContext(patch.object(pathlib.Path, "read_bytes", return_value=b"test"))
        self.enterContext(patch.object(pathlib.Path, "open", side_effect=lambda *a, **kw: io.StringIO()))
        self.enterContext(patch.object(hil_lan.time, "sleep"))
        host = self.enterContext(patch.object(hil_lan, "current_link"))
        join = self.enterContext(patch.object(hil_lan, "join"))
        with patch.object(hil_lan, "run_peer_trials") as run:
            hil_lan.main()
        host.assert_not_called()
        self.assertEqual(run.call_args.args[:3], (join.return_value, BSSID, 6))
        self.assertTrue(run.call_args.kwargs["reject"])
        args[-1] = "--scan-only"
        with patch.object(hil_lan, "scan_peers") as scan:
            hil_lan.main()
        self.assertEqual(scan.call_args.args[:3], (join.return_value, BSSID, 6))
        args[-1] = "--peer-soak"
        with patch.object(hil_lan, "run_peer_trials") as run:
            hil_lan.main()
        self.assertEqual(run.call_args.kwargs, {"soak": True, "reject": False})
        host.assert_not_called()

    def test_peer_soak_keeps_one_paced_stream_and_stops_both_stations(self):
        fps = ",".join(["50"] * 90)
        a = board(2, [b"hil: START run=8\n",
                      ("hil: RESULT run=8 frames=4500 p50_us=1000 p95_us=3000 max_us=4000 "
                       "gap_us=23000 first_us=4000 tail_us=16000 elapsed_us=90000000 "
                       f"slow_seq=1 slow_send_us=120 slow_offset_us=0 fps={fps}\n").encode(),
                      f"hil: READY ip=192.0.2.2 bssid={BSSID} channel=6 phy=HE20 rssi=-42\n".encode(),
                      b"hil: LAN stopped\n"])
        b = board(3, [b"hil: LISTEN run=8\n", b"hil: ECHO run=8 frames=4500\n",
                      f"hil: READY ip=192.0.2.3 bssid={BSSID} channel=6 phy=HE20 rssi=-43\n".encode(),
                      b"hil: LAN stopped\n"])
        output = io.StringIO()
        with patch.object(hil_lan.secrets, "randbelow", return_value=7), \
                patch.object(hil_lan.time, "monotonic_ns", side_effect=lambda: 90_010_000_000 if len(a.events) > 1 else 0), \
                patch.object(hil_lan.lan_echo, "prepare") as host:
            hil_lan.run_peer_trials([a, b], BSSID, 6, output, reject=False, soak=True)
        host.assert_not_called()
        sample, final = map(json.loads, output.getvalue().splitlines())
        self.assertTrue(final["complete"])
        self.assertEqual((sample["seconds"], sample["load"], sample["mbps"]), (90, "peer-soak", 0.4096))
        row, = sample["streams"]
        self.assertEqual((row["sender"], row["receiver"], row["fps"]), (a.ip, b.ip, [50] * 90))
        for sta, ops in ((a, b"DX"), (b, b"TX")):
            self.assertEqual(bytes(c.args[0][0] for c in sta.port.write.call_args_list), ops)

    def test_scan_preserves_raw_records_and_requires_both_stations_to_stop(self):
        output = io.StringIO()
        ap = "02000000000106d601030500e8030000"
        alt = "0200000000040bd301030400ea030000"
        boards = []
        for index, records in [(2, [ap, alt]), (3, [ap])]:
            boards.append(board(index, [
                f"hil: SCAN count={len(records)} elapsed_us=500000{index}\n".encode(),
                *(f"hil: SCAN record={r}\n".encode() for r in records),
                f"hil: READY ip=192.0.2.{index} bssid={BSSID} channel=6 phy=HE20 rssi=-40\n".encode(),
                b"hil: LAN stopped\n"]))
        hil_lan.scan_peers(boards, BSSID, 6, output)
        result = json.loads(output.getvalue())
        self.assertTrue(result["complete"])
        self.assertEqual(result["scans"], ["02000000" + ap + alt, "01000000" + ap])
        self.assertEqual(result["elapsed_us"], [5000002, 5000003])
        for sta in boards:
            self.assertEqual(bytes(c.args[0][0] for c in sta.port.write.call_args_list), b"QX")
            self.assertLessEqual(max(result["command_ns"]), result["events"][sta.mac][0][0])
            self.assertEqual(result["events"][sta.mac][-1][1], "LAN stopped")

    def test_peer_soak_pairs_stalls_only_after_the_window(self):
        fps = ",".join(["45"] + ["49"] * 89)
        ready = f"bssid={BSSID} channel=6 phy=HE20 rssi=-42\n".encode()
        result = ("hil: RESULT run=8 frames=4406 p50_us=1000 p95_us=3000 max_us=104000 "
                  "gap_us=104000 first_us=104000 tail_us=16000 elapsed_us=90000000 "
                  f"slow_seq=1 slow_send_us=120 slow_offset_us=0 fps={fps}\n").encode()
        sta_ready = b"hil: READY ip=192.0.2.3 " + ready
        a = board(2, [b"hil: START run=8 trace=1\n", result, b"hil: STALLS run=8 count=1\n",
                      b"hil: STALL run=8 seq=1 offset_us=0 send_us=120 rtt_us=104000 gap_us=104000 prev_rtt_us=0\n",
                      b"hil: READY ip=192.0.2.2 " + ready, b"hil: LAN stopped\n"])
        b = board(3, [b"hil: LISTEN run=8\n",
                      b"hil: ECHO run=8 frames=4406 echo_seq=1 echo_max_us=300 gap_seq=2 recv_gap_us=21000 recv_gap2_us=20000\n",
                      sta_ready, b"hil: ARRIVAL run=8 seq=1 offset_us=0 gap_us=0 echo_us=300\n",
                      sta_ready, b"hil: LAN stopped\n"])
        output = io.StringIO()
        with patch.object(hil_lan.secrets, "randbelow", return_value=7), \
                patch.object(hil_lan.time, "monotonic_ns", side_effect=lambda: 90_010_000_000 if len(a.events) > 1 else 0):
            hil_lan.run_peer_trials([a, b], BSSID, 6, output, reject=False, soak=True)
        sample, final = map(json.loads, output.getvalue().splitlines())
        row, = sample["streams"]
        self.assertEqual(row["stalls"], [dict(seq=1, offset_us=0, send_us=120, rtt_us=104000, gap_us=104000,
                                              prev_rtt_us=0, recv_offset_us=0, recv_gap_us=0, echo_us=300)])
        self.assertTrue(final["complete"])
        self.assertEqual(bytes(c.args[0][0] for c in b.port.write.call_args_list), b"TGX")

    def test_stall_trace_rejects_missing_wrong_and_inconsistent_records(self):
        row = dict(frames=4406, max_us=104000, gap_us=104000, tail_us=16000, first_us=104000,
                   fps=[45] + [49] * 89, slow_seq=1, slow_offset_us=0, slow_send_us=120,
                   stream_id=8, gap_seq=2, recv_gap_us=21000, recv_gap2_us=20000, echo_seq=1, echo_max_us=300)
        stall = b"hil: STALL run=8 seq=1 offset_us=0 send_us=120 rtt_us=104000 gap_us=104000 prev_rtt_us=0\n"
        for lines in [[b"hil: STALLS run=8 count=0\n"], [b"hil: STALLS run=8 count=901\n"],
                      [b"hil: STALLS run=8 count=1\n", stall.replace(b"run=8", b"run=9")],
                      [b"hil: STALLS run=8 count=1\n", stall.replace(b"prev_rtt_us=0", b"prev_rtt_us=1")]]:
            with self.subTest(lines=lines), self.assertRaises(ValueError):
                hil_lan.read_stalls(board(2, lines), 8, row.copy())
        hil_lan.read_stalls(board(2, [b"hil: STALLS run=8 count=1\n", stall]), 8, row)
        arrival = b"hil: ARRIVAL run=8 seq=1 offset_us=0 gap_us=0 echo_us=300\n"
        for bad in [arrival.replace(b"seq=1", b"seq=2"), arrival.replace(b"gap_us=0", b"gap_us=1"),
                    arrival.replace(b"echo_us=300", b"echo_us=301")]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                hil_lan.read_arrivals(board(3, [bad]), row, BSSID, 6)

    def test_arrivals_require_receiver_clock_causality(self):
        row = dict(stream_id=8, gap_seq=2861, recv_gap_us=96222, recv_gap2_us=93105,
                   echo_seq=839, echo_max_us=530,
                   stalls=[dict(seq=2860, offset_us=59920272, rtt_us=102021,
                                gap_us=112097, prev_rtt_us=9990)])
        for changes, arrivals in [
                ({}, [(1, 1, 443)]),
                ({}, [(529, 1, 443)]),
                (dict(gap_seq=2), [(96221, 19842, 443)]),
                (dict(echo_seq=2859), [(59926546, 529, 443)]),
                (dict(stalls=[dict(seq=10), dict(seq=11)]),
                 [(100000, 20000, 443), (120000, 19999, 443)]),
                (dict(stalls=[dict(seq=10), dict(seq=12)]),
                 [(100000, 20000, 443), (120000, 20001, 443)]),
                (dict(stalls=[dict(seq=10), dict(seq=12)]),
                 [(100000, 20000, 443), (100442, 1, 443)])]:
            server = Mock(expect=Mock(side_effect=[tuple(map(str, a)) for a in arrivals]))
            with self.subTest(changes=changes, arrivals=arrivals), self.assertRaises(ValueError):
                hil_lan.read_arrivals(server, {**row, **changes}, BSSID, 6)

    def test_arrivals_do_not_assume_equal_station_clock_rates(self):
        row = dict(stream_id=8, gap_seq=2, recv_gap_us=1000, recv_gap2_us=900,
                   echo_seq=1, echo_max_us=300,
                   stalls=[dict(seq=10, offset_us=59920272, rtt_us=102021,
                                gap_us=112097, prev_rtt_us=9990), dict(seq=11)])
        server = Mock(expect=Mock(side_effect=[('8000', '900', '300'), ('8900', '900', '300')]))
        hil_lan.read_arrivals(server, row, BSSID, 6)
        self.assertEqual([s['recv_offset_us'] for s in row['stalls']], [8000, 8900])

    def test_stall_trace_reads_at_most_sixteen_and_keeps_overflow_peak(self):
        for count, replaced in ((16, False), (17, False), (17, True)):
            replies, fps = [], [0] * 90
            start = last = 0
            while start < 90000000:
                seq = len(replies) + 1
                rtt = 104000 if (seq - 1) % 40 == 0 and (seq - 1) // 40 < count else 1000
                if count == 17 and seq == 641:
                    rtt = 204000 if replaced else 84000
                finish = start + rtt
                if finish >= 90000000:
                    break
                replies.append(dict(seq=seq, offset_us=start, send_us=120, rtt_us=rtt,
                                    gap_us=finish - last, prev_rtt_us=replies[-1]['rtt_us'] if replies else 0))
                fps[finish // 1000000] += 1
                last, start = finish, max(start + 20000, finish)
            stalls = [s for s in replies if s['gap_us'] > 100000]
            self.assertEqual(len(stalls), count)
            retained = stalls[:15] + [max(stalls[15:], key=lambda s: s['gap_us'])]
            self.assertEqual(retained[-1]['seq'], 641 if replaced else 601)
            for a, b in zip(retained, retained[1:]):
                self.assertGreaterEqual(b['offset_us'] - a['offset_us'],
                                        a['rtt_us'] + (b['seq'] - a['seq'] - 1) * 20000)
            slow = max(replies, key=lambda s: s['rtt_us'])
            ranked = sorted(s['rtt_us'] for s in replies)
            row = dict(frames=len(replies), echoes=len(replies), max_us=slow['rtt_us'],
                       p50_us=ranked[(len(replies) - 1) // 2], p95_us=ranked[(95 * len(replies) - 1) // 100],
                       gap_us=max(s['gap_us'] for s in replies), tail_us=90000000 - last,
                       first_us=replies[0]['rtt_us'], elapsed_us=max(90000000, finish), fps=fps,
                       slow_seq=slow['seq'], slow_offset_us=slow['offset_us'], slow_send_us=120)
            hil_lan.peer_bounds(row, 0, (row['elapsed_us'] + 10000) * 1000, seconds=90)
            hil_lan.lan_echo.check_window([row], 90000000, seconds=90)
            def line(s):
                return ('hil: STALL run=8 ' + ' '.join(f'{k}={v}' for k, v in s.items()) + '\n').encode()
            lines = [f'hil: STALLS run=8 count={count}\n'.encode(), *map(line, retained)]
            client = board(2, lines + [b'hil: READY sentinel\n'])
            with self.subTest(count=count, replaced=replaced):
                hil_lan.read_stalls(client, 8, row)
                self.assertEqual(row['stall_count'], count)
                self.assertEqual(len(row['stalls']), 16)
                self.assertEqual(row['stalls'], retained)
                self.assertEqual(row['stalls'][-1]['gap_us'], row['gap_us'])
                self.assertEqual(client.port.read_until.call_count, 17)
                client.expect('READY sentinel')
            if replaced:
                missing_peak = lines.copy()
                missing_peak[-1] = line(stalls[15])
                with self.assertRaisesRegex(ValueError, 'Missing longest'):
                    hil_lan.read_stalls(board(2, missing_peak), 8, row.copy())

    def test_scan_rejects_incomplete_records_and_link_changes(self):
        header = b"hil: SCAN count=1 elapsed_us=1000000\n"
        record = b"hil: SCAN record=02000000000106d601030500e8030000\n"
        ready = f"hil: READY ip=192.0.2.2 bssid={BSSID} channel=6 phy=HE20 rssi=-40\n".encode()
        for lines in [[header.replace(b"count=1", b"count=0")], [header.replace(b"count=1", b"count=17")],
                      [header.replace(b"1000000", b"30000001")],
                      [header, ready], [header, record, record], [header, record[:-2] + b"\n"],
                      [header, record, ready.replace(b"channel=6", b"channel=1")],
                      [header, record, ready.replace(BSSID.encode(), b"02:00:00:00:00:09")],
                      [header, record, b"wifi: Disconnected (reason=8)\n"]]:
            output = io.StringIO()
            with self.subTest(lines=lines), self.assertRaises((ValueError, RuntimeError)):
                hil_lan.scan_peers([board(2, lines), board(3, [])], BSSID, 6, output)
            self.assertEqual(output.getvalue(), "")

    def test_peer_result_requires_a_complete_bounded_slowest_frame(self):
        result = (b"hil: RESULT run=8 frames=200 p50_us=1000 p95_us=3000 max_us=4000 "
                  b"gap_us=30000 first_us=2000 tail_us=10000 elapsed_us=5000000")
        for seq, send in [(1, 0), (200, 4000)]:
            line = result + f" slow_seq={seq} slow_send_us={send}\n".encode()
            row, _ = hil_lan.peer_result(board(2, [line]), 8)
            self.assertEqual((row["slow_seq"], row["slow_send_us"]), (seq, send))
        for bad in ["slow_seq=1", "slow_send_us=5", "slow_seq=0 slow_send_us=0", "slow_seq=201 slow_send_us=1",
                    "slow_seq=1 slow_send_us=-1", "slow_seq=1 slow_send_us=4001"]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                hil_lan.peer_result(board(2, [result + f" {bad}\n".encode()]), 8)

    def test_peer_counts_replies_in_their_completion_second(self):
        def parse(seconds, buckets):
            line = (f"hil: RESULT run=8 frames={seconds * 50} p50_us=1000 p95_us=3000 max_us=4000 "
                    f"gap_us=30000 first_us=4000 tail_us=10000 elapsed_us={seconds * 1000000} "
                    f"slow_seq=1 slow_send_us=120 slow_offset_us=0 fps={','.join(map(str, buckets))}\n").encode()
            return hil_lan.peer_result(board(2, [line]), 8, seconds)[0]

        for seconds in (5, 90):
            self.assertEqual(parse(seconds, [50] * seconds)["fps"], [50] * seconds)
        for bad in ([50] * 4, [49] * 5, [0, 100, 50, 50, 50], [50, 50, 50, 100, 0], [50, -1, 51, 100, 50]):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                parse(5, bad)

    def test_slowest_frame_offset_matches_first_and_last_valid_replies(self):
        def parse(seq, offset):
            line = (f"hil: RESULT run=8 frames=200 p50_us=1000 p95_us=3000 max_us=4000 "
                    f"gap_us=30000 first_us=4100 tail_us=10000 elapsed_us=5000000 "
                    f"slow_seq={seq} slow_send_us=120 slow_offset_us={offset}\n").encode()
            return hil_lan.peer_result(board(2, [line]), 8)[0]

        for seq, offset in [(1, 100), (2, 4100), (50, 1000000), (200, 4986000)]:
            self.assertEqual(parse(seq, offset)["slow_offset_us"], offset)
        for seq, offset in [(1, 99), (1, 101), (2, 4099), (199, 4986001), (200, 4985999), (200, 4986001)]:
            with self.subTest(seq=seq, offset=offset), self.assertRaises(ValueError):
                parse(seq, offset)

    def test_slowest_reply_must_belong_to_its_reported_second(self):
        for offset in (979999, 980000):
            line = (f"hil: RESULT run=8 frames=200 p50_us=1000 p95_us=3000 max_us=20000 "
                    f"gap_us=30000 first_us=4100 tail_us=10000 elapsed_us=5000000 "
                    f"slow_seq=41 slow_send_us=120 slow_offset_us={offset} fps=40,40,40,40,40\n").encode()
            if offset == 980000:
                self.assertEqual(hil_lan.peer_result(board(2, [line]), 8)[0]["slow_seq"], 41)
            else:
                with self.assertRaisesRegex(ValueError, "per-second"):
                    hil_lan.peer_result(board(2, [line]), 8)

    def test_serial_only_abba_both_rates_then_replay_previous_warmup(self):
        output = io.StringIO()
        clock = 0

        def replies(index):
            nonlocal clock
            for run, client in enumerate([2, 3, 3, 2] * 2, 1):
                if index == client:
                    yield f"hil: START run={run}\n".encode()
                    clock += 5_010_000_000
                    yield (f"hil: RESULT run={run} frames=200 p50_us=1000 p95_us=3000 max_us=4000 "
                           "gap_us=30000 first_us=2000 tail_us=10000 elapsed_us=5000000\n").encode()
                else:
                    yield f"hil: LISTEN run={run}\n".encode()
                    yield f"hil: ECHO run={run} frames=200\n".encode()
                yield f"hil: READY ip=192.0.2.{index} bssid={BSSID} channel=6 phy=HE20 rssi=-4{index}\n".encode()
            if index == 3:
                yield b"hil: LISTEN run=9\n"
                yield b"hil: REJECT run=9 received=8 seq=0\n"
                yield PEER_EOF
            else:
                yield WARMUP
                yield STOP_ACK
            yield from FAILED

        a, b = [board(i, replies(i)) for i in (2, 3)]
        host_socket = self.enterContext(patch.object(hil_lan.lan_echo, "prepare"))
        with patch.object(hil_lan.secrets, "randbelow", side_effect=range(8)), \
                patch.object(hil_lan.time, "monotonic_ns", side_effect=lambda: clock):
            hil_lan.run_peer_trials([a, b], BSSID, 6, output)
        host_socket.assert_not_called()
        *samples, final = map(json.loads, output.getvalue().splitlines())
        self.assertEqual([s["load"] for s in samples], ["fast"] * 4 + ["paced"] * 4)
        self.assertEqual([s["phase"] for s in samples], ["single", "single", "recovery", "recovery"] * 2)
        for sample in samples:
            row, = sample["streams"]
            self.assertNotIn("slow_seq", row)
            self.assertNotIn("slow_send_us", row)
            self.assertEqual(row["result_ns"] - row["command_ns"], 5_010_000_000)
            self.assertEqual(sample["rssi"], {a.ip: -42, b.ip: -43})
            if sample["phase"] == "recovery":
                self.assertEqual(row["retained"], 1)
        self.assertTrue(final["complete"])
        self.assertEqual((final["expected_id"], final["sent_id"]), (9, 8))
        self.assertEqual([event for _, event in final["events"][a.mac][-3:]],
                         ["run=8 stage=warmupeof seq=0 elapsed_us=3981", "STOP run=8", "LAN failed"])
        for sta, ops in ((a, b"csscCSSCCX"), (b, b"sccsSCCSS")):
            sta.stop_on_error()
            self.assertEqual(bytes(c.args[0][0] for c in sta.port.write.call_args_list), ops)

    def test_interrupted_peer_trial_preserves_events_and_reraises_without_logging_exception_text(self):
        for exc in [RuntimeError("private"), OSError("private"), ValueError("private")]:
            output = io.StringIO()
            output.write('{"run":7}\n')
            a, b = board(2, []), board(3, [exc])
            a.events.append((1, "START run=7"))
            b.events.append((2, "run=8 stage=bind seq=0 elapsed_us=73 errno=112"))
            # A successful second rate reaches the server's LISTEN check in _finish.
            second = {"run": 8} if isinstance(exc, ValueError) else exc
            with self.subTest(error=type(exc)), patch.object(hil_lan, "_windows", side_effect=[{"run": 7}, second]):
                with self.assertRaises(type(exc)) as failure:
                    hil_lan.run_peer_trials([a, b], BSSID, 6, output)
                self.assertIs(failure.exception, exc)
                previous, final = map(json.loads, output.getvalue().splitlines())
                self.assertEqual(previous, {"run": 7})
                self.assertEqual(final, {"complete": False, "error": type(exc).__name__,
                                         "events": {s.mac: [list(s.events[0])] for s in [a, b]}})

    def test_peer_timeout_preserves_both_sides_of_the_same_exchange(self):
        failure = "run=8 stage=reply seq=365 elapsed_us=1000151"
        receiver = "run=8 stage=receive seq=366 elapsed_us=991827"
        a = board(2, [b"hil: START run=8\n", f"lan_tcp: {failure}\n".encode()])
        b = board(3, [b"hil: LISTEN run=8\n", f"lan_tcp: {receiver}\n".encode()])
        output = io.StringIO()
        with patch.object(hil_lan.secrets, "randbelow", return_value=7), self.assertRaisesRegex(RuntimeError, failure):
            hil_lan.run_peer_trials([a, b], BSSID, 6, output)
        final = json.loads(output.getvalue())
        self.assertFalse(final["complete"])
        self.assertEqual([final["events"][s.mac][-1][1] for s in (a, b)], [failure, receiver])

    def test_warmup_failure_keeps_peer_diagnostic_before_start(self):
        failure = "run=8 stage=warmup seq=0 elapsed_us=1000151"
        receiver = "run=8 stage=receive seq=0 elapsed_us=1000001"
        a = board(2, [f"lan_tcp: {failure}\n".encode()])
        b = board(3, [b"hil: LISTEN run=8\n", f"lan_tcp: {receiver}\n".encode()])
        output = io.StringIO()
        with patch.object(hil_lan.secrets, "randbelow", return_value=7), self.assertRaisesRegex(RuntimeError, failure):
            hil_lan.run_peer_trials([a, b], BSSID, 6, output)
        final = json.loads(output.getvalue())
        self.assertFalse(final["complete"])
        self.assertEqual([final["events"][s.mac][-1][1] for s in (a, b)], [failure, receiver])

    def test_disconnect_or_unexpected_echo_does_not_prove_rejection(self):
        refused = b"hil: REJECT run=1 received=4294967295 seq=0\n"
        for reason, client in [(b"hil: LAN failed\n", FAILED), (refused.replace(b"seq=0", b"seq=1"), FAILED),
                               (refused, [b"hil: START run=4294967295\n"]), (refused, [b"wifi: Disconnected (reason=201)\n"])]:
            server = [b"hil: LISTEN run=1\n", reason, *FAILED]
            output = io.StringIO()
            with self.subTest(reason=reason, client=client), self.assertRaises((RuntimeError, ValueError)):
                hil_lan._finish([board(2, client), board(3, server)], output, 0xffffffff)
            self.assertEqual(output.getvalue(), "")

    def test_normal_finish_stops_each_station_before_the_next(self):
        a, b = [board(i, [b"hil: LAN stopped\n"]) for i in (2, 3)]
        trace = Mock()
        trace.attach_mock(a.port, "a")
        trace.attach_mock(b.port, "b")
        hil_lan._finish([a, b], io.StringIO())
        self.assertEqual([name for name, _, _ in trace.mock_calls],
                         ["a.write", "a.read_until", "b.write", "b.read_until"])
        for sta in (a, b):
            self.assertEqual(sta.port.write.call_args.args[0][:1], b"X")

    def test_rejection_keeps_client_online_until_server_confirms_close(self):
        rejected = [b"hil: LISTEN run=9\n", b"hil: REJECT run=9 received=8 seq=0\n"]
        client = board(2, [WARMUP, STOP_ACK, FAILED[-1]])
        server = board(3, [*rejected, PEER_EOF, FAILED[-1]])
        trace = Mock()
        trace.attach_mock(client.port, "client")
        trace.attach_mock(server.port, "server")
        hil_lan._finish([client, server], io.StringIO(), 8)
        self.assertEqual([name for name, _, _ in trace.mock_calls], [
            "server.write", "server.read_until", "client.write", "server.read_until",
            "client.read_until", "server.read_until", "server.read_until",
            "client.write", "client.read_until", "client.read_until"])
        self.assertEqual(client.port.write.call_args.args[0][:1], b"X")

        timeout = b"lan_tcp: run=9 stage=reject seq=0 elapsed_us=1009000\n"
        client = board(2, [WARMUP, *FAILED])
        server = board(3, [*rejected, timeout, *FAILED])
        output = io.StringIO()
        with self.assertRaisesRegex(RuntimeError, "stage=reject"):
            hil_lan._finish([client, server], output, 8)
        client.port.write.assert_called_once()
        self.assertEqual(client.port.write.call_args.args[0][:1], b"C")
        client.port.read_until.assert_called_once()
        self.assertEqual(output.getvalue(), "")

    def test_rejection_requires_positive_server_eof_before_stopping_client(self):
        for evidence in ([], [PEER_EOF.replace(b"run=9", b"run=8")], [PEER_EOF.replace(b"seq=0", b"seq=1")]):
            output = io.StringIO()
            server = board(3, [b"hil: LISTEN run=9\n", b"hil: REJECT run=9 received=8 seq=0\n",
                               *evidence, FAILED[-1]])
            client = board(2, [WARMUP, STOP_ACK, *FAILED])
            with self.subTest(evidence=evidence), self.assertRaises((RuntimeError, ValueError)):
                hil_lan._finish([client, server], output, 8)
            client.port.write.assert_called_once()
            self.assertEqual(output.getvalue(), "")

    def test_rejection_requires_the_matching_client_warmup_eof_before_timeout(self):
        rejected = [b"hil: LISTEN run=9\n", b"hil: REJECT run=9 received=8 seq=0\n"]
        for elapsed in [b"1", b"999999"]:
            output = io.StringIO()
            client = board(2, [WARMUP.replace(b"3981", elapsed), STOP_ACK, *FAILED])
            hil_lan._finish([client, board(3, rejected + [PEER_EOF] + FAILED)], output, 8)
            self.assertTrue(json.loads(output.getvalue())["complete"])
        for client, server in [([], []), ([WARMUP.replace(b"run=8", b"run=9")], []),
                               ([WARMUP.replace(b"warmupeof", b"warmup")], []),
                               ([WARMUP.replace(b"3981", b"0")], []), ([WARMUP.replace(b"3981", b"1000000")], []),
                               ([WARMUP.replace(b"warmupeof", b"connect")], []), ([WARMUP.replace(b"seq=0", b"seq=1")], []),
                               ([WARMUP.replace(b"3981", b"3981x")], []), ([FAILED[0], WARMUP], []),
                               ([WARMUP.replace(b"lan_tcp:", b"hil: lan_tcp:")], []),
                               ([WARMUP, WARMUP], []), ([WARMUP], [WARMUP]), ([WARMUP], []),
                               ([WARMUP, STOP_ACK.replace(b"run=8", b"run=9")], [])]:
            output = io.StringIO()
            boards = [board(2, client + FAILED), board(3, rejected + server + [PEER_EOF] + FAILED)]
            with self.subTest(client=client, server=server), self.assertRaises((RuntimeError, ValueError)):
                hil_lan._finish(boards, output, 8)
            self.assertEqual(output.getvalue(), "")


if __name__ == "__main__":
    unittest.main()
