"""Check an authenticated C5 RAM DAP session over USB Serial/JTAG without mapping GPIO."""
import argparse
import hmac
import json
from pathlib import Path
import re
import secrets
import struct
import time

from client import ACQUIRE, CONFIG, DAP, HEADER, INFO, PINS, REBOOT, RELEASE, RENEW, RpcError, decode_response


PACKET_SIZE = 1024
TTL_MS = 10000
RENEW_AFTER_SECONDS = TTL_MS / 1000 / 2
PIN_RECORD = struct.Struct("<BBHI4b")
EMPTY_CONFIG = b"".join(PIN_RECORD.pack(i, 0, 0, 0, -1, -1, -1, -1) for i in range(1, 5))


def _open_serial(identity, com):
    try:
        import serial
        from serial.tools.list_ports import comports
    except ImportError as error:
        raise OSError("USB Serial/JTAG requires pyserial in this Python environment") from error

    device = next((p for p in comports() if p.device.casefold() == com.casefold()), None)
    if (device is None or (device.vid, device.pid) != (0x303A, 0x1001)
            or (device.serial_number or "").replace(":", "").lower() != identity[3:]):
        raise ValueError("COM port does not match the requested C5 USB identity")
    port = serial.Serial(baudrate=115200, timeout=1, write_timeout=1)
    port.dtr = port.rts = False
    port.port = device.device
    try:
        port.open()
        port.reset_input_buffer()
    except BaseException:
        port.close()
        raise
    return port


class ComInterface:
    """One authenticated request at a time. close() only closes the local port."""

    def __init__(self, identity, com, key):
        if not re.fullmatch(r"c5-[a-f0-9]{12}", identity):
            raise ValueError("Expected a C5 identity derived from its USB serial number")
        with Path(key).open("rb") as stream:
            self.key = stream.read(33)
        if len(self.key) != 32:
            raise ValueError("Expected a 32-byte binary COM key")
        self.identity, self.com = identity, com
        self.port = self.pending = None
        self.lease = 0
        self.request_id = secrets.randbits(32)

    def close(self):
        if self.port is not None:
            self.port.close()
            self.port = None
        self.pending = None

    def _read_exact(self, count, deadline):
        data = bytearray()
        while len(data) < count:
            chunk = self.port.read(count - len(data))
            if not chunk or time.monotonic() >= deadline:
                raise TimeoutError("Incomplete COM response; wait for lease expiry")
            data.extend(chunk)
        return bytes(data)

    def rpc(self, op, payload=b""):
        if self.port is None or self.pending is not None:
            raise OSError("COM session closed or DAP response pending")
        if len(payload) > PACKET_SIZE or not 0 <= op <= 255:
            raise ValueError("C5 request exceeds COM limits")
        try:
            now = time.monotonic()
            if self.lease and op not in (RENEW, RELEASE) and now >= self.renew_at:
                if self.rpc(RENEW, struct.pack("<I", TTL_MS)):
                    raise ValueError("Invalid COM lease renewal")
                self.renew_at = now + RENEW_AFTER_SECONDS
            self.request_id = (self.request_id + 1) & 0xFFFFFFFF
            frame = HEADER.pack(b"TBC5", 1, op, 0, self.request_id, len(payload), self.lease) + payload
            wire = frame + hmac.digest(self.key, frame, "sha256")
            if self.port.write(wire) != len(wire):
                raise OSError("Incomplete COM write; wait for lease expiry")
            deadline = time.monotonic() + 1
            header = self._read_exact(HEADER.size, deadline)
            size = HEADER.unpack(header)[5]
            if size > PACKET_SIZE:
                raise ValueError("Oversized COM reply")
            body = self._read_exact(size + 32, deadline)
            reply = header + body[:size]
            if not hmac.compare_digest(body[size:], hmac.digest(self.key, reply, "sha256")):
                raise ValueError("COM response authentication failed")
            return decode_response(reply, op, self.request_id, self.lease)
        except RpcError as error:
            # An operation timeout can leave target state unknown.
            if error.status == 10 or error.data:
                self.close()
            raise
        except BaseException:
            self.close()
            raise

    def _check_idle_pins(self):
        info = json.loads(self.rpc(INFO))
        if (not isinstance(info, dict) or info.get("id") != self.identity or info.get("board") != "esp32c5-n4"
                or info.get("transport") != "usb-serial-jtag" or type(info.get("protocol")) is not int
                or info["protocol"] != 1 or info.get("dapPacket") != PACKET_SIZE
                or info.get("leaseActive") is not bool(self.lease) or info.get("allowedPins") != 0x300):
            raise ValueError("Unexpected COM firmware identity, lease state or SWD profile")
        if self.rpc(CONFIG) != EMPTY_CONFIG:
            raise ValueError("Expected four empty COM pin maps")
        return info

    def open(self):
        if self.port is not None or self.lease:
            raise OSError("COM interface already in use or previous lease unconfirmed")
        self.port = _open_serial(self.identity, self.com)
        try:
            info = self._check_idle_pins()
            self.renew_at = time.monotonic() + RENEW_AFTER_SECONDS
            grant = self.rpc(ACQUIRE, struct.pack("<I", TTL_MS))
            if len(grant) != 12:
                raise ValueError("Invalid COM lease response")
            self.lease, ttl = struct.unpack("<QI", grant)
            if not self.lease or ttl != TTL_MS:
                raise ValueError("Invalid COM lease grant")
            self._check_idle_pins()
            return info
        except BaseException:
            self.close()
            raise

    def configure_swd(self, hz):
        if not self.lease or type(hz) is not int or not 1000 <= hz <= 4000000:
            raise ValueError("Expected an active COM lease and a valid SWD clock")
        pins = PIN_RECORD.pack(1, 2, 0, hz, 9, 8, -1, -1)
        if self.rpc(PINS, pins) or self.rpc(CONFIG) != pins + EMPTY_CONFIG[PIN_RECORD.size:]:
            self.close()
            raise ValueError("Unconfirmed COM SWD pin map")

    def release(self):
        try:
            if not self.lease or self.rpc(RELEASE):
                raise ValueError("Unconfirmed COM lease release")
            self.lease = 0
            return self._check_idle_pins()
        except BaseException:
            self.close()
            raise

    def write(self, data):
        if not self.lease or not data:
            raise OSError("DAP requires an active COM lease and a nonempty request")
        self.pending = self.rpc(DAP, bytes(data))

    def read(self):
        if self.pending is None:
            raise OSError("No COM DAP response pending")
        data, self.pending = self.pending, None
        return data


def probe(identity, com, key, return_to_flash=False):
    interface = ComInterface(identity, com, key)
    try:
        before = interface.open()
        if return_to_flash:
            if interface.rpc(REBOOT):
                raise ValueError("Unexpected COM reboot response")
            return {"result": "acknowledged", "com": com, "targetIo": False, "before": before,
                    "flashBootVerified": False}
        responses = {}
        for selector, expected in ((0xF0, b"\x31\x00"), (0xFE, b"\x01"), (0xFF, b"\x00\x04")):
            response = interface.rpc(DAP, bytes((0, selector)))
            if response != bytes((0, len(expected))) + expected:
                raise ValueError("Unexpected COM DAP_Info response for " + hex(selector))
            responses[hex(selector)] = response.hex()
        after = interface.release()
        return {"result": "passed", "com": com, "targetIo": False, "before": before, "dapInfo": responses,
                "after": after, "configCleared": True}
    finally:
        interface.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--identity", required=True, help="c5- followed by the 12 lowercase USB serial digits")
    parser.add_argument("--com", required=True, help="C5 USB Serial/JTAG port")
    parser.add_argument("--key", required=True, help="32-byte binary RAM session key file")
    parser.add_argument("--return-to-flash", action="store_true", help="Exit the RAM probe and reboot the C5")
    args = parser.parse_args()
    try:
        print(json.dumps(probe(**vars(args)), indent=2))
    except (ValueError, OSError, RpcError) as error:
        print(json.dumps({"result": "failed", "com": args.com, "targetIo": False, "error": str(error)}))
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
