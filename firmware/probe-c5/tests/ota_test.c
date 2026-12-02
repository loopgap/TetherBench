// Test persistence and SDK error paths, with deterministic crypto and Flash doubles.
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "../components/probe_ota/probe_ota.c"

static const esp_partition_t slots[] = {{0x20000, 65536}, {0x200000, 65536}};
static unsigned current_slot, selected_slot, writes, begins, native_offset;
static bool pending, persisted, fail_save, fail_write, fail_delete, valid_signature = true;
static bool fail_read, fail_end, fail_set_boot, fail_confirm, fail_hash_setup, fail_hash_update, fail_hash_finish;
static bool finalized;
static uint8_t durable[1024], flash_data[65536];
static size_t durable_size;
static size_t hashed_size;
static size_t signature_offset;
static const uint8_t *hashed_data;

esp_err_t nvs_flash_init_partition(const char *p)
{
    (void)p;
    return ESP_OK;
}
esp_err_t nvs_open_from_partition(const char *p, const char *n, int m, nvs_handle_t *h)
{
    (void)p;
    (void)n;
    (void)m;
    *h = 1;
    return ESP_OK;
}
esp_err_t nvs_get_blob(nvs_handle_t h, const char *k, void *out, size_t *n)
{
    (void)h;
    (void)k;
    if (!persisted)
        return ESP_ERR_NVS_NOT_FOUND;
    assert(*n >= durable_size);
    memcpy(out, durable, durable_size);
    *n = durable_size;
    return ESP_OK;
}
esp_err_t nvs_set_blob(nvs_handle_t h, const char *k, const void *in, size_t n)
{
    (void)h;
    (void)k;
    if (fail_save)
        return ESP_FAIL;
    assert(n <= sizeof durable);
    memcpy(durable, in, n);
    durable_size = n;
    persisted = true;
    return ESP_OK;
}
esp_err_t nvs_commit(nvs_handle_t h)
{
    (void)h;
    return ESP_OK;
}
esp_err_t nvs_erase_key(nvs_handle_t h, const char *k)
{
    (void)h;
    (void)k;
    if (fail_delete)
        return ESP_FAIL;
    persisted = false;
    return ESP_OK;
}
const esp_partition_t *esp_ota_get_running_partition(void)
{
    return slots + current_slot;
}
esp_partition_iterator_t esp_partition_find(int t, int s, const char *n)
{
    (void)t;
    (void)s;
    (void)n;
    return slots;
}
const esp_partition_t *esp_partition_get(esp_partition_iterator_t it)
{
    return it;
}
esp_partition_iterator_t esp_partition_next(esp_partition_iterator_t it)
{
    return it == slots ? slots + 1 : NULL;
}
void esp_partition_iterator_release(esp_partition_iterator_t it)
{
    (void)it;
}
esp_err_t esp_partition_read(const esp_partition_t *p, size_t off, void *out, size_t n)
{
    if (fail_read)
        return ESP_FAIL;
    assert(p != slots + current_slot && off + n <= sizeof flash_data);
    memcpy(out, flash_data + off, n);
    return ESP_OK;
}
esp_err_t esp_ota_get_state_partition(const esp_partition_t *p, esp_ota_img_states_t *s)
{
    (void)p;
    *s = pending ? 1 : 0;
    return ESP_OK;
}
const esp_partition_t *esp_ota_get_next_update_partition(const esp_partition_t *p)
{
    (void)p;
    return slots + (1 - current_slot);
}
esp_err_t esp_ota_begin(const esp_partition_t *p, size_t n, esp_ota_handle_t *h)
{
    (void)n;
    assert(p != slots + current_slot && persisted);
    assert(tb_u32(durable + 4) == TB_OTA_RECEIVING);
    memset(flash_data, 255, sizeof flash_data);
    native_offset = 0;
    begins++;
    finalized = false;
    *h = 1;
    return ESP_OK;
}
esp_err_t esp_ota_resume(const esp_partition_t *p, size_t e, size_t off, esp_ota_handle_t *h)
{
    (void)e;
    assert(p != slots + current_slot && off <= sizeof flash_data);
    native_offset = (unsigned)off;
    finalized = false;
    *h = 1;
    return ESP_OK;
}
esp_err_t esp_ota_write(esp_ota_handle_t h, const void *p, size_t n)
{
    assert(h && native_offset + n <= sizeof flash_data);
    if (fail_write)
        return ESP_FAIL;
    memcpy(flash_data + native_offset, p, n);
    native_offset += (unsigned)n;
    writes++;
    return ESP_OK;
}
esp_err_t esp_ota_end(esp_ota_handle_t h)
{
    assert(h);
    if (fail_end)
        return ESP_FAIL;
    finalized = true;
    return ESP_OK;
}
esp_err_t esp_ota_abort(esp_ota_handle_t h)
{
    assert(h);
    return ESP_OK;
}
esp_err_t esp_ota_get_partition_description(const esp_partition_t *p, esp_app_desc_t *app)
{
    (void)p;
    memset(app, 0, sizeof *app);
    strcpy(app->version, "test");
    strcpy(app->project_name, "tetherbench_probe_c5");
    return ESP_OK;
}
esp_err_t esp_ota_set_boot_partition(const esp_partition_t *p)
{
    if (fail_set_boot)
        return ESP_FAIL;
    selected_slot = (unsigned)(p - slots);
    return ESP_OK;
}
esp_err_t esp_ota_mark_app_valid_cancel_rollback(void)
{
    if (fail_confirm)
        return ESP_FAIL;
    pending = false;
    return ESP_OK;
}
void psa_set_key_type(psa_key_attributes_t *p, unsigned v)
{
    (void)p;
    (void)v;
}
void psa_set_key_bits(psa_key_attributes_t *p, unsigned v)
{
    (void)p;
    (void)v;
}
void psa_set_key_usage_flags(psa_key_attributes_t *p, unsigned v)
{
    (void)p;
    (void)v;
}
void psa_set_key_algorithm(psa_key_attributes_t *p, unsigned v)
{
    (void)p;
    (void)v;
}
int psa_import_key(const psa_key_attributes_t *a, const uint8_t *d, size_t n, mbedtls_svc_key_id_t *id)
{
    (void)a;
    (void)d;
    (void)n;
    *id = 1;
    return 0;
}
int psa_destroy_key(mbedtls_svc_key_id_t id)
{
    (void)id;
    return 0;
}
int psa_hash_compute(unsigned a, const uint8_t *d, size_t n, uint8_t *out, size_t cap, size_t *actual)
{
    (void)a;
    hashed_size = n;
    hashed_data = d;
    assert(cap >= 32);
    memset(out, 0x5a, 32);
    *actual = 32;
    return 0;
}
int psa_verify_hash(mbedtls_svc_key_id_t id, unsigned a, const uint8_t *d, size_t n, const uint8_t *s, size_t sn)
{
    (void)id;
    (void)a;
    (void)d;
    (void)n;
    signature_offset = (size_t)(s - hashed_data);
    assert(sn == 64);
    return valid_signature ? 0 : -1;
}
int psa_hash_setup(psa_hash_operation_t *op, unsigned a)
{
    (void)op;
    (void)a;
    assert(finalized);
    if (fail_hash_setup)
        return -1;
    return 0;
}
int psa_hash_update(psa_hash_operation_t *op, const uint8_t *p, size_t n)
{
    (void)op;
    (void)p;
    (void)n;
    if (fail_hash_update)
        return -1;
    return 0;
}
int psa_hash_abort(psa_hash_operation_t *op)
{
    (void)op;
    return 0;
}
int psa_hash_finish(psa_hash_operation_t *op, uint8_t *out, size_t cap, size_t *actual)
{
    (void)op;
    if (fail_hash_finish)
        return -1;
    assert(cap >= 32);
    memset(out, 0x5a, 32);
    *actual = 32;
    return 0;
}
static void reboot(void)
{
    memset(&journal, 0, sizeof journal);
    handle = 0;
    destination = NULL;
    received = 0;
    assert(tb_ota_init() == ESP_OK);
}
static void reset_runtime(void)
{
    memset(&journal, 0, sizeof journal);
    handle = 0;
    destination = NULL;
    received = 0;
}
static void manifest(uint8_t out[176], uint64_t id)
{
    memset(out, 0, 176);
    tb_put64(out, id);
    tb_put32(out + 12, 40000);
    memset(out + 16, 0x5a, 32);
    strcpy((char *)out + 48, "test");
    strcpy((char *)out + 80, TB_BOARD_ID);
}
static void target_manifest(uint8_t out[TB_TARGET_MANIFEST_SIZE], uint64_t id)
{
    memset(out, 0, TB_TARGET_MANIFEST_SIZE);
    tb_put64(out, id);
    out[8] = 1;
    tb_put32(out + 12, 4096);
    memset(out + 16, 0x5a, 32);
    strcpy((char *)out + 48, "target-v1");
    strcpy((char *)out + 80, "test-target");
    tb_put64(out + 112, 1);
}
static void write_to(uint64_t id, uint32_t end)
{
    uint8_t block[12 + 2000];
    memset(block + 12, 0x33, 2000);
    tb_put64(block, id);
    while (received < end) {
        size_t n = end - received;
        if (n > 2000)
            n = 2000;
        tb_put32(block + 8, received);
        assert(tb_ota_write(block, n + 12) == TB_OK);
    }
}
static void test_finish_failure(uint64_t id, bool *failure, enum tb_status expected)
{
    uint8_t m[176];
    manifest(m, id);
    reboot();
    assert(tb_ota_begin(m, sizeof m) == TB_OK);
    write_to(id, 40000);
    *failure = true;
    assert(tb_ota_finish(id) == expected);
    *failure = false;
    assert(journal.phase == TB_OTA_FAILED && !handle);
    reboot();
    assert(journal.phase == TB_OTA_FAILED && !handle);
    assert(tb_ota_abort(id) == TB_OK);
}
int main(void)
{
    uint8_t m[176], block[112];
    uint8_t target[TB_TARGET_MANIFEST_SIZE];
    target_manifest(target, 7);
    assert(tb_ota_validate_target_manifest(NULL, sizeof target) == TB_INVALID);
    assert(tb_ota_validate_target_manifest(target, sizeof target) == TB_OK);
    assert(hashed_size == TB_TARGET_MANIFEST_SIGNED_SIZE && signature_offset == TB_TARGET_MANIFEST_SIGNED_SIZE);
    assert(tb_ota_validate_target_manifest(target, sizeof target - 1) == TB_INVALID);
    tb_put64(target, 0);
    assert(tb_ota_validate_target_manifest(target, sizeof target) == TB_INVALID);
    target_manifest(target, 7);
    target[8] = 0;
    assert(tb_ota_validate_target_manifest(target, sizeof target) == TB_INVALID);
    target[8] = 1;
    target[10] = 1;
    assert(tb_ota_validate_target_manifest(target, sizeof target) == TB_INVALID);
    target[10] = 0;
    tb_put32(target + 12, 0);
    assert(tb_ota_validate_target_manifest(target, sizeof target) == TB_INVALID);
    tb_put32(target + 12, 4096);
    memset(target + 48, 'v', 32);
    assert(tb_ota_validate_target_manifest(target, sizeof target) == TB_INVALID);
    target_manifest(target, 7);
    target[58] = 1;
    assert(tb_ota_validate_target_manifest(target, sizeof target) == TB_INVALID);
    target[58] = 0;
    target[9] = 1;
    assert(tb_ota_validate_target_manifest(target, sizeof target) == TB_INVALID);
    target[9] = 0;
    tb_put64(target + 112, 0);
    assert(tb_ota_validate_target_manifest(target, sizeof target) == TB_INVALID);
    tb_put64(target + 112, 1);
    valid_signature = false;
    assert(tb_ota_validate_target_manifest(target, sizeof target) == TB_INTEGRITY);
    valid_signature = true;
    manifest(m, 1);
    reboot();
    valid_signature = false;
    assert(tb_ota_begin(m, 176) == TB_INTEGRITY && !begins);
    valid_signature = true;
    fail_save = true;
    assert(tb_ota_begin(m, 176) == TB_IO && !begins);
    fail_save = false;
    assert(tb_ota_begin(m, 176) == TB_OK);
    uint32_t target_address = tb_u32(durable + 12);
    tb_put32(durable + 12, slots[current_slot].address);
    reset_runtime();
    assert(tb_ota_init() == ESP_ERR_INVALID_STATE);
    tb_put32(durable + 12, target_address);
    tb_put32(durable + 8, 1);
    reset_runtime();
    assert(tb_ota_init() == ESP_ERR_INVALID_STATE);
    tb_put32(durable + 8, 0);
    reboot();
    assert(tb_ota_begin(m, 176) == TB_OK);
    write_to(1, 20000);
    assert(journal.offset == 16384);
    unsigned before = writes;
    memset(block + 12, 0x33, 100);
    tb_put64(block, 1);
    tb_put32(block + 8, 19000);
    assert(tb_ota_write(block, sizeof block) == TB_OK && writes == before);
    block[12] ^= 1;
    assert(tb_ota_write(block, sizeof block) == TB_CONFLICT);
    reboot();
    assert(received == 16384 && !handle);
    assert(tb_ota_begin(m, 176) == TB_OK);
    write_to(1, 40000);
    assert(tb_ota_finish(1) == TB_OK && journal.phase == TB_OTA_VERIFIED);
    manifest(m, 2);
    assert(tb_ota_begin(m, 176) == TB_BUSY);
    assert(tb_ota_activate(1) == TB_OK && selected_slot == 1);
    assert(tb_ota_abort(1) == TB_STATE);
    current_slot = 1;
    pending = true;
    reboot();
    assert(tb_ota_pending_boot());
    assert(tb_ota_begin(m, 176) == TB_STATE);
    assert(tb_ota_confirm() == TB_OK && journal.phase == TB_OTA_CONFIRMED && !pending);
    assert(tb_ota_begin(m, 176) == TB_OK);
    assert(tb_ota_begin(m, 175) == TB_INVALID);
    fail_write = true;
    tb_put64(block, 2);
    tb_put32(block + 8, 0);
    assert(tb_ota_write(block, sizeof block) == TB_IO && !handle && journal.phase == TB_OTA_FAILED);
    fail_write = false;
    fail_delete = true;
    assert(tb_ota_abort(2) == TB_IO && job_id() == 2);
    fail_delete = false;
    assert(tb_ota_abort(2) == TB_OK);
    reboot();
    assert(journal.phase == TB_OTA_EMPTY);
    manifest(m, 3);
    assert(tb_ota_begin(m, 176) == TB_OK);
    write_to(3, 40000);
    journal.manifest[16] ^= 1;
    assert(tb_ota_finish(3) == TB_INTEGRITY && journal.phase == TB_OTA_FAILED);
    test_finish_failure(4, &fail_end, TB_INTEGRITY);
    test_finish_failure(5, &fail_read, TB_IO);
    test_finish_failure(6, &fail_hash_setup, TB_IO);
    test_finish_failure(7, &fail_hash_update, TB_IO);
    test_finish_failure(8, &fail_hash_finish, TB_IO);
    manifest(m, 9);
    reboot();
    assert(tb_ota_begin(m, sizeof m) == TB_OK);
    write_to(9, 40000);
    assert(tb_ota_finish(9) == TB_OK && journal.phase == TB_OTA_VERIFIED);
    fail_save = true;
    assert(tb_ota_activate(9) == TB_IO && journal.phase == TB_OTA_VERIFIED && selected_slot == current_slot);
    fail_save = false;
    fail_set_boot = true;
    assert(tb_ota_activate(9) == TB_IO && journal.phase == TB_OTA_VERIFIED && selected_slot == current_slot);
    fail_set_boot = false;
    assert(tb_ota_activate(9) == TB_OK && journal.phase == TB_OTA_ACTIVATED && selected_slot == 1 - current_slot);
    current_slot = selected_slot;
    pending = true;
    reboot();
    fail_confirm = true;
    assert(tb_ota_confirm() == TB_IO && pending && journal.phase == TB_OTA_ACTIVATED);
    fail_confirm = false;
    assert(tb_ota_confirm() == TB_OK && !pending && journal.phase == TB_OTA_CONFIRMED);
    manifest(m, 10);
    reboot();
    assert(tb_ota_begin(m, sizeof m) == TB_OK);
    write_to(10, 32000);
    uint8_t checkpoint_block[12 + 768];
    memset(checkpoint_block + 12, 0x44, 768);
    tb_put64(checkpoint_block, 10);
    tb_put32(checkpoint_block + 8, 32000);
    fail_save = true;
    assert(tb_ota_write(checkpoint_block, sizeof checkpoint_block) == TB_IO && handle &&
           journal.phase == TB_OTA_RECEIVING && received == 32768 && journal.offset == 16384);
    fail_save = false;
    assert(tb_ota_write(checkpoint_block, sizeof checkpoint_block) == TB_OK && journal.offset == 16384);
    memset(checkpoint_block + 12, 0x55, 768);
    tb_put32(checkpoint_block + 8, 32768);
    assert(tb_ota_write(checkpoint_block, sizeof checkpoint_block) == TB_OK && journal.offset == 32768);
    reboot();
    assert(received == 32768 && !handle && journal.offset == 32768);
    assert(tb_ota_begin(m, sizeof m) == TB_OK && received == 32768);
    assert(tb_ota_abort(10) == TB_OK);
    puts("OTA: SDK/crypto doubles verified persistence ordering, restart, duplicate blocks and failures; not "
         "cryptographic or power-cut proof");
}
