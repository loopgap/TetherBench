import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "tools"))
from detect_c5_ports import find_c5_ports, select_c5_port


class DetectC5PortTests(unittest.TestCase):
    def test_filters_p4_and_unresponsive_ports(self):
        responses = {
            "COM8": (True, "Chip is ESP32-C5 (revision 1.2)"),
            "COM9": (False, "Chip is ESP32-P4"),
            "COM10": (False, "timed out"),
        }
        ports, diagnostics = find_c5_ports(responses, probe=responses.__getitem__)
        self.assertEqual(ports, ["COM8"])
        self.assertEqual(set(diagnostics), set(responses))

    def test_auto_refuses_multiple_c5_devices(self):
        responses = {
            "COM7": (True, "ESP32-C5"),
            "COM8": (True, "ESP32-C5"),
        }
        with self.assertRaisesRegex(RuntimeError, "chip-id cannot distinguish"):
            select_c5_port("auto", ports=responses, probe=responses.__getitem__)

    def test_explicit_port_is_still_verified(self):
        responses = {"COM8": (True, "ESP32-C5")}
        self.assertEqual(select_c5_port("COM8", ports=responses, probe=responses.__getitem__), "COM8")
        with self.assertRaisesRegex(RuntimeError, "not currently enumerated"):
            select_c5_port("COM9", ports=responses, probe=responses.__getitem__)

    def test_explicit_port_does_not_probe_other_devices(self):
        probed = []

        def probe(port):
            probed.append(port)
            return port == "COM8", "ESP32-C5" if port == "COM8" else "ESP32-P4"

        self.assertEqual(select_c5_port("COM8", ports=("COM8", "COM9", "COM10"), probe=probe), "COM8")
        self.assertEqual(probed, ["COM8"])


if __name__ == "__main__":
    unittest.main()
