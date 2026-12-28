"""Capture a C5 SoftAP and one or two STAs in one read-only serial window."""

import argparse
from contextlib import ExitStack, closing
import os
from datetime import datetime, timezone
import json
import pathlib
import re
import time

from verify_two_c5_link import report_failure, verify_logs

ROOT = pathlib.Path(__file__).resolve().parents[1]
DEFAULT_OUTPUT = ROOT / ".local"
TERMINAL = re.compile(rb"\bhil: (?:TCP (?:in)?complete|ICMP incomplete)(?:\x1b\[0m)?\r?\n")


def _open_read_only(serial_module, name):
    port = serial_module.Serial()
    port.baudrate = 115200
    port.timeout = 0
    port.dtr = False
    port.rts = False
    port.port = name
    try:
        port.open()
    except Exception:
        port.close()
        raise
    return port


def capture_and_verify(
    ap_port,
    sta_port,
    seconds=60,
    output_dir=DEFAULT_OUTPUT,
    *,
    sta2_port=None,
    require_tcp=False,
    serial_module=None,
    monotonic=time.monotonic,
    sleep=time.sleep,
    timestamp=None,
):
    auto = require_tcp and seconds is None
    if not auto and (type(seconds) is not int or not 1 <= seconds <= 120):
        raise ValueError("seconds must be an integer from 1 through 120")
    if require_tcp and sta2_port is None:
        raise ValueError("TCP comparison requires two STA ports")
    names = [ap_port, sta_port] if sta2_port is None else [ap_port, sta_port, sta2_port]
    keys = {name.strip().casefold().removeprefix("\\\\.\\") for name in names}
    if "" in keys or len(keys) != len(names):
        raise ValueError("AP and STA ports must be distinct, non-empty serial port names")
    if serial_module is None:
        import serial as serial_module

    stamp = timestamp or datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ")
    output_dir = pathlib.Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    prefix, roles = ("two-c5", ("ap", "sta")) if sta2_port is None else ("three-c5", ("ap", "sta1", "sta2"))
    logs = [output_dir / f"{prefix}-{stamp}-{role}.log" for role in roles]
    with ExitStack() as stack:
        ports = [stack.enter_context(closing(_open_read_only(serial_module, name))) for name in names]
        files = [stack.enter_context(path.open("wb")) for path in logs]
        start = monotonic()
        deadline = start + (105 if auto else seconds)
        tail = b""
        while True:
            backlog = False
            for port, output in zip(ports, files):
                chunk = port.read(4096)
                if chunk:
                    output.write(chunk)
                    backlog |= len(chunk) == 4096
                    if auto and port is ports[0]:
                        # Only keep enough overlap for a terminal line split across serial reads.
                        data = tail + chunk
                        tail = data[-64:]
                        if TERMINAL.search(data):
                            deadline = min(deadline, monotonic() + 2)
                            auto = False
            remaining = deadline - monotonic()
            if remaining <= 0:
                break
            # At 115200 baud, 20 ms adds at most 231 bytes per UART. Drain full reads immediately.
            if not backlog:
                sleep(min(0.020, remaining))

        if seconds is None:
            seconds = round(monotonic() - start, 3)
    return verify_logs(*logs, require_tcp=require_tcp, apPort=ap_port,
                       staPort=sta_port if sta2_port is None else names[1:], durationSeconds=seconds)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    # COM7 是历史 AP 记录，不作默认；须显式传入或设 TB_SERIAL_PORT。
    parser.add_argument("--ap-port", default=os.environ.get("TB_SERIAL_PORT"),
                        required=os.environ.get("TB_SERIAL_PORT") is None,
                        help="C5 SoftAP serial port (no default; or set TB_SERIAL_PORT)")
    parser.add_argument("--sta-port", action="append",
                        help="C5 STA serial port, repeat once for two STAs (single default: COM8)")
    parser.add_argument("--require-tcp", action="store_true", help="Require complete dual-STA ICMP and TCP results")
    parser.add_argument("--seconds", type=int, help="fixed capture duration, 1..120 (default: 60, or until 2 s after "
                        "the final result with --require-tcp, up to 105 s)")
    parser.add_argument("--output-dir", type=pathlib.Path, default=DEFAULT_OUTPUT)
    args = parser.parse_args()
    stations = args.sta_port or ["COM8"]
    if len(stations) > 2:
        parser.error("provide at most two --sta-port values")
    if args.require_tcp and len(stations) != 2:
        parser.error("--require-tcp needs two --sta-port values")
    if args.seconds is None and not args.require_tcp:
        args.seconds = 60
    try:
        result = capture_and_verify(args.ap_port, stations[0], args.seconds, args.output_dir,
                                    sta2_port=stations[1] if len(stations) == 2 else None, require_tcp=args.require_tcp)
    except Exception as error:
        return report_failure(error)
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
