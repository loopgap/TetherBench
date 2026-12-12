#include "probe_core.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

typedef int esp_err_t;
typedef struct
{
    size_t content_len;
    const char *content_type;
    bool authenticated;
} httpd_req_t;

enum
{
    ESP_OK = 0,
    ESP_FAIL = -1,
    HTTPD_400_BAD_REQUEST = 400,
    HTTPD_401_UNAUTHORIZED = 401,
    HTTPD_500_INTERNAL_SERVER_ERROR = 500,
    IPPROTO_TCP = 6,
    TCP_NODELAY = 1,
    pdTRUE = 1
};
#define pdMS_TO_TICKS(value) (value)

static uint8_t request_buffer[TB_HEADER_SIZE + TB_MAX_PAYLOAD];
static uint8_t response_buffer[TB_HEADER_SIZE + TB_MAX_PAYLOAD];
static uint8_t input[TB_HEADER_SIZE];
static int rpc_mutex;
static bool held, fail_nodelay, fail_take;
static unsigned socket_options, takes, gives, dispatched, responses, errors;
static size_t received;
static int last_http_error;
static uint8_t output[256 + TB_HEADER_SIZE + TB_MAX_PAYLOAD];
static size_t output_used, reply_size = 5, send_limit;
static unsigned fail_send;
static bool zero_send, oversize_send;
static uint64_t clock_ms;
static unsigned recv_calls, fail_recv_call, recv_delay_ms;
static int recv_failure;
static enum tb_status execute_status;

static bool authorized(httpd_req_t *request)
{
    return request->authenticated;
}

static int httpd_req_get_hdr_value_str(httpd_req_t *request, const char *name, char *out, size_t capacity)
{
    assert(!strcmp(name, "Content-Type"));
    if (!request->content_type || strlen(request->content_type) >= capacity)
        return ESP_FAIL;
    strcpy(out, request->content_type);
    return ESP_OK;
}

static int httpd_req_to_sockfd(httpd_req_t *request)
{
    assert(request->authenticated && request->content_len >= TB_HEADER_SIZE &&
           request->content_len <= sizeof request_buffer);
    assert(request->content_type && !strcmp(request->content_type, "application/octet-stream"));
    return 71;
}

static int setsockopt(int socket_fd, int level, int option, const void *value, size_t size)
{
    assert(socket_fd == 71 && level == IPPROTO_TCP && option == TCP_NODELAY);
    assert(value && size == sizeof(int) && *(const int *)value == 1);
    assert(!held && !takes && !received && !dispatched && !responses);
    socket_options++;
    return fail_nodelay ? -1 : 0;
}

static int xSemaphoreTake(int semaphore, unsigned timeout)
{
    assert(semaphore == rpc_mutex && timeout == 5000);
    assert(socket_options == 1 && !fail_nodelay && !held);
    takes++;
    if (fail_take)
        return 0;
    held = true;
    return pdTRUE;
}

static void xSemaphoreGive(int semaphore)
{
    assert(semaphore == rpc_mutex && held);
    gives++;
    held = false;
}

static uint64_t now_ms(void)
{
    return clock_ms;
}

static int httpd_req_recv(httpd_req_t *request, char *out, size_t capacity)
{
    assert(held && socket_options == 1 && received < request->content_len);
    recv_calls++;
    clock_ms += recv_delay_ms;
    if (recv_calls == fail_recv_call)
        return recv_failure;
    size_t count = request->content_len - received;
    if (count > 7)
        count = 7;
    assert(count <= capacity && received + count <= sizeof input);
    memcpy(out, input + received, count);
    received += count;
    return (int)count;
}

static enum tb_status execute_rpc_serialized(size_t size, size_t *response_size)
{
    assert(held && socket_options == 1 && size == sizeof input && received == sizeof input);
    assert(!memcmp(request_buffer, input, sizeof input));
    dispatched++;
    if (execute_status != TB_OK)
        return execute_status;
    for (size_t i = 0; i < reply_size; i++)
        response_buffer[i] = (uint8_t)(i * 7 + 3);
    *response_size = reply_size;
    return TB_OK;
}

static int httpd_resp_set_hdr(httpd_req_t *request, const char *name, const char *value)
{
    assert(request);
    assert((!strcmp(name, "Connection") && !strcmp(value, "close")) ||
           (!strcmp(name, "Cache-Control") && !strcmp(value, "no-store")));
    return ESP_OK;
}

static int httpd_resp_send_err(httpd_req_t *request, int status, const char *message)
{
    assert(request && message && !held);
    assert(!dispatched || (dispatched == 1 && execute_status != TB_OK && status == HTTPD_400_BAD_REQUEST));
    errors++;
    last_http_error = status;
    return ESP_OK;
}

static int httpd_send(httpd_req_t *request, const char *data, size_t size)
{
    assert(request && held && dispatched == 1 && execute_status == TB_OK && socket_options == 1);
    assert(size && size <= sizeof request_buffer);
    responses++;
    if (responses == fail_send)
        return -1;
    if (zero_send)
        return 0;
    if (oversize_send)
        return (int)size + 1;
    if (send_limit && size > send_limit)
        size = send_limit;
    assert(output_used + size < sizeof output);
    memcpy(output + output_used, data, size);
    output_used += size;
    output[output_used] = 0;
    return (int)size;
}

#include "probe_http_rpc_under_test.inc"

static httpd_req_t reset(void)
{
    assert(!held);
    fail_nodelay = fail_take = false;
    socket_options = takes = gives = dispatched = responses = errors = 0;
    received = 0;
    last_http_error = 0;
    output_used = send_limit = fail_send = 0;
    zero_send = oversize_send = false;
    clock_ms = 100;
    recv_calls = fail_recv_call = recv_delay_ms = 0;
    recv_failure = 0;
    execute_status = TB_OK;
    reply_size = 5;
    for (unsigned i = 0; i < sizeof input; i++)
        input[i] = (uint8_t)(3 * i + 1);
    return (httpd_req_t){
        .content_len = sizeof input, .content_type = "application/octet-stream", .authenticated = true};
}

static void verify_response(void)
{
    char *body = strstr((char *)output, "\r\n\r\n");
    assert(body && !strncmp((char *)output, "HTTP/1.1 200 OK\r\n", 17));
    assert(strstr((char *)output, "Content-Type: application/octet-stream\r\n"));
    assert(strstr((char *)output, "Cache-Control: no-store\r\n"));
    char length[48];
    snprintf(length, sizeof length, "Content-Length: %u\r\n", (unsigned)reply_size);
    assert(strstr((char *)output, length));
    body += 4;
    assert(output_used == (size_t)(body - (char *)output) + reply_size);
    for (size_t i = 0; i < reply_size; i++)
        assert((uint8_t)body[i] == (uint8_t)(i * 7 + 3));
}

static void rejected(httpd_req_t *request, int status)
{
    assert(rpc(request) == ESP_FAIL);
    assert(!held && !socket_options && !takes && !gives && !received && !dispatched && !responses);
    assert(errors == 1 && last_http_error == status);
}

static void normal_request(void)
{
    httpd_req_t request = reset();
    assert(rpc(&request) == ESP_OK);
    assert(!held && takes == 1 && gives == 1 && dispatched == 1 && responses == 1 && !errors);
    verify_response();
}

int main(void)
{
    httpd_req_t request = reset();
    assert(rpc(&request) == ESP_OK);
    assert(!held && socket_options == 1 && takes == 1 && gives == 1 && dispatched == 1 && responses == 1);
    assert(received == sizeof input && !errors);
    verify_response();

    request = reset();
    reply_size = sizeof response_buffer;
    assert(rpc(&request) == ESP_OK && responses == 2 && !held && dispatched == 1);
    verify_response();

    request = reset();
    reply_size = sizeof response_buffer;
    send_limit = 13;
    assert(rpc(&request) == ESP_OK && responses > 2 && !held && dispatched == 1);
    verify_response();

    for (unsigned failure = 1; failure <= 2; failure++) {
        request = reset();
        reply_size = sizeof response_buffer;
        fail_send = failure;
        assert(rpc(&request) == ESP_FAIL && responses == failure && !held && dispatched == 1 && gives == 1);
    }

    request = reset();
    zero_send = true;
    assert(rpc(&request) == ESP_FAIL && responses == 1 && !held && gives == 1);

    request = reset();
    oversize_send = true;
    assert(rpc(&request) == ESP_FAIL && responses == 1 && !held && gives == 1);

    request = reset();
    fail_nodelay = true;
    assert(rpc(&request) == ESP_FAIL);
    assert(socket_options == 1 && !held && !takes && !gives && !received && !dispatched && !responses && !errors);

    const int recv_failures[] = {0, -1};
    for (unsigned i = 0; i < sizeof recv_failures / sizeof recv_failures[0]; i++) {
        request = reset();
        fail_recv_call = 2;
        recv_failure = recv_failures[i];
        assert(rpc(&request) == ESP_FAIL);
        assert(!held && takes == 1 && gives == 1 && recv_calls == 2 && received == 7);
        assert(!dispatched && !responses && !output_used && !errors);
        normal_request();
    }

    request = reset();
    recv_delay_ms = 2000;
    assert(rpc(&request) == ESP_FAIL);
    assert(!held && takes == 1 && gives == 1 && recv_calls == 3 && received == 21 && clock_ms == 6100);
    assert(!dispatched && !responses && !output_used && !errors);
    normal_request();

    request = reset();
    recv_delay_ms = 1300;
    assert(rpc(&request) == ESP_FAIL);
    assert(!held && takes == 1 && gives == 1 && recv_calls == 4 && received == sizeof input && clock_ms == 5300);
    assert(!dispatched && !responses && !output_used && !errors);
    normal_request();

    request = reset();
    fail_take = true;
    assert(rpc(&request) == ESP_FAIL);
    assert(!held && takes == 1 && !gives && !recv_calls && !received && !dispatched && !responses && !output_used);
    assert(errors == 1 && last_http_error == HTTPD_500_INTERNAL_SERVER_ERROR);
    normal_request();

    request = reset();
    execute_status = TB_INVALID;
    assert(rpc(&request) == ESP_FAIL);
    assert(!held && takes == 1 && gives == 1 && received == sizeof input && dispatched == 1);
    assert(!responses && !output_used && errors == 1 && last_http_error == HTTPD_400_BAD_REQUEST);
    normal_request();

    request = reset();
    request.authenticated = false;
    rejected(&request, HTTPD_401_UNAUTHORIZED);

    request = reset();
    request.content_len = TB_HEADER_SIZE - 1;
    rejected(&request, HTTPD_400_BAD_REQUEST);

    request = reset();
    request.content_len = sizeof request_buffer + 1;
    rejected(&request, HTTPD_400_BAD_REQUEST);

    request = reset();
    request.content_type = "text/plain";
    rejected(&request, HTTPD_400_BAD_REQUEST);

    request = reset();
    request.content_type = NULL;
    rejected(&request, HTTPD_400_BAD_REQUEST);
    puts(
        "C5 HTTP RPC: coalesced response, send/receive failures, deadline, lock/execute cleanup and validation passed");
    return 0;
}
