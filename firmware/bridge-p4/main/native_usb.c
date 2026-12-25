#include "native_usb.h"

#include "esp_mac.h"
#include <stdio.h>

/* esp_tinyusb's default CDC + vendor configuration assigns interfaces 0/1 and 2. */
_Static_assert(CFG_TUD_CDC == 1 && CFG_TUD_VENDOR == 1 && !CFG_TUD_MSC && !CFG_TUD_MTP &&
               !CFG_TUD_NCM && !CFG_TUD_ECM_RNDIS && !CFG_TUD_MIDI && !CFG_TUD_AUDIO && !CFG_TUD_HID,
               "Native DAP requires the CDC + vendor USB layout");
_Static_assert(CFG_TUD_VENDOR_EPSIZE == 512 && !CFG_TUD_VENDOR_RX_BUFSIZE && !CFG_TUD_VENDOR_TX_BUFSIZE,
               "Native DAP requires a direct 512-byte endpoint");

enum { DAP_INTERFACE = 2, MS_VENDOR_CODE = 1, MS_GET_DESCRIPTOR_SET = 7 };

/* USB 2.1 lets Windows request the BOS before binding the composite interfaces. */
static const tusb_desc_device_t device = {
    .bLength = sizeof(device), .bDescriptorType = TUSB_DESC_DEVICE, .bcdUSB = 0x0210,
    .bDeviceClass = TUSB_CLASS_MISC, .bDeviceSubClass = MISC_SUBCLASS_COMMON,
    .bDeviceProtocol = MISC_PROTOCOL_IAD, .bMaxPacketSize0 = CFG_TUD_ENDPOINT0_SIZE,
#if CONFIG_TINYUSB_DESC_USE_ESPRESSIF_VID
    .idVendor = TINYUSB_ESPRESSIF_VID,
#else
    .idVendor = CONFIG_TINYUSB_DESC_CUSTOM_VID,
#endif
#if CONFIG_TINYUSB_DESC_USE_DEFAULT_PID
    .idProduct = 0x4021, /* esp_tinyusb default PID with CDC bit 0 and vendor bit 5. */
#else
    .idProduct = CONFIG_TINYUSB_DESC_CUSTOM_PID,
#endif
    .bcdDevice = CONFIG_TINYUSB_DESC_BCD_DEVICE,
    .iManufacturer = 1, .iProduct = 2, .iSerialNumber = 3, .bNumConfigurations = 1,
};

static const tusb_desc_device_qualifier_t qualifier = {
    .bLength = sizeof(qualifier), .bDescriptorType = TUSB_DESC_DEVICE_QUALIFIER, .bcdUSB = 0x0210,
    .bDeviceClass = TUSB_CLASS_MISC, .bDeviceSubClass = MISC_SUBCLASS_COMMON,
    .bDeviceProtocol = MISC_PROTOCOL_IAD, .bMaxPacketSize0 = CFG_TUD_ENDPOINT0_SIZE,
    .bNumConfigurations = 1,
};

void tb_native_usb_configure(tinyusb_config_t *config)
{
    static char serial[13];
    static const char *strings[] = {
        "\x09\x04", "TetherBench", "TetherBench P4 CMSIS-DAP", serial, "TetherBench CDC", "CMSIS-DAP v2",
    };
    uint8_t mac[6];
    ESP_ERROR_CHECK(esp_read_mac(mac, ESP_MAC_BASE));
    snprintf(serial, sizeof serial, "%02X%02X%02X%02X%02X%02X", mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
    config->descriptor.device = &device;
    config->descriptor.qualifier = &qualifier;
    config->descriptor.string = strings;
    config->descriptor.string_count = sizeof strings / sizeof strings[0];
}

/* MS OS 2.0 function subset for the DAP interface. P4 stores UTF-16 and words little-endian. */
static const struct {
    uint8_t set[10], configuration[8], function[8], compatible_id[20];
    uint16_t property[4], name[21], value_length, value[40];
} winusb = {
    .set = {10, 0, 0, 0, U32_TO_U8S_LE(0x06030000), U16_TO_U8S_LE(sizeof winusb)},
    .configuration = {8, 0, 1, 0, 0, 0, U16_TO_U8S_LE(sizeof winusb - 10)},
    .function = {8, 0, 2, 0, DAP_INTERFACE, 0, U16_TO_U8S_LE(sizeof winusb - 18)},
    .compatible_id = {20, 0, 3, 0, 'W', 'I', 'N', 'U', 'S', 'B'},
    .property = {sizeof winusb - 46, 4, 7, sizeof winusb.name}, /* REG_MULTI_SZ */
    .name = u"DeviceInterfaceGUIDs",
    .value_length = sizeof winusb.value,
    .value = u"{CDB3B5AD-293B-4663-AA36-1AAE46463776}\0",
};
_Static_assert(sizeof winusb == 178, "Invalid Microsoft OS 2.0 descriptor layout");

const uint8_t *tud_descriptor_bos_cb(void)
{
    static const uint8_t bos[] = {
        TUD_BOS_DESCRIPTOR(TUD_BOS_DESC_LEN + TUD_BOS_MICROSOFT_OS_DESC_LEN, 1),
        TUD_BOS_MS_OS_20_DESCRIPTOR(sizeof winusb, MS_VENDOR_CODE),
    };
    return bos;
}

bool tud_vendor_control_xfer_cb(uint8_t rhport, uint8_t stage, const tusb_control_request_t *request)
{
    if (request->bmRequestType != 0xc0 || request->bRequest != MS_VENDOR_CODE ||
        request->wIndex != MS_GET_DESCRIPTOR_SET || request->wValue || !request->wLength)
        return false;
    if (stage != CONTROL_STAGE_SETUP)
        return stage == CONTROL_STAGE_DATA || stage == CONTROL_STAGE_ACK;
    return tud_control_xfer(rhport, request, (void *)&winusb, sizeof winusb);
}
