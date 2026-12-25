"""Verify a direct C5 AP/STA link from bounded serial logs."""

import argparse
import ipaddress
import json
import pathlib
import re


class LinkVerificationError(RuntimeError):
    def __init__(self, message, *, result="failed"):
        super().__init__(message)
        self.report = {"result": result, "error": message}


def _match(pattern, text, label):
    match = re.search(pattern, text, re.IGNORECASE)
    if not match:
        raise LinkVerificationError(f"missing {label}", result="inconclusive")
    return match


def _latest_event(text, pattern):
    return next((line for line in reversed(text.splitlines()) if re.search(pattern, line, re.IGNORECASE)), "")


def _normalise_mac(value):
    value = value.replace(":", "").lower()
    if len(value) != 12 or not re.fullmatch(r"[0-9a-f]{12}", value):
        raise LinkVerificationError(f"invalid MAC {value!r}")
    return ":".join(value[index:index + 2] for index in range(0, 12, 2))


def verify_link(ap_log, sta_log):
    ap_lease = _match(
        r"DHCP server assigned IP to a client, IP is:\s*(\d{1,3}(?:\.\d{1,3}){3})\b",
        ap_log,
        "AP DHCP lease",
    )
    # A retry invalidates the previous association on that device's own timeline.
    ap_join = _match(
        r"wifi:station:\s*([0-9a-f:]{17}) join, AID=\d+, ax, 20\b",
        _latest_event(ap_log[:ap_lease.start()], r"wifi:station:\s*[0-9a-f:]+ (?:join|leave)\b"),
        "AP 802.11ax/20 MHz station association before DHCP",
    )
    sta_ready = _match(
        r"c5-([0-9a-f]{12}) connected, IP=(\d{1,3}(?:\.\d{1,3}){3}), PHY=HE20\b",
        sta_log,
        "STA HE20/IP readiness",
    )
    disconnect = r"Disconnected|reason\s*=\s*\d+"
    association = _latest_event(sta_log[:sta_ready.start()], r"\bconnected with |" + disconnect)
    sta_assoc = _match(
        r"\bconnected with .*?channel\s+(\d{1,3}), BW20\(",
        association,
        "STA channel/BW20 association before HE20 readiness",
    )
    channel = int(sta_assoc.group(1))
    if not 1 <= channel <= 255:
        raise LinkVerificationError(f"invalid STA channel {channel}")
    ap_mode = _latest_event(ap_log[:ap_lease.start()], r"wifi:mode\s*:\s*softAP")
    soft_ap = re.search(r"softAP\s*\(([0-9a-f:]{17})\)", ap_mode, re.IGNORECASE)
    bssid = re.search(r"\bbssid\s*=\s*([0-9a-f:]{17})\b", association, re.IGNORECASE)
    if soft_ap and bssid and _normalise_mac(soft_ap.group(1)) != _normalise_mac(bssid.group(1)):
        raise LinkVerificationError("STA BSSID does not match the captured SoftAP")
    sta_mac = _normalise_mac(sta_ready.group(1))
    joined_mac = _normalise_mac(ap_join.group(1))
    if joined_mac != sta_mac:
        raise LinkVerificationError(f"AP saw {joined_mac}, STA reported {sta_mac}")
    ap_ip, sta_ip = ap_lease.group(1), sta_ready.group(2)
    if ap_ip != sta_ip:
        raise LinkVerificationError(f"AP leased {ap_ip}, STA reported {sta_ip}")
    try:
        ipaddress.IPv4Address(sta_ip)
    except ipaddress.AddressValueError as error:
        raise LinkVerificationError(f"invalid STA IPv4 address {sta_ip}") from error
    if re.search(rf"wifi:station:\s*{sta_mac} leave\b", ap_log[ap_lease.end():], re.IGNORECASE):
        raise LinkVerificationError("AP reported the STA leaving after DHCP")
    if re.search(disconnect, sta_log[sta_ready.end():], re.IGNORECASE):
        raise LinkVerificationError("STA disconnected after HE20 readiness")
    return {
        "staMac": sta_mac,
        "staIp": sta_ip,
        "channel": channel,
        "bandwidth": "20MHz",
        "he20": True,
        "noDisconnectAfterReady": True,
    }


def verify_logs(ap_log, sta_log, **capture):
    ap, sta = ap_log.read_bytes(), sta_log.read_bytes()
    evidence = {
        **capture,
        "logs": {"ap": str(ap_log), "sta": str(sta_log)},
        "logBytes": {"ap": len(ap), "sta": len(sta)},
    }
    try:
        result = verify_link(ap.decode(errors="replace"), sta.decode(errors="replace"))
    except LinkVerificationError as error:
        error.report.update(evidence)
        raise
    return {"result": "passed", **evidence, **result}


def report_failure(error):
    report = error.report if isinstance(error, LinkVerificationError) else {"result": "failed", "error": str(error)}
    print(json.dumps(report, indent=2))
    return 1


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--ap-log", type=pathlib.Path, required=True)
    parser.add_argument("--sta-log", type=pathlib.Path, required=True)
    args = parser.parse_args()
    try:
        result = verify_logs(args.ap_log, args.sta_log)
    except (LinkVerificationError, OSError) as error:
        return report_failure(error)
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
