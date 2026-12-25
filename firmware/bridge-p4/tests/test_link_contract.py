import json
import os
import pathlib
import subprocess
import tempfile
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[1]
CONTRACT_INCLUDE = ROOT.parents[1] / "contracts" / "include"
TBLK_VECTOR = ROOT.parents[1] / "contracts" / "test-vectors" / "tblk.json"


class LinkContractTests(unittest.TestCase):
    def test_shared_tblk_golden_vector(self):
        vector = json.loads(TBLK_VECTOR.read_text(encoding="utf-8"))
        fields = vector["frame"]
        data = bytes.fromhex(vector["dataHex"])
        expected = bytes.fromhex(vector["wireHex"])
        self.assertEqual(len(expected), 1024)
        data_values = ", ".join(f"0x{byte:02x}" for byte in data)
        expected_values = ", ".join(f"0x{byte:02x}" for byte in expected)
        source = f'''
#include "tb_link.h"

int main(void) {{
    struct tb_link_frame frame = {{.op = {fields["op"]}, .flags = {fields["flags"]},
        .sequence = {fields["sequence"]}u, .total = {fields["total"]}u,
        .offset = {fields["offset"]}u, .length = {len(data)}u, .data = {{{data_values}}}}};
    static const uint8_t expected[TB_LINK_FRAME_BYTES] = {{{expected_values}}};
    uint8_t wire[TB_LINK_FRAME_BYTES];
    struct tb_link_frame decoded;
    if (!tb_link_encode(&frame, wire) || memcmp(wire, expected, sizeof wire)) return 1;
    if (tb_link_crc32(expected, 1020) != 0x{vector["crc32"]}u) return 2;
    if (!tb_link_decode(expected, &decoded) || decoded.op != frame.op || decoded.flags != frame.flags ||
        decoded.sequence != frame.sequence || decoded.total != frame.total || decoded.offset != frame.offset ||
        decoded.length != frame.length || memcmp(decoded.data, frame.data, frame.length)) return 3;
    wire[20] ^= 1;
    if (tb_link_decode(wire, &decoded)) return 4;
    return 0;
}}
'''
        with tempfile.TemporaryDirectory() as directory:
            source_path = pathlib.Path(directory) / "golden_test.c"
            binary_path = pathlib.Path(directory) / "golden_test.exe"
            source_path.write_text(source, encoding="ascii")
            variants = {"portable": []}
            if idf := os.environ.get("IDF_PATH"):
                # IDF supplies a host implementation of the P4 ROM API.
                rom = pathlib.Path(idf) / "components/esp_rom"
                variants["esp_rom"] = ["-DTB_LINK_USE_ESP_ROM_CRC32", "-I", str(rom / "include"),
                                       str(rom / "linux/esp_rom_crc.c")]
            for name, flags in variants.items():
                with self.subTest(crc=name):
                    subprocess.run([
                        "gcc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-I", str(CONTRACT_INCLUDE),
                        *flags, str(source_path), "-o", str(binary_path),
                    ], check=True)
                    subprocess.run([str(binary_path)], check=True)

    def test_frame_codec_and_crc32_vectors(self):
        source = r'''
#include "tb_link.h"

_Static_assert(TB_LINK_RPC_TIMEOUT_MS + 1000u <= TB_LINK_BRIDGE_TIMEOUT_MS,
               "P4 must leave SPI/USB time after the C5 RPC deadline");
_Static_assert(TB_LINK_BRIDGE_TIMEOUT_MS + 1000u < 8000u,
               "P4 must finish before the Gateway deadline");

int main(void) {
    static const uint8_t crc_input[] = "123456789";
    if (tb_link_crc32(crc_input, sizeof crc_input - 1) != 0xcbf43926u) return 1;

    struct tb_link_frame frame = {.op = TB_LINK_PEER_WRITE, .sequence = 7,
                                  .total = 3, .length = 3, .data = {1, 2, 3}};
    uint8_t wire[TB_LINK_FRAME_BYTES];
    if (!tb_link_encode(&frame, wire)) return 2;
    if (wire[0] != 'T' || wire[1] != 'B' || wire[2] != 'L' || wire[3] != 'K') return 3;
    struct tb_link_frame decoded;
    if (!tb_link_decode(wire, &decoded) || decoded.sequence != 7 || decoded.length != 3 ||
        decoded.total != 3 || decoded.data[2] != 3) return 4;
    wire[23] = 1;
    if (tb_link_decode(wire, &decoded)) return 5;

    frame = (struct tb_link_frame){.op = TB_LINK_READ, .flags = TB_LINK_RESPONSE_FLAG | TB_LINK_OK,
                                   .sequence = 9, .total = 10, .offset = 4, .length = 2,
                                   .data = {0xaa, 0xbb}};
    if (!tb_link_encode(&frame, wire) || !tb_link_decode(wire, &decoded) ||
        decoded.flags != (TB_LINK_RESPONSE_FLAG | TB_LINK_OK) || decoded.offset != 4 || decoded.data[1] != 0xbb) return 6;

    frame.sequence = 0;
    if (tb_link_encode(&frame, wire)) return 7;
    frame.sequence = 9;
    frame.total = 1;
    frame.offset = 1;
    frame.length = 1;
    if (tb_link_encode(&frame, wire)) return 8;

    frame = (struct tb_link_frame){.op = TB_LINK_READ, .sequence = 17, .total = 0,
                                   .offset = TB_LINK_DATA_MAX, .length = 0};
    if (!tb_link_encode(&frame, wire) || !tb_link_decode(wire, &decoded) ||
        decoded.op != TB_LINK_READ || decoded.total != 0 || decoded.offset != TB_LINK_DATA_MAX || decoded.length != 0) return 9;
    frame.offset = TB_LINK_MESSAGE_MAX + 1;
    if (tb_link_encode(&frame, wire)) return 10;
    return 0;
}
'''
        with tempfile.TemporaryDirectory() as directory:
            source_path = pathlib.Path(directory) / "contract_test.c"
            binary_path = pathlib.Path(directory) / "contract_test.exe"
            source_path.write_text(source, encoding="ascii")
            subprocess.run([
                "gcc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-I", str(CONTRACT_INCLUDE),
                str(source_path), "-o", str(binary_path),
            ], check=True)
            subprocess.run([str(binary_path)], check=True)


if __name__ == "__main__":
    unittest.main()
