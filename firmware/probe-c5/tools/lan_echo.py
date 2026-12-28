"""One TCP echo stream for the C5 LAN bench."""

from ipaddress import IPv4Address
import socket
import struct
import sys
import time

if sys.platform == "win32":
    import ctypes


SECOND = 1_000_000_000
INTERVAL = 20_000_000
FAST_LIMIT = 4096
SOAK_SECONDS = 90


def _fast_limit(seconds):
    if type(seconds) is not int or seconds not in (5, SOAK_SECONDS):
        raise ValueError("Expected a 5 or 90 second echo window")
    return FAST_LIMIT * (seconds // 5)


def _check_run(run):
    if type(run) is not int or not 1 <= run <= 0xffffffff:
        raise ValueError("run must be a nonzero uint32")


def frame(run, seq):
    return struct.pack("<II", seq, run) + b"\x5a" * 1016


def _exchange(sock, run, seq, sent):
    request = frame(run, seq)
    sock.settimeout(1)
    sending = time.monotonic_ns()
    sock.sendall(request)
    send_us = (time.monotonic_ns() - sending) // 1000
    reply = bytearray()
    while len(reply) < len(request):
        remaining = sent + SECOND - time.monotonic_ns()
        if remaining <= 0:
            raise TimeoutError("C5 echo exceeded one second")
        sock.settimeout(remaining / SECOND)
        chunk = sock.recv(len(request) - len(reply))
        if not chunk:
            raise ConnectionError("C5 closed before the full echo")
        reply.extend(chunk)
    received = time.monotonic_ns()
    if received - sent >= SECOND:
        raise TimeoutError("C5 echo exceeded one second")
    if reply != request:
        raise ValueError("C5 echo differs from the request")
    return received, send_us


def prepare(source, target, run):
    """Bind to the selected interface and warm up. The caller owns the returned socket."""
    _check_run(run)
    source, target = IPv4Address(source), IPv4Address(target)
    if source.is_unspecified or target.is_unspecified:
        raise ValueError("Explicit source and target IPv4 addresses required")
    sock = socket.create_connection((str(target), 45451), timeout=1, source_address=(str(source), 0))
    try:
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        _exchange(sock, run, 0, time.monotonic_ns())
        sock.settimeout(1)
        return sock
    except BaseException:
        sock.close()
        raise


def _tcp_counters(sock):
    """Windows mstcpip.h TCP_INFO_v0, BytesOut through TimeoutEpisodes."""
    if sys.platform != "win32":
        return None
    layout = struct.Struct("<48xQQ5I4x")
    version, size = ctypes.c_uint(0), ctypes.c_uint()
    data = ctypes.create_string_buffer(layout.size)
    rc = ctypes.windll.ws2_32.WSAIoctl(ctypes.c_size_t(sock.fileno()), 0xD8000027,  # SIO_TCP_INFO
                                      ctypes.byref(version), 4, data, layout.size, ctypes.byref(size), None, None)
    if rc == 0 and size.value == layout.size:
        return layout.unpack(data)
    return None


def measure(sock, run, start_ns, fast=False, *, seconds=5):
    """Keep one connection from a shared monotonic start, excluding any late final echo."""
    _check_run(run)
    if type(fast) is not bool:
        raise ValueError("Expected a boolean fast flag")
    limit = _fast_limit(seconds)
    end = start_ns + seconds * SECOND
    fps = [0] * seconds
    soak = seconds == SOAK_SECONDS
    if soak:
        idle, sends, elapsed = [0] * seconds, [0] * seconds, [0] * seconds
        before = _tcp_counters(sock)
    due = first = last = start_ns
    gap = echoes = slow_seq = slow_send_us = slow_start_ns = 0
    rtt = []
    while due < end:
        sent = time.monotonic_ns()
        if sent >= end:
            break
        if sent < due:
            time.sleep((due - sent) / SECOND)
            continue
        due = sent if fast else sent + INTERVAL
        received, send_us = _exchange(sock, run, echoes + 1, sent)
        echoes += 1
        if received >= end:
            break
        if fast and echoes == limit:
            raise ValueError(f"Fast echo reached {limit} frames before the window ended")
        index = (received - start_ns) // SECOND
        fps[index] += 1
        if soak:
            idle[index] += sent - last
            sends[index] += send_us
            elapsed[index] += received - sent
        if not rtt:
            first = received
        gap = max(gap, received - last)
        last = received
        rtt.append((received - sent) // 1000)
        if not slow_seq or rtt[-1] > rtt[slow_seq - 1]:
            slow_seq, slow_send_us, slow_start_ns = echoes, send_us, sent
    n = len(rtt)
    if n < 20:
        raise ValueError("Too few complete C5 echoes for P95")
    rtt.sort()
    row = {"frames": n, "echoes": echoes, "p50_us": rtt[(n - 1) // 2], "p95_us": rtt[(95 * n - 1) // 100],
           "max_us": rtt[-1], "gap_us": max(gap, end - last) // 1000, "first_ns": first, "last_ns": last,
           "slow_seq": slow_seq, "slow_send_us": slow_send_us, "slow_start_ns": slow_start_ns, "fps": fps}
    if soak:
        row.update(start_ns=start_ns, idle_us=[ns // 1000 for ns in idle], send_us=sends,
                   rtt_us=[ns // 1000 for ns in elapsed])
        after = _tcp_counters(sock)
        if before and after and all(a >= b for a, b in zip(after, before)):
            fields = ("bytes_out", "bytes_in", "reordered", "retrans", "fast_retrans", "dup_acks", "timeouts")
            row["tcp"] = {key: a - b for key, a, b in zip(fields, after, before)}
    return row


def minimum_rtt_sum_us(frames, p50, p95, maximum):
    """Lower bound for one stream with one outstanding echo, using the sorted RTT indices."""
    i, j = (frames - 1) // 2, (95 * frames - 1) // 100
    return (j - i) * p50 + (frames - 1 - j) * p95 + maximum


def check_window(rows, overlap_us, *, seconds=5):
    """Validate independently paced streams and return aggregate payload Mbps."""
    limit = _fast_limit(seconds)
    duration = seconds * 1_000_000
    if not isinstance(rows, list) or not 1 <= len(rows) <= 3:
        raise ValueError("Expected one to three echo streams")
    if type(overlap_us) is not int or not duration - 500_000 <= overlap_us <= duration:
        raise ValueError("Invalid echo window overlap")
    fields = ("frames", "echoes", "p50_us", "p95_us", "max_us", "gap_us")
    total = 0
    for row in rows:
        if not isinstance(row, dict) or any(type(row.get(key)) is not int for key in fields):
            raise ValueError("Missing or noninteger echo measurement")
        n, echoes, p50, p95, maximum, gap = (row[key] for key in fields)
        fast = row.get("fast", False)
        if type(fast) is not bool:
            raise ValueError("Expected a boolean fast flag")
        if fast and n >= limit:
            raise ValueError(f"Fast echo reached {limit} frames before the window ended")
        if not 20 <= n <= echoes <= (limit if fast else seconds * SECOND // INTERVAL) or echoes > n + 1:
            raise ValueError("Invalid frame or echo count")
        if "fps" in row or seconds == SOAK_SECONDS:
            fps = row.get("fps")
            if (not isinstance(fps, list) or len(fps) != seconds or
                    any(type(count) is not int or count < 0 for count in fps) or sum(fps) != n):
                raise ValueError("Invalid per-second echo counts")
            carry = empty = longest_empty = 0
            for count in fps:
                empty = 0 if count else empty + 1
                longest_empty = max(longest_empty, empty)
                if empty * 1_000_000 > gap or (count + 1) * (gap + 1) <= 1_000_000:
                    raise ValueError("Per-second echo count disagrees with longest gap")
                if not fast:
                    # Only one unfinished request can carry over, even after several slow seconds.
                    carry = min(1, carry + SECOND // INTERVAL - count)
                    if carry < 0:
                        raise ValueError("Impossible per-second paced echo count")
            # Only the two seconds containing the gap endpoints can still have replies.
            if gap >= (longest_empty + 2) * 1_000_000:
                raise ValueError("Longest gap contradicts per-second echo counts")
        # The n replies divide the window into n + 1 gaps, rounded down to microseconds.
        if not 0 < p50 <= p95 <= maximum < 1_000_000 or not max(maximum, duration // (n + 1)) <= gap < duration:
            raise ValueError("Invalid echo latency or gap")
        if minimum_rtt_sum_us(n, p50, p95, maximum) >= duration:
            raise ValueError("Echo stream exhausts the window RTT budget")
        if not fast:
            # A late final echo still required its request to start before the deadline.
            interval_us = INTERVAL // 1000
            excess = (max(0, rtt - interval_us) for rtt in (p50, p95, maximum))
            if (echoes - 1) * interval_us + minimum_rtt_sum_us(n, *excess) >= duration:
                raise ValueError("Impossible paced echo timing in the window")
        total += n
    return total * 1024 * 8 / duration
