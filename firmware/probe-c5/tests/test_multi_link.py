import contextlib
import io
import json
import pathlib
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "tools"))
from verify_two_c5_link import LinkVerificationError, main, verify_link, verify_links
from wifi_pair.network import header


BSSID = "d0:cf:13:e7:8a:99"
MODE = f"wifi:mode : softAP ({BSSID})\n"
JOIN = "wifi:station: cc:68:c7:2d:aa:b4 join, AID=1, ax, 20\n"
JOIN2 = JOIN.replace("b4", "b5").replace("AID=1", "AID=2")
LEASE = "esp_netif_lwip: DHCP server assigned IP to a client, IP is: 192.168.4.2\n"
LEASE2 = LEASE.replace(".4.2", ".4.3")
AP = MODE + JOIN + JOIN2 + LEASE2 + LEASE
STA = (f"wifi:connected with test, aid = 1, channel 6, BW20(NONE, 00), bssid = {BSSID}\n"
       "wifi: c5-cc68c72daab4 connected, IP=192.168.4.2, PHY=HE20\n")
STA2 = STA.replace("b4", "b5").replace("aid = 1", "aid = 2").replace(".4.2", ".4.3")
CSA = ("hil: CSA start channel=11\n"
       "hil: CSA channel=11 ap_us=300000 both_us=303000 sent=1,1\n"
       "hil: CSA channel=6 ap_us=290000 both_us=291000 sent=1,1\n"
       "hil: CSA complete\n")
HOME = "hil: CSA channel=6\n"
HOPS = HOME + "hil: CSA channel=11\n" + HOME
ICMP_START = "hil: ICMP start channel=6 interval_ms=100 timeout_ms=50\n"
ICMP_ROWS = [f"hil: ICMP links={links} ip=192.168.4.{host} sent=100 received=99 p50_ms=3 p95_ms=8 max_ms=14\n"
             for links in (1, 2) for host in (3, 2)]
ICMP_END = "hil: ICMP complete\n"
ICMP = ICMP_START + "".join(ICMP_ROWS) + ICMP_END
TCP_START = "hil: TCP start frame_bytes=1024 duration_ms=5000\n"
TCP_ROWS = [f"hil: TCP links={links} ip=192.168.4.{host} frames={frames} p50_us=3000 p95_us=8200 max_us=14000\n"
            for links, host, frames in [(1, 3, 500), (1, 2, 1000), (2, 2, 800), (2, 3, 300)]]
TCP_END = "hil: TCP complete\n"
TCP = TCP_START + "".join(TCP_ROWS) + TCP_END


def echoes(single, concurrent):
    return (f"hil: echo session=1 frames={single} max_us=410 seq=23\n"
            f"hil: echo session=2 frames={concurrent} max_us=400 seq=24\n")


class MultiLinkTests(unittest.TestCase):
    def test_hil_network_has_no_probe_credentials(self):
        network = {"ssid": "TetherBench-C5-ABC123", "password": "test-only"}
        for role in ("ap", "sta"):
            text = header(network, role)
            self.assertIn(f"#define TB_WIFI_AP {int(role == 'ap')}", text)
            self.assertEqual(text.count("static const"), 2)
            self.assertNotIn("TB_AUTH_TOKEN", text)
        for wrong in ({**network, "ssid": "other"}, {**network, "token": "other"}):
            with self.assertRaises(ValueError):
                header(wrong, "sta")
        with self.assertRaises(ValueError):
            header(network, "auto")

    def test_csa_requires_both_stations_to_follow_the_ap_and_return(self):
        self.assertNotIn("csa", verify_links(AP + ICMP, STA + HOME, STA2))
        for target in (1, 11):
            hops = HOPS.replace("=11", f"={target}")
            trace = CSA.replace("=11", f"={target}").replace("=1,1", "=1,100", 1)
            ap = AP.replace(MODE, MODE + ICMP_START) + trace + ICMP.removeprefix(ICMP_START) + TCP
            report = verify_links(ap, STA + hops, STA2 + hops)
            self.assertEqual(report["csa"], [
                {"channel": target, "apUs": 300000, "bothUs": 303000, "sent": [1, 100]},
                {"channel": 6, "apUs": 290000, "bothUs": 291000, "sent": [1, 1]},
            ])

    def test_csa_rejects_incomplete_out_of_order_or_invalid_ap_measurements(self):
        for bad in (CSA.replace("complete", "incomplete"), CSA.replace("hil: CSA complete\n", ""),
                    CSA.replace("=11", "=7"), CSA.replace("channel=6", "channel=11"), CSA + CSA,
                    CSA.replace("=300000", "=0"), CSA.replace("=303000", "=299999"),
                    CSA.replace("=291000", "=15000000"), CSA.replace("=1,1", "=0,1"), CSA.replace("=1,1", "=1,101")):
            with self.subTest(trace=bad), self.assertRaises(LinkVerificationError):
                verify_links(AP + bad + ICMP, STA + HOPS, STA2 + HOPS)
        for ap in (AP + CSA, AP.replace(LEASE, CSA + LEASE) + ICMP, AP + ICMP + CSA, AP + ICMP):
            with self.subTest(ap=ap), self.assertRaises(LinkVerificationError):
                verify_links(ap, STA + HOPS, STA2 + HOPS)

    def test_csa_rejects_missing_stale_or_conflicting_station_evidence(self):
        ap = AP + CSA + ICMP
        for sta in (STA, STA + HOME, HOPS + STA, STA + HOPS + HOME, STA + HOPS.replace("=11", "=1")):
            with self.subTest(sta=sta), self.assertRaises(LinkVerificationError):
                verify_links(ap, sta, STA2 + HOPS)
        with self.assertRaises(LinkVerificationError):
            verify_links(ap, STA + HOPS, STA2)
        with self.assertRaises(LinkVerificationError):
            verify_link(MODE + JOIN + LEASE + CSA, STA + HOPS)

    def test_icmp_requires_both_baselines_and_both_concurrent_measurements(self):
        start, rows, end, trace = ICMP_START, ICMP_ROWS, ICMP_END, ICMP
        report = verify_links(AP + trace, STA, STA2)
        self.assertEqual(report["icmp"]["measurements"][0]["lost"], 1)
        self.assertEqual(report["icmp"]["measurements"][3]["p95Ms"], 8)
        for bad in (start, trace.replace(end, "hil: ICMP incomplete\n"), trace.replace(rows[0], ""),
                    trace.replace(rows[1], rows[0]), trace.replace("4.2 ", "4.7 "), trace.replace("6 ", "11 "),
                    trace.replace("=99 ", "=101 "), trace.replace("=99 ", "=19 "), trace.replace("=8 ", "=16 "),
                    trace.replace("max_ms=14", "max_ms=120001"),
                    trace.replace(start, ""), trace.replace(end, "") + rows[0] + end):
            with self.subTest(trace=bad), self.assertRaises(LinkVerificationError):
                verify_links(AP + bad, STA, STA2)

    def test_tcp_counts_one_payload_per_round_trip_and_pairs_baselines_by_ip(self):
        early_start = AP.replace(MODE, MODE + ICMP_START) + ICMP.removeprefix(ICMP_START)
        tcp = verify_links(early_start + TCP, STA, STA2)["tcp"]
        self.assertIsNone(tcp["overlapUs"])
        self.assertEqual((tcp["frameBytes"], tcp["durationMs"]), (1024, 5000))
        self.assertAlmostEqual(tcp["baselineSumMbps"], 2.4576)
        self.assertAlmostEqual(tcp["totalMbps"], 1.80224)
        self.assertAlmostEqual(tcp["retained"], 1100 / 1500)
        rows = tcp["measurements"]
        self.assertAlmostEqual(rows[0]["mbps"], 0.8192)
        self.assertEqual([row["retained"] for row in rows[2:]], [0.8, 0.6])
        self.assertEqual(rows[2]["p95Us"], 8200)

    def test_tcp_checks_the_rtt_budget_per_stream(self):
        # Each concurrent stream needs at least 2.83 s, but their windows overlap.
        trace = TCP.replace("frames=800 ", "frames=1600 ").replace("frames=300 ", "frames=1600 ")
        verify_links(AP + ICMP + trace, STA, STA2)
        for bad in (TCP.replace("frames=500 ", "frames=4000 ").replace("=8200 ", "=4500 ").replace("=14000", "=8000"),
                    TCP.replace("frames=800 ", "frames=2800 ").replace("=14000", "=72000")):
            with self.subTest(trace=bad), self.assertRaisesRegex(LinkVerificationError, "measurement window"):
                verify_links(AP + ICMP + bad, STA, STA2)

    def test_tcp_enforces_the_one_second_frame_deadline_even_when_the_window_fits(self):
        verify_links(AP + ICMP + TCP.replace("max_us=14000", "max_us=999999"), STA, STA2)
        for row, maximum in ((TCP_ROWS[0], 1_000_000), (TCP_ROWS[2], 1_050_000)):
            trace = TCP.replace(row, row.replace("max_us=14000", f"max_us={maximum}"))
            with self.subTest(maximum=maximum), self.assertRaisesRegex(LinkVerificationError, "one-second timeout"):
                verify_links(AP + ICMP + trace, STA, STA2)

    def test_tcp_overlap_uses_both_stations_first_and_last_replies(self):
        first, second = STA + echoes(1000, 801), STA2 + echoes(501, 300)
        start = TCP_START.rstrip() + " timing=1\n"
        timing = " first_us=4000 tail_us=9000 gap_us=20500"

        def capture(left, right):
            ap = AP + ICMP + start
            for row, host, times in zip(TCP_ROWS, (3, 2, 2, 3), (timing, timing, left, right)):
                ap += row + f"hil: slow ip=192.168.4.{host} seq=29 send_us=205{times}\n"
            return ap + TCP_END

        ap = capture(timing, timing)
        tcp = verify_links(ap, first, second)["tcp"]
        self.assertEqual(tcp["overlapUs"], 4_987_000)
        self.assertEqual([(r["firstUs"], r["tailUs"], r["gapUs"]) for r in tcp["measurements"]],
                         [(4000, 9000, 20500)] * 4)

        # One STA starts late, the other finishes early. Each alone spans more than 4.5 s.
        edge = capture(" first_us=200000 tail_us=9000 gap_us=210000",
                       " first_us=4000 tail_us=300000 gap_us=310000")
        self.assertEqual(verify_links(edge, first, second)["tcp"]["overlapUs"], 4_500_000)
        # The first wait or a separate pause can exhaust an otherwise plausible RTT budget.
        busy = ap.replace(TCP_ROWS[1], TCP_ROWS[1].replace("3000", "9000").replace("8200", "9000"))
        second_line = "slow ip=192.168.4.2 seq=29 send_us=205"
        for maximum, times in ((14000, " first_us=4000 tail_us=9000 gap_us=600000"),
                               (490000, " first_us=490000 tail_us=9000 gap_us=490000")):
            delayed = busy.replace(second_line + timing, second_line + times, 1)
            delayed = delayed.replace("p95_us=9000 max_us=14000", f"p95_us=9000 max_us={maximum}")
            with self.subTest(times=times), self.assertRaisesRegex(LinkVerificationError, "measurement window"):
                verify_links(delayed, first, second)
        for bad in (edge.replace("first_us=200000", "first_us=200001"), ap.replace(start, TCP_START),
                    ap.replace(timing, "", 1), ap.replace(timing, ""), AP + ICMP + TCP.replace(TCP_START, start),
                    ap.replace(" gap_us=20500", "", 1), ap.replace("gap_us=20500", "gap_us=13999", 1),
                    ap.replace("gap_us=20500", "gap_us=15000"), ap.replace("gap_us=20500", "gap_us=5000000", 1),
                    ap.replace("first_us=4000", "first_us=0", 1), ap.replace("tail_us=9000", "tail_us=0", 1),
                    ap.replace(timing, " first_us=4991000 tail_us=9000 gap_us=4991000", 1),
                    ap.replace(timing, " first_us=4000 tail_us=4956000 gap_us=4956000", 1),
                    ap.replace("tail_us=9000", "tail_us=20501", 1), ap.replace("frames=800 ", "frames=799 ")):
            with self.subTest(trace=bad), self.assertRaises(LinkVerificationError):
                verify_links(bad, first, second)

    def test_slow_frames_match_their_own_station_and_window(self):
        ap = AP + ICMP + TCP_START
        for row, host in zip(TCP_ROWS, (3, 2, 2, 3)):
            ap += row + f"hil: slow ip=192.168.4.{host} seq=29 send_us=205\n"
        ap += TCP_END
        first, second = STA + echoes(1000, 801), STA2 + echoes(501, 300)
        rows = verify_links(ap, first, second)["tcp"]["measurements"]
        self.assertEqual([row["echoFrames"] for row in rows], [501, 1000, 801, 300])
        self.assertEqual((rows[2]["slowSeq"], rows[2]["sendUs"], rows[2]["echoMaxUs"], rows[2]["echoSeq"]),
                         (29, 205, 400, 24))
        for bad in (first.replace("=801", "=802"), first.replace("=801", "=799"), first.replace("seq=24", "seq=802"),
                    first.replace("session=1", "session=2"), first.replace("max_us=410", "max_us=9000000"),
                    echoes(1000, 801) + "ESP-ROM:esp32c5\n" + STA, STA):
            with self.subTest(bad=bad), self.assertRaises(LinkVerificationError):
                verify_links(ap, bad, second)
        for bad in (ap.replace("slow ip=192.168.4.3", "slow ip=192.168.4.2", 1), ap.replace("=205", "=14001"),
                    ap.replace("seq=29", "seq=501", 1), ap.replace("slow", "absent", 1)):
            with self.subTest(bad=bad), self.assertRaises(LinkVerificationError):
                verify_links(bad, first, second)

    def test_tcp_rejects_missing_mixed_reordered_or_invalid_samples(self):
        with self.assertRaisesRegex(LinkVerificationError, "before both DHCP"):
            verify_links(AP.replace(LEASE, ICMP + TCP + LEASE), STA, STA2)
        with self.assertRaises(LinkVerificationError) as caught:
            verify_links(AP + "hil: TCP incomplete\n", STA, STA2)
        self.assertEqual(caught.exception.report["result"], "failed")
        for bad in (TCP, TCP + ICMP, ICMP.replace(ICMP_END, TCP + ICMP_END), ICMP + TCP_START,
                    ICMP + TCP.replace(TCP_END, "hil: TCP incomplete\n"), ICMP + TCP.replace(TCP_END, ""),
                    ICMP + TCP.replace(TCP_ROWS[1], TCP_ROWS[0]), ICMP + TCP.replace(TCP_ROWS[0], ""),
                    ICMP + TCP.replace("links=1", "links=2"), ICMP + TCP.replace("4.2 ", "4.7 "),
                    ICMP + TCP.replace("=500 ", "=19 "), ICMP + TCP.replace("=500 ", "=4097 "),
                    ICMP + TCP.replace("=3000 ", "=8300 "), ICMP + TCP.replace("=3000 ", "=0 "),
                    ICMP + TCP.replace("=14000", "=5000001"),
                    ICMP + TCP.replace("=14000", "=8000"), ICMP + TCP.replace("=5000", "=5001"),
                    ICMP + TCP.replace("=1024", "=512"), ICMP + TCP + TCP_END):
            with self.subTest(trace=bad), self.assertRaises(LinkVerificationError):
                verify_links(AP + bad, STA, STA2)

    def test_interleaved_associations_and_reverse_dhcp_order(self):
        result = verify_links(AP, STA, STA2)
        self.assertEqual([s["staIp"] for s in result["stations"]], ["192.168.4.2", "192.168.4.3"])
        self.assertEqual(result["bssid"], BSSID)
        self.assertEqual(result["channel"], 6)

    def test_retry_before_dhcp_uses_latest_event_for_each_mac(self):
        leave = "wifi:station: cc:68:c7:2d:aa:b4 leave, AID = 3, reason = 49\n"
        before = MODE + JOIN.replace("AID=1", "AID=3") + JOIN2 + leave + LEASE2
        result = verify_links(before + JOIN + LEASE, STA, STA2)
        self.assertEqual([s["aid"] for s in result["stations"]], [1, 2])
        with self.assertRaises(LinkVerificationError) as caught:
            verify_links(before + LEASE, STA, STA2)
        self.assertEqual(caught.exception.report["result"], "inconclusive")

    def test_unexpected_client_disqualifies_the_pair(self):
        third = JOIN.replace("b4", "b6").replace("AID=1", "AID=3")
        with self.assertRaisesRegex(LinkVerificationError, "unexpected STA"):
            verify_links(AP + third, STA, STA2)

    def test_missing_or_stale_evidence_is_inconclusive(self):
        for ap, sta in ((AP.removeprefix(MODE), STA), (AP, STA.replace("bssid", "unknown")),
                        (AP.replace(LEASE, ""), STA), (MODE + LEASE + JOIN + JOIN2 + LEASE2, STA),
                        (AP.replace(JOIN, ""), STA), (AP, "")):
            with self.subTest(ap=ap, sta=sta), self.assertRaises(LinkVerificationError) as caught:
                verify_links(ap, sta, STA2)
            self.assertEqual(caught.exception.report["result"], "inconclusive")

    def test_duplicate_or_conflicting_evidence(self):
        for ap, sta in ((AP, STA2), (AP, STA.replace(".4.2", ".4.3")),
                        (AP, STA.replace("channel 6", "channel 1")), (AP, STA.replace("8a:99", "8a:88")),
                        (AP, STA.replace("aid = 1", "aid = 2")), (AP, STA.replace("HE20", "HE40")),
                        (AP.replace("ax, 20", "ax, 40"), STA),
                        (AP.replace("AID=1", "AID=2"), STA.replace("aid = 1", "aid = 2"))):
            with self.subTest(ap=ap, sta=sta), self.assertRaises(LinkVerificationError):
                verify_links(ap, sta, STA2)

    def test_reset_reassociation_or_loss_disqualifies_the_pair(self):
        for ap, sta in ((AP + "ESP-ROM:esp32c5\n", STA), (AP, STA + "rst:0x1\n"), (AP + MODE, STA),
                        (AP + "abort() was called at PC 0x12345\n", STA),
                        (AP, STA + "ESP_ERROR_CHECK failed: esp_err_t 0xFFFF\n"),
                        (AP + JOIN, STA), (AP + "wifi:station: cc:68:c7:2d:aa:b4 leave\n", STA),
                        (AP, STA + "wifi: Disconnected (reason=201)\n"), (AP, STA + STA),
                        (AP, STA + "wifi:state: run -> init (0x00)\n"),
                        (AP, STA.replace("\nwifi:", "\nRebooting...\nwifi:"))):
            with self.subTest(ap=ap, sta=sta), self.assertRaises(LinkVerificationError):
                verify_links(ap, sta, STA2)

    def test_cli_keeps_single_result_and_reports_both_sta_logs_for_two(self):
        with tempfile.TemporaryDirectory() as directory:
            ap, first, second = (pathlib.Path(directory) / name for name in ("ap", "sta1", "sta2"))
            ap.write_bytes((MODE + JOIN + LEASE + JOIN2 + LEASE2).encode())
            first.write_bytes(STA.encode())
            second.write_bytes(STA2.encode())
            args = ["verify_two_c5_link.py", "--ap-log", str(ap), "--sta-log", str(first)]
            for extra, expected in (([], str(first)), (["--sta-log", str(second)], [str(first), str(second)])):
                with patch.object(sys, "argv", args + extra), contextlib.redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(main(), 0)
                report = json.loads(out.getvalue())
                self.assertEqual(report["logs"]["sta"], expected)
                self.assertEqual("stations" in report, bool(extra))
            strict = args + ["--sta-log", str(second), "--require-tcp"]
            for trace, code, expected in ((ICMP, 1, "inconclusive"), (ICMP + TCP, 0, "passed")):
                ap.write_bytes((AP + trace).encode())
                with patch.object(sys, "argv", strict), contextlib.redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(main(), code)
                self.assertEqual(json.loads(out.getvalue())["result"], expected)


if __name__ == "__main__":
    unittest.main()
