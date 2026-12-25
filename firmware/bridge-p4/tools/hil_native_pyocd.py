"""Check the P4 Bulk interface for native_dap.py. A leased F405 session can run all C5 commands."""

import argparse
import json
from pathlib import Path
import re
import sys

from hil import NATIVE_USB_ID


PYOCD_VERSION = "0.46.1"
C5_OPCODES = "00 01 02 03 04 05 06 08 09 0a 10 11 12 13 1d 7f".split()


def check_serial(serial):
    if not isinstance(serial, str) or not re.fullmatch(r"[0-9A-Fa-f]{12}", serial):
        raise ValueError("Native pyOCD requires the P4 CDC's 12-digit USB serial number")


def _verify_swd(identity, interface, *, power_clock=None):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "probe-c5/tools"))
    try:
        import hil_swd
    finally:
        sys.path.pop(0)
    return hil_swd.verify(identity, None, full_dap=True, native_usb=interface, power_clock=power_clock)


def _check_trace(swd):
    """Reconstruct the F405 report from recorded replies only, without touching USB."""
    trace = swd.get("trace")
    if not isinstance(trace, list) or not trace:
        raise ValueError("Missing native F405 DAP trace")
    timeout = swd.get("powerTimeoutMs", 0)
    if type(timeout) not in (int, float) or not 0 <= timeout < float("inf"):
        raise ValueError("Invalid native F405 DP power timeout")

    class RecordedUsb:
        position = 0
        elapsed_ms = None

        def power_clock(self):
            if self.elapsed_ms is None:
                self.elapsed_ms = 0
            elif self.position == len(trace) - 1:
                # The interval before Disconnect includes scheduling gaps between DP reads.
                self.elapsed_ms = max(self.elapsed_ms, timeout)
            return self.elapsed_ms / 1000

        def write(self, request):
            row = trace[self.position] if self.position < len(trace) else None
            if not isinstance(row, dict) or row.get("request") != request.hex():
                raise ValueError("Unexpected native F405 DAP request or order")
            self.position += 1
            elapsed = row.get("elapsedMs")
            if type(elapsed) not in (int, float) or not 0 <= elapsed < float("inf"):
                raise ValueError("Invalid native F405 DAP timing")
            if self.elapsed_ms is not None:
                self.elapsed_ms += elapsed
            self.response = row.get("response")

        def read(self):
            if not isinstance(self.response, str) or not 2 <= len(self.response) <= 2 * 512:
                raise ValueError("Invalid native F405 DAP response")
            return bytes.fromhex(self.response)

    usb = RecordedUsb()
    checked = _verify_swd(swd["identity"], usb, power_clock=usb.power_clock)
    if not checked["outcomeKnown"] or checked["result"] != swd["result"] or len(checked["trace"]) != len(trace):
        raise ValueError("Incomplete or inconsistent native F405 DAP trace")
    for actual, recorded in zip(checked["trace"], trace):
        actual["elapsedMs"] = recorded["elapsedMs"]
    return checked


def check_result(result, serial, *, swd_sta_id=None):
    expected = {"pyocd": PYOCD_VERSION, "serial": serial, "interface": 2, "out": 0x03, "in": 0x83,
                "packetCount": 1, "packetSize": 512, "protocolVersion": [2, 1, 2], "capabilities": 0x31,
                "vendor": "TetherBench", "product": "C5 wireless CMSIS-DAP", "targetIo": False}
    if swd_sta_id:
        swd = result.get("swd") if isinstance(result, dict) else None
        if isinstance(swd, dict) and swd.get("outcomeKnown") is False:
            raise ValueError(f"Unknown F405 SWD outcome at {swd.get('failedStage', swd.get('stage'))}")
        if (not isinstance(swd, dict) or swd.get("identity") != swd_sta_id
                or type(swd.get("clockHzConfigured")) is not int or swd["clockHzConfigured"] != 1_000_000
                or swd.get("outcomeKnown") is not True or type(swd.get("targetIo")) is not bool
                or swd.get("disconnect") != ("acknowledged" if swd["targetIo"] else "not connected")
                or any(swd.get(key) is not False for key in ("applicationWrites", "haltRequested", "resetRequested"))):
            raise ValueError("Unconfirmed native F405 SWD result or disconnect")
        full = swd.get("fullDap")
        if not isinstance(full, dict) or full.get("result") != swd.get("result"):
            raise ValueError("Missing native F405 command results")
        if swd.get("result") == "passed":
            if full.get("opcodesSent") != C5_OPCODES or full.get("resetTargetExecuted") is not False:
                raise ValueError("Incomplete native F405 DAP coverage")
        elif swd.get("result") != "failed" or not swd.get("failedStage"):
            raise ValueError("Invalid native F405 DAP result")
        # A known failure also authorizes CLOSE, so verify its evidence before releasing the lease.
        expected.update(targetIo=swd["targetIo"], swd=_check_trace(swd))
    # Python equality accepts True == 1 and 512.0 == 512. Require the exact JSON field types.
    if json.dumps(result, sort_keys=True, allow_nan=False) != json.dumps(expected, sort_keys=True, allow_nan=False):
        raise ValueError("Unexpected native CMSIS-DAP v2 interface or C5 DAP_Info response")


def find_interface(serial):
    check_serial(serial)
    import pyocd
    from pyocd.probe.pydapaccess.interface.pyusb_v2_backend import PyUSBv2

    if pyocd.__version__ != PYOCD_VERSION:
        raise RuntimeError(f"Use the validated pyOCD {PYOCD_VERSION} environment")
    # PyUSBv2.open() looks up the device by serial alone, so duplicates are ambiguous across all VID/PIDs.
    matches = [item for item in PyUSBv2.get_all_connected_interfaces() if item.serial_number == serial]
    if len(matches) != 1 or (matches[0].vid, matches[0].pid) != NATIVE_USB_ID:
        raise RuntimeError(f"Expected one 303A:4021 CMSIS-DAP v2 device with USB serial {serial}")
    return matches[0]


def check_interface(interface, serial):
    device = interface.dev
    if ((device.idVendor, device.idProduct) != NATIVE_USB_ID or device.serial_number != serial
            or interface.intf_number != 2 or interface.ep_swo is not None
            or (interface.ep_out.bEndpointAddress, interface.ep_in.bEndpointAddress) != (3, 0x83)
            or interface.ep_out.wMaxPacketSize != 512 or interface.ep_in.wMaxPacketSize != 512):
        raise ValueError("Opened an unexpected USB device or endpoint layout")


def verify(serial, *, swd_sta_id=None):
    if swd_sta_id is not None and not re.fullmatch(r"c5-[0-9a-f]{12}", swd_sta_id):
        raise ValueError("Expected the verified STA hardware identity")
    interface = find_interface(serial)
    from pyocd.probe.pydapaccess.dap_access_api import DAPAccessIntf
    from pyocd.probe.pydapaccess.dap_access_cmsis_dap import DAPAccessCMSISDAP

    access = DAPAccessCMSISDAP(serial, interface=interface)
    try:
        access.open()
        check_interface(interface, serial)
        ids = DAPAccessIntf.ID
        result = {"pyocd": PYOCD_VERSION, "serial": interface.dev.serial_number,
                  "interface": interface.intf_number, "out": interface.ep_out.bEndpointAddress,
                  "in": interface.ep_in.bEndpointAddress, "packetCount": access.identify(ids.MAX_PACKET_COUNT),
                  "packetSize": access.identify(ids.MAX_PACKET_SIZE), "protocolVersion": list(access.protocol_version),
                  "capabilities": access.identify(ids.CAPABILITIES), "vendor": access.identify(ids.VENDOR),
                  "product": access.identify(ids.PRODUCT), "targetIo": False}
        check_result(result, serial)
        if swd_sta_id:
            result["swd"] = _verify_swd(swd_sta_id, interface)
            result["targetIo"] = result["swd"]["targetIo"]
        return result
    finally:
        # pyOCD marks access open only after its initial DAP_Info queries have completed.
        if access.is_open:
            access.close()
        elif not interface.closed:
            interface.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--serial", required=True)
    parser.add_argument("--swd-f405", metavar="STA_ID", help="Use only within native_dap.py's verified SWD session")
    args = parser.parse_args()
    report = verify(args.serial, swd_sta_id=args.swd_f405)
    print(json.dumps(report))
    if args.swd_f405 and report["swd"]["result"] != "passed":
        raise SystemExit(1)
