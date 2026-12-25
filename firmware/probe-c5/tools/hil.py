"""Exercise real C5 control without assigning or driving target pins."""
import argparse
import json
import pathlib
import struct
import sys
from client import (
    Client,
    RpcError,
    CONFIG,
    DAP,
    PINS,
    OTA_STATUS,
    ACQUIRE,
    RELEASE,
    REBOOT,
    ROOT,
)

TB_TIMEOUT = 10


def expect_status(client, status, op, payload=b"", **kwargs):
    try:
        client.rpc(op, payload, **kwargs)
    except RpcError as error:
        if error.status == TB_TIMEOUT:
            raise
        if error.data:
            raise ValueError(f"Unexpected error payload for opcode {op}") from error
        if error.status != status:
            raise AssertionError(f"opcode {op} returned status {error.status}, expected {status}") from error
    else:
        raise AssertionError(f"opcode {op} unexpectedly succeeded")


def _validate_preflight_info(info):
    if (
        info.get("leaseActive") is not False
        or info.get("pendingBoot") is not False
        or info.get("bandStage") != 0
        or info.get("otaAvailable") is not True
    ):
        raise RuntimeError("HIL requires an idle lease/band state and a healthy C5 OTA service")
    wifi = info.get("wifi", {})
    if not (wifi.get("ap") or wifi.get("he20") is True):
        raise RuntimeError("STA must negotiate HE20 before HIL")


def _validate_config(config):
    if len(config) != 48:
        raise RuntimeError("HIL requires a complete 48-byte CONFIG response")
    for index in range(4):
        protocol, count, reserved, hz, *pins = struct.unpack_from("<BBHI4b", config, index * 12)
        if protocol != index + 1 or count != 0 or reserved != 0 or hz != 0 or pins != [-1] * 4:
            raise RuntimeError("HIL requires all four protocol pin maps to be unconfigured")


def _validate_ota_status(ota_status):
    if len(ota_status) != 28:
        raise RuntimeError("HIL requires a complete 28-byte C5 OTA status response")
    job_id, phase, received, checkpoint, total, pending_boot = struct.unpack("<QIIIII", ota_status)
    if phase not in (0, 4, 5) or pending_boot != 0:
        raise RuntimeError("HIL requires C5 OTA to be idle or terminal with no pending boot")
    if phase == 0:
        if job_id or received or checkpoint or total:
            raise RuntimeError("Invalid empty C5 OTA status")
    elif not job_id or not total or not checkpoint <= received <= total or (phase == 4 and checkpoint != total):
        raise RuntimeError("Invalid terminal C5 OTA status")


def validate_preflight(info, config, ota_status):
    _validate_preflight_info(info)
    _validate_config(config)
    _validate_ota_status(ota_status)


def _check_device_state(client):
    _validate_config(client.rpc(CONFIG, lease=0))
    _validate_ota_status(client.rpc(OTA_STATUS, lease=0))


def preflight(client):
    info = client.info()
    if info["board"] != "esp32c5-n4" or info["protocol"] != 1:
        raise RuntimeError("Unexpected C5 identity or protocol")
    _validate_preflight_info(info)
    _check_device_state(client)
    return info


def cleanup_client(client, *, release=True):
    try:
        if not client.lease:
            return
        if release and client.connection is not None and client.connection.sock is not None:
            client.release()
        else:
            print("Lease release is unconfirmed; no cleanup RPC was sent. Wait for lease expiry before retrying.",
                  file=sys.stderr)
    finally:
        client.close()


def _check_lease(client):
    expect_status(client, 3, ACQUIRE, struct.pack("<I", 30000), lease=0)
    expect_status(client, 4, DAP, b"\x00\xf0", lease=client.lease ^ 1)
    expect_status(client, 1, DAP, b"\x05")
    expect_status(client, 8, DAP, b"\x02\x01")
    if client.rpc(DAP, b"\x00\xff") != struct.pack("<BBH", 0, 2, 1024):
        raise ValueError("Invalid DAP INFO packet size response")
    invalid_pins = struct.pack("<BBHI4b", 1, 2, 0, 1000000, 16, 17, -1, -1)
    expect_status(client, 9, PINS, invalid_pins)
    _check_device_state(client)
    client.renew()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", required=True)
    parser.add_argument("--credentials", type=pathlib.Path, default=ROOT / ".local/device.json")
    parser.add_argument("--preflight-only", action="store_true", help="Read only INFO, CONFIG and OTA_STATUS")
    args = parser.parse_args()
    credentials = json.loads(args.credentials.read_text())
    client = Client(args.host, credentials, certificate=args.credentials.with_name("server.crt"))
    release_on_failure = False
    try:
        info = preflight(client)
        if args.preflight_only:
            print(json.dumps({"result": "passed", "mode": "preflight-only", "id": info["id"],
                              "wifi": info["wifi"], "targetIo": False, "checks": ["INFO", "CONFIG", "OTA_STATUS"]},
                             indent=2))
            return
        if int(info["allowedPins"]) & ((1 << 16) | (1 << 17)):
            raise RuntimeError("HIL requires GPIO16 and GPIO17 to be reserved")
        expect_status(client, 4, RELEASE, lease=0)
        client.acquire()
        try:
            _check_lease(client)
        except RpcError as error:
            release_on_failure = error.status != TB_TIMEOUT and not error.data
            raise
        except AssertionError:
            release_on_failure = True
            raise
        client.release()
        expect_status(client, 4, REBOOT, lease=0)
        print(json.dumps({"result": "passed", "id": info["id"],
            "wifi": info["wifi"], "freeHeap": info["freeHeap"],
            "minHeap": info["minHeap"], "checks": ["identity", "lease", "exclusive-owner",
            "safe-preflight", "DAP-info", "unmapped-SWD", "reserved-pins", "OTA-status"]}, indent=2))
    finally:
        cleanup_client(client, release=release_on_failure)

if __name__ == "__main__":
    main()
