#pragma once
#include "probe_core.h"
#include "tb_link.h"
#include <assert.h>
#include <inttypes.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/types.h>
#include <time.h>
#ifdef _WIN32
typedef long suseconds_t;
#else
#include <sys/time.h>
#endif

#define TB_PEER_ENABLED 1
#define TB_PEER_HOST "auto"
#define TB_PEER_PORT 443u
#define ESP_OK 0
#define ESP_WIFI_MAX_CONN_NUM 4
#define MBEDTLS_SSL_OUT_CONTENT_LEN 4096u
#define PSA_ALG_SHA_256 1
#define PSA_SUCCESS 0
#define SOL_SOCKET 1
#define SO_RCVTIMEO 2
#define SO_SNDTIMEO 3
#define IPSTR "%u.%u.%u.%u"
#define IP2STR(ip) 10u, 0u, 0u, (unsigned)(ip)->addr

static const uint8_t TB_PEER_CERT_PEM[] = "test CA";
static const uint8_t TB_PEER_CERT_SHA256[32] = {0};
static const uint8_t TB_PEER_TOKEN[] = "test-only-token";

typedef struct
{
    int num;
} wifi_sta_list_t;
typedef struct
{
    int num;
    struct
    {
        struct
        {
            uint32_t addr;
        } ip;
    } sta[4];
} wifi_sta_mac_ip_list_t;
typedef struct
{
    struct
    {
        uint8_t *p;
        size_t len;
    } raw;
} mbedtls_x509_crt;
typedef struct esp_tls
{
    bool live;
    bool verify_checked;
    bool certificate_checked;
} esp_tls_t;
typedef esp_tls_t mbedtls_ssl_context;
typedef struct
{
    const uint8_t *cacert_buf;
    size_t cacert_bytes;
    int timeout_ms;
    const char *common_name;
} esp_tls_cfg_t;

static uint64_t now_ms(void);
static bool tb_wifi_is_ap(void);
static bool tb_wifi_ready(void);
static int esp_wifi_ap_get_sta_list(wifi_sta_list_t *stations);
static int esp_wifi_ap_get_sta_list_with_ip(const wifi_sta_list_t *stations, wifi_sta_mac_ip_list_t *addresses);
static esp_tls_t *esp_tls_init(void);
static int esp_tls_conn_new_sync(const char *host, int length, int port, const esp_tls_cfg_t *config, esp_tls_t *tls);
static int esp_tls_conn_destroy(esp_tls_t *tls);
static int esp_tls_get_conn_sockfd(esp_tls_t *tls, int *socket_fd);
static mbedtls_ssl_context *esp_tls_get_ssl_context(esp_tls_t *tls);
static const mbedtls_x509_crt *mbedtls_ssl_get_peer_cert(mbedtls_ssl_context *ssl);
static uint32_t mbedtls_ssl_get_verify_result(mbedtls_ssl_context *ssl);
static int psa_hash_compute(unsigned algorithm, const uint8_t *data, size_t size, uint8_t *digest, size_t capacity,
                            size_t *length);
static ssize_t esp_tls_conn_write(esp_tls_t *tls, const void *data, size_t size);
static ssize_t esp_tls_conn_read(esp_tls_t *tls, void *data, size_t capacity);
static int setsockopt(int socket_fd, int level, int option, const void *value, size_t size);
#ifdef TB_PEER_TRACE
static void test_trace(const char *tag, const char *format, unsigned reused, uint64_t connected, uint64_t written,
                       uint64_t received);
#define ESP_LOGI test_trace
#endif
