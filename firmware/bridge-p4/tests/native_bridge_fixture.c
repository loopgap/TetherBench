/* Included by the bridge_main host harness. Exercise real USB callbacks and SPI framing. */
static unsigned usb_speed = TUSB_SPEED_HIGH, writes, reads, cancels, bulk_length, step_ms;
static uint8_t bulk[TB_NATIVE_PACKET], last_op, dap_status;
static unsigned scan_count;
static bool short_bulk_write;
static struct tb_link_frame ack, rpc;
static const uint64_t owner = UINT64_C(0xf123456789abcdef);

struct dap_vector {
    size_t request_size;
    uint8_t request[TB_NATIVE_PACKET];
    size_t reply_size;
    uint8_t reply[TB_NATIVE_PACKET];
};
static const struct dap_vector *current_vector;

unsigned tud_speed_get(void) { return usb_speed; }
int64_t esp_timer_get_time(void) { return (int64_t)ticks * 1000; }
void tb_native_usb_configure(tinyusb_config_t *cfg) { (void)cfg; }
uint32_t tud_vendor_write(const void *data, uint32_t size)
{
    assert(size && size <= sizeof bulk);
    memcpy(bulk, data, size);
    bulk_length = size;
    return short_bulk_write ? size - 1 : size;
}

static bool native_spi(const uint8_t *tx, uint8_t *rx)
{
    struct tb_link_frame frame;
    ticks += step_ms;
    if (transfer_fails) return false;
    if (memcmp(tx, "TBLK", 4)) return tb_link_encode(&ack, rx);
    assert(tb_link_decode(tx, &frame));
    ack = (struct tb_link_frame){.op = frame.op, .sequence = frame.sequence, .flags = TB_LINK_RESPONSE_FLAG};
    if (frame.op == TB_LINK_PING) {
        assert(!frame.offset && !frame.length && !frame.total);
        ack.length = ack.total = 8;
        memcpy(ack.data, (uint8_t[]){1, 1, 1, 6, 0, 0, 0, 0}, 8);
    } else if (frame.op == TB_LINK_PEER_WRITE) {
        ++writes;
        if (frame.total == 24 && frame.length == 12) {
            ack.total = 24;
            ack.offset = frame.offset + 12;
            if (!frame.offset) {
                rpc = frame;
                memset(rx, 0, TB_LINK_FRAME_BYTES);
                return true;
            }
            assert(frame.offset == 12 && frame.sequence == rpc.sequence);
            memcpy(frame.data + 12, frame.data, 12);
            memcpy(frame.data, rpc.data, 12);
            frame.offset = 0;
            frame.length = 24;
        }
        assert(frame.length >= 24 && frame.total == frame.length);
        assert(tb_link_get32(frame.data + 16) == (uint32_t)owner);
        assert(tb_link_get32(frame.data + 20) == owner >> 32);
        if (frame.data[5] != 48) assert(tb_link_get32(frame.data + 8) == frame.sequence);
        ack.total = ack.offset = frame.length;
        rpc = frame;
        last_op = frame.data[5];
        size_t size = 0;
        uint8_t *payload = rpc.data + 24;
        if (last_op == 16) {
            assert(tb_link_get32(frame.data + 12) == frame.length - 24u);
            size = 2;
            if (current_vector) {
                assert(frame.length == 24 + current_vector->request_size);
                assert(!memcmp(payload, current_vector->request, current_vector->request_size));
                size = current_vector->reply_size;
                memcpy(payload, current_vector->reply, size);
            } else {
                assert(frame.length == 26 && payload[0] == 0 && payload[1] >= 0xfe);
                bool count = payload[1] == 0xfe;
                payload[1] = count ? 1 : 2;
                payload[2] = count ? 8 : 0;
                payload[3] = 4;
                size += payload[1];
            }
        } else if (last_op == 48) {
            assert(frame.length == 24);
            if (scan_count) {
                size = 20;
                tb_link_put32(payload, scan_count);
            }
        } else if (last_op == 3) {
            assert(frame.length == 28 && tb_link_get32(payload) == 60000);
        } else {
            assert(last_op == 4 && frame.length == 24);
        }
        unsigned status = last_op == 48 && !scan_count ? 3 : last_op == C5_DAP ? dap_status : 0;
        tb_link_put16(rpc.data + 6, 0x8000 | status);
        tb_link_put32(rpc.data + 12, size);
        rpc.total = rpc.length = 24 + size;
    } else if (frame.op == TB_LINK_READ) {
        ++reads;
        assert(frame.sequence == rpc.sequence);
        ack.length = ack.total = rpc.length;
        memcpy(ack.data, rpc.data, rpc.length);
    } else {
        assert(frame.op == TB_LINK_CANCEL && frame.sequence == rpc.sequence);
        ++cancels;
    }
    memset(rx, 0, TB_LINK_FRAME_BYTES);
    return true;
}

static void run_next(void)
{
    assert(xQueueReceive(request_queue, &active_request, 0) == pdTRUE);
    process_request();
}

static void control(uint8_t op, uint64_t lease, unsigned status)
{
    uint8_t wire[TB_BRIDGE_FRAME_BYTES];
    struct tb_bridge_frame frame = {.opcode = op, .sequence = 7, .length = 8};
    tb_link_put32(frame.payload, (uint32_t)lease);
    tb_link_put32(frame.payload + 4, (uint32_t)(lease >> 32));
    tb_bridge_encode(&frame, wire);
    output_size = 0;
    parser_feed(wire, sizeof wire);
    run_next();
    assert(output_size == sizeof wire && tb_bridge_decode(output, &frame));
    assert(frame.sequence == 7 && frame.length == 1 && frame.payload[0] == status);
    assert(frame.opcode == (status ? TB_BRIDGE_ERROR : op));
}

static void bulk_request(const uint8_t *bytes, size_t size, unsigned reply_size)
{
    bulk_length = 0;
    tud_vendor_rx_cb(0, bytes, size);
    run_next();
    assert(bulk_length == reply_size);
    assert(bulk[0] == (reply_size == 1 ? 0xff : bytes[0]));
}

static void reject_bulk(const uint8_t *bytes, size_t size)
{
    unsigned before = transfer_calls;
    bulk_request(bytes, size, 1);
    tud_vendor_tx_cb(0, 1);
    assert(transfer_calls == before);
}

static void check_vector(const struct dap_vector *vector)
{
    current_vector = vector;
    if (vector->request_size > 1) reject_bulk(vector->request, vector->request_size - 1);
    unsigned before = writes;
    bulk_request(vector->request, TB_NATIVE_PACKET, vector->reply_size);
    assert(writes == before + 1 && reads == writes && cancels == writes);
    assert(!memcmp(bulk, vector->reply, vector->reply_size));
    tud_vendor_tx_cb(0, bulk_length);
    current_vector = NULL;
}

static void exercise_dap_commands(void)
{
    /* Feed zero-padded USB transfers and require exact, unpadded C5 payloads, including trailing data zeros. */
    static const struct dap_vector vectors[] = {
        {2, {0, 0xf0}, 4, {0, 2, 0x31, 0}},
        {3, {1, 0, 1}, 2, {1, 0}},
        {2, {2, 1}, 2, {2, 1}},
        {6, {4, 2, 0, 0, 0, 0}, 2, {4, 0}},
        {9, {5, 0, 2, 2, 5, 4, 0, 0, 0}, 7, {5, 2, 1, 0x77, 0x14, 0xa0, 0x2b}},
        {8, {5, 0, 1, 0x12, 0x77, 0x14, 0xa0, 0x2b}, 3, {5, 1, 1}},
        {13, {6, 0, 2, 0, 0x0d, 1, 2, 3, 4, 5, 6, 7, 0}, 4, {6, 2, 0, 1}},
        {5, {6, 0, 127, 0, 0x0f}, 512, {6, 127, 0, 1, [511] = 0x5a}},
        {6, {8, 0, 0, 0, 0, 0}, 2, {8, 0}},
        {3, {9, 1, 0}, 2, {9, 0}},
        {1, {0x0a}, 3, {0x0a, 0, 0}},
        {7, {0x10, 0, 0, 0, 0, 0, 0}, 2, {0x10, 0xa3}},
        {5, {0x11, 0x40, 0x42, 0x0f, 0}, 2, {0x11, 0}},
        {34, {0x12, 0, 0xff}, 2, {0x12, 0}},
        {2, {0x13, 0}, 2, {0x13, 0}},
        {6, {0x1d, 2, 0x88, 9, 0x42, 0}, 3, {0x1d, 0, 0xff}},
        /* 56 output groups of 64 clocks, then 40 clocks, consume all 512 bytes. */
        {512, {0x1d, 57, [506] = 40, [510] = 0xa5}, 2, {0x1d, 0}},
        {10, {0x7f, 3, 0, 0xf0, 1, 0, 0, 9, 1, 0}, 10, {0x7f, 3, 0, 2, 0x31, 0, 1, 0, 9, 0}},
        {1, {3}, 2, {3, 0}},
    };
    for (size_t i = 0; i < sizeof vectors / sizeof vectors[0]; ++i) check_vector(&vectors[i]);
    reject_bulk((uint8_t[]){2, 2}, 2);
    reject_bulk((uint8_t[]){0, 1, 1}, 3);
    reject_bulk((uint8_t[]){6, 0, 128, 0, 2}, 5);
    reject_bulk((uint8_t[]){0x7f, 1, 0x7f, 1, 3}, 5);
    reject_bulk((uint8_t[]){0x7f, 2, 3, 6, 0, 127, 0, 2}, 8);
    reject_bulk((uint8_t[513]){3}, 513);
    struct dap_vector sequences = {66, {0x1d, 64}, 66, {0x1d, 0}};
    memset(sequences.request + 2, 0x88, 64);
    check_vector(&sequences);
    sequences.request[1] = 65;
    sequences.request[66] = 0x88;
    reject_bulk(sequences.request, 67);
    struct dap_vector batch = {18, {0x7f, 16}, 34, {0x7f, 16}};
    memset(batch.request + 2, 3, 16);
    for (unsigned i = 0; i < 16; ++i) batch.reply[2 + 2 * i] = 3;
    check_vector(&batch);
    batch.request[1] = 17;
    batch.request[18] = 3;
    reject_bulk(batch.request, 19);
}

static void scan_reply(unsigned count, bool mismatch, bool split)
{
    static uint32_t sequence = 30;
    scan_count = count;
    struct tb_link_frame frame = {.op = TB_LINK_PEER_WRITE, .sequence = ++sequence, .total = 24, .length = 24,
                                  .data = {'T','B','C','5',1,48}};
    tb_link_put32(frame.data + 8, split ? 0 : frame.sequence + 1);
    tb_link_put32(frame.data + 16, (uint32_t)owner);
    tb_link_put32(frame.data + 20, owner >> 32);
    output_size = 0;
    if (split) {
        frame.length = 12;
        process_link(&frame, ticks);
        frame.offset = 12;
        memcpy(frame.data, frame.data + 12, 12);
        process_link(&frame, ticks); /* The final fragment may be acknowledged again. */
    }
    process_link(&frame, ticks);
    if (mismatch) rpc.data[8]++;
    frame.op = TB_LINK_READ;
    frame.total = frame.length = frame.offset = 0;
    process_link(&frame, ticks);
    frame.op = TB_LINK_CANCEL;
    process_link(&frame, ticks);
    assert(output_size == (split ? 5 : 3) * TB_LINK_FRAME_BYTES);
}

static void exercise_native(void)
{
    uint8_t info[512] = {0, 0xff};
    tinyusb_event_t detach = {.id = TINYUSB_EVENT_DETACHED};
    bulk_request(info, 2, 1);
    tud_vendor_tx_cb(0, 1);
    usb_speed = 1;
    control(4, owner, TB_BRIDGE_LINK_OFFLINE);
    usb_speed = TUSB_SPEED_HIGH;
    control(4, 0, TB_BRIDGE_BAD_LENGTH);
    assert(!transfer_calls);
    control(4, owner, TB_BRIDGE_OK);
    assert(last_op == 3 && writes == 1 && reads == 1 && cancels == 1);
    control(4, owner, TB_BRIDGE_BUSY);
    control(6, owner + 1, TB_BRIDGE_BUSY);
    output_size = 0;
    process_link(&expected, ticks);
    struct tb_link_frame refused;
    assert(tb_link_decode(output, &refused) && (refused.flags & 255) == TB_LINK_BUSY && writes == 1);
    tud_vendor_rx_cb(0, info, sizeof info);
    tud_vendor_rx_cb(0, info, sizeof info);
    assert(queues[0].count == 1);
    run_next();
    assert(bulk_length == 4 && !memcmp(bulk, (uint8_t[]){0,2,0,2}, 4));
    tud_vendor_rx_cb(0, info, 2);
    assert(!queues[0].count);
    tud_vendor_tx_cb(0, 4);
    info[1] = 0xfe;
    bulk_request(info, 2, 3);
    assert(bulk[1] == 1 && bulk[2] == 1);
    tud_vendor_tx_cb(0, 3);
    assert(writes == 3 && reads == writes && cancels == writes);
    exercise_dap_commands();
    /* STA refused the clock or SWD mapping before execution. Its lease is still usable. */
    const struct dap_vector denied[] = {{5, {0x11, 0x80, 0x84, 0x1e, 0}, 0, {0}}, {2, {2, 1}, 0, {0}}};
    for (unsigned i = 0; i < 2; ++i) {
        current_vector = &denied[i];
        dap_status = i ? 8 : 1;
        unsigned prior = writes;
        bulk_request(current_vector->request, current_vector->request_size, 1);
        tud_vendor_tx_cb(0, 1);
        assert(!native.fault && native.lease == owner && writes == prior + 1 && cancels == writes);
    }
    current_vector = NULL;
    dap_status = 0;
    bulk_request(info, 2, 3);
    tud_vendor_tx_cb(0, 3);
    unsigned before = writes;
    ticks += 15000;
    control(5, owner, TB_BRIDGE_OK);
    control(6, owner, TB_BRIDGE_OK);
    assert(last_op == 4 && !native.lease && writes == before + 2 && writes == reads && writes == cancels);

    scan_reply(0, false, true);
    cdc_line_state(0, NULL);
    before = transfer_calls;
    control(4, owner, 7);
    assert(transfer_calls == before && !native.lease && !native.fault);
    scan_reply(2, false, false); /* Truncated result */
    control(4, owner, 7);
    scan_reply(1, true, false);
    control(4, owner, 7);
    scan_reply(1, false, true);
    control(4, owner, TB_BRIDGE_OK);
    control(6, owner, TB_BRIDGE_OK);
    scan_reply(0, false, false);
    ticks += 20000;
    scan_reply(0, false, false);
    ticks += 29999;
    control(4, owner, 7);
    ++ticks;
    control(4, owner, TB_BRIDGE_OK);
    ticks += 45000;
    before = transfer_calls;
    control(5, owner, TB_BRIDGE_UNKNOWN);
    assert(transfer_calls == before);
    cdc_line_state(0, NULL);
    control(4, owner, TB_BRIDGE_OK);
    change_epoch_on_wait = true;
    bulk_length = 0;
    tud_vendor_rx_cb(0, info, 2);
    run_next();
    assert(!bulk_length && atomic_load(&bulk_state) == BULK_IDLE);
    change_epoch_on_wait = false;
    bulk_request(info, 2, 1);
    tud_vendor_tx_cb(0, 1);

    /* The READ or CANCEL acknowledgement arrives exactly at the shared deadline. */
    for (unsigned late_cancel = 0; late_cancel < 2; ++late_cancel) {
        if (late_cancel) usb_event(&detach, NULL);
        control(4, owner, TB_BRIDGE_OK);
        step_ms = late_cancel ? 1000 : 1500;
        unsigned prior_writes = writes, prior_reads = reads, released = cancels;
        bulk_request(info, 2, 1);
        tud_vendor_tx_cb(0, 1);
        step_ms = 0;
        assert(writes == prior_writes + 1 && reads == prior_reads + 1 && cancels == released + late_cancel);
        before = transfer_calls;
        reject_bulk(info, 2);
        control(5, owner, TB_BRIDGE_UNKNOWN);
        control(6, owner, TB_BRIDGE_UNKNOWN);
        assert(native.fault && transfer_calls == before);
    }
    for (unsigned i = 0; i < 4; i++) {
        usb_event(&detach, NULL);
        control(4, owner, TB_BRIDGE_OK);
        short_bulk_write = i == 3;
        bulk_request(info, 2, 3);
        short_bulk_write = false;
        unsigned start = ticks;
        if (i < 2) tud_vendor_tx_cb(0, i);
        before = transfer_calls;
        control(5, owner, TB_BRIDGE_UNKNOWN);
        assert(transfer_calls == before);
        assert(ticks - start == (i == 2 ? 1000u : 0u));
        tud_vendor_tx_cb(0, 3);
        assert(bulk_status() == BULK_FAULT);
    }
    /* A stale Bulk IN prevents native reopening, while a fresh CDC client can inspect state. */
    cdc_line_state(0, NULL);
    control(4, owner, TB_BRIDGE_UNKNOWN);
    assert(!native.lease && !native.fault);
    uint8_t ping[TB_LINK_FRAME_BYTES];
    struct tb_link_frame frame = {.op = TB_LINK_PING, .sequence = 9};
    assert(tb_link_encode(&frame, ping));
    output_size = 0;
    parser_feed(ping, sizeof ping);
    run_next();
    assert(tb_link_decode(output, &frame) && frame.flags == TB_LINK_RESPONSE_FLAG);
    assert(frame.op == TB_LINK_PING && frame.sequence == 9 && frame.length == 8 && frame.data[0] == 1);
    for (unsigned i = 0; i < 2; ++i) {
        usb_event(&detach, NULL);
        control(4, owner, TB_BRIDGE_OK);
        current_vector = &denied[1];
        dap_status = i ? 10 : 4; /* Timeout or lost lease */
        bulk_request(current_vector->request, current_vector->request_size, 1);
        tud_vendor_tx_cb(0, 1);
        before = transfer_calls;
        control(6, owner, TB_BRIDGE_UNKNOWN);
        assert(native.fault && transfer_calls == before);
    }
    current_vector = NULL;
    dap_status = 0;
    usb_event(&detach, NULL);
    control(4, owner, TB_BRIDGE_OK);
    transfer_fails = true;
    bulk_request(info, 2, 1);
    tud_vendor_tx_cb(0, 1);
    before = transfer_calls;
    control(5, owner, TB_BRIDGE_UNKNOWN);
    assert(transfer_calls == before);
    usb_event(&detach, NULL);
    for (unsigned i = 0; i < 4; ++i) {
        assert(xQueueSend(request_queue, &active_request, 0) == pdTRUE);
        queue_error(QUEUED_LEGACY, 0, i, TB_BRIDGE_QUEUE_FULL);
    }
    tud_vendor_rx_cb(0, info, 2);
    assert(bulk_status() == BULK_FAULT && transfer_calls == before);
}
