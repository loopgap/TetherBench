import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "tools"))
from verify_two_c5_link import LinkVerificationError, verify_link


AP = "wifi:station: d0:cf:13:e7:8a:98 join, AID=1, ax, 20\nesp_netif_lwip: DHCP server assigned IP to a client, IP is: 192.168.4.3\n"
STA = "wifi:connected with TetherBench-C5-912D58, aid = 1, channel 6, BW20(BELOW, C1)\nwifi: c5-d0cf13e78a98 connected, IP=192.168.4.3, PHY=HE20\n"
LEAVE = "wifi:station: d0:cf:13:e7:8a:98 leave, AID = 1, reason = 49\n"
DISCONNECT = "wifi: Disconnected (reason=201)\n"


class TwoC5LinkTests(unittest.TestCase):
    def test_matches_mac_ip_and_he20(self):
        self.assertEqual(verify_link(AP, STA)["staIp"], "192.168.4.3")

    def test_rejects_mismatched_board(self):
        with self.assertRaises(LinkVerificationError):
            verify_link(AP, STA.replace("d0cf13e78a98", "d0cf13e78a99"))

    def test_checks_ap_identity_when_both_logs_report_it(self):
        ap = "wifi:mode : softAP (d0:cf:13:e7:8a:99)\n" + AP
        sta = STA.replace("BW20(BELOW, C1)", "BW20(BELOW, C1), bssid = D0:CF:13:E7:8A:99")
        self.assertTrue(verify_link(ap, sta)["he20"])
        with self.assertRaisesRegex(LinkVerificationError, "BSSID"):
            verify_link(ap, sta.replace("8A:99", "8A:98"))

    def test_matching_invalid_ipv4_or_channel_cannot_pass(self):
        with self.assertRaises(LinkVerificationError):
            verify_link(AP.replace("192.", "999."), STA.replace("192.", "999."))
        with self.assertRaises(LinkVerificationError):
            verify_link(AP, STA.replace("channel 6", "channel 0"))

    def test_rejects_disconnect_after_ready(self):
        with self.assertRaises(LinkVerificationError):
            verify_link(AP, STA + DISCONNECT)
        with self.assertRaisesRegex(LinkVerificationError, "leaving after DHCP"):
            verify_link(AP + LEAVE, STA)
        self.assertTrue(verify_link(AP + LEAVE.replace(":98", ":99"), STA)["noDisconnectAfterReady"])

    def test_retries_before_ready_use_the_latest_association(self):
        join, _ = AP.splitlines(keepends=True)
        assoc, _ = STA.splitlines(keepends=True)
        result = verify_link(join + LEAVE + AP, assoc.replace("channel 6", "channel 1") + DISCONNECT + STA)
        self.assertEqual(result["channel"], 6)

    def test_missing_or_stale_associations_cannot_pass(self):
        join, lease = AP.splitlines(keepends=True)
        assoc, ready = STA.splitlines(keepends=True)
        for ap, sta in [
            (lease + join, STA), (join + LEAVE + lease, STA),
            (AP, ready + assoc), (AP, assoc + DISCONNECT + ready),
            (AP.replace("ax, 20", "ax, 200"), STA), (AP, STA.replace("HE20", "HE200")),
        ]:
            with self.subTest(ap=ap, sta=sta), self.assertRaises(LinkVerificationError):
                verify_link(ap, sta)


if __name__ == "__main__":
    unittest.main()
