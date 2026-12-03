#include "probe_link_service.h"

#include <string.h>

#define TB_LINK_ASSEMBLY_TIMEOUT_MS 5000u
#define TB_LINK_RESULT_TTL_MS 30000u
#define TB_LINK_SEQUENCE_TTL_MS 60000u

static void respond(struct tb_link_frame *response, uint8_t op, uint32_t sequence, enum tb_link_status status,
                    uint16_t total, uint16_t offset, const uint8_t *data, uint16_t length)
{
    memset(response, 0, sizeof(*response));
    response->op = op;
    response->flags = TB_LINK_RESPONSE_FLAG | (uint16_t)status;
    response->sequence = sequence;
    response->total = total;
    response->offset = offset;
    response->length = length;
    if (length)
        memcpy(response->data, data, length);
}

static void clear_assembly(struct tb_link_service *service, bool release_sequence)
{
    memset(service->request, 0, sizeof(service->request));
    service->assembling = false;
    service->sequence = 0;
    service->request_total = 0;
    service->request_received = 0;
    service->deadline = 0;
    service->last_fragment_offset = 0;
    service->last_fragment_length = 0;
    if (release_sequence) {
        service->last_sequence = 0;
        service->last_sequence_deadline = 0;
    }
}

void tb_link_service_reset(struct tb_link_service *service)
{
    if (service)
        memset(service, 0, sizeof(*service));
}

static void reap(struct tb_link_service *service, uint64_t now_ms)
{
    if (service->assembling && now_ms >= service->deadline)
        clear_assembly(service, true);
    if (service->result_ready && now_ms >= service->deadline) {
        memset(service->response, 0, sizeof(service->response));
        service->result_ready = false;
        service->response_size = 0;
        service->sequence = 0;
        service->op = 0;
        service->deadline = 0;
    }
    if (service->last_sequence && now_ms >= service->last_sequence_deadline) {
        service->last_sequence = 0;
        service->last_sequence_deadline = 0;
    }
}

static void acknowledge(struct tb_link_service *service, const struct tb_link_frame *request,
                        enum tb_link_status status, uint16_t next_offset, struct tb_link_frame *response)
{
    respond(response, request->op, request->sequence, status, service->request_total, next_offset, NULL, 0);
}

void tb_link_service_process(struct tb_link_service *service, const struct tb_link_frame *request, uint64_t now_ms,
                             const uint8_t ping_data[8], tb_link_rpc_handler_t handler, void *context,
                             struct tb_link_frame *response)
{
    if (!service || !response)
        return;
    memset(response, 0, sizeof(*response));
    reap(service, now_ms);
    if (!request || !request->sequence)
        return;
    if (request->flags != 0 || request->length > TB_LINK_DATA_MAX || request->total > TB_LINK_MESSAGE_MAX)
        return;

    if (request->op == TB_LINK_PING) {
        if (request->total || request->offset || request->length) {
            respond(response, request->op, request->sequence, TB_LINK_INVALID, 0, 0, NULL, 0);
            return;
        }
        respond(response, request->op, request->sequence, ping_data ? TB_LINK_OK : TB_LINK_INVALID, ping_data ? 8 : 0,
                0, ping_data, ping_data ? 8 : 0);
        return;
    }

    if (request->op == TB_LINK_CANCEL) {
        if (request->total || request->offset || request->length) {
            respond(response, request->op, request->sequence, TB_LINK_INVALID, 0, 0, NULL, 0);
            return;
        }
        if (service->assembling && service->sequence == request->sequence) {
            clear_assembly(service, true);
            respond(response, request->op, request->sequence, TB_LINK_OK, 0, 0, NULL, 0);
            return;
        }
        if (service->result_ready && service->sequence == request->sequence) {
            memset(service->response, 0, sizeof(service->response));
            service->result_ready = false;
            service->response_size = 0;
            service->sequence = 0;
            service->op = 0;
            service->deadline = 0;
            respond(response, request->op, request->sequence, TB_LINK_OK, 0, 0, NULL, 0);
            return;
        }
        respond(response, request->op, request->sequence, TB_LINK_SEQUENCE, 0, 0, NULL, 0);
        return;
    }

    if (request->op == TB_LINK_READ) {
        if (request->total || request->length) {
            respond(response, request->op, request->sequence, TB_LINK_INVALID, 0, 0, NULL, 0);
            return;
        }
        if (!service->result_ready || service->sequence != request->sequence) {
            respond(response, request->op, request->sequence, TB_LINK_SEQUENCE, 0, request->offset, NULL, 0);
            return;
        }
        if (request->offset > service->response_size) {
            respond(response, request->op, request->sequence, TB_LINK_INVALID, (uint16_t)service->response_size,
                    request->offset, NULL, 0);
            return;
        }
        size_t remaining = service->response_size - request->offset;
        uint16_t length = (uint16_t)(remaining > TB_LINK_DATA_MAX ? TB_LINK_DATA_MAX : remaining);
        respond(response, request->op, request->sequence, TB_LINK_OK, (uint16_t)service->response_size, request->offset,
                service->response + request->offset, length);
        service->deadline = now_ms + TB_LINK_RESULT_TTL_MS;
        return;
    }

    if (request->op != TB_LINK_LOCAL_WRITE && request->op != TB_LINK_PEER_WRITE) {
        respond(response, request->op, request->sequence, TB_LINK_INVALID, 0, 0, NULL, 0);
        return;
    }
    if (request->total < 24 || !request->length || request->offset > request->total ||
        request->length > request->total - request->offset) {
        respond(response, request->op, request->sequence, TB_LINK_INVALID, request->total, 0, NULL, 0);
        return;
    }

    if (service->result_ready) {
        if (service->sequence == request->sequence && service->op == request->op &&
            request->total == service->request_total && request->offset == service->last_fragment_offset &&
            request->length == service->last_fragment_length &&
            !memcmp(service->request + request->offset, request->data, request->length)) {
            acknowledge(service, request, TB_LINK_OK, service->request_total, response);
        } else {
            respond(response, request->op, request->sequence, TB_LINK_BUSY, request->total, 0, NULL, 0);
        }
        return;
    }

    if (!service->assembling) {
        if (request->offset != 0) {
            respond(response, request->op, request->sequence, TB_LINK_SEQUENCE, request->total, 0, NULL, 0);
            return;
        }
        if (service->last_sequence == request->sequence && now_ms < service->last_sequence_deadline) {
            respond(response, request->op, request->sequence, TB_LINK_SEQUENCE, request->total, 0, NULL, 0);
            return;
        }
        service->sequence = request->sequence;
        service->op = request->op;
        service->request_total = request->total;
        service->request_received = 0;
        service->assembling = true;
        service->deadline = now_ms + TB_LINK_ASSEMBLY_TIMEOUT_MS;
        service->last_sequence = request->sequence;
        service->last_sequence_deadline = now_ms + TB_LINK_SEQUENCE_TTL_MS;
    }

    if (service->sequence != request->sequence || service->op != request->op ||
        service->request_total != request->total) {
        respond(response, request->op, request->sequence, TB_LINK_BUSY, request->total, 0, NULL, 0);
        return;
    }
    if (request->offset == service->last_fragment_offset && request->length == service->last_fragment_length &&
        service->request_received && !memcmp(service->request + request->offset, request->data, request->length)) {
        acknowledge(service, request, TB_LINK_OK, (uint16_t)service->request_received, response);
        return;
    }
    if (request->offset != service->request_received) {
        respond(response, request->op, request->sequence, TB_LINK_SEQUENCE, service->request_total,
                (uint16_t)service->request_received, NULL, 0);
        return;
    }

    memcpy(service->request + request->offset, request->data, request->length);
    service->last_fragment_offset = request->offset;
    service->last_fragment_length = request->length;
    service->request_received += request->length;
    service->deadline = now_ms + TB_LINK_ASSEMBLY_TIMEOUT_MS;
    if (service->request_received < service->request_total) {
        acknowledge(service, request, TB_LINK_OK, (uint16_t)service->request_received, response);
        return;
    }

    size_t response_size = 0;
    enum tb_link_status status = handler ? handler(context, service->op, service->request, service->request_total,
                                                   service->response, &response_size)
                                         : TB_LINK_INVALID;
    if (status != TB_LINK_OK || response_size > TB_LINK_MESSAGE_MAX) {
        memset(service->response, 0, sizeof(service->response));
        clear_assembly(service, false);
        respond(response, request->op, request->sequence, status == TB_LINK_OK ? TB_LINK_INVALID : status,
                request->total, request->total, NULL, 0);
        return;
    }
    service->result_ready = true;
    service->response_size = response_size;
    service->deadline = now_ms + TB_LINK_RESULT_TTL_MS;
    acknowledge(service, request, TB_LINK_OK, service->request_total, response);
    service->assembling = false;
}
