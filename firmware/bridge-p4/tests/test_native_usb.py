import pathlib
import struct
import subprocess
import tempfile
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[1]


class NativeUsbTests(unittest.TestCase):
    def test_cdc_and_dap_descriptors_and_winusb_control_request(self):
        tinyusb = r'''
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>
#define CFG_TUD_CDC 1
#define CFG_TUD_VENDOR 1
#define CFG_TUD_VENDOR_EPSIZE 512
#define CFG_TUD_VENDOR_RX_BUFSIZE 0
#define CFG_TUD_VENDOR_TX_BUFSIZE 0
enum { CFG_TUD_MSC, CFG_TUD_MTP = 0, CFG_TUD_NCM = 0, CFG_TUD_ECM_RNDIS = 0,
       CFG_TUD_MIDI = 0, CFG_TUD_AUDIO = 0, CFG_TUD_HID = 0 };
#define CONFIG_TINYUSB_DESC_USE_ESPRESSIF_VID 1
#define CONFIG_TINYUSB_DESC_USE_DEFAULT_PID 1
#define CONFIG_TINYUSB_DESC_BCD_DEVICE 0x0100
#define TINYUSB_ESPRESSIF_VID 0x303a
enum { TUSB_DESC_DEVICE = 1, TUSB_DESC_DEVICE_QUALIFIER = 6, TUSB_CLASS_MISC = 0xef,
       MISC_SUBCLASS_COMMON = 2, MISC_PROTOCOL_IAD = 1, CFG_TUD_ENDPOINT0_SIZE = 64,
       TUD_BOS_DESC_LEN = 5, TUD_BOS_MICROSOFT_OS_DESC_LEN = 28,
       CONTROL_STAGE_SETUP = 1, CONTROL_STAGE_DATA, CONTROL_STAGE_ACK };
#define U16_TO_U8S_LE(n) (uint8_t)(n), (uint8_t)((n) >> 8)
#define U32_TO_U8S_LE(n) U16_TO_U8S_LE(n), U16_TO_U8S_LE((n) >> 16)
#define TUD_BOS_DESCRIPTOR(n,c) 5, 15, U16_TO_U8S_LE(n), c
#define TUD_BOS_MS_OS_20_DESCRIPTOR(n,r) 28, 16, 5, 0, 0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0, \
    U32_TO_U8S_LE(0x06030000), U16_TO_U8S_LE(n), r, 0
typedef struct {
    uint8_t bLength, bDescriptorType;
    uint16_t bcdUSB;
    uint8_t bDeviceClass, bDeviceSubClass, bDeviceProtocol, bMaxPacketSize0;
    uint16_t idVendor, idProduct, bcdDevice;
    uint8_t iManufacturer, iProduct, iSerialNumber, bNumConfigurations;
} tusb_desc_device_t;
typedef struct {
    uint8_t bLength, bDescriptorType;
    uint16_t bcdUSB;
    uint8_t bDeviceClass, bDeviceSubClass, bDeviceProtocol, bMaxPacketSize0, bNumConfigurations, bReserved;
} tusb_desc_device_qualifier_t;
typedef struct {
    const tusb_desc_device_t *device;
    const tusb_desc_device_qualifier_t *qualifier;
    const char **string;
    int string_count;
    const uint8_t *full_speed_config, *high_speed_config;
} tinyusb_desc_config_t;
typedef struct { tinyusb_desc_config_t descriptor; } tinyusb_config_t;
typedef struct { uint8_t bmRequestType, bRequest; uint16_t wValue, wIndex, wLength; } tusb_control_request_t;
bool tud_control_xfer(uint8_t, const tusb_control_request_t *, void *, uint16_t);
'''
        mac = r'''
#define ESP_MAC_BASE 0
#define ESP_ERROR_CHECK(call) assert((call) == 0)
static int esp_read_mac(uint8_t *output, int source) {
    assert(source == ESP_MAC_BASE);
    memcpy(output, "\x00\x01\x2a\xbc\xf0\xff", 6);
    return 0;
}
'''
        harness = r'''
#include "native_usb.c"
static unsigned transfers;
bool tud_control_xfer(uint8_t port, const tusb_control_request_t *req, void *data, uint16_t len) {
    assert(port == 1 && req->wLength == 178 && len == 178);
    ++transfers;
    for (unsigned i = 0; i < len; ++i) printf("%02x", ((uint8_t *)data)[i]);
    return true;
}
int main(void) {
    tinyusb_config_t config = {0};
    tb_native_usb_configure(&config);
    const tinyusb_desc_config_t *desc = &config.descriptor;
    const tusb_desc_device_t *dev = desc->device;
    assert(dev->bLength == 18 && dev->bcdUSB == 0x0210 && dev->bNumConfigurations == 1);
    assert(dev->bDeviceClass == 0xef && dev->bDeviceSubClass == 2 && dev->bDeviceProtocol == 1);
    assert(dev->idVendor == 0x303a && dev->idProduct == 0x4021);
    assert(desc->qualifier->bcdUSB == dev->bcdUSB && desc->qualifier->bLength == 10);
    assert(!desc->full_speed_config && !desc->high_speed_config && desc->string_count == 6);
    assert(!strcmp(desc->string[dev->iSerialNumber], "00012ABCF0FF"));
    assert(strstr(desc->string[dev->iProduct], "CMSIS-DAP"));
    assert(strstr(desc->string[4], "CDC") && strstr(desc->string[5], "CMSIS-DAP"));
    const uint8_t *bos = tud_descriptor_bos_cb();
    assert(bos[2] == 33 && bos[4] == 1 && bos[29] == 178 && bos[30] == 0 && bos[31]);
    const tusb_control_request_t request = {0xc0, bos[31], 0, 7, 178};
    for (unsigned field = 0; field < 5; ++field) {
        tusb_control_request_t invalid = request;
        if (field == 0) invalid.bmRequestType = 0x40;
        if (field == 1) invalid.bRequest++;
        if (field == 2) invalid.wValue = 1;
        if (field == 3) invalid.wIndex = 4;
        if (field == 4) invalid.wLength = 0;
        assert(!tud_vendor_control_xfer_cb(1, CONTROL_STAGE_SETUP, &invalid));
    }
    assert(tud_vendor_control_xfer_cb(1, CONTROL_STAGE_SETUP, &request));
    assert(tud_vendor_control_xfer_cb(1, CONTROL_STAGE_DATA, &request));
    assert(tud_vendor_control_xfer_cb(1, CONTROL_STAGE_ACK, &request));
    assert(transfers == 1);
    return 0;
}
'''
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            (root / "tinyusb.h").write_text(tinyusb, encoding="ascii")
            (root / "esp_mac.h").write_text(mac, encoding="ascii")
            source, binary = root / "usb.c", root / "usb.exe"
            source.write_text(harness, encoding="ascii")
            subprocess.run([
                "gcc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-I", str(root),
                "-I", str(ROOT / "main"), str(source), "-o", str(binary),
            ], check=True)
            data = bytes.fromhex(subprocess.check_output([str(binary)], text=True))

        self.assertEqual(struct.unpack_from("<HHIH", data), (10, 0, 0x06030000, len(data)))
        self.assertEqual(struct.unpack_from("<HHBBH", data, 10), (8, 1, 0, 0, len(data) - 10))
        self.assertEqual(struct.unpack_from("<HHBBH", data, 18), (8, 2, 2, 0, len(data) - 18))
        self.assertEqual(struct.unpack_from("<HH8s8s", data, 26), (20, 3, b"WINUSB\0\0", bytes(8)))
        self.assertEqual(struct.unpack_from("<HHHH", data, 46), (len(data) - 46, 4, 7, 42))
        self.assertEqual(data[54:96].decode("utf-16le"), "DeviceInterfaceGUIDs\0")
        self.assertEqual(struct.unpack_from("<H", data, 96), (80,))
        self.assertEqual(data[98:].decode("utf-16le"), "{CDB3B5AD-293B-4663-AA36-1AAE46463776}\0\0")
