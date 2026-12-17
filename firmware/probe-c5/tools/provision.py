"""Generate ignored device credentials using installed IDF Python cryptography."""
import argparse
import datetime
import ipaddress
import json
import pathlib
import re
import secrets

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

ROOT = pathlib.Path(__file__).resolve().parents[1]
LOCAL = ROOT / ".local"


def validate_wifi(ssid, password):
    if not isinstance(ssid, str) or not isinstance(password, str):
        raise SystemExit("Wi-Fi SSID and password must be strings.")
    if "\0" in ssid or "\0" in password:
        raise SystemExit("Wi-Fi credentials must not contain NUL characters.")
    if not 1 <= len(ssid.encode()) <= 32 or not 8 <= len(password.encode()) <= 63:
        raise SystemExit("Wi-Fi credentials are outside WPA2/WPA3 limits.")
    return {"ssid": ssid, "password": password}


def validate_peer(config):
    """Validate a local peer profile without echoing any credential values."""
    if not isinstance(config, dict):
        raise SystemExit("Peer configuration must be a JSON object.")
    allowed = {"TB_PEER_HOST", "TB_PEER_TOKEN", "TB_PEER_CERT_SHA256", "TB_PEER_PORT"}
    if set(config) - allowed:
        raise SystemExit("Peer configuration contains unsupported fields.")
    token = config.get("TB_PEER_TOKEN")
    fingerprint = config.get("TB_PEER_CERT_SHA256")
    if token is None and fingerprint is None:
        if config:
            raise SystemExit("Peer token and certificate fingerprint must be configured together.")
        return None
    if not isinstance(token, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", token):
        raise SystemExit("TB_PEER_TOKEN must contain exactly 32 bytes as hexadecimal.")
    if not isinstance(fingerprint, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", fingerprint):
        raise SystemExit("TB_PEER_CERT_SHA256 must contain a 32-byte SHA-256 fingerprint.")
    host = config.get("TB_PEER_HOST", "auto")
    if not isinstance(host, str) or not host or len(host) > 253:
        raise SystemExit("TB_PEER_HOST must be 'auto', an IP address, or a DNS hostname.")
    if host != "auto":
        try:
            ipaddress.ip_address(host)
        except ValueError:
            labels = host.rstrip(".").split(".")
            if not all(re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", label) for label in labels):
                raise SystemExit("TB_PEER_HOST must be 'auto', an IP address, or a DNS hostname.")
    port = config.get("TB_PEER_PORT", 443)
    if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
        raise SystemExit("TB_PEER_PORT must be an integer from 1 to 65535.")
    return {"host": host, "port": port, "token": token.encode("ascii"),
            "certificate_sha256": bytes.fromhex(fingerprint)}


def peer_config(path, certificate_path):
    if not path.exists():
        return None
    try:
        config = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError) as error:
        raise SystemExit("Cannot read local peer configuration.") from error
    peer = validate_peer(config)
    if peer is None:
        return None
    try:
        pem = certificate_path.read_bytes()
        certificate = x509.load_pem_x509_certificate(pem)
    except (OSError, ValueError) as error:
        raise SystemExit("A valid local .local/peer.crt is required when peer credentials are configured.") from error
    if certificate.fingerprint(hashes.SHA256()) != peer["certificate_sha256"]:
        raise SystemExit("Local .local/peer.crt does not match TB_PEER_CERT_SHA256.")
    peer["certificate_pem"] = pem
    return peer


def ap_network(wifi, local):
    supplied = "ap_ssid" in wifi or "ap_password" in wifi
    saved_path = local / "ap-network.json"
    if supplied:
        if "ap_ssid" not in wifi or "ap_password" not in wifi:
            raise SystemExit("Provide both ap_ssid and ap_password.")
        network = validate_wifi(wifi["ap_ssid"], wifi["ap_password"])
    elif saved_path.exists():
        network = json.loads(saved_path.read_text(encoding="utf-8"))
        network = validate_wifi(network.get("ssid"), network.get("password"))
    else:
        network = {
            "ssid": "TetherBench-C5-" + secrets.token_hex(3).upper(),
            "password": secrets.token_urlsafe(24),
        }
        network = validate_wifi(network["ssid"], network["password"])
    saved_path.write_text(json.dumps(network, indent=2) + "\n", encoding="utf-8")
    return network


def provision(local=LOCAL, wifi_path=None, use_ap=False, peer_path=None):
    device_file = local / "device.json"
    device = json.loads(device_file.read_text(encoding="utf-8")) if device_file.exists() else {"token": secrets.token_hex(32)}
    if not isinstance(device, dict):
        raise SystemExit("Device configuration must be a JSON object.")
    token = device.get("token")
    if not isinstance(token, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", token):
        raise SystemExit("Device token must contain exactly 32 bytes as hexadecimal.")

    local.mkdir(exist_ok=True)
    source = wifi_path or local / "wifi.json"
    wifi = json.loads(source.read_text(encoding="utf-8-sig")) if source.exists() else {}
    active_network = ap_network(wifi, local) if use_ap else validate_wifi(wifi.get("ssid"), wifi.get("password"))

    for name in ("server", "update"):
        path = local / (name + ".key")
        if not path.exists():
            key = ec.generate_private_key(ec.SECP256R1())
            path.write_bytes(key.private_bytes(serialization.Encoding.PEM,
                serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    key = serialization.load_pem_private_key((local / "server.key").read_bytes(), None)
    if not (local / "server.crt").exists():
        subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "TetherBench C5")])
        now = datetime.datetime.now(datetime.timezone.utc)
        cert = (x509.CertificateBuilder().subject_name(subject).issuer_name(subject)
            .public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(days=1))
            .not_valid_after(now + datetime.timedelta(days=3650))
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .sign(key, hashes.SHA256()))
        (local / "server.crt").write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    cert = x509.load_pem_x509_certificate((local / "server.crt").read_bytes())
    if cert.public_key().public_numbers() != key.public_key().public_numbers():
        raise SystemExit("server.crt does not match server.key.")
    device["certificate_sha256"] = cert.fingerprint(hashes.SHA256()).hex()
    device["board"] = "esp32c5-n4"
    device_file.write_text(json.dumps(device, indent=2) + "\n", encoding="utf-8")
    signer = serialization.load_pem_private_key((local / "update.key").read_bytes(), None)
    public = signer.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    peer = peer_config(peer_path or local / "peer.json", local / "peer.crt")
    # WT9932C5-TINY profile: keep GPIO0/1/8/9/10/24 for the documented SPI and
    # SWD profiles; exclude the RGB, USB, UART, flash and strap/board-reserved pins.
    allowed = sum(1 << p for p in (0, 1, 8, 9, 10, 24))
    header = ["#pragma once", "#include <stdint.h>"]
    for name, value in (("TB_WIFI_SSID", active_network["ssid"].encode()),
                        ("TB_WIFI_PASSWORD", active_network["password"].encode()),
                        ("TB_AUTH_TOKEN", device["token"].encode()),
                        ("TB_UPDATE_PUBLIC_KEY", public),
                        ("TB_CERT_SHA256", cert.fingerprint(hashes.SHA256()))):
        header.append("static const uint8_t " + name + "[] = {" + ",".join(str(b) for b in value) + ",0};")
    header += ["#define TB_WIFI_AP " + str(int(use_ap)), "#define TB_ALLOWED_GPIO_MASK " + str(allowed) + "u"]
    if peer:
        header += ["#define TB_PEER_ENABLED 1", "#define TB_PEER_HOST \"" + peer["host"] + "\"",
                   "#define TB_PEER_PORT " + str(peer["port"]) + "u"]
        header.append("static const uint8_t TB_PEER_TOKEN[] = {" + ",".join(str(b) for b in peer["token"]) + ",0};")
        header.append("static const uint8_t TB_PEER_CERT_SHA256[] = {" + ",".join(str(b) for b in peer["certificate_sha256"]) + "};")
        header.append("static const uint8_t TB_PEER_CERT_PEM[] = {" + ",".join(str(b) for b in peer["certificate_pem"]) + ",0};")
    else:
        header += ["#define TB_PEER_ENABLED 0", "#define TB_PEER_HOST \"\"", "#define TB_PEER_PORT 443u"]
        header += ["static const uint8_t TB_PEER_TOKEN[32] = {0};",
                   "static const uint8_t TB_PEER_CERT_SHA256[32] = {0};",
                   "static const uint8_t TB_PEER_CERT_PEM[1] = {0};"]
    (local / "device_config.h").write_text("\n".join(header) + "\n", encoding="utf-8")
    print("Provisioned local credentials; certificate SHA-256 " + device["certificate_sha256"])


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--wifi", type=pathlib.Path, default=LOCAL / "wifi.json")
    parser.add_argument("--peer", type=pathlib.Path, default=LOCAL / "peer.json",
                        help="Local AP-to-STA identity and TLS trust settings (never printed)")
    parser.add_argument("--ap", action="store_true", help="Use this C5 as a standalone Wi-Fi 6 AP")
    args = parser.parse_args()
    if args.peer.resolve().parent != LOCAL.resolve():
        raise SystemExit("Peer configuration must be stored directly in the ignored .local directory.")
    provision(LOCAL, args.wifi, args.ap, args.peer)


if __name__ == "__main__":
    main()
