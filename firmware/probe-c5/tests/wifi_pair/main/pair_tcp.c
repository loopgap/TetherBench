#include "pair_tcp.h"
#include "probe_core.h"
#include "probe_wifi.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lwip/sockets.h"
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum
{
    PORT = 45451,
    FRAME = 1024,
    WINDOW_US = 5000000,
    EXCHANGE_US = 1000000,
    INTERVAL_US = 20000,
    PACED_LIMIT = WINDOW_US / INTERVAL_US,
    LIMIT = 4096
};

static bool configure(int fd)
{
    int one = 1;
    struct timeval timeout = {.tv_sec = 1};
    return setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one) == 0 &&
           setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof timeout) == 0 &&
           setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof timeout) == 0;
}

static bool transfer_bytes(int fd, uint8_t *data, size_t left, bool write_frame, int64_t deadline, bool *eof)
{
    while (left) {
        if (esp_timer_get_time() >= deadline)
            return false;
        ssize_t n = write_frame ? send(fd, data, left, 0) : recv(fd, data, left, 0);
        if (eof && n == 0 && left == FRAME && esp_timer_get_time() < deadline)
            *eof = true;
        if (n <= 0)
            return false;
        data += n;
        left -= n;
    }
    return esp_timer_get_time() < deadline;
}

static bool transfer(int fd, uint8_t *data, bool write_frame, int64_t deadline, bool *eof)
{
    return transfer_bytes(fd, data, FRAME, write_frame, deadline, eof);
}

#if TB_WIFI_AP || defined(TB_HIL_LAN)
struct stream
{
    int fd;
    uint8_t tx[FRAME], rx[FRAME];
    unsigned frames, slow_seq, slow_send_us;
#ifdef TB_HIL_LAN
    unsigned rtt[LAN_SOAK_SECONDS * 1000000 / INTERVAL_US];
    uint16_t fps[LAN_SOAK_SECONDS];
#else
    unsigned rtt[LIMIT];
#endif
#if TB_WIFI_AP
    unsigned first_us, tail_us, gap_us;
#endif
    int64_t end;
    TaskHandle_t owner;
    bool ok;
};

static bool connect_sta(int fd, uint32_t ip, int timeout_seconds)
{
    struct sockaddr_in addr = {.sin_family = AF_INET, .sin_port = htons(PORT), .sin_addr.s_addr = ip};
    if (fcntl(fd, F_SETFL, O_NONBLOCK) < 0)
        return false;
    if (connect(fd, (struct sockaddr *)&addr, sizeof addr) != 0) {
        if (errno != EINPROGRESS)
            return false;
        fd_set writable;
        FD_ZERO(&writable);
        FD_SET(fd, &writable);
        struct timeval timeout = {.tv_sec = timeout_seconds};
        int error;
        socklen_t len = sizeof error;
        if (select(fd + 1, NULL, &writable, NULL, &timeout) != 1 ||
            getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &len) != 0 || error)
            return false;
    }
    return fcntl(fd, F_SETFL, 0) == 0 && configure(fd);
}

static const char *exchange_error(struct stream *s, unsigned sequence, int64_t start, unsigned *send_us, bool *eof)
{
    tb_put32(s->tx, sequence);
    int64_t sending = esp_timer_get_time();
    if (!transfer(s->fd, s->tx, true, start + EXCHANGE_US, NULL))
        return "send";
    if (send_us)
        *send_us = (unsigned)(esp_timer_get_time() - sending);
    if (!transfer(s->fd, s->rx, false, start + EXCHANGE_US, eof))
        return "reply";
    return memcmp(s->tx, s->rx, FRAME) == 0 ? NULL : "mismatch";
}

static void record_rtt(struct stream *s, unsigned seq, unsigned rtt, unsigned send_us)
{
    s->rtt[seq - 1] = rtt;
    if (seq == 1 || rtt > s->rtt[s->slow_seq - 1]) {
        s->slow_seq = seq;
        s->slow_send_us = send_us;
    }
}

static int compare(const void *a, const void *b)
{
    unsigned x = *(const unsigned *)a, y = *(const unsigned *)b;
    return (x > y) - (x < y);
}
#endif

#if !TB_WIFI_AP
static bool wait_readable(int fd, int64_t deadline_us, int64_t timeout_us)
{
    int64_t now = esp_timer_get_time(), remaining = deadline_us - now;
    if (remaining <= 0)
        return false;
    if (remaining > timeout_us)
        remaining = timeout_us;
    struct timeval timeout = {.tv_sec = remaining / 1000000, .tv_usec = remaining % 1000000};
    fd_set readable;
    FD_ZERO(&readable);
    FD_SET(fd, &readable);
    return select(fd + 1, &readable, NULL, NULL, &timeout) == 1 && esp_timer_get_time() < now + remaining;
}

static bool receive_request(int fd, uint8_t *data, unsigned seq, int64_t deadline_us, int64_t first_wait_us,
                            int64_t *end, bool *eof)
{
    *end = deadline_us;
    if (seq == 1 && !wait_readable(fd, deadline_us, first_wait_us))
        return false;
    int64_t now = esp_timer_get_time();
    if (now >= deadline_us)
        return false;
    size_t used = 0;
    if (seq >= 2) {
        // The previous reply and next request belong to different one-second RTT budgets.
        // Only pay for select() if the first recv times out without consuming any bytes.
        if (now + 2 * EXCHANGE_US < *end)
            *end = now + 2 * EXCHANGE_US;
        ssize_t n = recv(fd, data, FRAME, 0);
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            if (!wait_readable(fd, *end, 2 * EXCHANGE_US))
                return false;
            n = recv(fd, data, FRAME, 0);
        }
        now = esp_timer_get_time();
        if (now >= *end)
            return false;
        if (n <= 0) {
            if (eof && n == 0)
                *eof = true;
            return false;
        }
        used = (size_t)n;
    }
    *end = now + EXCHANGE_US < deadline_us ? now + EXCHANGE_US : deadline_us;
    return transfer_bytes(fd, data + used, FRAME - used, false, *end, eof);
}

static int open_listener(uint32_t run)
{
    int64_t start = esp_timer_get_time();
    const char *stage;
    int listener = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    struct sockaddr_in addr = {.sin_family = AF_INET, .sin_port = htons(PORT), .sin_addr.s_addr = INADDR_ANY};
    struct timeval timeout = {.tv_usec = 100000};
#ifdef TB_HIL_LAN
    // Each LAN window opens a new listener while prior connections may still be closing.
    int reuse = 1;
#endif
    if (listener < 0)
        stage = "socket";
#ifdef TB_HIL_LAN
    else if (setsockopt(listener, SOL_SOCKET, SO_REUSEADDR, &reuse, sizeof reuse))
        stage = "reuse";
#endif
    else if (bind(listener, (struct sockaddr *)&addr, sizeof addr))
        stage = "bind";
    else if (listen(listener, 1))
        stage = "listen";
    else if (setsockopt(listener, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof timeout))
        stage = "timeout";
    else
        return listener;
    int error = errno;
    ESP_LOGE("lan_tcp", "run=%u stage=%s seq=0 elapsed_us=%u errno=%d", (unsigned)run, stage,
             (unsigned)(esp_timer_get_time() - start), error);
    if (listener >= 0)
        close(listener);
    return -1;
}
#endif

#if defined(TB_HIL_LAN)
static struct stream lan;
enum
{
    STALL_US = 100000,
    STALL_LIMIT = 16
};
struct stall
{
    unsigned seq, start, send, rtt, gap, prev_rtt;
};
// A station has only one role per window. The receiver reuses the sender's RTT array for arrival offsets.
static union
{
    unsigned echo[sizeof lan.rtt / sizeof lan.rtt[0]];
    struct stall stalls[STALL_LIMIT];
} trace;
static unsigned stall_count, arrival_count;
static uint32_t arrival_run;

bool pair_lan_arrival(uint32_t run, uint32_t seq)
{
    if (!run || run != arrival_run || !seq || seq > arrival_count)
        return false;
    unsigned offset = lan.rtt[seq - 1];
    ESP_LOGI("hil", "ARRIVAL run=%u seq=%u offset_us=%u gap_us=%u echo_us=%u", (unsigned)run, (unsigned)seq, offset,
             seq > 1 ? offset - lan.rtt[seq - 2] : 0, trace.echo[seq - 1]);
    return true;
}

static bool lan_failure(uint32_t run, const char *stage, unsigned seq, int64_t start)
{
    // esp_wifi_stop() later reports a voluntary disconnect even for a failed TCP transaction.
    ESP_LOGE("lan_tcp", "run=%u stage=%s seq=%u elapsed_us=%u", (unsigned)run, stage, seq,
             (unsigned)(esp_timer_get_time() - start));
    return false;
}

static bool echo_run(int fd, uint32_t run, int64_t deadline_us, bool fast, bool soak)
{
    memset(lan.tx, 0x5a, FRAME);
    tb_put32(lan.tx + 4, run);
    unsigned limit = (fast ? LIMIT : PACED_LIMIT) * (soak ? LAN_SOAK_SECONDS / 5 : 1);
    unsigned echo_seq = 0, echo_max_us = 0;
    unsigned gap_seq = 0, gap_us = 0, second_us = 0;
    int64_t previous = 0, first = 0;
    arrival_run = 0;
    for (unsigned seq = 0; seq <= limit + 1; seq++) {
        // The host can still be connecting and warming up two other links.
        bool eof = false;
        int64_t start = esp_timer_get_time(), end;
        if (!receive_request(fd, lan.rx, seq, deadline_us, 5 * EXCHANGE_US, &end, &eof)) {
            if (!eof || seq < 21 || esp_timer_get_time() >= end)
                return lan_failure(run, "receive", seq, start);
            if (soak && !fast) {
                arrival_run = run;
                arrival_count = seq - 1;
            }
            ESP_LOGI("hil",
                     "ECHO run=%u frames=%u echo_seq=%u echo_max_us=%u gap_seq=%u recv_gap_us=%u recv_gap2_us=%u",
                     (unsigned)run, seq - 1, echo_seq, echo_max_us, gap_seq, gap_us, second_us);
            return true;
        }
        int64_t received = esp_timer_get_time();
        tb_put32(lan.tx, seq);
        if (seq > limit) {
            ESP_LOGE("hil", "Frame limit exceeded run=%u limit=%u", (unsigned)run, limit);
            return false;
        }
        if (memcmp(lan.tx, lan.rx, FRAME)) {
            if (tb_u32(lan.rx + 4) != run) {
                ESP_LOGE("hil", "REJECT run=%u received=%u seq=%u", (unsigned)run, (unsigned)tb_u32(lan.rx + 4),
                         (unsigned)tb_u32(lan.rx));
                // Keep Wi-Fi up until the peer has seen EOF and closed its side.
                uint8_t byte;
                int64_t close_by = received + EXCHANGE_US;
                if (close_by > deadline_us)
                    close_by = deadline_us;
                if (shutdown(fd, SHUT_WR) || !wait_readable(fd, close_by, EXCHANGE_US) || recv(fd, &byte, 1, 0) != 0 ||
                    esp_timer_get_time() >= close_by)
                    return lan_failure(run, "reject", seq, received);
                ESP_LOGI("hil", "PEER_EOF run=%u seq=%u", (unsigned)run, seq);
            }
            return false;
        }
        if (!transfer(fd, lan.rx, true, end, NULL) || esp_timer_get_time() >= end)
            return lan_failure(run, "echo", seq, start);
        unsigned elapsed = (unsigned)(esp_timer_get_time() - received);
        if (soak && !fast && seq) {
            if (seq == 1)
                first = received;
            lan.rtt[seq - 1] = (unsigned)(received - first);
            trace.echo[seq - 1] = elapsed;
        }
        if (seq && (!echo_seq || elapsed > echo_max_us)) {
            echo_seq = seq;
            echo_max_us = elapsed;
        }
        if (seq >= 2) {
            unsigned gap = (unsigned)(received - previous);
            if (!gap_seq || gap > gap_us) {
                second_us = gap_us;
                gap_us = gap;
                gap_seq = seq;
            } else if (gap > second_us) {
                second_us = gap;
            }
        }
        previous = received;
    }
    return false;
}

bool pair_lan_serve(uint32_t source, uint32_t run, int64_t deadline_us, bool fast, bool soak)
{
    if (!source || !run || esp_timer_get_time() >= deadline_us)
        return false;
    int listener = open_listener(run);
    if (listener < 0)
        return false;
    ESP_LOGI("hil", "LISTEN run=%u", (unsigned)run);
    bool ok = false;
    if (wait_readable(listener, deadline_us, 5000000)) {
        struct sockaddr_in addr;
        socklen_t len = sizeof addr;
        int fd = accept(listener, (struct sockaddr *)&addr, &len);
        if (fd >= 0) {
            ok = addr.sin_addr.s_addr == source && configure(fd) && echo_run(fd, run, deadline_us, fast, soak);
            close(fd);
        }
    }
    close(listener);
    return ok;
}

static void wake_client(void *task)
{
    xTaskNotifyGive((TaskHandle_t)task);
}

static bool measure_lan(uint32_t run, int64_t deadline_us, esp_timer_handle_t timer, bool soak, bool *warmup_eof)
{
    unsigned seconds = soak ? LAN_SOAK_SECONDS : WINDOW_US / 1000000;
    memset(lan.fps, 0, sizeof lan.fps);
    memset(lan.tx, 0x5a, FRAME);
    tb_put32(lan.tx + 4, run);
    int64_t warmup = esp_timer_get_time();
    if (exchange_error(&lan, 0, warmup, NULL, warmup_eof) || esp_timer_get_time() - warmup >= EXCHANGE_US)
        return lan_failure(run, *warmup_eof ? "warmupeof" : "warmup", 0, warmup);
    arrival_run = 0;
    stall_count = 0;
    ESP_LOGI("hil", "START run=%u%s", (unsigned)run, soak ? " trace=1" : "");
    int64_t begin = esp_timer_get_time(), last = begin, end = begin + seconds * 1000000, next = begin;
    if (end > deadline_us)
        return false;
    unsigned frames = 0, gap = 0, first = 0, slow_offset_us = 0;
    for (;;) {
        int64_t start = esp_timer_get_time();
        if (start >= end)
            break;
        if (start < next) {
            if (esp_timer_start_once(timer, next - start) != ESP_OK || !ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(1000)))
                return false;
            continue;
        }
        unsigned send_us;
        const char *stage = exchange_error(&lan, frames + 1, start, &send_us, NULL);
        if (stage)
            return lan_failure(run, stage, frames + 1, start);
        int64_t finish = esp_timer_get_time();
        if (finish >= deadline_us || finish - start >= EXCHANGE_US)
            return lan_failure(run, "deadline", frames + 1, start);
        if (finish >= end)
            break;
        if (!frames)
            first = (unsigned)(finish - begin);
        if (frames >= sizeof lan.rtt / sizeof lan.rtt[0])
            return lan_failure(run, "limit", frames + 1, start);
        lan.fps[(unsigned)(finish - begin) / 1000000]++;
        record_rtt(&lan, ++frames, (unsigned)(finish - start), send_us);
        if (soak && finish - last > STALL_US) {
            // Keep the first 15 and the largest remaining gap. Report the full count even on overflow.
            unsigned i = stall_count < STALL_LIMIT ? stall_count : STALL_LIMIT - 1;
            if (stall_count++ < STALL_LIMIT || finish - last > trace.stalls[i].gap)
                trace.stalls[i] = (struct stall){frames,
                                                 (unsigned)(start - begin),
                                                 send_us,
                                                 lan.rtt[frames - 1],
                                                 (unsigned)(finish - last),
                                                 frames > 1 ? lan.rtt[frames - 2] : 0};
        }
        if (lan.slow_seq == frames)
            slow_offset_us = (unsigned)(start - begin);
        if (!soak && frames == LIMIT) {
            ESP_LOGE("hil", "Frame limit reached run=%u limit=%u", (unsigned)run, frames);
            return false;
        }
        if (finish - last > gap)
            gap = (unsigned)(finish - last);
        last = finish;
        next = timer ? start + INTERVAL_US : start;
        if (next > end)
            next = end;
    }
    if (frames < 20)
        return false;
    if (end - last > gap)
        gap = (unsigned)(end - last);
    qsort(lan.rtt, frames, sizeof(unsigned), compare);
    // Reuse the idle transmit buffer. No serial output during the timing window.
    char *fps = (char *)lan.tx;
    size_t used = 0;
    for (unsigned i = 0; i < seconds; i++) {
        int n = snprintf(fps + used, FRAME - used, "%s%u", i ? "," : "", (unsigned)lan.fps[i]);
        if (n < 0 || (size_t)n >= FRAME - used)
            return false;
        used += (size_t)n;
    }
    ESP_LOGI("hil",
             "RESULT run=%u frames=%u p50_us=%u p95_us=%u max_us=%u gap_us=%u first_us=%u tail_us=%u elapsed_us=%u"
             " slow_seq=%u slow_send_us=%u slow_offset_us=%u fps=%s",
             (unsigned)run, frames, lan.rtt[(frames - 1) / 2], lan.rtt[(95 * frames - 1) / 100], lan.rtt[frames - 1],
             gap, first, (unsigned)(end - last), (unsigned)(esp_timer_get_time() - begin), lan.slow_seq,
             lan.slow_send_us, slow_offset_us, fps);
    return true;
}

bool pair_lan_client(uint32_t target, uint32_t run, int64_t deadline_us, bool fast, bool soak, bool *warmup_eof)
{
    *warmup_eof = false;
    // Only paced board senders can retain every RTT for 90 seconds.
    if (!target || !run || (soak && fast) ||
        esp_timer_get_time() + (soak ? LAN_SOAK_SECONDS * 1000000 : WINDOW_US) > deadline_us)
        return false;
    lan.fd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (lan.fd < 0)
        return false;
    esp_timer_create_args_t args = {.callback = wake_client, .arg = xTaskGetCurrentTaskHandle(), .name = "lan"};
    esp_timer_handle_t timer = NULL;
    int64_t start = esp_timer_get_time();
    bool ok = connect_sta(lan.fd, target, 1);
    if (!ok)
        lan_failure(run, "connect", 0, start);
    else
        ok = (fast || esp_timer_create(&args, &timer) == ESP_OK) &&
             measure_lan(run, deadline_us, timer, soak, warmup_eof);
    close(lan.fd);
    if (ok && soak) {
        ESP_LOGI("hil", "STALLS run=%u count=%u", (unsigned)run, stall_count);
        for (unsigned i = 0; i < stall_count && i < STALL_LIMIT; i++) {
            const struct stall *s = &trace.stalls[i];
            ESP_LOGI("hil", "STALL run=%u seq=%u offset_us=%u send_us=%u rtt_us=%u gap_us=%u prev_rtt_us=%u",
                     (unsigned)run, s->seq, s->start, s->send, s->rtt, s->gap, s->prev_rtt);
        }
    }
    if (timer) {
        if (esp_timer_is_active(timer))
            esp_timer_stop(timer);
        esp_timer_delete(timer);
    }
    return ok;
}
#elif TB_WIFI_AP
static struct stream streams[2];

static bool sample(struct stream *s)
{
    // Both tasks use the AP's common start, even if one is scheduled late.
    int64_t begin = s->end - WINDOW_US, last = begin;
    s->frames = s->gap_us = 0;
    for (;;) {
        int64_t start = esp_timer_get_time();
        if (start >= s->end)
            break;
        unsigned send_us;
        if (s->frames == LIMIT || exchange_error(s, s->frames + 1, start, &send_us, NULL))
            return false;
        int64_t finish = esp_timer_get_time();
        if (finish - start >= EXCHANGE_US)
            return false;
        if (finish >= s->end)
            break;
        if (!s->frames)
            s->first_us = (unsigned)(finish - begin);
        if (finish - last > s->gap_us)
            s->gap_us = (unsigned)(finish - last);
        last = finish;
        record_rtt(s, ++s->frames, (unsigned)(finish - start), send_us);
    }
    s->tail_us = (unsigned)(s->end - last);
    if (s->tail_us > s->gap_us)
        s->gap_us = s->tail_us;
    return s->frames >= 20;
}

static void second_stream(void *arg)
{
    struct stream *s = arg;
    s->ok = ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(2000)) && sample(s);
    close(s->fd);
    xTaskNotifyGive(s->owner);
    vTaskDelete(NULL);
}

bool pair_tcp_measure(const wifi_sta_mac_ip_list_t *pair, int first, int count)
{
    if (!pair || pair->num != 2 || first < 0 || first > 1 || count < 1 || count > 2 - first)
        return false;
    int opened = 0;
    bool ok = false;
    for (int i = 0; i < count; i++) {
        struct stream *s = &streams[i];
        s->fd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        if (s->fd < 0)
            goto cleanup;
        opened++;
        uint32_t ip = pair->sta[first + i].ip.addr;
        memset(s->tx, 0x5a + first + i, FRAME);
        memcpy(s->tx + sizeof(unsigned), &ip, sizeof ip);
        if (!connect_sta(s->fd, ip, 2) || exchange_error(s, 0, esp_timer_get_time(), NULL, NULL))
            goto cleanup;
    }
    TaskHandle_t worker = NULL;
    if (count == 2) {
        streams[1].owner = xTaskGetCurrentTaskHandle();
        if (xTaskCreate(second_stream, "tcp2", 4096, &streams[1], 2, &worker) != pdPASS)
            goto cleanup;
        opened--; // The worker now owns its socket.
    }
    streams[0].end = streams[1].end = esp_timer_get_time() + WINDOW_US;
    if (worker)
        xTaskNotifyGive(worker);
    ok = sample(&streams[0]);
    if (worker && (!ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(8500)) || !streams[1].ok))
        ok = false;
cleanup:
    while (opened)
        close(streams[--opened].fd);
    if (!ok)
        return false;
    for (int i = 0; i < count; i++) {
        struct stream *s = &streams[i];
        unsigned n = s->frames;
        qsort(s->rtt, n, sizeof(unsigned), compare);
        struct in_addr ip = {.s_addr = pair->sta[first + i].ip.addr};
        ESP_LOGI("hil", "TCP links=%d ip=%s frames=%u p50_us=%u p95_us=%u max_us=%u", count, inet_ntoa(ip), n,
                 s->rtt[(n - 1) / 2], s->rtt[(95 * n - 1) / 100], s->rtt[n - 1]);
        ESP_LOGI("hil", "slow ip=%s seq=%u send_us=%u first_us=%u tail_us=%u gap_us=%u", inet_ntoa(ip), s->slow_seq,
                 s->slow_send_us, s->first_us, s->tail_us, s->gap_us);
    }
    return true;
}
#else
void pair_tcp_serve(int64_t end_us)
{
    int listener = open_listener(0);
    if (listener < 0)
        return;
    struct sockaddr_in addr;
    unsigned sessions = 0;
    uint8_t reported_channel = 0;
    while (sessions < 2 && esp_timer_get_time() < end_us) {
        tb_wifi_tick(esp_timer_get_time() / 1000);
        uint8_t channel = tb_wifi_ready() ? tb_wifi_channel() : 0;
        if (channel && channel != reported_channel && tb_wifi_ready_on_channel(channel)) {
            ESP_LOGI("hil", "CSA channel=%d", channel);
            reported_channel = channel;
        }
        socklen_t len = sizeof addr;
        int fd = accept(listener, (struct sockaddr *)&addr, &len);
        if (fd < 0) {
            if (errno == EAGAIN || errno == EWOULDBLOCK || errno == ETIMEDOUT)
                continue;
            break;
        }
        if (addr.sin_addr.s_addr == inet_addr("192.168.4.1") && configure(fd)) {
            sessions++;
            uint8_t data[FRAME];
            unsigned frames = 0, max_us = 0, slow_seq = 0;
            for (unsigned i = 0; i <= LIMIT; i++) {
                // The AP can spend 2 s connecting and 1 s warming up the other station.
                int64_t frame_end;
                if (!receive_request(fd, data, i, end_us, 4 * EXCHANGE_US, &frame_end, NULL))
                    break;
                int64_t received = esp_timer_get_time();
                if (!transfer(fd, data, true, frame_end, NULL))
                    break;
                unsigned elapsed = (unsigned)(esp_timer_get_time() - received);
                frames = i;
                if (i && (!slow_seq || elapsed > max_us)) {
                    max_us = elapsed;
                    slow_seq = i;
                }
            }
            ESP_LOGI("hil", "echo session=%u frames=%u max_us=%u seq=%u", sessions, frames, max_us, slow_seq);
        }
        close(fd);
    }
    close(listener);
}
#endif
