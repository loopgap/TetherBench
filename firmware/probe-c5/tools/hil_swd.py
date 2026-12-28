"""Read STM32F405 identity and optionally compare existing Flash over CMSIS-DAP.

TCP uses a preconfigured STA session. Direct COM maps the confirmed SWD pair.
Target writes are limited to DP/AP access registers.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import struct
import sys
import time

from client import RpcError
from dap_com import ComInterface
from pyocd_probe import TcpInterface


# f405_motor/Drivers/CMSIS/Device/ST/STM32F4xx/Include/stm32f405xx.h:
# FLASH_BASE, DBGMCU_BASE, UID_BASE, FLASHSIZE_BASE; MDK-ARM/f405_test.uvprojx: STM32F405RGTx, 1 MiB IROM.
FLASH_BASE, FLASH_LIMIT = 0x08000000, 0x08100000
DBGMCU_IDCODE, UID_BASE, FLASH_SIZE = 0xE0042000, 0x1FFF7A10, 0x1FFF7A22
# f405_motor/Drivers/CMSIS/Include/core_cm4.h: SCB_BASE and SCB_Type.CPUID offset zero.
CPUID = 0xE000ED00
# The installed OpenOCD target/stm32f4x.cfg expects this SWD DP IDCODE.
STM32F4_DP_IDCODE = 0x2BA01477


class SwdError(RuntimeError):
    pass


def parse_ihex(text):
    """Return sorted, nonoverlapping Flash segments after checking every record."""
    if len(text) > 5 * 1024 * 1024:
        raise ValueError("HEX exceeds the bounded STM32F405 image size")
    records, base, ended = [], 0, False
    for line_number, raw in enumerate(text.splitlines(), 1):
        line = raw.strip()
        if not line:
            continue
        if ended or not re.fullmatch(r":[0-9a-fA-F]{10,521}", line) or len(line) % 2 != 1:
            raise ValueError("Invalid HEX record at line " + str(line_number))
        wire = bytes.fromhex(line[1:])
        count, address, kind = wire[0], int.from_bytes(wire[1:3], "big"), wire[3]
        if len(wire) != count + 5 or sum(wire) & 0xFF:
            raise ValueError("HEX length or checksum failure at line " + str(line_number))
        data = wire[4:-1]
        if kind == 0:
            start = base + address
            if not count or address + count > 0x10000 or not FLASH_BASE <= start < start + count <= FLASH_LIMIT:
                raise ValueError("HEX data is outside STM32F405 Flash")
            records.append((start, data))
        elif kind == 1:
            if count or address:
                raise ValueError("Invalid HEX EOF record")
            ended = True
        elif kind in (2, 4):
            if count != 2 or address:
                raise ValueError("Invalid HEX extended address record")
            base = int.from_bytes(data, "big") << (4 if kind == 2 else 16)
        elif kind in (3, 5):
            if count != 4 or address:
                raise ValueError("Invalid HEX start address record")
            entry = (int.from_bytes(data[:2], "big") * 16 + int.from_bytes(data[2:], "big")
                     if kind == 3 else int.from_bytes(data, "big"))
            if not FLASH_BASE <= entry < FLASH_LIMIT:
                raise ValueError("HEX entry point is outside STM32F405 Flash")
        else:
            raise ValueError("Unsupported HEX record type " + str(kind))
    if not ended or not records:
        raise ValueError("HEX requires Flash data and a final EOF record")
    segments = []
    for address, data in sorted(records):
        if segments and address < segments[-1][0] + len(segments[-1][1]):
            raise ValueError("Overlapping HEX data")
        if segments and address == segments[-1][0] + len(segments[-1][1]):
            segments[-1][1].extend(data)
        else:
            segments.append((address, bytearray(data)))
    return [(address, bytes(data)) for address, data in segments]


class SwdReader:
    """Strict, single-connection CMSIS-DAP subset; failures never replay a request."""
    def __init__(self, interface, evidence, *, packet_size=1024):
        self.interface, self.evidence = interface, evidence
        self.packet_size = packet_size
        self.safe, self.stopped, self.disconnect_allowed = True, False, False
        self.connected, self.selected = False, None

    def malformed(self, message):
        self.safe = False
        self.stopped = True
        self.disconnect_allowed = False
        raise SwdError(message)

    def exchange(self, request, label):
        if self.stopped and label != "DAP disconnect":
            raise SwdError("The previous DAP result stopped this run")
        if not self.safe:
            raise SwdError("Unknown outcome; no further DAP commands are allowed")
        self.evidence["stage"] = label
        entry = {"operation": label, "request": bytes(request).hex()}
        self.evidence["trace"].append(entry)
        started = time.monotonic()
        try:
            self.interface.write(request)
            response = bytes(self.interface.read())
        except BaseException as error:
            # USB DeviceError and interruption can also leave a request in flight.
            self.safe = False
            self.stopped = True
            self.disconnect_allowed = False
            entry["error"] = str(error)
            raise
        finally:
            entry["elapsedMs"] = round((time.monotonic() - started) * 1000, 3)
        entry["response"] = response.hex()
        if not response or response[0] != request[0]:
            self.malformed("Mismatched CMSIS-DAP response for " + label)
        return response

    def status(self, request, label, expected=0, size=2):
        response = self.exchange(request, label)
        if len(response) != size:
            self.malformed("Invalid response length for " + label)
        if response[1] != expected:
            if response[1] != (0 if request[0] == 2 else 0xFF):
                self.malformed("Invalid response status for " + label)
            self.stopped = True
            self.disconnect_allowed = True
            raise SwdError(label + " rejected: " + response.hex())
        return response

    def info(self, selector):
        response = self.exchange(bytes((0, selector)), "DAP INFO " + hex(selector))
        if len(response) < 2 or response[1] != len(response) - 2:
            self.malformed("Invalid DAP INFO length")
        return response[2:]

    def transfer(self, operations, label):
        if not 1 <= len(operations) <= 65:
            raise ValueError("DAP transfer count is out of bounds")
        packet = bytearray((5, 0, len(operations)))
        for ap, address, value in operations:
            if address not in (0, 4, 8, 12):
                raise ValueError("Invalid DP/AP register address")
            packet.append(int(ap) | (2 if value is None else 0) | address)
            if value is not None:
                packet.extend(struct.pack("<I", value))
        response = self.exchange(packet, label)
        if len(response) < 3 or response[1] > len(operations):
            self.malformed("Invalid DAP transfer header")
        completed, ack = response[1:3]
        reads = sum(value is None for _, _, value in operations[:completed])
        valid_lengths = {3 + 4 * reads}
        if completed and operations[completed - 1][0] and operations[completed - 1][2] is None:
            valid_lengths.add(3 + 4 * (reads - 1))
        if ack != 1:
            if ack not in (2, 4, 8) or len(response) not in valid_lengths:
                self.malformed("Malformed DAP failure response")
            self.stopped = True
            self.disconnect_allowed = True
            raise SwdError("DAP transfer failed: ACK=" + hex(ack) + ", completed=" + str(completed))
        expected_reads = sum(value is None for _, _, value in operations)
        if completed != len(operations) or len(response) != 3 + 4 * expected_reads:
            self.malformed("Incomplete DAP transfer or invalid payload length")
        # CMSIS-DAP DAP.c drains posted AP reads with RDBUFF; returned AP words are already current.
        return list(struct.unpack("<" + "I" * expected_reads, response[3:]))

    def read_dp(self, address):
        return self.transfer([(False, address, None)], "DP read " + hex(address))[0]

    def write_dp(self, address, value):
        if address not in (4, 8):
            raise ValueError("Only DP CTRL/STAT and SELECT writes are allowed")
        self.transfer([(False, address, value)], "DP write " + hex(address))

    def select(self, bank):
        if self.selected != bank:
            self.write_dp(8, bank)
            self.selected = bank

    def read_ap(self, address):
        self.select(address & 0xF0)
        return self.transfer([(True, address & 12, None)], "AP0 read " + hex(address))[0]

    def write_ap(self, address, value):
        if address not in (0, 4):
            raise ValueError("Only AP CSW and TAR writes are allowed")
        self.select(0)
        self.transfer([(True, address, value)], "AP0 write " + hex(address))

    def read_words(self, address, count):
        if address % 4 or not 1 <= count <= 64 or address + 4 * count > 0x100000000:
            raise ValueError("Unaligned or oversized memory read")
        self.select(0)
        words = []
        while count:
            batch = min(count, (0x400 - (address & 0x3FF)) // 4)
            words.extend(self.transfer([(True, 4, address)] + [(True, 12, None)] * batch,
                                       "memory read " + hex(address) + " words=" + str(batch)))
            address, count = address + 4 * batch, count - batch
        return words

    def read_bytes(self, address, count):
        if not 1 <= count <= 256:
            raise ValueError("Memory byte read is out of bounds")
        start, end = address & ~3, (address + count + 3) & ~3
        result = bytearray()
        for current in range(start, end, 256):
            words = self.read_words(current, min(64, (end - current) // 4))
            result.extend(struct.pack("<" + "I" * len(words), *words))
        return bytes(result[address - start:address - start + count])

    def connect(self, hz, full_dap=False, *, combine_swj=False):
        if full_dap:
            self.evidence["fullDap"] = {}
        capabilities, packet_count, packet_size = self.info(0xF0), self.info(0xFE), self.info(0xFF)
        if (not capabilities or not capabilities[0] & 1 or packet_count != b"\x01"
                or packet_size != struct.pack("<H", self.packet_size)):
            raise SwdError("Unexpected C5 CMSIS-DAP capabilities or packet bounds")
        self.evidence["dap"] = {"capabilities": capabilities.hex(), "packetCount": 1, "packetSize": self.packet_size}
        if full_dap:
            if (capabilities != b"\x31\x00" or self.info(1) != b"TetherBench\0" or
                    self.info(2) != b"C5 wireless CMSIS-DAP\0" or self.info(4) != b"2.1.2\0"):
                raise SwdError("Full DAP vectors require the TetherBench C5 CMSIS-DAP 2.1.2 profile")
            self.status(b"\x01\x00\x01", "DAP HostStatus debugger connected")
        self.status(b"\x02\x01", "SWD connect", 1)
        self.connected = True
        self.evidence["targetIo"] = True
        # pyocd 0.46.1 probe/pydapaccess/cmsis_dap_core.py: clock, transfer_configure, swd_configure.
        self.status(b"\x11" + struct.pack("<I", hz), "SWJ clock")
        self.status(b"\x04\x02\x00\x00\x00\x00", "transfer configure without retries")
        self.status(b"\x13\x00", "SWD turnaround configure")
        if full_dap:
            pins = self.exchange(b"\x10\x00\x00\x00\x00\x00\x00", "DAP SWJ_Pins read only")
            if len(pins) != 2 or pins[1] & ~0x83 != 0x20:  # C5 nTRST fixed high, TDI/TDO low.
                self.malformed("Invalid C5 SWJ_Pins response")
            self.evidence["fullDap"]["swjPinState"] = pins[1]
            # Sample before the normal line reset so no partial request reaches the first DP read.
            sample = self.status(b"\x1d\x01\x88", "DAP SWD_Sequence input", size=3)
            self.evidence["fullDap"]["swdInputSample"] = sample[2]
        # pyocd 0.46.1 probe/swj.py switch_to_swd(): line reset, 0xe79e LSB first, line reset, idle.
        sequence = (b"\xff" * 7, b"\x9e\xe7", b"\xff" * 7, b"\x00")
        # Keep all 136 cycles on the STA without three wireless gaps during P4 USB setup.
        if combine_swj:
            sequence = (b"".join(sequence),)
        for data in sequence:
            bits = len(data) * 8
            self.status(bytes((0x12, bits)) + data, "SWJ sequence " + str(bits))

    def verify_full_dap(self):
        self.status(b"\x09\x01\x00", "DAP Delay one microsecond")
        # C5 DAP_config.h defines RESET_TARGET() as 0, with no physical pulse.
        reset = self.status(b"\x0a", "DAP ResetTarget stub", size=3)
        if reset[2] != 0:
            self.malformed("Unexpected ResetTarget execution flag")
        self.evidence["fullDap"]["resetTargetExecuted"] = False

        # The Arm WriteABORT handler omits the SWD ACK. Check DP access immediately afterwards.
        self.status(b"\x08\x00\x00\x00\x00\x00", "DAP WriteABORT zero")
        response = self.exchange(b"\x06\x00\x02\x00\x02", "DAP TransferBlock DP IDCODE")
        if len(response) < 4:
            self.malformed("Truncated DAP TransferBlock header")
        completed, ack = struct.unpack_from("<HB", response, 1)
        if completed > 2 or len(response) != 4 + 4 * completed:
            self.malformed("Invalid DAP TransferBlock count or payload length")
        if ack in (2, 4, 8) and completed < 2:
            self.stopped = self.disconnect_allowed = True
            raise SwdError("DAP TransferBlock failed: ACK=" + hex(ack) + ", completed=" + str(completed))
        if ack != 1 or completed != 2:
            self.malformed("Invalid DAP TransferBlock completion")
        if response[4:] != struct.pack("<II", STM32F4_DP_IDCODE, STM32F4_DP_IDCODE):
            self.stopped = self.disconnect_allowed = True
            raise SwdError("DAP TransferBlock DP IDCODE differs from the identified target")

        batch = b"\x7f\x03\x00\xff\x01\x00\x00\x09\x01\x00"
        expected = b"\x7f\x03\x00\x02" + struct.pack("<H", self.packet_size) + b"\x01\x00\x09\x00"
        if self.exchange(batch, "DAP ExecuteCommands INFO/HostStatus/Delay") != expected:
            self.malformed("Invalid DAP ExecuteCommands response")

    def identify_target(self, power_clock=None):
        dp_id = self.read_dp(0)
        self.evidence["dpIdcode"] = hex(dp_id)
        if dp_id != STM32F4_DP_IDCODE:
            raise SwdError("The connected DP does not match the STM32F4 SWD target")
        self.select(0)
        # pyocd 0.46.1 coresight/dap.py: power_up_debug() and MASKLANE/TRNNORMAL.
        self.write_dp(4, 0x50000F00)
        now = power_clock or time.monotonic
        started = now()
        deadline = started + 15
        power_samples = self.evidence["powerStatus"] = []
        acknowledged = False
        for _ in range(20):
            if now() >= deadline:
                break
            status = self.read_dp(4)
            power_samples.append(hex(status))
            if status & 0xB2:
                raise SwdError("DP reports a sticky error; no recovery or retry was sent")
            acknowledged = status & 0xA0000000 == 0xA0000000
            if acknowledged:
                break
        finished = now()
        if finished >= deadline:
            self.evidence["powerTimeoutMs"] = round((finished - started) * 1000, 3)
            raise SwdError("DP power acknowledgement deadline expired")
        if not acknowledged:
            raise SwdError("DP debug/system power acknowledgement was not received")
        ap_id = self.read_ap(0xFC)
        self.evidence["ap0Idr"] = hex(ap_id)
        # pyocd 0.46.1 coresight/ap.py: Cortex-M3/M4 AHB-AP IDR, CSW fields, MSTRTYPE bit 29.
        if ap_id & 0x0FFFFFFF != 0x04770011:
            raise SwdError("AP0 is not the expected Cortex-M3/M4 AHB MEM-AP")
        original_csw = self.read_ap(0)
        if not original_csw & 0x40:
            raise SwdError("AP0 memory access is disabled")
        csw = (original_csw & ~0x0F000037) | 0x23000012
        self.write_ap(0, csw)
        self.evidence["apCsw"] = {"before": hex(original_csw), "configured": hex(csw)}
        actual_csw = self.read_ap(0)
        if actual_csw & 0x2F000037 != csw & 0x2F000037:
            raise SwdError("AP0 CSW did not accept the requested 32-bit read configuration")
        cpuid = self.read_words(CPUID, 1)[0]
        self.evidence["cpuid"] = hex(cpuid)
        if cpuid & 0xFF0FFFF0 != 0x410FC240:
            raise SwdError("CPUID does not identify an Arm Cortex-M4")
        device_id = self.read_words(DBGMCU_IDCODE, 1)[0]
        self.evidence["dbgMcu"] = {"idcode": hex(device_id), "deviceId": hex(device_id & 0xFFF),
                                   "revision": hex(device_id >> 16)}
        # f405_motor/Drivers/STM32F4xx_HAL_Driver/Inc/stm32f4xx_ll_system.h: F405/407/415/417 DEV_ID=0x413.
        if device_id & 0xFFF != 0x413:
            raise SwdError("DBGMCU does not identify the STM32F405/407/415/417 family")
        uid = self.read_bytes(UID_BASE, 12)
        self.evidence["uid"] = uid.hex()
        if uid in (bytes(12), b"\xff" * 12):
            raise SwdError("Target UID is empty or erased")
        flash_kib = self.read_words(FLASH_SIZE & ~3, 1)[0] >> 16
        self.evidence["flashKiB"] = flash_kib
        if flash_kib != 1024:
            raise SwdError("Target Flash size differs from the STM32F405RG project")
        vectors = self.read_words(FLASH_BASE, 8)
        self.evidence["vectors"] = [hex(value) for value in vectors]
        stack, reset = vectors[:2]
        if stack % 8 or not 0x20000000 <= stack <= 0x20020000:
            raise SwdError("Initial vector stack does not match the project SRAM")
        if not reset & 1 or not FLASH_BASE <= reset & ~1 < FLASH_BASE + flash_kib * 1024:
            raise SwdError("Reset vector does not point to Thumb code in target Flash")
        return flash_kib


def compare_flash(reader, segments, flash_kib):
    expected_hash, actual_hash, count = hashlib.sha256(), hashlib.sha256(), 0
    for address, data in segments:
        if not FLASH_BASE <= address < address + len(data) <= FLASH_BASE + flash_kib * 1024:
            raise ValueError("HEX exceeds the identified target Flash")
        for offset in range(0, len(data), 256):
            expected = data[offset:offset + 256]
            actual = reader.read_bytes(address + offset, len(expected))
            if actual != expected:
                mismatch = next(index for index, pair in enumerate(zip(expected, actual)) if pair[0] != pair[1])
                raise SwdError("Flash differs from HEX at " + hex(address + offset + mismatch))
            count += len(expected)
            expected_hash.update(expected)
            actual_hash.update(actual)
    return {"byteIdentical": True, "comparedBytes": count, "expectedSha256": expected_hash.hexdigest(),
            "targetSha256": actual_hash.hexdigest(),
            "ranges": [{"start": hex(address), "endExclusive": hex(address + len(data))} for address, data in segments]}


def verify(identity, port, hz=1000000, hex_path=None, interface_factory=TcpInterface, duration_seconds=0,
           full_dap=False, *, native_usb=None, com=None, key=None, swd_f405=False, power_clock=None):
    """Own TCP and COM sessions. The caller manages an existing 512-byte native USB interface."""
    evidence = {"result": "failed", "identity": identity, "clockHzConfigured": hz, "targetIo": False,
                "applicationWrites": False, "haltRequested": False, "resetRequested": False,
                "stage": "input validation", "trace": [], "disconnect": "not connected"}
    reader = interface = None
    try:
        if type(hz) is not int or not 1000 <= hz <= 4000000:
            raise ValueError("SWD clock must be 1000..4000000 Hz")
        if type(duration_seconds) is not int or not 0 <= duration_seconds <= 1800:
            raise ValueError("Duration must be 0 or an integer in 1..1800 seconds")
        if duration_seconds and hex_path is None:
            raise ValueError("A HEX file is required for a timed stability check")
        segments = None
        if hex_path is not None:
            path = Path(hex_path)
            if path.stat().st_size > 5 * 1024 * 1024:
                raise ValueError("HEX file is too large")
            segments = parse_ihex(path.read_text(encoding="ascii"))
        if type(full_dap) is not bool:
            raise ValueError("Full DAP mode must be explicitly enabled with a boolean")
        if com is not None:
            if not com or port is not None or native_usb is not None or not key or swd_f405 is not True:
                raise ValueError("Select --com alone and provide --key and explicit --swd-f405 confirmation")
            interface = ComInterface(identity, com, key)
            evidence["com"] = com
            evidence["stage"] = "COM preflight and lease"
            evidence["before"] = interface.open()
            evidence["stage"] = "COM SWD configuration"
            interface.configure_swd(hz)
            evidence["pins"] = [9, 8]
            reader = SwdReader(interface, evidence)
        elif key is not None or swd_f405 is not False:
            raise ValueError("--key and --swd-f405 require --com")
        elif native_usb is None:
            interface = interface_factory(identity, port)
            reader = SwdReader(interface, evidence)
            evidence["stage"] = "TCP open"
            interface.open()
        else:
            reader = SwdReader(native_usb, evidence, packet_size=512)
        reader.connect(hz, full_dap, combine_swj=native_usb is not None)
        flash_kib = reader.identify_target(power_clock)
        if segments is not None:
            stability = None
            if duration_seconds:
                started = time.monotonic()
                stability = evidence["stability"] = {"requestedSeconds": duration_seconds, "elapsedSeconds": 0,
                                                       "completedPasses": 0, "comparedBytesTotal": 0}
            try:
                while True:
                    evidence["hexComparison"] = compare_flash(reader, segments, flash_kib)
                    if stability is None:
                        break
                    stability["completedPasses"] += 1
                    stability["comparedBytesTotal"] += evidence["hexComparison"]["comparedBytes"]
                    if time.monotonic() - started >= duration_seconds:
                        break
            finally:
                if stability is not None:
                    stability["elapsedSeconds"] = round(time.monotonic() - started, 3)
        if full_dap:
            reader.verify_full_dap()
        evidence["result"] = "passed"
    except (OSError, ValueError, RpcError, SwdError) as error:
        evidence["error"] = str(error)
        evidence["failedStage"] = evidence["stage"]
    finally:
        if reader and reader.connected:
            if reader.safe:
                try:
                    reader.status(b"\x03", "DAP disconnect")
                    evidence["disconnect"] = "acknowledged"
                except (OSError, ValueError, RpcError, SwdError) as error:
                    evidence["result"], evidence["disconnect"] = "failed", "unconfirmed"
                    evidence["disconnectError"] = str(error)
            else:
                evidence["disconnect"] = "not sent after unknown outcome"
        if interface:
            try:
                if com is not None and reader and reader.safe:
                    evidence["after"] = interface.release()
                    evidence["configCleared"] = True
            except (OSError, ValueError, RpcError) as error:
                reader.safe = False
                evidence["result"], evidence["releaseError"] = "failed", str(error)
            finally:
                interface.close()
        evidence["outcomeKnown"] = reader.safe if reader else interface is None
        if "fullDap" in evidence:
            evidence["fullDap"]["result"] = evidence["result"]
            evidence["fullDap"]["opcodesSent"] = sorted({entry["request"][:2] for entry in evidence["trace"]})
    return evidence


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--identity", required=True, help="Gateway STA profile ID or c5-<USB serial> for COM")
    endpoint = parser.add_mutually_exclusive_group(required=True)
    endpoint.add_argument("--port", type=int, help="Existing loopback DAP adapter port")
    endpoint.add_argument("--com", help="Direct C5 USB Serial/JTAG port")
    parser.add_argument("--key", help="32-byte direct COM session key")
    parser.add_argument("--swd-f405", action="store_true",
                        help="Explicitly confirm the verified F405 mapping [SWCLK,SWDIO]=[9,8]")
    parser.add_argument("--hz", type=int, default=1000000)
    parser.add_argument("--hex", dest="hex_path", help="Compare existing Flash; never program it")
    parser.add_argument("--duration-seconds", type=int, default=0,
                        help="Repeat complete HEX comparisons for 1..1800 seconds; 0 compares once")
    parser.add_argument("--full-dap", action="store_true",
                        help="Test all C5 opcodes, including the verified C5 ResetTarget stub, on a wired F405")
    args = parser.parse_args()
    result = verify(**vars(args))
    print(json.dumps(result, indent=2))
    return 0 if result["result"] == "passed" else 1


if __name__ == "__main__":
    sys.exit(main())
