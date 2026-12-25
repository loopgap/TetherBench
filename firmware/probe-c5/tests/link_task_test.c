#include "probe_link_service.h"
#include <assert.h>
#include <stdlib.h>

static struct tb_link_service link_service;
static unsigned step, reads, reaps;
static uint64_t now;
#define TB_PEER_ENABLED 1
#define TB_LINK_SPI_TIMEOUT_MS 100u
#define ESP_LOGW(...) ((void)0)
#define vTaskDelay(...) ((void)0)
#define peer_connection_reap() (++reaps)
#define now_ms() now
#define link_rpc NULL
#define tb_wifi_is_ap() (++reads, true)
#define tb_probe_link_get_profile() (++reads, 2)
#define tb_wifi_ready() (++reads, true)
#define tb_wifi_channel() (++reads, 6)
#define tb_wifi_rssi() (++reads, -40)

static enum tb_link_status tb_probe_link_xfer(const struct tb_link_frame *out, struct tb_link_frame *in,
                                              uint32_t timeout)
{
    assert(timeout == TB_LINK_SPI_TIMEOUT_MS && reaps == step + 1);
    assert(reads == (step < 6 ? 0u : 5u));
    in->sequence = 1;
    switch (step++) {
    case 0:
        in->op = TB_LINK_PEER_WRITE;
        in->total = 24;
        in->length = 1;
        break;
    case 1:
        assert(out && out->offset == 1 && link_service.assembling);
        now = link_service.deadline;
        return TB_LINK_INVALID; // An empty SPI poll must still reap the partial request.
    case 2:
        assert(!out && !link_service.assembling && !link_service.last_sequence);
        in->op = TB_LINK_READ;
        break;
    case 3:
        assert(out && out->flags == (TB_LINK_RESPONSE_FLAG | TB_LINK_SEQUENCE));
        in->op = TB_LINK_PING;
        in->total = 1;
        break;
    case 4:
        assert(out && out->flags == (TB_LINK_RESPONSE_FLAG | TB_LINK_INVALID));
        in->op = TB_LINK_PING;
        in->flags = TB_LINK_RESPONSE_FLAG;
        break;
    case 5:
        assert(!out);
        in->op = TB_LINK_PING;
        break;
    default: {
        const uint8_t expected[8] = {1, 2, 1, 6, 216};
        assert(out && out->flags == TB_LINK_RESPONSE_FLAG && out->length == sizeof expected);
        assert(!memcmp(out->data, expected, sizeof expected));
        exit(EXIT_SUCCESS);
    }
    }
    assert(tb_link_frame_valid(in));
    return TB_LINK_OK;
}

#include "link_task_under_test.inc"

int main(void)
{
    link_service_task(NULL);
    return EXIT_FAILURE;
}
