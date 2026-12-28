"""Three C5 stations with a host, or two C5 stations on a dedicated AP controlled over serial."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing, contextmanager, suppress
from ipaddress import IPv4Address, IPv4Interface
import json
from pathlib import Path
import re
import secrets
import struct
import subprocess
import sys
import time
import zlib

import lan_echo
from hil_two_c5 import _open_read_only
from provision import validate_wifi


def packet(data):
    return data + struct.pack("<I", zlib.crc32(data))


def provisioning(profile):
    if not isinstance(profile, dict) or set(profile) != {"ssid", "password"}:
        raise ValueError("Expected a Wi-Fi-only configuration")
    wifi = validate_wifi(profile["ssid"], profile["password"])
    return packet(struct.pack("<4s32s64s", b"LAN1", wifi["ssid"].encode(), wifi["password"].encode()))


class JoinTimeout(RuntimeError):
    pass


class NoAccessPoint(JoinTimeout):
    pass


class Board:
    def __init__(self, port, mac):
        self.port = port
        self.port.write_timeout = 1
        self.mac = mac
        self.ip = None
        self.channel = None
        self.phy = "HE20"
        self.events = []

    def lines(self, end):
        # A serial read timeout can occur anywhere inside a RESULT or boot line.
        buf = bytearray()
        while time.monotonic() < end:
            buf.extend(self.port.read_until(b"\n", 512 - len(buf)))
            if time.monotonic() >= end:
                return
            if buf.endswith(b"\n"):
                yield buf.decode("ascii", "replace")
                buf.clear()
            elif len(buf) >= 512:
                raise ValueError(f"Serial line too long on {self.port.port}")

    def expect(self, pattern, timeout=2):
        for line in self.lines(time.monotonic() + timeout):
            if "lan_tcp: " in line and "hil: " not in line:
                detail = line.split("lan_tcp: ", 1)[1].split("\x1b")[0].strip()
                if not re.fullmatch(r"run=\d+ stage=[a-z]+ seq=\d+ elapsed_us=\d+(?: errno=\d+)?", detail):
                    raise ValueError(f"Malformed TCP failure on {self.port.port}")
                self.events.append((time.monotonic_ns(), detail))
                if not re.fullmatch(pattern, "lan_tcp: " + detail):
                    raise RuntimeError(f"{self.port.port} TCP failure {detail}")
                return ()
            # esp_wifi_stop reports a voluntary leave before the final acknowledgement.
            if pattern in ("LAN stopped", "LAN failed") and "wifi: Disconnected (reason=8)" in line:
                continue
            if "Disconnected (reason=" in line and (reason := re.search(r"reason=(\d+)", line)):
                if reason[1] == "201" and not self.ip:
                    raise NoAccessPoint(f"{self.port.port} did not find the AP")
                if reason[1] == "2" and not self.ip:
                    raise JoinTimeout(f"{self.port.port} authentication expired (reason 2)")
                raise RuntimeError(f"{self.port.port} disconnected, reason {reason[1]}")
            for fault in ("Guru Meditation", "abort()", "panic", "Disconnected ("):
                if fault in line:
                    raise RuntimeError(f"{self.port.port} reported {fault} while waiting for {pattern.split()[0]}")
            if "LAN failed" in line and pattern != "LAN failed":
                self.events.append((time.monotonic_ns(), "LAN failed"))
                raise RuntimeError(f"{self.port.port} reported LAN failed while waiting for {pattern.split()[0]}")
            if "hil: " not in line:
                continue
            event = line.split("hil: ", 1)[1].split("\x1b")[0].strip()
            match = re.fullmatch(pattern, event)
            if pattern.startswith("lan_tcp: ") or not match:
                raise ValueError(f"Unexpected event on {self.port.port}, expected {pattern}")
            self.events.append((time.monotonic_ns(), event))
            return match.groups()
        raise TimeoutError(f"{self.port.port} timed out waiting for {pattern}")

    def write(self, data):
        if self.port.write(data) != len(data):
            raise OSError("Incomplete serial write")

    def command(self, op, peer="0.0.0.0", run=0):
        self.write(packet(struct.pack("<c4sI", op.encode(), IPv4Address(peer).packed, run)))

    def stop_on_error(self):
        if not self.events or self.events[-1][1] not in ("LAN stopped", "LAN failed"):
            try:
                self.command("X")
            except OSError:
                pass

    def ready(self, bssid, channel, timeout=2):
        ip, ch, phy, rssi = self.expect(rf"READY ip=([0-9.]+) bssid={re.escape(bssid)} channel=(\d+) "
                                        r"phy=(HE20|HT20|VHT20) rssi=(-?\d+)", timeout)
        if any(c is not None and int(ch) != c for c in (channel, self.channel)) or (self.phy and phy != self.phy):
            raise ValueError("Unexpected station channel or negotiated PHY")
        if self.ip and self.ip != ip:
            raise ValueError("STA changed address")
        self.ip = str(IPv4Address(ip))
        self.channel, self.phy = int(ch), phy
        self.rssi = int(rssi)


def peer_start(client, server, run, fast=False, *, soak=False):
    sent = time.monotonic_ns()
    client.command("D" if soak else ("c" if fast else "C"), server.ip, run)
    flags = client.expect(f"START run={run}" + (r"( trace=1)?" if soak else ""), 3)
    return sent, bool(flags and flags[0])


def peer_result(client, run, seconds=5):
    fields = ("frames", "p50_us", "p95_us", "max_us", "gap_us", "first_us", "tail_us", "elapsed_us")
    pattern = f"RESULT run={run}" + "".join(rf" {key}=(\d+)" for key in fields)
    values = client.expect(pattern + r"(?: slow_seq=(\d+) slow_send_us=(\d+)(?: slow_offset_us=(\d+)"
                           r"(?: fps=(\d+(?:,\d+)*))?)?)?", seconds + 2)
    timings = ("slow_seq", "slow_send_us", "slow_offset_us")
    row = {k: int(v) for k, v in zip(fields + timings, values) if v is not None}
    if len(values) > len(fields + timings) and values[-1] is not None:
        fps = list(map(int, values[-1].split(",")))
        active = [i for i, count in enumerate(fps) if count]
        if (len(fps) != seconds or sum(fps) != row["frames"] or not active
                or active[0] != row["first_us"] // 1_000_000
                or active[-1] != (seconds * 1_000_000 - row["tail_us"]) // 1_000_000):
            raise ValueError("C5 per-second counts disagree with replies")
        row["fps"] = fps
    if "slow_seq" in row and not (1 <= row["slow_seq"] <= row["frames"] and 0 <= row["slow_send_us"] <= row["max_us"]):
        raise ValueError("Invalid C5 slowest frame timing")
    if "slow_offset_us" in row:
        seq, start = row["slow_seq"], row["slow_offset_us"]
        finish, last = start + row["max_us"], seconds * 1_000_000 - row["tail_us"]
        if ((finish != row["first_us"] if seq == 1 else start < row["first_us"])
                or (finish != last if seq == row["frames"] else finish > last)):
            raise ValueError("C5 slowest frame outside recorded replies")
        if "fps" in row:
            i = finish // 1_000_000
            if not sum(fps[:i]) < seq <= sum(fps[:i + 1]):
                raise ValueError("C5 slowest frame disagrees with per-second counts")
    return row, time.monotonic_ns()


def peer_bounds(row, sent, done, *, fast=False, seconds=5):
    # Bound the station's start using the command and RESULT without synchronizing clocks.
    if type(seconds) is not int or seconds not in (5, lan_echo.SOAK_SECONDS) or type(fast) is not bool:
        raise ValueError("Invalid C5 measurement mode")
    duration = seconds * 1_000_000
    latest_start = done - row["elapsed_us"] * 1000
    first, tail, gap = row["first_us"], row["tail_us"], row["gap_us"]
    last = duration - tail
    first_ns, last_ns = latest_start + first * 1000, sent + last * 1000
    n, maximum, seq = row["frames"], row["max_us"], row.get("slow_seq")
    span = last - first
    if (row["elapsed_us"] < duration or latest_start < sent or first_ns >= last_ns
            or min(first, tail) <= 0 or max(first, tail, maximum) > gap
            or gap > max(first, tail, span) or span > (n - 1) * gap
            or (seq is not None and maximum > (first if seq == 1 else span))):
        raise ValueError("Invalid C5 reply timing")
    # The rank bound credits the maximum once. Older records lack the slowest sequence.
    p95 = row["p95_us"]
    minimum = lan_echo.minimum_rtt_sum_us(n, row["p50_us"], p95, maximum)
    minimum += max(0, first - (maximum if seq in (None, 1) else p95))
    if gap > max(first, tail):
        minimum += gap - (p95 if seq == 1 else maximum)
    interval = 0 if fast else lan_echo.INTERVAL // 1000
    if minimum > last or (n - 1) * interval + max(0, first - maximum) > last:
        raise ValueError("C5 replies cannot fit before the window tail")
    if "slow_offset_us" in row:
        start = row["slow_offset_us"]
        finish = start + maximum
        if (start < (seq - 1) * interval or last - start < (n - seq) * interval
                or finish - first > (seq - 1) * gap or last - finish > (n - seq) * gap):
            raise ValueError("C5 slowest frame disagrees with pacing or reply gaps")
    return first_ns, last_ns


def echo_result(board, stream_id, row, *, seconds=5):
    count, seq, elapsed, *gaps = board.expect(
        rf"ECHO run={stream_id} frames=(\d+)(?: echo_seq=(\d+) echo_max_us=(\d+)"
        r"(?: gap_seq=(\d+) recv_gap_us=(\d+) recv_gap2_us=(\d+))?)?")
    count = int(count)
    if "echoes" in row and row["echoes"] != count:
        raise ValueError("STA echo count differs from host")
    if seq is not None:
        if not 1 <= int(seq) <= count or not 0 <= int(elapsed) < 1_000_000:
            raise ValueError("Invalid C5 echo timing")
        row.update(echo_seq=int(seq), echo_max_us=int(elapsed))
    if gaps and gaps[0] is not None:
        index, peak, second = map(int, gaps)
        if not 2 <= index <= count or not 0 <= second <= peak < seconds * 1_000_000:
            raise ValueError("Invalid C5 receive gaps")
        row.update(gap_seq=index, recv_gap_us=peak, recv_gap2_us=second)
    row["echoes"] = count


def read_stalls(client, run, row):
    if not {"slow_seq", "slow_offset_us", "slow_send_us", "fps"} <= row.keys():
        raise ValueError("Missing traced C5 reply timing")
    count = int(client.expect(rf"STALLS run={run} count=(\d+)")[0])
    last = lan_echo.SOAK_SECONDS * 1_000_000 - row["tail_us"]
    if count > min(row["frames"], last // 100_001):
        raise ValueError("Impossible C5 stall count")
    stalls = []
    previous = finish = 0
    for _ in range(min(count, 16)):
        values = client.expect(rf"STALL run={run} seq=(\d+) offset_us=(\d+) send_us=(\d+) rtt_us=(\d+)"
                               r" gap_us=(\d+) prev_rtt_us=(\d+)")
        seq, start, send, rtt, gap, prev = map(int, values)
        end = start + rtt
        bucket = end // 1_000_000
        if (not previous < seq <= row["frames"] or not send <= rtt <= row["max_us"] or not rtt
                or not 100_000 < gap <= row["gap_us"] or gap < rtt or not finish <= end - gap
                or not (end == last if seq == row["frames"] else end < last)
                or not sum(row["fps"][:bucket]) < seq <= sum(row["fps"][:bucket + 1])
                or (seq == 1 and (prev or end != gap or end != row["first_us"]))
                or (seq > 1 and (not 0 < prev <= row["max_us"] or end - gap < row["first_us"]
                                 or gap - rtt + prev < 20_000))
                or (seq == previous + 1 and previous and (end - gap != finish or prev != stalls[-1]["rtt_us"]))
                or (seq == row["slow_seq"] and (start, send, rtt) !=
                    (row["slow_offset_us"], row["slow_send_us"], row["max_us"]))):
            raise ValueError("Inconsistent C5 stall timing")
        stalls.append(dict(seq=seq, offset_us=start, send_us=send, rtt_us=rtt, gap_us=gap, prev_rtt_us=prev))
        previous, finish = seq, end
    if row["gap_us"] > max(100_000, row["tail_us"]) and not any(s["gap_us"] == row["gap_us"] for s in stalls):
        raise ValueError("Missing longest C5 reply gap")
    row.update(stall_count=count, stalls=stalls)


def read_arrivals(server, row, bssid, channel):
    if not {"gap_seq", "recv_gap_us", "recv_gap2_us", "echo_seq", "echo_max_us"} <= row.keys():
        raise ValueError("Missing traced C5 receive timing")
    run = row["stream_id"]
    previous = -1
    previous_seq = previous_echo = 0
    for stall in row["stalls"]:
        seq = stall["seq"]
        server.write(packet(struct.pack("<cII", b"G", seq, run)))
        values = server.expect(rf"ARRIVAL run={run} seq={seq} offset_us=(\d+) gap_us=(\d+) echo_us=(\d+)")
        offset, gap, echo = map(int, values)
        if (not previous < offset < lan_echo.SOAK_SECONDS * 1_000_000 + 1_000_000
                or not (offset == gap == 0 if seq == 1 else 0 < gap <= offset)
                or not (gap == row["recv_gap_us"] if seq == row["gap_seq"] else gap <= row["recv_gap2_us"])
                or not (echo == row["echo_max_us"] if seq == row["echo_seq"] else echo <= row["echo_max_us"])
                # These orderings use only the receiver's integer timestamps, without cross-board clock assumptions.
                or (row["gap_seq"] <= seq and offset < row["recv_gap_us"])
                or (row["echo_seq"] < seq and offset < row["echo_max_us"])
                or (row["echo_seq"] == seq - 1 and gap < row["echo_max_us"])
                or (previous >= 0 and (offset - previous < previous_echo
                                      or gap > offset - previous
                                      or (seq == previous_seq + 1 and gap != offset - previous)))):
            raise ValueError("Inconsistent C5 arrival timing")
        stall.update(recv_offset_us=offset, recv_gap_us=gap, echo_us=echo)
        previous = offset
        previous_seq, previous_echo = seq, echo
        server.ready(bssid, channel)


@contextmanager
def peer_diagnostic(server):
    try:
        yield
    except (RuntimeError, ValueError, OSError):
        # Collect a queued receiver failure without replacing the sender's error.
        with suppress(RuntimeError, ValueError, OSError):
            server.expect("LAN failed", .25)
        raise


def window(source, targets, peer=None, fast=(), *, soak=False):
    seconds = lan_echo.SOAK_SECONDS if soak else 5
    if soak and peer and peer[1] in fast:
        raise ValueError("Long C5 sender must be paced")
    servers = [(board, source) for board in targets]
    if peer:
        client, server = peer
        servers.append((server, client.ip))
    # Reserve one nonzero uint32 per stream so same-sequence echoes cannot cross streams.
    run = secrets.randbelow(2**32 - len(servers)) + 1
    ids = range(run, run + len(servers))
    for (board, sender), stream_id in zip(servers, ids):
        op = ("L" if board in fast else "T") if soak else ("s" if board in fast else "S")
        board.command(op, sender, stream_id)
        board.expect(f"LISTEN run={stream_id}")
    rows = []
    with ExitStack() as stack, ThreadPoolExecutor(max_workers=3) as pool:
        sockets = [stack.enter_context(lan_echo.prepare(source, b.ip, sid)) for b, sid in zip(targets, ids)]
        if peer:
            with peer_diagnostic(server):
                sent, traced = peer_start(client, server, ids[-1], server in fast, soak=soak)
            remote = pool.submit(peer_result, client, ids[-1], seconds)
        start = time.monotonic_ns() + 20_000_000
        local = [pool.submit(lan_echo.measure, sock, sid, start, b in fast, seconds=seconds)
                 for sock, b, sid in zip(sockets, targets, ids)]
        for task, sock in zip(local, sockets):
            rows.append(task.result())
            sock.close()
        overlap = seconds * 1_000_000
        if targets:
            first = max(row["first_ns"] for row in rows)
            last = min(row["last_ns"] for row in rows)
        if peer:
            with peer_diagnostic(server):
                row, done = remote.result()
            row["first_ns"], row["last_ns"] = peer_bounds(row, sent, done, fast=server in fast, seconds=seconds)
            row.update(command_ns=sent, result_ns=done)
            if targets:
                first = max(first, row["first_ns"])
                last = min(last, row["last_ns"])
            rows.append(row)
        if len(rows) > 1:
            overlap = (last - first) // 1000
    for (board, sender), row, stream_id in zip(servers, rows, ids):
        echo_result(board, stream_id, row, seconds=seconds)
        row.update(sender=sender, receiver=board.ip, stream_id=stream_id, fast=board in fast)
    mbps = lan_echo.check_window(rows, overlap, seconds=seconds)
    if peer and traced:
        read_stalls(client, ids[-1], rows[-1])
    return {"run": run, "seconds": seconds, "overlap_us": overlap, "mbps": mbps, "streams": rows}


def join(stack, stations, image, config, bssid, channel):
    import serial
    from serial.tools.list_ports import comports
    from esptool.reset import HardReset

    usb = {p.device: (p.vid, p.pid) == (0x303a, 0x1001) for p in comports()}
    if len(set(stations.values())) != len(stations) or not all(p in usb for p in stations):
        raise ValueError("Missing port or duplicate STA identity")
    if image[80:112].rstrip(b"\0") != b"c5_wifi_pair" or len(image) < 208:
        raise ValueError("Expected the LAN test image")
    elf = image[176:208].hex()[:9]
    boards = []
    for name, mac in stations.items():
        port = stack.enter_context(closing(_open_read_only(serial, name)))
        port.timeout = 0.25
        port.reset_input_buffer()
        boards.append(Board(port, mac))
    for b in boards:
        HardReset(b.port, uses_usb=usb[b.port.port])()
    def check_boot(b):
        for line in b.lines(time.monotonic() + 6):
            if "ELF file SHA256:" in line:
                if line.split("SHA256:")[1].strip().split(".")[0] != elf:
                    raise ValueError(f"Unexpected ELF on {b.port.port}")
                break
        else:
            raise TimeoutError(f"Missing boot evidence on {b.port.port}")
        b.expect(f"LAN mac={b.mac}", 4)
    for b in boards:
        check_boot(b)
    for b in boards:
        b.write(config)
        stack.callback(b.stop_on_error)
    hotspot = channel is None
    for b in boards:
        if hotspot:
            b.phy = None
        for attempt in range(3):
            try:
                b.ready(bssid, channel, 26)
                break
            except JoinTimeout as exc:
                if not hotspot or attempt == 2:
                    raise
                print(f"{exc}, retry {attempt + 1} before measurement", flush=True)
                b.port.reset_input_buffer()
                HardReset(b.port, uses_usb=usb[b.port.port])()
                check_boot(b)
                b.write(config)
        channel = b.channel
    if len({b.ip for b in boards}) != len(boards):
        raise ValueError("Duplicate STA address")
    return boards


def station(value):
    name, _, mac = value.partition("=")
    if not re.fullmatch(r"COM[1-9]\d*", name) or not re.fullmatch(r"(?:[0-9a-f]{2}:){5}[0-9a-f]{2}", mac):
        raise ValueError("Expected COM port and lowercase MAC address")
    return name, mac


def matrix(boards):
    a, b, c = boards
    singles = [("single", [s], None) for s in boards] + [("single", [], (b, c))]
    fanout, pairs = ("1v3", boards, None), ("2v2", [a], (b, c))
    return singles[:3] + [fanout, singles[3], pairs, pairs, fanout] + [("recovery", t, p) for _, t, p in reversed(singles)]


def directions(boards):
    """Keep the PC stream fixed and balance which board sends first in each adjacent pair."""
    a, b, c = boards
    ab, ba = (b, c), (c, b)
    singles = [("single", [a], None), ("single", [], ab), ("single", [], ba)]
    pairs = [("2v2", [a], link) for link in (ab, ba, ba, ab, ba, ab, ab, ba)]
    return singles + pairs + [("recovery", t, p) for _, t, p in reversed(singles)]


def compare(sample, baseline):
    for row in sample["streams"]:
        link = row["sender"], row["receiver"], row.get("fast", False)
        if sample["phase"] == "single":
            baseline[link] = row
            continue
        if link not in baseline:
            raise ValueError("Missing same-direction, same-rate baseline")
        before = baseline[link]
        row["retained"] = row["frames"] / before["frames"]
        row["p95_delta_us"] = row["p95_us"] - before["p95_us"]
        row["gap_delta_us"] = row["gap_us"] - before["gap_us"]


def _windows(boards, trials, bssid, channel, output, source, guard, load):
    baseline = {}
    report = None
    soak = load in ("soak1v3", "soak2v2", "peer-soak")
    fast = {"paced": [], "peer-soak": [], "mixed": boards[:1], "reverse": boards[-1:], "fast": boards,
            "soak1v3": boards, "soak2v2": boards[:1], "directions": boards[1:]}[load]
    if guard:
        guard()
    for label, targets, peer in trials:
        report = window(source, targets, peer, fast, soak=soak)
        active = targets + list(peer or ())
        for b in boards:
            if b not in active:
                b.command("P")
            b.ready(bssid, channel)
        if peer and "stalls" in report["streams"][-1]:
            read_arrivals(peer[1], report["streams"][-1], bssid, channel)
        if guard:
            guard()
        report.update(phase=label, rssi={b.ip: b.rssi for b in boards}, channel=channel,
                      load=load, phy={b.ip: b.phy for b in boards})
        if not soak:
            compare(report, baseline)
        print(json.dumps(report), file=output, flush=True)
        if label in ("1v3", "2v2"):
            print(f"{label} {load} {report['mbps']:.4f} Mbps, overlap {report['overlap_us']} us", flush=True)
    return report


def _finish(boards, output, stale_id=None, **summary):
    if stale_id is None:
        for b in boards:
            b.command("X")
            b.expect("LAN stopped")
    else:
        # Replay the previous window's warm-up. A generic disconnect alone is inconclusive.
        client, server = boards
        expected = stale_id % 0xffffffff + 1
        server.command("S", client.ip, expected)
        server.expect(f"LISTEN run={expected}")
        client.command("C", server.ip, stale_id)
        server.expect(f"REJECT run={expected} received={stale_id} seq=0", 3)
        client.expect(rf"lan_tcp: run={stale_id} stage=warmupeof seq=0 elapsed_us=[1-9]\d{{0,5}}", 3)
        # The client must stay associated until its FIN reaches the rejecting server.
        server.expect(f"PEER_EOF run={expected} seq=0", 3)
        server.expect("LAN failed", 3)
        client.command("X")
        client.expect(f"STOP run={stale_id}")
        client.expect("LAN failed", 3)
        summary.update(expected_id=expected, sent_id=stale_id)
    summary.update(complete=True, events={b.mac: b.events for b in boards})
    print(json.dumps(summary), file=output, flush=True)


def _reject_data(board, sock, expected, wrong):
    sent = time.monotonic_ns()
    sock.sendall(lan_echo.frame(wrong, 1))
    reject = f"REJECT run={expected} received={wrong} seq=1"
    # The server waits for our FIN. A buffered serial REJECT can arrive after that deadline.
    try:
        if sock.recv(1):
            raise ValueError("STA echoed data for the wrong stream")
        kind = "eof"
    except ConnectionResetError:
        kind = "reset"
    except TimeoutError as exc:
        board.expect(reject, 3)
        raise TimeoutError(f"{board.port.port} rejected run={wrong}, but TCP did not close") from exc
    sock.close()
    board.expect(reject, 3)
    board.expect(f"PEER_EOF run={expected} seq=1", 3)
    board.expect("LAN failed", 3)
    return sent, time.monotonic_ns(), kind


def _isolation(boards, bssid, channel, output, source, guard):
    previous = _windows(boards, [("single", boards, None)], bssid, channel, output, source, guard, "paced")
    control, other, stale = boards
    # Allocate three consecutive IDs disjoint from the preceding window, even at uint32 wrap.
    old = previous["streams"][2]["stream_id"]
    start = old + 1 if old <= 0xffffffff - 3 else 1
    ids = list(range(start, start + 3))
    for board, sid in zip(boards, ids):
        board.command("S", source, sid)
        board.expect(f"LISTEN run={sid}")
    with ExitStack() as stack, ThreadPoolExecutor(max_workers=3) as pool:
        sockets = [stack.enter_context(lan_echo.prepare(source, b.ip, sid)) for b, sid in zip(boards, ids)]
        good = pool.submit(lan_echo.measure, sockets[0], ids[0], time.monotonic_ns())
        time.sleep(.15)
        cross = pool.submit(_reject_data, other, sockets[1], ids[1], ids[0])
        prior = pool.submit(_reject_data, stale, sockets[2], ids[2], old)
        row = good.result()
        try:
            sends, rejects, kinds = zip(cross.result(), prior.result())
            if not all(row["first_ns"] < start < end < row["last_ns"] for start, end in zip(sends, rejects)):
                raise ValueError("Rejections outside the control flow")
        except (ValueError, RuntimeError, OSError):
            print(json.dumps(dict(isolation=False, ids=ids, control=row, events={b.mac: b.events for b in boards})),
                  file=output, flush=True)
            raise
    echo_result(control, ids[0], row)
    lan_echo.check_window([row], 5_000_000)
    control.ready(bssid, channel)
    control.command("X")
    control.expect("LAN stopped")
    if guard:
        guard()
    result = dict(isolation=True, channel=channel, ids=ids, wrong=[ids[0], old],
                  send_ns=sends, reject_ns=rejects, close_kind=kinds,
                  control=row, events={b.mac: b.events for b in boards})
    print(json.dumps(result), file=output, flush=True)
    print(f"Both wrong stream IDs rejected, control completed {row['frames']} frames", flush=True)


def run_trials(boards, trials, bssid, channel, output, source=None, guard=None, load="paced"):
    time.sleep(2)
    if load == "isolation":
        return _isolation(boards, bssid, channel, output, source, guard)
    if load == "soak1v3":
        trials = [("1v3", boards, None)]
    elif load == "soak2v2":
        trials = [("2v2", boards[:1], (boards[1], boards[2]))]
    elif load == "directions":
        trials = directions(boards)
    _windows(boards, trials, bssid, channel, output, source, guard, load)
    _finish(boards, output)


def run_peer_trials(boards, bssid, channel, output, *, reject=True, soak=False):
    """Run one paced long connection or ABBA at both rates on joined stations."""
    a, b = boards
    trials = [("single", [], (a, b)), ("single", [], (b, a)),
              ("recovery", [], (b, a)), ("recovery", [], (a, b))]
    try:
        if soak:
            last = _windows(boards, trials[:1], bssid, channel, output, None, None, "peer-soak")
        else:
            for load in ("fast", "paced"):
                last = _windows(boards, trials, bssid, channel, output, None, None, load)
        _finish(boards, output, last["run"] if reject else None)
    except (RuntimeError, ValueError, OSError) as exc:
        summary = dict(complete=False, error=type(exc).__name__, events={b.mac: b.events for b in boards})
        try:
            print(json.dumps(summary), file=output, flush=True)
        except (ValueError, OSError) as write_error:
            raise exc from write_error
        raise


def scan_peers(boards, bssid, channel, output):
    """Capture both production WIFI_SCAN replies in station order for offline replay."""
    if len(boards) != 2:
        raise ValueError("Expected two stations")
    commands, scans, elapsed = [], [], []
    end = time.monotonic() + 32  # Both 30 s device scans run concurrently.
    for b in boards:
        commands.append(time.monotonic_ns())
        b.command("Q")
    for b in boards:
        count, us = map(int, b.expect(r"SCAN count=(\d+) elapsed_us=(\d+)", end - time.monotonic()))
        if not 1 <= count <= 16 or not 0 < us <= 30_000_000:
            raise ValueError(f"Invalid or empty scan on {b.port.port}")
        records = [b.expect(r"SCAN record=([0-9a-f]{32})", end - time.monotonic())[0] for _ in range(count)]
        b.ready(bssid, channel, end - time.monotonic())
        scans.append(struct.pack("<I", count).hex() + "".join(records))
        elapsed.append(us)
    _finish(boards, output, scans=scans, elapsed_us=elapsed, command_ns=commands, channel=channel,
            stations=[b.mac for b in boards])


def current_link():
    def show(*args):
        return subprocess.check_output(["netsh", *args], encoding="oem", timeout=3, stderr=subprocess.DEVNULL)

    text = show("wlan", "show", "interfaces")
    fields = {k.strip(): v.strip() for k, v in re.findall(r"^ +([^:\n]+) : (.*)$", text, re.M)}
    if (len(re.findall(r"^ +SSID +:", text, re.M)) != 1 or fields.get("State") != "connected"
            or fields.get("Radio type") != "802.11ax" or fields.get("Network type") != "Infrastructure"
            or not re.fullmatch(r"(?:[0-9a-f]{2}:){5}[0-9a-f]{2}", fields.get("AP BSSID", "").lower())):
        raise ValueError("A single connected 802.11ax station is required (English netsh fields)")
    addresses = show("interface", "ipv4", "show", "addresses", "name=" + fields["Name"])
    ip, = re.findall(r"IP Address:\s*([0-9.]+)", addresses)
    bits, = re.findall(r"Subnet Prefix:\s*[0-9.]+/(\d+)", addresses)
    gateway, = re.findall(r"Default Gateway:\s*([0-9.]+)", addresses)
    return (fields["SSID"], fields["AP BSSID"].lower(), int(fields["Channel"]), IPv4Interface(f"{ip}/{bits}"), gateway)


def check_addresses(interface, gateway, boards):
    reserved = {interface.ip, IPv4Address(gateway), interface.network.network_address, interface.network.broadcast_address}
    for board in boards:
        addr = IPv4Address(board.ip)
        if addr not in interface.network or addr in reserved or addr.is_multicast or addr.is_loopback:
            raise ValueError("STA must have a unique on-link address distinct from the host and gateway")
        reserved.add(addr)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sta", type=station, action="append", required=True, help="COM port=STA MAC, once per STA")
    parser.add_argument("--image", required=True, type=Path, help="Already flashed LAN test image")
    profile_source = parser.add_mutually_exclusive_group()
    profile_source.add_argument("--profile", type=Path, help="Explicit Wi-Fi-only JSON, otherwise prompt privately")
    profile_source.add_argument("--hotspot-stdin", action="store_true", help="Read session Wi-Fi, BSSID and IPv4 from stdin")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--load", choices=("paced", "mixed", "reverse", "fast", "isolation", "soak1v3", "soak2v2",
                                       "directions"), default="paced",
                      help="Five-second matrix, paired directions, wrong IDs, or 90 seconds on the same connections")
    mode.add_argument("--peer-ap", metavar="BSSID", help="Two STAs on a dedicated forwarding AP, fast then paced ABBA")
    parser.add_argument("--channel", type=int, help="Expected channel of the dedicated AP")
    peer = parser.add_mutually_exclusive_group()
    peer.add_argument("--reject-first-frame", action="store_true", help="Replay a stale first frame after ABBA")
    peer.add_argument("--scan-only", action="store_true", help="Capture both stations' five-round Wi-Fi scans only")
    peer.add_argument("--peer-soak", action="store_true", help="Pace one 90 s TCP stream from the first STA to the second")
    parser.add_argument("--output", required=True, type=Path, help="New JSONL file under an ignored directory")
    args = parser.parse_args()
    stations = dict(args.sta)
    count = 2 if args.peer_ap is not None else 3
    if len(args.sta) != count or len(stations) != count or len(set(stations.values())) != count:
        parser.error(f"Expected {count} distinct C5 ports and MAC addresses")
    if args.peer_ap is not None:
        if (not args.profile or not re.fullmatch(r"(?:[0-9a-f]{2}:){5}[0-9a-f]{2}", args.peer_ap)
                or args.channel is None or not 1 <= args.channel <= 177):
            parser.error("Peer trials require a lowercase BSSID, --channel and --profile")
        config = provisioning(json.loads(args.profile.read_text(encoding="utf-8-sig")))
        with ExitStack() as stack, args.output.open("x", encoding="utf-8") as output:
            boards = join(stack, stations, args.image.read_bytes(), config, args.peer_ap, args.channel)
            time.sleep(2)
            if args.scan_only:
                scan_peers(boards, args.peer_ap, args.channel, output)
            else:
                run_peer_trials(boards, args.peer_ap, args.channel, output, reject=args.reject_first_frame,
                                soak=args.peer_soak)
        return
    if args.channel is not None or args.reject_first_frame or args.scan_only or args.peer_soak:
        parser.error("--channel, --reject-first-frame, --scan-only and --peer-soak require --peer-ap")
    link = current_link()
    ssid, bssid, channel, interface, gateway = link
    if args.hotspot_stdin:
        session = json.load(sys.stdin)
        profile = session["wifi"]
        interface = IPv4Interface(session["interface"])
        bssid = session["bssid"]
        if (not re.fullmatch(r"(?:[0-9a-f]{2}:){5}[0-9a-f]{2}", bssid) or not interface.ip.is_private
                or interface.ip.is_loopback or interface.ip.is_link_local or interface.network.overlaps(link[3].network)):
            raise ValueError("Invalid or overlapping hotspot network")
        gateway = str(interface.ip)
        channel = None
    elif args.profile:
        profile = json.loads(args.profile.read_text(encoding="utf-8-sig"))
        if not isinstance(profile, dict) or profile.get("ssid") != ssid:
            raise ValueError("Wi-Fi profile does not match the current connection")
    else:
        import getpass
        if not sys.stdin.isatty():
            raise ValueError("Provide a private profile or run in an interactive terminal")
        profile = {"ssid": ssid, "password": getpass.getpass("Current Wi-Fi password for C5 RAM only: ")}
    config = provisioning(profile)

    def guard():
        if current_link() != link:
            raise RuntimeError("Host Wi-Fi changed, stopping measurement")

    guard()
    with ExitStack() as stack, args.output.open("x", encoding="utf-8") as output:
        boards = join(stack, stations, args.image.read_bytes(), config, bssid, channel)
        check_addresses(interface, gateway, boards)
        channel = boards[0].channel
        print(f"Joined channel {channel}, PHY {[b.phy for b in boards]}, RSSI {[b.rssi for b in boards]}", flush=True)
        run_trials(boards, matrix(boards), bssid, channel, output, str(interface.ip), guard, args.load)


if __name__ == "__main__":
    main()
