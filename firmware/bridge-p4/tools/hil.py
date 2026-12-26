"""Exercise P4 CDC to AP C5 locally; this tool never joins Wi-Fi."""

import argparse
import json
import os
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
NATIVE_USB_ID = (0x303A, 0x4021)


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


def _port_key(path):
    if os.name == "nt":
        return os.path.normcase(path).removeprefix("\\\\.\\")
    return os.path.realpath(path)


class Bridge:
    def __init__(self, port, timeout=8.0, *, native=False):
        import serial
        from serial.tools import list_ports

        requested = _port_key(port)
        selected = next((item for item in list_ports.comports() if _port_key(item.device) == requested), None)
        if selected is None:
            raise ValueError(f"Port {port} is not currently enumerated")
        if (selected.vid, selected.pid) == (0x303A, 0x1001):
            raise ValueError(f"{port} is USB Serial/JTAG; select the P4 application CDC port")
        if native and (selected.vid, selected.pid) != NATIVE_USB_ID:
            vid, pid = NATIVE_USB_ID
            raise ValueError(f"{port} must be the P4 CDC interface {vid:04X}:{pid:04X}")

        self.serial_number = selected.serial_number
        # A full reply wakes the reader immediately. Idle reads recheck the deadline every 20 ms.
        self.port = serial.Serial(port=None, baudrate=115200, timeout=0.020, write_timeout=timeout)
        if native:
            self.port.exclusive = True
        self.port.dtr = native
        self.port.rts = False
        self.port.port = selected.device
        self.port.open()
        self.timeout = timeout

    def close(self):
        try:
            if self.port.is_open and self.port.dtr:
                # A CDC line-state change revokes the native binding even if CLOSE timed out.
                self.port.dtr = False
        finally:
            self.port.close()

    def exchange_wire(self, request):
        deadline = time.monotonic() + self.timeout
        if self.port.write(request) != len(request):
            raise TimeoutError("Incomplete P4 CDC write; do not replay the request")
        wire = bytearray()
        while len(wire) < len(request) and time.monotonic() < deadline:
            wire.extend(self.port.read(len(request) - len(wire)))
        if len(wire) != len(request) or time.monotonic() >= deadline:
            raise TimeoutError("P4 CDC response timed out; write result may be unknown")
        return bytes(wire)

    def exchange(self, op, sequence, total=0, offset=0, data=b""):
        response = decode_frame(self.exchange_wire(encode_frame(op, sequence, total, offset, data)))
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
        role, profile, ready, channel, rssi, *reserved = struct.unpack("<4Bb3B", response["data"])
        if role != 1 or profile != 1 or ready != 1 or not channel or not -127 <= rssi <= 0 or any(reserved):
            raise ValueError("SPI peer is not a ready AP C5 with the expected profile")
        return {"role": "AP C5", "linkProfile": profile, "wifiReady": bool(ready),
                "channel": channel, "rssiDbm": rssi}

    def local_info(self):
        return json.loads(self.rpc(1))

    def rpc(self, op, payload=b"", *, peer=False, lease=0):
        """Issue one C5 RPC over the local AP or its provisioned STA route."""
        if not 1 <= op <= 255 or len(payload) > MESSAGE_MAX - TBC5_HEADER.size:
            raise ValueError("Invalid C5 opcode or payload length")
        if type(lease) is not int or not 0 <= lease < 1 << 64:
            raise ValueError("Invalid C5 lease")
        request_id = secrets.randbits(32) or 1
        sequence = secrets.randbits(32) or 1
        rpc = TBC5_HEADER.pack(b"TBC5", 1, op, 0, request_id, len(payload), lease) + payload
        total = len(rpc)
        for offset in range(0, total, DATA_MAX):
            fragment = rpc[offset:offset + DATA_MAX]
            ack = self.exchange(3 if peer else 2, sequence, total, offset, fragment)
            if ack["total"] != total or ack["offset"] != offset + len(fragment) or ack["data"]:
                raise ValueError("Invalid TBLK write acknowledgement")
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
        magic, version, reply_op, flags, reply_id, size, reply_lease = TBC5_HEADER.unpack_from(result)
        if (magic != b"TBC5" or version != 1 or reply_op != op or not RESPONSE <= flags <= RESPONSE + 10
                or reply_id != request_id or reply_lease != lease or size != len(result) - TBC5_HEADER.size):
            raise ValueError("Invalid TBC5 response")
        released = self.exchange(5, sequence)
        if released["total"] or released["offset"] or released["data"]:
            raise ValueError("Invalid completed RPC cancellation")
        if flags & 0xFF:
            raise RuntimeError(f"C5 opcode {op} failed with status {flags & 0xFF}")
        return bytes(result[TBC5_HEADER.size:])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", required=True, help="Currently enumerated P4 application CDC port")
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
