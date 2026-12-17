import pathlib
import sys
import tempfile
import unittest
import contextlib
import io
import json

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "tools"))
import provision


class ProvisionTests(unittest.TestCase):
    @staticmethod
    def provision_peer(local, host="auto", port=None, fingerprint=None):
        station = local / "station"
        with contextlib.redirect_stdout(io.StringIO()):
            provision.provision(station, use_ap=True)
        device = json.loads((station / "device.json").read_text(encoding="utf-8"))
        (local / "peer.crt").write_bytes((station / "server.crt").read_bytes())
        peer = {
            "TB_PEER_HOST": host,
            "TB_PEER_TOKEN": device["token"],
            "TB_PEER_CERT_SHA256": fingerprint or device["certificate_sha256"],
        }
        if port is not None:
            peer["TB_PEER_PORT"] = port
        (local / "peer.json").write_text(json.dumps(peer), encoding="utf-8")
        return device, (local / "peer.crt").read_bytes()

    def test_ap_credentials_are_generated_once_and_can_be_supplied(self):
        with tempfile.TemporaryDirectory() as folder:
            local = pathlib.Path(folder)
            generated = provision.ap_network({}, local)
            self.assertTrue(generated["ssid"].startswith("TetherBench-C5-"))
            self.assertTrue(8 <= len(generated["password"].encode()) <= 63)
            self.assertEqual(provision.ap_network({}, local), generated)

            supplied = provision.ap_network(
                {"ap_ssid": "probe-ap", "ap_password": "test-password"}, local
            )
            self.assertEqual(supplied, {"ssid": "probe-ap", "password": "test-password"})
            with self.assertRaises(SystemExit):
                provision.ap_network({"ap_ssid": "missing-password"}, local)

    def test_ap_provisioning_needs_no_upstream_and_persists_private_credentials(self):
        with tempfile.TemporaryDirectory() as folder:
            local = pathlib.Path(folder)
            with contextlib.redirect_stdout(io.StringIO()):
                provision.provision(local, use_ap=True)
            config = (local / "device_config.h").read_text(encoding="utf-8")
            credentials = json.loads((local / "ap-network.json").read_text(encoding="utf-8"))
            self.assertIn("#define TB_WIFI_AP 1", config)
            self.assertIn(",".join(str(value) for value in credentials["ssid"].encode()), config)
            self.assertIn(",".join(str(value) for value in credentials["password"].encode()), config)
            with contextlib.redirect_stdout(io.StringIO()):
                provision.provision(local, use_ap=True)
            self.assertEqual(json.loads((local / "ap-network.json").read_text(encoding="utf-8")), credentials)

    def test_wifi_credentials_enforce_byte_limits(self):
        self.assertEqual(provision.validate_wifi("c5", "12345678")["ssid"], "c5")
        for ssid, password in (("", "12345678"), ("x" * 33, "12345678"), ("c5", "short"), ("c5", "x" * 64)):
            with self.assertRaises(SystemExit):
                provision.validate_wifi(ssid, password)

    def test_wifi_credentials_reject_embedded_nul(self):
        for ssid, password in (("c5\x00test", "12345678"), ("c5", "1234\x005678")):
            with self.assertRaisesRegex(SystemExit, "NUL"):
                provision.validate_wifi(ssid, password)

    def test_wt_tiny_profile_keeps_only_documented_gpio_mask(self):
        with tempfile.TemporaryDirectory() as folder:
            local = pathlib.Path(folder)
            with contextlib.redirect_stdout(io.StringIO()):
                provision.provision(local, use_ap=True)
            config = (local / "device_config.h").read_text(encoding="utf-8")
            mask = sum(1 << pin for pin in (0, 1, 8, 9, 10, 24))
            self.assertIn(f"#define TB_ALLOWED_GPIO_MASK {mask}u", config)

    def test_device_token_rejects_invalid_existing_configuration_without_rewriting_outputs(self):
        for invalid_device in (
            {"token": "short"},
            {"token": "G" * 64},
            {"token": 123},
            [],
        ):
            with self.subTest(invalid_device=invalid_device), tempfile.TemporaryDirectory() as folder:
                local = pathlib.Path(folder)
                with contextlib.redirect_stdout(io.StringIO()):
                    provision.provision(local, use_ap=True)
                device_file = local / "device.json"
                ap_network_file = local / "ap-network.json"
                ap_network_file.write_bytes(
                    b'{\r\n    "password": "noncanonical-password",\r\n'
                    b'    "ssid": "manual-ap"\r\n}\r\n'
                )
                device_file.write_text(json.dumps(invalid_device), encoding="utf-8")
                existing_outputs = {
                    name: (local / name).read_bytes()
                    for name in (
                        "ap-network.json",
                        "device.json",
                        "device_config.h",
                        "server.key",
                        "server.crt",
                        "update.key",
                    )
                }

                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    with self.assertRaises(SystemExit) as error:
                        provision.provision(local, use_ap=True)

                self.assertRegex(str(error.exception), r"Device (configuration|token)")
                self.assertEqual(
                    {name: (local / name).read_bytes() for name in existing_outputs},
                    existing_outputs,
                )
                self.assertNotIn("G" * 64, output.getvalue())

    def test_existing_uppercase_device_token_is_preserved(self):
        with tempfile.TemporaryDirectory() as folder:
            local = pathlib.Path(folder)
            with contextlib.redirect_stdout(io.StringIO()):
                provision.provision(local, use_ap=True)
            device_file = local / "device.json"
            device = json.loads(device_file.read_text(encoding="utf-8"))
            device["token"] = "AB" * 32
            device_file.write_text(json.dumps(device), encoding="utf-8")

            with contextlib.redirect_stdout(io.StringIO()):
                provision.provision(local, use_ap=True)

            self.assertEqual(json.loads(device_file.read_text(encoding="utf-8"))["token"], "AB" * 32)
            config = (local / "device_config.h").read_text(encoding="utf-8")
            self.assertIn(",".join(str(value) for value in ("AB" * 32).encode()), config)

    def test_peer_credentials_generate_trusted_compile_time_config_without_logging_secrets(self):
        with tempfile.TemporaryDirectory() as folder:
            local = pathlib.Path(folder)
            station, pem = self.provision_peer(local)
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                provision.provision(local, use_ap=True)
            config = (local / "device_config.h").read_text(encoding="utf-8")
            token = station["token"]
            fingerprint = station["certificate_sha256"]
            self.assertIn("#define TB_PEER_ENABLED 1", config)
            self.assertIn('#define TB_PEER_HOST "auto"', config)
            self.assertIn("#define TB_PEER_PORT 443u", config)
            self.assertIn("static const uint8_t TB_PEER_TOKEN[]", config)
            self.assertIn(",".join(str(value) for value in token[:2].encode()), config)
            self.assertIn(",".join(str(value) for value in bytes.fromhex(fingerprint[:4])), config)
            self.assertIn("static const uint8_t TB_PEER_CERT_PEM[]", config)
            self.assertIn(",".join(str(value) for value in pem) + ",0};", config)
            self.assertNotIn(token, output.getvalue())
            self.assertNotIn(fingerprint, output.getvalue())
            self.assertNotIn(pem.decode(), output.getvalue())

    def test_peer_configuration_is_disabled_when_not_provided(self):
        with tempfile.TemporaryDirectory() as folder:
            local = pathlib.Path(folder)
            with contextlib.redirect_stdout(io.StringIO()):
                provision.provision(local, use_ap=True)
            config = (local / "device_config.h").read_text(encoding="utf-8")
            self.assertIn("#define TB_PEER_ENABLED 0", config)
            self.assertIn("static const uint8_t TB_PEER_TOKEN[32] = {0};", config)
            self.assertIn("static const uint8_t TB_PEER_CERT_PEM[1] = {0};", config)

    def test_peer_configuration_rejects_invalid_or_partial_credentials(self):
        valid = {
            "TB_PEER_HOST": "auto",
            "TB_PEER_TOKEN": "01" * 32,
            "TB_PEER_CERT_SHA256": "02" * 32,
        }
        self.assertEqual(provision.validate_peer(valid)["port"], 443)
        for change in (
            {"TB_PEER_TOKEN": "short"},
            {"TB_PEER_CERT_SHA256": "not-a-fingerprint"},
            {"TB_PEER_HOST": "bad host"},
            {"TB_PEER_PORT": 0},
            {"TB_PEER_PORT": True},
            {"TB_PEER_PORT": "443"},
        ):
            with self.subTest(change=change), self.assertRaises(SystemExit):
                provision.validate_peer(valid | change)
        with self.assertRaises(SystemExit):
            provision.validate_peer({"TB_PEER_HOST": "127.0.0.1", "TB_PEER_PORT": 8443})

    def test_peer_provisioning_fails_closed_without_matching_pem_certificate(self):
        with tempfile.TemporaryDirectory() as folder:
            local = pathlib.Path(folder)
            station, _ = self.provision_peer(local)
            (local / "peer.crt").unlink()
            with contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaisesRegex(SystemExit, r"valid local \.local/peer.crt"):
                    provision.provision(local, use_ap=True)
            (local / "peer.crt").write_bytes(b"not a certificate")
            with contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaisesRegex(SystemExit, r"valid local \.local/peer.crt"):
                    provision.provision(local, use_ap=True)
            (local / "peer.crt").write_bytes((local / "station/server.crt").read_bytes())
            config = json.loads((local / "peer.json").read_text(encoding="utf-8"))
            config["TB_PEER_CERT_SHA256"] = "00" * 32
            (local / "peer.json").write_text(json.dumps(config), encoding="utf-8")
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                with self.assertRaisesRegex(SystemExit, "does not match TB_PEER_CERT_SHA256"):
                    provision.provision(local, use_ap=True)
            self.assertNotIn(station["token"], output.getvalue())


if __name__ == "__main__":
    unittest.main()
