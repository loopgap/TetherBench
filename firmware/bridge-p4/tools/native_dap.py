"""Hold a STA C5 session over P4 CMSIS-DAP v2 Bulk. Target pins are off by default."""

import argparse
from contextlib import closing, ExitStack
import ipaddress
import json
from pathlib import Path
import re
import secrets
import struct
import subprocess
import sys
import time

from hil import Bridge, decode_frame, encode_frame
import hil_native_pyocd


INFO, ACQUIRE, RELEASE, PINS, CONFIG, OTA_STATUS = 1, 2, 4, 5, 6, 36
OPEN, KEEP, CLOSE, ERROR = 4, 5, 6, 0x7F
SCAN_BUSY = 7
TTL_MS = 60_000
# Leave 3 s before the AP reaps an idle peer connection. Sampling keeps it busy.
INTERACTIVE_KEEP_SECONDS = 12
SAMPLE_KEEP_SECONDS = 15
INFO_CHECKS = ((0xFF, b"\x00\x02\x00\x02"), (0xFE, b"\x00\x01\x01"), (0xF0, b"\x00\x02\x31\x00"),
               (1, b"\x00\x0cTetherBench\0"), (2, b"\x00\x16C5 wireless CMSIS-DAP\0"))
EMPTY_CONFIG = b"".join(struct.pack("<BBHI4b", protocol, 0, 0, 0, -1, -1, -1, -1)
                        for protocol in range(1, 5))
SWCLK, SWDIO = 9, 8
F405_MASK = (1 << SWCLK) | (1 << SWDIO)
F405_PINS = struct.pack("<BBHI4b", 1, 2, 0, 1_000_000, SWCLK, SWDIO, -1, -1)


def crc16(data):
    crc = 0xFFFF
    for byte in data:
        crc ^= byte
        for _ in range(8):
            crc = (crc >> 1) ^ (0xA001 if crc & 1 else 0)
    return crc


class ScanBusy(RuntimeError):
    pass


class StaChannelMismatch(ValueError):
    pass


def control(bridge, op, sequence, lease):
    frame = struct.pack("<BBHHQ16x", 1, op, sequence, 8, lease)
    reply = bridge.exchange_wire(frame + struct.pack("<H", crc16(frame)))
    version, code, seq, size, status, padding, checksum = struct.unpack("<BBHHB23sH", reply)
    if version != 1 or seq != sequence or size != 1 or any(padding) or crc16(reply[:30]) != checksum:
        raise ValueError("Invalid native DAP control response")
    if op == OPEN and code == ERROR and status == SCAN_BUSY:
        raise ScanBusy("P4 refused native DAP OPEN (SCAN_BUSY). Read the STA Wi-Fi scan results or wait for expiry.")
    if code == ERROR and status:
        raise RuntimeError(f"Native DAP control {op} failed with status {status}")
    if code != op or status:
        raise ValueError("Unexpected native DAP control acknowledgement")


def check_info(info, identity, peer, *, leased=False):
    if not isinstance(info, dict) or not isinstance(info.get("wifi"), dict):
        raise ValueError("Invalid C5 INFO response")
    wifi = info["wifi"]
    expected_ap = not peer
    if (info.get("id") != identity or info.get("board") != "esp32c5-n4"
            or type(info.get("protocol")) is not int or info["protocol"] != 1
            or info.get("maxPayload") != 4096 or info.get("dapPacket") != 1024
            or wifi.get("ap") is not expected_ap or (peer and wifi.get("he20") is not True)):
        raise ValueError(f"Unexpected C5 identity, protocol or wireless role for {identity}")
    if info.get("leaseActive") is not leased:
        raise ValueError(f"Unexpected lease state for {identity}")
    if (info.get("pendingBoot") is not False
            or type(info.get("bandStage")) is not int or info["bandStage"] != 0
            or info.get("otaAvailable") is not True):
        raise ValueError(f"{identity} requires idle band and boot states and a healthy OTA service")

    def integer(value, minimum, maximum):
        return type(value) is int and minimum <= value <= maximum

    def text(value, maximum):
        return (isinstance(value, str) and 0 < len(value.encode("utf-16-le")) <= maximum * 2
                and all(ord(char) >= 32 and ord(char) != 127 for char in value))

    capabilities = info.get("capabilities")
    if (not text(info.get("version"), 32) or not text(info.get("idf"), 64)
            or not all(integer(info.get(name), 0, 0xFFFFFFFF) for name in ("allowedPins", "freeHeap", "minHeap"))
            or not isinstance(capabilities, list) or len(capabilities) > 64
            or not all(text(item, 128) for item in capabilities) or "cmsis-dap-swd" not in capabilities
            or not integer(wifi.get("channel"), 1, 255) or not integer(wifi.get("rssi"), -128, 127)
            or not integer(wifi.get("phy"), -1, 0x7FFFFFFF) or not isinstance(wifi.get("ip"), str)
            or (wifi.get("he20") is not None and type(wifi["he20"]) is not bool)):
        raise ValueError(f"Incomplete or incompatible C5 INFO for {identity}")
    if ipaddress.IPv4Address(wifi["ip"]).is_unspecified:
        raise ValueError(f"{identity} must have an assigned IPv4 address")


def check_ota(payload):
    if len(payload) != 28:
        raise ValueError("Expected a complete C5 OTA status")
    job, phase, received, checkpoint, total, pending = struct.unpack("<QIIIII", payload)
    if phase == 0 and not any(payload):
        return
    if (phase not in (4, 5) or pending or not job or not total or not checkpoint <= received <= total
            or (phase == 4 and checkpoint != total)):
        raise ValueError("Expected an idle or terminal C5 OTA state")


def check_device(bridge, identity, peer, *, channel, swd_f405=False, leased=False):
    info = json.loads(bridge.rpc(INFO, peer=peer).decode("utf-8"))
    check_info(info, identity, peer, leased=leased)
    if info["wifi"]["channel"] != channel:
        error = StaChannelMismatch if peer else ValueError
        raise error(f"{identity} channel must match P4 PING channel {channel}, got {info['wifi']['channel']}")
    if swd_f405 and info["allowedPins"] & F405_MASK != F405_MASK:
        raise ValueError("STA must allow both GPIO9 (SWCLK) and GPIO8 (SWDIO)")
    if bridge.rpc(CONFIG, peer=peer) != EMPTY_CONFIG:
        raise ValueError(f"{identity} requires four unconfigured target pin maps")
    check_ota(bridge.rpc(OTA_STATUS, peer=peer))


def preflight(bridge, ap_id, sta_id, *, swd_f405=False, expected_channel=None):
    channel = bridge.ping()["channel"]
    if expected_channel is not None and channel != expected_channel:
        raise ValueError(f"P4 PING channel changed from {expected_channel} to {channel}")
    check_device(bridge, ap_id, peer=False, channel=channel)
    check_device(bridge, sta_id, peer=True, channel=channel, swd_f405=swd_f405)
    return channel


def sample_info(bridge, interface, count, lease, sequence):
    writes, reads, samples = [], [], []
    keep_seconds, keep_ms, keep_after = [], [], []
    stage = "CDC BUSY check"
    try:
        busy = decode_frame(bridge.exchange_wire(encode_frame(1, sequence)))
        if busy != dict(op=1, sequence=sequence, flags=0x8002, total=0, offset=0, data=b""):
            raise ValueError("Expected CDC PING to return BUSY while Bulk is bound")
        start = last_keep = time.monotonic()
        for i in range(count):
            now = time.monotonic()
            if now - start >= 600:
                raise TimeoutError("600 s limit before next request")
            if now - last_keep >= SAMPLE_KEEP_SECONDS:
                stage = "KEEP"
                sequence = sequence % 0xFFFF + 1
                control(bridge, KEEP, sequence, lease)
                last_keep = time.monotonic()
                keep_seconds.append(last_keep - start)
                keep_ms.append((last_keep - now) * 1000)
                keep_after.append(i)
            selector, expected = INFO_CHECKS[i % len(INFO_CHECKS)]
            request = bytes((0, selector)).ljust(512 if i % 2 else 2, b"\0")
            stage = "Bulk write"
            before = time.monotonic()
            if before - start >= 600:
                raise TimeoutError("600 s limit before write")
            interface.write(request)
            written = time.monotonic()
            stage = "Bulk read"
            actual = bytes(interface.read())
            done = time.monotonic()
            if done - start >= 600:
                raise TimeoutError("600 s limit during INFO")
            if actual != expected:
                raise ValueError(f"INFO 0x{selector:02x} returned {actual.hex()}, expected {expected.hex()}")
            writes.append((written - before) * 1000)
            reads.append((done - written) * 1000)
            samples.append((done - before) * 1000)
            if len(samples) % 100 == 0 or len(samples) == count:
                print(f"{len(samples)}/{count} INFO in {done-start:.3f} s, KEEP {len(keep_ms)}",
                      file=sys.stderr, flush=True)
        stage = "CLOSE"
        control(bridge, CLOSE, sequence % 0xFFFF + 1, lease)
    except (Exception, KeyboardInterrupt) as error:
        raise RuntimeError(f"{stage} after {len(samples)}/{count} INFO: {error or 'interrupted'}") from error
    elapsed = done - start
    ordered = sorted(samples)
    return dict(result="passed", serial=bridge.serial_number, pyocd=hil_native_pyocd.PYOCD_VERSION,
                requests=count, selectors=[key for key, _ in INFO_CHECKS], padded512=count // 2,
                seconds=elapsed, within210s=elapsed < 210 if count == 6000 else None, perSecond=count / elapsed,
                latencyMs={str(p): ordered[(count * p - 1) // 100] for p in (50, 95, 99, 100)},
                samplesMs=samples, writeMs=writes, readMs=reads, keepAfterSamples=keep_after,
                keepSeconds=keep_seconds, keepMs=keep_ms, cdcBusyWhileBound=True, targetIo=False)


def hold_session(bridge, seconds, pyocd_python, *, channel, swd_sta_id=None, interface=None, dap_samples=None):
    grant = bridge.rpc(ACQUIRE, struct.pack("<I", TTL_MS), peer=True)
    if len(grant) != 12:
        raise ValueError("Invalid STA lease grant size")
    lease, ttl = struct.unpack("<QI", grant)
    if not lease or ttl != TTL_MS:
        raise ValueError("Invalid STA lease grant")
    if swd_sta_id:
        check_device(bridge, swd_sta_id, peer=True, channel=channel, swd_f405=True, leased=True)
        if bridge.rpc(PINS, F405_PINS, peer=True, lease=lease):
            raise ValueError("Expected an empty STA PINS acknowledgement")
        if bridge.rpc(CONFIG, peer=True) != F405_PINS + EMPTY_CONFIG[len(F405_PINS):]:
            raise ValueError("STA did not report the expected F405 SWD mapping and three empty maps")
    sequence = secrets.randbelow(0xFFFF) + 1
    try:
        control(bridge, OPEN, sequence, lease)
    except ScanBusy as error:
        print(error, file=sys.stderr)
        if bridge.rpc(RELEASE, peer=True, lease=lease) != b"":
            raise ValueError("Expected an empty STA RELEASE acknowledgement")
        return SCAN_BUSY
    if dap_samples is not None:
        return sample_info(bridge, interface, dap_samples, lease, sequence)
    if pyocd_python:
        # The 30 s probe check fits within the 45 s binding without a concurrent KEEP.
        command = [pyocd_python, "-B", Path(__file__).with_name("hil_native_pyocd.py"), "--serial", bridge.serial_number]
        if swd_sta_id:
            command.extend(["--swd-f405", swd_sta_id])
        # A known target mismatch reports exit 1 after Disconnect and still needs CLOSE.
        probe = subprocess.run(command, check=not swd_sta_id, timeout=30, stdout=subprocess.PIPE)
        result = json.loads(probe.stdout)
        hil_native_pyocd.check_result(result, bridge.serial_number, swd_sta_id=swd_sta_id)
        if swd_sta_id and probe.returncode != int(result["swd"]["result"] == "failed"):
            raise RuntimeError("Inconsistent pyOCD process status and F405 report")
        control(bridge, CLOSE, sequence % 0xFFFF + 1, lease)
        return result
    mode = "F405 SWD at up to 1 MHz, NRST disconnected" if swd_sta_id else "DAP INFO"
    print(f"CMSIS-DAP v2 Bulk active for {seconds} s. Connect the debugger for {mode} now.", flush=True)
    now = time.monotonic()
    deadline = now + seconds
    while True:
        wake = min(now + INTERACTIVE_KEEP_SECONDS, deadline)
        time.sleep(max(0, wake - time.monotonic()))
        now = time.monotonic()
        sequence = sequence % 0xFFFF + 1
        if now >= deadline:
            control(bridge, CLOSE, sequence, lease)
            return
        control(bridge, KEEP, sequence, lease)


def check_pyocd_python(python):
    if not python.is_file():
        raise ValueError("--pyocd-python must point to a Python executable")
    check = ("import pyocd; from pyocd.probe.pydapaccess.interface.pyusb_v2_backend import PyUSBv2; "
             "print(pyocd.__version__)")
    version = subprocess.run([python, "-B", "-c", check], check=True, timeout=10, stdout=subprocess.PIPE)
    if version.stdout.strip() != hil_native_pyocd.PYOCD_VERSION.encode():
        raise ValueError(f"Use the validated pyOCD {hil_native_pyocd.PYOCD_VERSION} environment")


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--port", required=True, help="Explicit P4 composite CDC port (303A:4021)")
    parser.add_argument("--ap-id", required=True)
    parser.add_argument("--sta-id", required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--seconds", type=int, default=60, help="Bulk access window, 1..3600 s (default 60)")
    mode.add_argument("--pyocd-python", type=Path,
                      help="Run DAP_Info with pyOCD, or all 16 C5 commands when combined with --swd-f405")
    mode.add_argument("--dap-samples", type=int, help="Measure 100..6000 Bulk INFO requests using this Python's pyOCD")
    parser.add_argument("--swd-f405", action="store_true",
                        help="Enable 1 MHz SWD. Use only after verifying F405, 3.3 V I/O, "
                             "common ground, STA GPIO9/SWCLK, GPIO8/SWDIO and disconnected NRST")
    args = parser.parse_args()
    if args.ap_id == args.sta_id or not all(re.fullmatch(r"c5-[0-9a-f]{12}", i) for i in (args.ap_id, args.sta_id)):
        parser.error("Use distinct provisioned AP and STA identities in c5-xxxxxxxxxxxx format")
    if not 1 <= args.seconds <= 3600:
        parser.error("--seconds must be from 1 through 3600")
    if args.dap_samples is not None and (not 100 <= args.dap_samples <= 6000 or args.swd_f405):
        parser.error("--dap-samples requires 100..6000 and cannot be combined with --swd-f405")
    if args.pyocd_python:
        args.pyocd_python = args.pyocd_python.absolute()
        try:
            check_pyocd_python(args.pyocd_python)
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            parser.error(f"--pyocd-python preflight failed: {error}")
    session_pending = False
    try:
        with closing(Bridge(args.port, native=True)) as bridge, ExitStack() as usb:
            interface = None
            if args.pyocd_python or args.dap_samples:
                hil_native_pyocd.check_serial(bridge.serial_number)
            channel = preflight(bridge, args.ap_id, args.sta_id, swd_f405=args.swd_f405)
            if args.dap_samples:
                try:
                    interface = hil_native_pyocd.find_interface(bridge.serial_number)
                    interface.open()
                    usb.callback(interface.close)
                    hil_native_pyocd.check_interface(interface, bridge.serial_number)
                except Exception as error:
                    raise RuntimeError(f"Bulk open failed: {error}") from error
            session_pending = True
            result = hold_session(bridge, args.seconds, args.pyocd_python, channel=channel,
                                  swd_sta_id=args.sta_id if args.swd_f405 else None,
                                  interface=interface, dap_samples=args.dap_samples)
            session_pending = False
            try:
                preflight(bridge, args.ap_id, args.sta_id, expected_channel=channel)
            except StaChannelMismatch as error:
                if result != SCAN_BUSY:
                    raise
                # STA INFO reports the instantaneous radio channel during a scan.
                print(f"{error}. Rechecking both devices once after scan refusal.", file=sys.stderr)
                preflight(bridge, args.ap_id, args.sta_id, expected_channel=channel)
            if result == SCAN_BUSY:
                print("STA lease released. Both leases are idle and target pins are unconfigured.", file=sys.stderr)
                return 1
    except (KeyboardInterrupt, OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
        print(str(error) or "Interrupted", file=sys.stderr)
        if session_pending:
            print("Stop the debugger. Wait 60 s for lease expiry. If a Bulk IN transfer was short or "
                  "unacknowledged, re-enumerate HUSB. Verify INFO and CONFIG before rewiring.",
                  file=sys.stderr)
        return 1
    if args.dap_samples:
        print(json.dumps(dict(result, channel=channel, closeAndIdle=True)))
        return 0
    if result is not None:
        print(json.dumps(result))
    print("STA lease released. AP and STA idle with target pins unconfigured.")
    if result is not None and args.swd_f405 and result["swd"]["result"] != "passed":
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
