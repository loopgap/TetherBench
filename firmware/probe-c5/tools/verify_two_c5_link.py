"""Verify one or two STA associations from a synchronized C5 SoftAP serial capture."""

import argparse
import ipaddress
import json
import pathlib
import re

from lan_echo import minimum_rtt_sum_us


DHCP = r"DHCP server assigned IP to a client, IP is:\s*"
IP = r"\d{1,3}(?:\.\d{1,3}){3}"
AP_MODE = r"wifi:mode\s*:\s*softAP"
BSSID = r"\bbssid\s*=\s*([0-9a-f:]{17})\b"
CSA = r"\bhil: CSA\b *([^\r\n\x1b]*)"
RESET = (r"ESP-ROM:|\brst:0x|\bRebooting\b|boot: ESP-IDF|Guru Meditation Error|wifi:mode\s*:|"
         r"abort\(\)|ESP_ERROR_CHECK failed")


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


def _station(sta_log, *, paired=False):
    sta_ready = _match(
        rf"c5-([0-9a-f]{{12}}) connected, IP=({IP}), PHY=HE20\b",
        sta_log,
        "STA HE20/IP readiness",
    )
    disconnect = r"Disconnected|reason\s*=\s*\d+"
    if paired:
        disconnect += r"|wifi:state:\s*run\s*->|" + RESET
    # A retry invalidates the previous association on that device's own timeline.
    association = _latest_event(sta_log[:sta_ready.start()], r"\bconnected with |" + disconnect)
    sta_assoc = _match(
        r"\bconnected with .*?channel\s+(\d{1,3}), BW20\(",
        association,
        "STA channel/BW20 association before HE20 readiness",
    )
    channel = int(sta_assoc.group(1))
    if not 1 <= channel <= 255:
        raise LinkVerificationError(f"invalid STA channel {channel}")
    sta_mac = _normalise_mac(sta_ready.group(1))
    sta_ip = sta_ready.group(2)
    try:
        ipaddress.IPv4Address(sta_ip)
    except ipaddress.AddressValueError as error:
        raise LinkVerificationError(f"invalid STA IPv4 address {sta_ip}") from error
    if paired:
        disconnect += r"|\bconnected with |\bconnected, IP="
        if re.search(r"\bhil: echo\b", sta_log[:sta_ready.end()]):
            raise LinkVerificationError("STA echo before HE20 readiness")
    if re.search(disconnect, sta_log[sta_ready.end():], re.IGNORECASE):
        raise LinkVerificationError("STA association changed after HE20 readiness" if paired else
                                    "STA disconnected after HE20 readiness")
    if re.search(CSA, sta_log[:sta_ready.end()]):
        raise LinkVerificationError("STA channel evidence before HE20 readiness")
    channels = re.findall(CSA, sta_log[sta_ready.end():])
    if channels == [f"channel={channel}"]:
        channels = []  # A fixed-channel STA may report its initial channel once.
    return {
        "staMac": sta_mac,
        "staIp": sta_ip,
        "channel": channel,
        "bandwidth": "20MHz",
        "he20": True,
        "noDisconnectAfterReady": True,
    }, association, channels


def verify_link(ap_log, sta_log):
    ap_lease = _match(DHCP + rf"({IP})\b", ap_log, "AP DHCP lease")
    ap_join = _match(
        r"wifi:station:\s*([0-9a-f:]{17}) join, AID=\d+, ax, 20\b",
        _latest_event(ap_log[:ap_lease.start()], r"wifi:station:\s*[0-9a-f:]+ (?:join|leave)\b"),
        "AP 802.11ax/20 MHz station association before DHCP",
    )
    station, association, channels = _station(sta_log)
    if channels or re.search(CSA, ap_log):
        raise LinkVerificationError("CSA requires both STA logs", result="inconclusive")
    ap_mode = _latest_event(ap_log[:ap_lease.start()], AP_MODE)
    soft_ap = re.search(r"softAP\s*\(([0-9a-f:]{17})\)", ap_mode, re.IGNORECASE)
    bssid = re.search(BSSID, association, re.IGNORECASE)
    if soft_ap and bssid and _normalise_mac(soft_ap.group(1)) != _normalise_mac(bssid.group(1)):
        raise LinkVerificationError("STA BSSID does not match the captured SoftAP")
    sta_mac, sta_ip = station["staMac"], station["staIp"]
    joined_mac = _normalise_mac(ap_join.group(1))
    if joined_mac != sta_mac:
        raise LinkVerificationError(f"AP saw {joined_mac}, STA reported {sta_mac}")
    if ap_lease.group(1) != sta_ip:
        raise LinkVerificationError(f"AP leased {ap_lease.group(1)}, STA reported {sta_ip}")
    if re.search(rf"wifi:station:\s*{sta_mac} leave\b", ap_log[ap_lease.end():], re.IGNORECASE):
        raise LinkVerificationError("AP reported the STA leaving after DHCP")
    return station


def _measurements(protocol, lines, stations, pattern):
    if len(lines) != 6 or lines[-1] != "complete":
        raise LinkVerificationError(f"expected four {protocol} measurements and completion", result="inconclusive")
    expected = {(links, sta["staIp"]) for links in (1, 2) for sta in stations}
    for i, line in enumerate(lines[1:-1]):
        match = _match(rf"^links=([12]) ip=({IP}) {pattern}$", line, f"{protocol} measurement")
        links, ip = int(match[1]), match[2]
        if links != 1 + i // 2 or (links, ip) not in expected:
            raise LinkVerificationError(f"Unexpected {protocol} station or measurement order")
        expected.remove((links, ip))
        count, p50, p95, maximum = map(int, match.groups()[2:])
        if count < 20 or not p50 <= p95 <= maximum:
            raise LinkVerificationError(f"Invalid {protocol} sample count or latency")
        yield links, ip, count, p50, p95, maximum


def _icmp(lines, stations):
    start = _match(r"^start channel=(\d{1,3}) interval_ms=100 timeout_ms=50$", lines[0], "ICMP start")
    if int(start.group(1)) != stations[0]["channel"]:
        raise LinkVerificationError("ICMP channel differs from the STA associations")
    pattern = r"sent=100 received=(\d{1,3}) p50_ms=(\d{1,10}) p95_ms=(\d{1,10}) max_ms=(\d{1,10})"
    measurements = []
    for links, ip, received, p50, p95, maximum in _measurements("ICMP", lines, stations, pattern):
        if received > 100:
            raise LinkVerificationError("ICMP replies exceed requests")
        if maximum > 120_000:
            raise LinkVerificationError("ICMP latency exceeds the capture window")
        measurements.append({"links": links, "ip": ip, "sent": 100, "received": received, "lost": 100 - received,
                             "p50Ms": p50, "p95Ms": p95, "maxMs": maximum})
    return {"intervalMs": 100, "timeoutMs": 50, "measurements": measurements}


def _tcp(lines, stations, ap_log, logs):
    frame_bytes, duration_ms = 1024, 5000
    start = _match(rf"^start frame_bytes={frame_bytes} duration_ms={duration_ms}( timing=1)?$", lines[0], "TCP start")
    pattern = r"frames=(\d{1,10}) p50_us=(\d{1,10}) p95_us=(\d{1,10}) max_us=(\d{1,10})"
    measurements, baselines = [], {}
    total = 0

    # Count one verified payload per round trip, without doubling the bytes for the echo.
    def mbps(frames):
        return frames * frame_bytes * 8 / (duration_ms * 1000)

    for links, ip, frames, p50, p95, maximum in _measurements("TCP", lines, stations, pattern):
        if maximum >= 1_000_000:
            raise LinkVerificationError("TCP frame reached the one-second timeout")
        if not p50 or frames > 4096:
            raise LinkVerificationError("Invalid TCP frame count or latency for the measurement window")
        row = {"links": links, "ip": ip, "frames": frames, "mbps": mbps(frames),
               "p50Us": p50, "p95Us": p95, "maxUs": maximum}
        if links == 1:
            baselines[ip] = frames
        else:
            row["retained"] = frames / baselines[ip]
            total += frames
        measurements.append(row)
    baseline = sum(baselines.values())
    timed = bool(start[1])
    _tcp_timings(measurements, ap_log, stations, logs, timed)
    for row in measurements:
        minimum = minimum_rtt_sum_us(row["frames"], row["p50Us"], row["p95Us"], row["maxUs"])
        if timed:
            # The rank bound counts the maximum once. Every other rank contributes at most P95.
            first, tail, gap = row["firstUs"], row["tailUs"], row["gapUs"]
            slow_first = row["slowSeq"] == 1
            minimum += max(0, first - (row["maxUs"] if slow_first else row["p95Us"]))
            if gap > max(first, tail):
                minimum += gap - (row["p95Us"] if slow_first else row["maxUs"])
        if minimum > duration_ms * 1000 - row.get("tailUs", 1):
            raise LinkVerificationError("Invalid TCP latency for the measurement window")
    overlap = None
    if timed:
        concurrent = measurements[2:]
        overlap = duration_ms * 1000 - max(r["firstUs"] for r in concurrent) - max(r["tailUs"] for r in concurrent)
        if overlap < 4_500_000:
            raise LinkVerificationError(f"Concurrent TCP replies overlap for only {overlap} us")
    return {"frameBytes": frame_bytes, "durationMs": duration_ms, "measurements": measurements,
            "baselineSumMbps": mbps(baseline), "totalMbps": mbps(total), "retained": total / baseline,
            "overlapUs": overlap}


def _tcp_timings(rows, ap_log, stations, logs, timed):
    events = re.findall(r"\bhil: (TCP|slow)\b *([^\r\n\x1b]*)", ap_log)
    kinds = [kind for kind, _ in events]
    echoes = {sta["staIp"]: re.findall(r"\bhil: echo\b *([^\r\n\x1b]*)", log)
              for sta, log in zip(stations, logs)}
    if not timed and not any(echoes.values()) and "slow" not in kinds:
        return  # Older fixed-channel captures do not contain application timings.
    if kinds != ["TCP"] + ["TCP", "slow"] * 4 + ["TCP"] or any(len(e) != 2 for e in echoes.values()):
        raise LinkVerificationError("incomplete TCP timing evidence", result="inconclusive")
    timing = r" first_us=(\d{1,7}) tail_us=(\d{1,7}) gap_us=(\d{1,7})" if timed else ""
    for row, (_, line) in zip(rows, events[2::2]):
        ip, links = row["ip"], row["links"]
        send = _match(rf"^ip={re.escape(ip)} seq=(\d{{1,4}}) send_us=(\d{{1,10}}){timing}$", line, "AP slow frame")
        seq, send_us, *times = map(int, send.groups())
        echo = _match(rf"^session={links} frames=(\d{{1,4}}) max_us=(\d{{1,10}}) seq=(\d{{1,4}})$",
                      echoes[ip][links - 1], "STA echo timing")
        frames, maximum, echo_seq = map(int, echo.groups())
        # The STA can finish one last echo after the AP's 5 s cutoff.
        if (maximum >= 1_000_000 or not 1 <= seq <= row["frames"] or send_us > row["maxUs"] or
                not 1 <= echo_seq <= frames or not row["frames"] <= frames <= min(4096, row["frames"] + 1)):
            raise LinkVerificationError("TCP timing evidence disagrees with the measured window")
        if timed:
            first, tail, gap = times
            span = 5_000_000 - first - tail
            # The first and last valid replies enclose exactly frames - 1 gaps.
            if (min(first, tail, span) <= 0 or max(first, tail, row["maxUs"]) > gap or
                    gap > max(first, tail, span) or span > (row["frames"] - 1) * gap or
                    row["maxUs"] > (first if seq == 1 else span)):
                raise LinkVerificationError("Invalid TCP reply times or gap")
            row.update(firstUs=first, tailUs=tail, gapUs=gap)
        row.update(slowSeq=seq, sendUs=send_us, echoFrames=frames, echoMaxUs=maximum, echoSeq=echo_seq)


def _csa(lines, channel, traces):
    if len(lines) != 4 or lines[-1] != "complete":
        raise LinkVerificationError("expected two CSA measurements and completion", result="inconclusive")
    target = int(_match(r"^start channel=(1|11)$", lines[0], "CSA start")[1])
    expected = ["channel=6", f"channel={target}", "channel=6"]
    if channel != 6 or any(trace != expected for trace in traces):
        raise LinkVerificationError("STA channels do not match the AP channel switches")
    measurements = []
    for dest, line in zip((target, 6), lines[1:3]):
        pattern = rf"^channel={dest} ap_us=(\d{{1,8}}) both_us=(\d{{1,8}}) sent=(\d{{1,3}}),(\d{{1,3}})$"
        ap, both, *sent = map(int, _match(pattern, line, "CSA measurement").groups())
        if not 0 < ap <= both < 15000000 or not all(1 <= n <= 100 for n in sent):
            raise LinkVerificationError("Invalid CSA timing or send count")
        measurements.append({"channel": dest, "apUs": ap, "bothUs": both, "sent": sent})
    return measurements


def verify_links(ap_log, first, second):
    mode = _match(AP_MODE + r"\s*\(([0-9a-f:]{17})\)", ap_log, "SoftAP BSSID")
    bssid = _normalise_mac(mode.group(1))
    if re.search(CSA, ap_log[:mode.end()]):
        raise LinkVerificationError("CSA before SoftAP startup")
    ap_log = ap_log[mode.end():]
    if re.search(RESET, ap_log, re.IGNORECASE):
        raise LinkVerificationError("SoftAP restarted or changed mode during capture")
    stations, traces = [], []
    ready_at = 0
    for log in (first, second):
        station, association, channels = _station(log, paired=True)
        traces.append(channels)
        address = _match(BSSID, association, "STA BSSID")
        if _normalise_mac(address.group(1)) != bssid:
            raise LinkVerificationError("STA BSSID does not match the captured SoftAP")
        aid = _match(r"\baid\s*=\s*([1-9]\d{0,3})\b", association, "STA association ID")
        station["aid"] = int(aid.group(1))
        mac, ip = station["staMac"], station["staIp"]
        # DHCP lines lack a MAC. Use each STA's own ready event to pair its IP and MAC.
        lease = _match(DHCP + re.escape(ip) + r"\b(?!\.)", ap_log, f"AP DHCP lease for {ip}")
        ready_at = max(ready_at, lease.end())
        event = rf"wifi:station:\s*{mac}\s+(?:join|leave)\b"
        latest = _latest_event(ap_log[:lease.start()], event)
        join = _match(rf"{mac}\s+join, AID=(\d+), ax, 20\b", latest, f"AP HE20 join for {mac}")
        if join.group(1) != aid.group(1):
            raise LinkVerificationError(f"AP and STA association IDs disagree for {mac}")
        if re.search(event, ap_log[lease.end():], re.IGNORECASE):
            raise LinkVerificationError(f"AP reported a change in association for {mac}")
        stations.append(station)
    for field in ("staMac", "staIp", "aid"):
        if stations[0][field] == stations[1][field]:
            raise LinkVerificationError(f"duplicate {field} across STA logs")
    if stations[0]["channel"] != stations[1]["channel"]:
        raise LinkVerificationError("STA channels disagree")
    expected = {station["staMac"] for station in stations}
    for mac in re.findall(r"wifi:station:\s*([0-9a-f:]{17})\s+join\b", ap_log, re.IGNORECASE):
        if _normalise_mac(mac) not in expected:
            raise LinkVerificationError(f"unexpected STA joined the SoftAP: {mac}")
    report = {"bssid": bssid, "channel": stations[0]["channel"], "stations": stations}
    icmp, tcp, csa = [], [], []
    for event in re.finditer(r"\bhil: (ICMP|TCP|CSA)\b *([^\r\n\x1b]*)", ap_log):
        protocol, line = event.groups()
        if line == "incomplete":
            raise LinkVerificationError(f"AP did not complete the {protocol} comparison")
        if event.start() < ready_at and not (protocol == "ICMP" and line.startswith("start ")):
            raise LinkVerificationError(f"{protocol} measurement before both DHCP leases")
        if protocol == "CSA":
            if tcp or len(icmp) > 1:
                raise LinkVerificationError("CSA after measurement began")
            csa.append(line)
        elif protocol == "TCP":
            tcp.append(line)
        elif tcp:
            raise LinkVerificationError("ICMP measurement after TCP start")
        else:
            icmp.append(line)
    if icmp:
        report["icmp"] = _icmp(icmp, stations)
    if csa or any(traces):
        if not icmp:
            raise LinkVerificationError("missing ICMP comparison after CSA", result="inconclusive")
        report["csa"] = _csa(csa, report["channel"], traces)
    if tcp:
        if not icmp:
            raise LinkVerificationError("missing ICMP comparison before TCP", result="inconclusive")
        report["tcp"] = _tcp(tcp, stations, ap_log, (first, second))
    return report


def verify_logs(ap_log, sta_log, sta2_log=None, *, require_tcp=False, **capture):
    paths = [sta_log] if sta2_log is None else [sta_log, sta2_log]
    ap, stations = ap_log.read_bytes(), [path.read_bytes() for path in paths]
    evidence = {
        **capture,
        "logs": {"ap": str(ap_log), "sta": str(sta_log) if sta2_log is None else list(map(str, paths))},
        "logBytes": {"ap": len(ap), "sta": len(stations[0]) if sta2_log is None else list(map(len, stations))},
    }
    try:
        verify = verify_link if sta2_log is None else verify_links
        result = verify(ap.decode(errors="replace"), *(sta.decode(errors="replace") for sta in stations))
        if require_tcp and "tcp" not in result:
            raise LinkVerificationError("missing TCP comparison", result="inconclusive")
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
    parser.add_argument("--sta-log", type=pathlib.Path, required=True, action="append",
                        help="One STA capture, repeat once for a second STA from the same window")
    parser.add_argument("--require-tcp", action="store_true", help="Require complete dual-STA ICMP and TCP results")
    args = parser.parse_args()
    if len(args.sta_log) > 2:
        parser.error("provide one or two --sta-log paths")
    if args.require_tcp and len(args.sta_log) != 2:
        parser.error("--require-tcp needs two --sta-log paths")
    try:
        result = verify_logs(args.ap_log, *args.sta_log, require_tcp=args.require_tcp)
    except (LinkVerificationError, OSError) as error:
        return report_failure(error)
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
