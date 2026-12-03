"""Safely identify ESP32-C5 serial ports before a firmware operation.

USB descriptors are not sufficient here: the ESP32-P4 serial-JTAG device and
an ESP32-C5 can expose the same Espressif VID/PID.  A chip-id probe is therefore
required before an automatic port choice.  The tool never writes flash.
"""

from __future__ import annotations

import argparse
import json
import pathlib
import re
import subprocess
import sys
from collections.abc import Callable, Iterable


_C5_RE = re.compile(r"\bESP32[- _]?C5\b", re.IGNORECASE)
_ROOT = pathlib.Path(__file__).resolve().parents[1]


def _default_ports() -> Iterable[str]:
    try:
        from serial.tools import list_ports
    except ImportError as error:  # pragma: no cover - depends on local IDF env
        raise RuntimeError("pyserial is required to detect ESP32-C5 ports") from error
    return sorted(info.device for info in list_ports.comports())


def _probe_chip(port: str, python_executable: str = sys.executable) -> tuple[bool, str]:
    command = [
        python_executable,
        "-m",
        "esptool",
        "--port",
        port,
        "chip_id",
    ]
    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired) as error:
        return False, str(error)
    output = f"{result.stdout}\n{result.stderr}"
    return result.returncode == 0 and bool(_C5_RE.search(output)), output.strip()


def find_c5_ports(
    ports: Iterable[str] | None = None,
    *,
    probe: Callable[[str], tuple[bool, str]] | None = None,
) -> tuple[list[str], dict[str, str]]:
    """Return C5 ports and bounded diagnostics for every enumerated port."""

    probe = probe or _probe_chip
    candidates: list[str] = []
    diagnostics: dict[str, str] = {}
    for port in ports if ports is not None else _default_ports():
        try:
            is_c5, detail = probe(port)
        except Exception as error:  # keep one bad USB device from hiding others
            is_c5, detail = False, str(error)
        diagnostics[port] = detail[-240:]
        if is_c5:
            candidates.append(port)
    return candidates, diagnostics


def select_c5_port(
    requested: str = "auto",
    *,
    ports: Iterable[str] | None = None,
    probe: Callable[[str], tuple[bool, str]] | None = None,
) -> str:
    """Select one verified C5, refusing ambiguous automatic selection."""

    if requested.casefold() != "auto":
        available = list(ports if ports is not None else _default_ports())
        if requested not in available:
            raise RuntimeError(f"Port {requested} is not currently enumerated")
        candidates, _ = find_c5_ports((requested,), probe=probe)
        if requested not in candidates:
            raise RuntimeError(f"Port {requested} did not identify as ESP32-C5")
        return requested

    candidates, _ = find_c5_ports(ports, probe=probe)
    if len(candidates) == 1:
        return candidates[0]
    if not candidates:
        raise RuntimeError("No ESP32-C5 serial port was verified")
    joined = ", ".join(candidates)
    raise RuntimeError(
        f"Multiple ESP32-C5 serial ports were verified ({joined}); "
        "pass -Port COMx explicitly because chip-id cannot distinguish AP from STA."
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", default="auto", help="port to verify, or auto for one unique C5")
    parser.add_argument("--json", action="store_true", help="emit a machine-readable result")
    args = parser.parse_args(argv)
    try:
        selected = select_c5_port(args.port)
    except RuntimeError as error:
        if args.json:
            print(json.dumps({"result": "failed", "error": str(error)}))
        else:
            print(f"C5 port check failed: {error}", file=sys.stderr)
        return 2
    if args.json:
        print(json.dumps({"result": "passed", "port": selected}))
    else:
        print(selected)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
