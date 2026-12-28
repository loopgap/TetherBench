"""Run the real paced C5 sender with virtual socket replies and timer wakeups."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
STUBS = r'''
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <sys/types.h>
#define TB_HIL_LAN 1
#define TB_WIFI_AP 0
#define ESP_OK 0
#define pdTRUE 1
#define pdMS_TO_TICKS(x) (x)
typedef void *TaskHandle_t;
typedef void *esp_timer_handle_t;
typedef struct { void (*callback)(void *); void *arg; const char *name; } esp_timer_create_args_t;
int64_t esp_timer_get_time(void);
int esp_timer_create(const esp_timer_create_args_t *, esp_timer_handle_t *);
int esp_timer_start_once(esp_timer_handle_t, uint64_t);
bool esp_timer_is_active(esp_timer_handle_t);
int esp_timer_stop(esp_timer_handle_t);
int esp_timer_delete(esp_timer_handle_t);
TaskHandle_t xTaskGetCurrentTaskHandle(void);
void xTaskNotifyGive(TaskHandle_t);
unsigned ulTaskNotifyTake(int, unsigned);
void test_log(const char *tag, const char *fmt, ...);
#define ESP_LOGI test_log
#define ESP_LOGE test_log
struct timeval { long tv_sec, tv_usec; };
struct in_addr { uint32_t s_addr; };
struct sockaddr_in { int sin_family; unsigned short sin_port; struct in_addr sin_addr; };
struct sockaddr { int unused; };
typedef unsigned socklen_t;
typedef struct { int unused; } fd_set;
#define FD_ZERO(p) ((void)(p))
#define FD_SET(fd,p) ((void)(fd),(void)(p))
enum { AF_INET, SOCK_STREAM, IPPROTO_TCP, TCP_NODELAY, SOL_SOCKET, SO_RCVTIMEO,
       SO_SNDTIMEO, SO_REUSEADDR, F_SETFL, O_NONBLOCK, SO_ERROR, INADDR_ANY, SHUT_WR };
static inline unsigned short htons(unsigned short x) { return x; }
int socket(int, int, int);
int fcntl(int, int, int);
int connect(int, const struct sockaddr *, socklen_t);
int setsockopt(int, int, int, const void *, socklen_t);
int getsockopt(int, int, int, void *, socklen_t *);
int select(int, fd_set *, fd_set *, fd_set *, struct timeval *);
int bind(int, const struct sockaddr *, socklen_t);
int listen(int, int);
int accept(int, struct sockaddr *, socklen_t *);
int shutdown(int, int);
int close(int);
ssize_t send(int, const void *, size_t, int);
ssize_t recv(int, void *, size_t, int);
'''

HARNESS = r'''
#include <assert.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include "pair_tcp.c"

static int64_t now, begin, frame_start, timer_due;
static unsigned wanted_stalls, suffix_rtt, tail_rtt, sequence, completed, closes, deleted, cases;
static uint8_t wire[FRAME];
static struct stall observed[16], expected[17];
static unsigned logged, total_stalls, expected_count, expected_frames, expected_fps[90];
static unsigned frames, median, p95, maximum, gap, first, tail, elapsed, slow, slow_send, slow_offset;
static bool timer_active;

int64_t esp_timer_get_time(void) { return now; }
TaskHandle_t xTaskGetCurrentTaskHandle(void) { return (void *)1; }
void xTaskNotifyGive(TaskHandle_t task) { assert(task == (void *)1); }
int esp_timer_create(const esp_timer_create_args_t *a, esp_timer_handle_t *t)
{ assert(a->callback && a->arg == (void *)1); *t = (void *)2; return ESP_OK; }
int esp_timer_start_once(esp_timer_handle_t t, uint64_t delay)
{ assert(t == (void *)2 && delay && !timer_active); timer_due = now + delay; timer_active = true; return ESP_OK; }
unsigned ulTaskNotifyTake(int clear, unsigned timeout)
{ assert(clear == pdTRUE && timeout == 1000 && timer_active); now = timer_due; timer_active = false; return 1; }
bool esp_timer_is_active(esp_timer_handle_t t) { assert(t == (void *)2); return timer_active; }
int esp_timer_stop(esp_timer_handle_t t) { assert(t == (void *)2); timer_active = false; return ESP_OK; }
int esp_timer_delete(esp_timer_handle_t t) { assert(t == (void *)2 && !timer_active); ++deleted; return ESP_OK; }
int socket(int family, int kind, int protocol)
{ assert(family == AF_INET && kind == SOCK_STREAM && protocol == IPPROTO_TCP); return 7; }
int fcntl(int fd, int op, int flags)
{ assert(fd == 7 && op == F_SETFL && (flags == 0 || flags == O_NONBLOCK)); return 0; }
int connect(int fd, const struct sockaddr *a, socklen_t n)
{ assert(fd == 7 && a && n == sizeof(struct sockaddr_in)); return 0; }
int setsockopt(int fd, int level, int opt, const void *value, socklen_t size)
{ assert(fd == 7 && value && size && (level == IPPROTO_TCP || level == SOL_SOCKET)); (void)opt; return 0; }
int close(int fd) { assert(fd == 7); ++closes; return 0; }
// Server paths are compiled but must never open a real socket in this sender test.
int select(int n, fd_set *r, fd_set *w, fd_set *e, struct timeval *t)
{ (void)n; (void)r; (void)w; (void)e; (void)t; assert(false); return -1; }
int getsockopt(int fd, int level, int opt, void *value, socklen_t *size)
{ (void)fd; (void)level; (void)opt; (void)value; (void)size; assert(false); return -1; }
int bind(int fd, const struct sockaddr *a, socklen_t n)
{ (void)fd; (void)a; (void)n; assert(false); return -1; }
int listen(int fd, int backlog) { (void)fd; (void)backlog; assert(false); return -1; }
int accept(int fd, struct sockaddr *a, socklen_t *n)
{ (void)fd; (void)a; (void)n; assert(false); return -1; }
int shutdown(int fd, int how) { (void)fd; (void)how; assert(false); return -1; }
ssize_t send(int fd, const void *data, size_t size, int flags)
{
    assert(fd == 7 && size == FRAME && flags == 0);
    memcpy(wire, data, size);
    sequence = tb_u32(wire);
    frame_start = now;
    now += 100;
    return (ssize_t)size;
}
ssize_t recv(int fd, void *data, size_t size, int flags)
{
    assert(fd == 7 && size == FRAME && flags == 0);
    unsigned rtt = 1000;
    if (sequence && (sequence - 1) % 40 == 0 && (sequence - 1) / 40 < wanted_stalls)
        rtt = sequence == 641 ? suffix_rtt : 104000;
    if (tail_rtt && sequence && frame_start - begin == 89980000) rtt = tail_rtt;
    now = frame_start + rtt;
    memcpy(data, wire, size);
    if (!sequence) { begin = now; return (ssize_t)size; }
    ++completed;
    // Record the socket schedule independently of the sender's stored/printed statistics.
    if (now - begin < 90000000) {
        static int64_t previous_finish;
        static unsigned previous_rtt;
        if (sequence == 1) { previous_finish = begin; previous_rtt = 0; }
        unsigned reply_gap = (unsigned)(now - previous_finish);
        if (reply_gap > 100000) {
            assert(expected_count < 17);
            expected[expected_count++] = (struct stall){sequence, (unsigned)(frame_start - begin),
                                                       100, rtt, reply_gap, previous_rtt};
        }
        ++expected_frames;
        ++expected_fps[(now - begin) / 1000000];
        previous_finish = now;
        previous_rtt = rtt;
    }
    return (ssize_t)size;
}
void test_log(const char *tag, const char *fmt, ...)
{
    char text[1024];
    va_list args; va_start(args, fmt);
    int n = vsnprintf(text, sizeof text, fmt, args); va_end(args);
    assert(!strcmp(tag, "hil") && n > 0 && (size_t)n < sizeof text);
    unsigned run;
    if (!strncmp(text, "RESULT ", 7)) {
        int used = 0;
        assert(sscanf(text, "RESULT run=%u frames=%u p50_us=%u p95_us=%u max_us=%u gap_us=%u first_us=%u"
                           " tail_us=%u elapsed_us=%u slow_seq=%u slow_send_us=%u slow_offset_us=%u fps=%n",
                      &run, &frames, &median, &p95, &maximum, &gap, &first, &tail, &elapsed,
                      &slow, &slow_send, &slow_offset, &used) == 12);
        assert(run == 8 && used > 0);
        char *p = text + used;
        for (unsigned i = 0; i < 90; ++i) {
            char *end;
            unsigned value = (unsigned)strtoul(p, &end, 10);
            assert(end != p && value == expected_fps[i] && *end == (i == 89 ? '\0' : ','));
            p = end + (i < 89);
        }
    } else if (!strncmp(text, "STALLS ", 7)) {
        assert(sscanf(text, "STALLS run=%u count=%u", &run, &total_stalls) == 2 && run == 8);
    } else if (!strncmp(text, "STALL ", 6)) {
        assert(logged < 16);
        struct stall *s = &observed[logged++];
        assert(sscanf(text, "STALL run=%u seq=%u offset_us=%u send_us=%u rtt_us=%u gap_us=%u prev_rtt_us=%u",
                      &run, &s->seq, &s->start, &s->send, &s->rtt, &s->gap, &s->prev_rtt) == 7 && run == 8);
    } else assert(!strcmp(text, "START run=8 trace=1"));
}
static void run(unsigned count, unsigned suffix, unsigned final_rtt)
{
    now = begin = frame_start = timer_due = 0;
    wanted_stalls = count; suffix_rtt = suffix; tail_rtt = final_rtt;
    sequence = completed = closes = deleted = logged = total_stalls = expected_count = expected_frames = 0;
    frames = median = p95 = maximum = gap = first = tail = elapsed = slow = slow_send = slow_offset = 0;
    timer_active = false;
    memset(expected_fps, 0, sizeof expected_fps);
    bool eof = false;
    assert(pair_lan_client(1, 8, 92000000, false, true, &eof) && !eof);
    assert(closes == 1 && deleted == 1 && frames == expected_frames);
    assert(total_stalls == expected_count && expected_count == count);
    assert(logged == (count < 16 ? count : 16));
    for (unsigned i = 0; i < logged; ++i) {
        unsigned index = i;
        if (i == 15 && count == 17 && expected[16].gap > expected[15].gap) index = 16;
        assert(observed[i].seq == expected[index].seq && observed[i].start == expected[index].start);
        assert(observed[i].send == expected[index].send && observed[i].rtt == expected[index].rtt);
        assert(observed[i].gap == expected[index].gap && observed[i].prev_rtt == expected[index].prev_rtt);
    }
    ++cases;
}
int main(void)
{
    run(16, 104000, 0);
    run(17, 84000, 0);  // Smaller suffix gap keeps the sixteenth record.
    run(17, 104000, 0); // A tied suffix gap keeps the earliest maximum.
    run(17, 204000, 0); // Larger suffix gap replaces only the final slot.
    run(0, 0, 19999);
    assert(frames == 4500 && completed == 4500 && maximum == 19999 && slow == 4500);
    assert(tail == 1 && slow_offset == 89980000 && gap == 38999);
    const unsigned excluded_rtt[] = {20000, 120000};
    for (unsigned i = 0; i < 2; ++i) {
        run(0, 0, excluded_rtt[i]);
        assert(completed == 4500 && frames == 4499 && median == 1000 && p95 == 1000 && maximum == 1000);
        assert(slow == 1 && slow_send == 100 && slow_offset == 0 && first == 1000);
        assert(gap == 39000 && tail == 39000 && elapsed == 89980000 + excluded_rtt[i]);
        assert(total_stalls == 0 && logged == 0);
    }
    printf("pair TCP timing: %u production sender scenarios passed\n", cases);
    return 0;
}
'''


class PairTcpTimingTests(unittest.TestCase):
    def test_stall_overflow_and_window_tail(self):
        compiler = os.environ.get("CC") or shutil.which("gcc") or shutil.which("clang")
        self.assertIsNotNone(compiler, "A host C compiler is required for sender timing checks")
        with tempfile.TemporaryDirectory(prefix="tetherbench-pair-") as folder:
            path = Path(folder)
            (path / "timing_stubs.h").write_text(STUBS, encoding="utf-8")
            for name in ("device_config.h", "probe_wifi.h", "esp_log.h", "esp_timer.h",
                         "freertos/FreeRTOS.h", "freertos/task.h", "lwip/sockets.h"):
                header = path / name
                header.parent.mkdir(parents=True, exist_ok=True)
                header.write_text('#include "timing_stubs.h"\n', encoding="utf-8")
            harness = path / "timing.c"
            harness.write_text(HARNESS, encoding="utf-8")
            executable = path / ("timing.exe" if os.name == "nt" else "timing")
            subprocess.run([
                compiler, "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
                "-I", str(path), "-I", str(ROOT / "tests/wifi_pair/main"),
                "-I", str(ROOT / "components/probe_core/include"),
                str(harness), str(ROOT / "components/probe_core/probe_core.c"), "-o", str(executable),
            ], check=True, timeout=30)
            result = subprocess.run([str(executable)], capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn("pair TCP timing: 7 production sender scenarios passed", result.stdout)


if __name__ == "__main__":
    unittest.main()
