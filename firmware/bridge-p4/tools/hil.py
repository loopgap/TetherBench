"""Exercise P4 CDC to AP C5 locally; this tool never joins Wi-Fi."""

import argparse
import json
import secrets
import struct
import time
import zlib

FRAME_SIZE = 1024
DATA_MAX = 1000
MESSAGE_MAX = 4120
RESPONSE = 0x8000
TBLK_HEADER = struct.Struct("<4sBBHIHHHH")
TBC5_HEADER = struct.Struct("<4sBBHIIQ")
STATUS = ("OK", "INVALID", "BUSY", "OFFLINE", "TIMEOUT", "UNAUTHORIZED", "SEQUENCE", "IO")


def encode_frame(op, sequence, total=0, offset=0, data=b""):
    data = bytes(data)
    if not 1 <= sequence <= 0xFFFFFFFF or not 1 <= op <= 5 or len(data) > DATA_MAX:
        raise ValueError("Invalid TBLK request")
    read_request = op == 4 and total == 0 and not data and 0 <= offset <= MESSAGE_MAX
    if not 0 <= total <= MESSAGE_MAX or (not read_request and not 0 <= offset <= total) or len(data) > total - min(offset, total):
        raise ValueError("Invalid TBLK fragment bounds")
    wire = bytearray(FRAME_SIZE)
    TBLK_HEADER.pack_into(wire, 0, b"TBLK", 1, op, 0, sequence, total, offset, len(data), 0)
    wire[20:20 + len(data)] = data
    struct.pack_into("<I", wire, 1020, zlib.crc32(wire[:1020]))
    return bytes(wire)


def decode_frame(wire):
    if len(wire) != FRAME_SIZE or zlib.crc32(wire[:1020]) != struct.unpack_from("<I", wire, 1020)[0]:
        raise ValueError("Invalid TBLK frame size or CRC")
    magic, version, op, flags, sequence, total, offset, length, reserved = TBLK_HEADER.unpack_from(wire)
    read_request = op == 4 and flags == 0 and total == 0 and length == 0 and offset <= MESSAGE_MAX
    if (magic != b"TBLK" or version != 1 or not 1 <= op <= 5 or not sequence or reserved
            or flags & 0x7F00 or (flags & RESPONSE and (flags & 0xFF) > 7)
            or not (flags & RESPONSE) and flags or length > DATA_MAX or total > MESSAGE_MAX
            or not read_request and offset > total or length > total - min(offset, total) or any(wire[20 + length:1020])):
        raise ValueError("Invalid TBLK frame fields")
    return {"op": op, "flags": flags, "sequence": sequence, "total": total,
            "offset": offset, "data": wire[20:20 + length]}


class Bridge:
    def __init__(self, port, timeout=8.0):
        import serial

        self.port = serial.Serial(port=None, baudrate=115200, timeout=0)
        self.port.dtr = False
        self.port.rts = False
        self.port.port = port
        self.port.open()
        self.timeout = timeout

    def close(self):
        self.port.close()

    def exchange(self, op, sequence, total=0, offset=0, data=b""):
        self.port.write(encode_frame(op, sequence, total, offset, data))
        self.port.flush()
        wire = bytearray()
        deadline = time.monotonic() + self.timeout
        while len(wire) < FRAME_SIZE and time.monotonic() < deadline:
            wire.extend(self.port.read(FRAME_SIZE - len(wire)))
            if not wire:
                time.sleep(0.002)
        if len(wire) != FRAME_SIZE:
            raise TimeoutError("P4 CDC response timed out; write result may be unknown")
        response = decode_frame(bytes(wire))
        if response["op"] != op or response["sequence"] != sequence or not response["flags"] & RESPONSE:
            raise ValueError("Unexpected P4/C5 response; do not replay the write")
        status = response["flags"] & 0xFF
        if status:
            raise RuntimeError(f"P4/C5 request failed: {STATUS[status] if status < len(STATUS) else status}")
        return response

    def ping(self):
        sequence = secrets.randbelow(0xFFFFFFFF) + 1
        response = self.exchange(1, sequence)
        if response["total"] != 8 or response["offset"] != 0 or len(response["data"]) != 8:
            raise ValueError("Invalid AP PING diagnostics")
        role, profile, ready, channel, rssi, *reserved = response["data"]
        if role != 1 or ready != 1 or any(reserved):
            raise ValueError("SPI peer is not a ready AP C5 with the expected profile")
        return {"role": "AP C5", "linkProfile": profile, "wifiReady": bool(ready),
                "channel": channel, "rssiDbm": struct.unpack("b", bytes((rssi,)))[0]}

    def local_info(self):
        request_id = secrets.randbits(32) or 1
        sequence = secrets.randbits(32) or 1
        rpc = TBC5_HEADER.pack(b"TBC5", 1, 1, 0, request_id, 0, 0)
        total = len(rpc)
        for offset in range(0, total, DATA_MAX):
            fragment = rpc[offset:offset + DATA_MAX]
            ack = self.exchange(2, sequence, total, offset, fragment)
            if ack["total"] != total or ack["offset"] != offset + len(fragment) or ack["data"]:
                raise ValueError("Invalid LOCAL_WRITE acknowledgement")
        result = bytearray()
        total = None
        while total is None or len(result) < total:
            response = self.exchange(4, sequence, offset=len(result))
            if response["offset"] != len(result) or len(response["data"]) > DATA_MAX:
                raise ValueError("Invalid READ fragment")
            if total is None:
                total = response["total"]
                if total < TBC5_HEADER.size or total > MESSAGE_MAX:
                    raise ValueError("Invalid TBC5 response size")
            if response["total"] != total or not response["data"] and len(result) < total:
                raise ValueError("Incomplete TBC5 response")
            result.extend(response["data"])
        magic, version, op, flags, reply_id, size, lease = TBC5_HEADER.unpack_from(result)
        if (magic != b"TBC5" or version != 1 or op != 1 or not flags & RESPONSE or flags & 0x7F00
                or reply_id != request_id or lease or size != len(result) - TBC5_HEADER.size):
            raise ValueError("Invalid TBC5 INFO response")
        released = self.exchange(5, sequence)
        if released["total"] or released["offset"] or released["data"]:
            raise ValueError("Invalid completed RPC cancellation")
        if flags & 0xFF:
            raise RuntimeError(f"AP INFO failed: {flags & 0xFF}")
        return json.loads(result[TBC5_HEADER.size:])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", required=True, help="P4 CDC port, normally COM10")
    parser.add_argument("--timeout", type=float, default=8.0)
    args = parser.parse_args()
    if not 6 <= args.timeout <= 30:
        parser.error("--timeout must be from 6 through 30 seconds")
    bridge = Bridge(args.port, args.timeout)
    try:
        result = {"p4": "connected", "ap": bridge.ping(), "info": bridge.local_info()}
    finally:
        bridge.close()
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
