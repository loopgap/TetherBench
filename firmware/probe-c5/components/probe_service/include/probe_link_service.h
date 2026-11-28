#pragma once

#include "tb_link.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef enum tb_link_status (*tb_link_rpc_handler_t)(void *context, uint8_t op, const uint8_t *request,
                                                     size_t request_size, uint8_t *response, size_t *response_size);

struct tb_link_service
{
    uint8_t request[TB_LINK_MESSAGE_MAX];
    uint8_t response[TB_LINK_MESSAGE_MAX];
    uint32_t sequence;
    uint32_t last_sequence;
    uint64_t deadline;
    uint64_t last_sequence_deadline;
    uint16_t request_total;
    uint16_t last_fragment_offset;
    uint16_t last_fragment_length;
    size_t request_received;
    size_t response_size;
    uint8_t op;
    bool assembling;
    bool result_ready;
};

void tb_link_service_reset(struct tb_link_service *service);
void tb_link_service_process(struct tb_link_service *service, const struct tb_link_frame *request, uint64_t now_ms,
                             const uint8_t ping_data[8], tb_link_rpc_handler_t handler, void *context,
                             struct tb_link_frame *response);

#ifdef __cplusplus
}
#endif
