"""Drive the pinned Arm core and SWD pin model with the read-only F405 HIL tool."""
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
from hil_swd import verify


class StdioProbe:
    def __init__(self, executable):
        self.executable = executable

    def open(self):
        self.process = subprocess.Popen([self.executable], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.timeout = threading.Timer(10, self.process.kill)
        self.timeout.start()

    def close(self):
        try:
            self.process.communicate()
        finally:
            self.timeout.cancel()
        if self.process.returncode:
            raise RuntimeError(f"DAP model exited with {self.process.returncode}")

    def write(self, request):
        self.process.stdin.write(struct.pack("<H", len(request)) + request)
        self.process.stdin.flush()

    def read(self):
        size, = struct.unpack("<H", self.process.stdout.read(2))
        return self.process.stdout.read(size)


class SwdModelTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        compiler = os.environ.get("CC") or shutil.which("gcc") or shutil.which("clang")
        folder = tempfile.TemporaryDirectory(prefix="tetherbench-swd-")
        cls.addClassCleanup(folder.cleanup)
        cls.executable = Path(folder.name) / ("dap_stdio.exe" if os.name == "nt" else "dap_stdio")
        subprocess.run([
            compiler, "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-Wno-unused-parameter", "-DTB_HOST_TEST",
            "-Icomponents/probe_core/include", "-Icomponents/probe_dap/include", "-Icomponents/probe_dap/private",
            "-Itests", "-Ithird_party/CMSIS-DAP/Include", "components/probe_core/probe_core.c",
            "third_party/CMSIS-DAP/Source/DAP.c", "third_party/CMSIS-DAP/Source/SW_DP.c",
            "tests/dap_swd_model.c", "tests/dap_stdio.c", "-o", cls.executable,
        ], cwd=ROOT, check=True, timeout=30)

    def test_full_hil_sequence_against_arm_parser(self):
        result = verify("model", 1, full_dap=True, interface_factory=lambda *_: StdioProbe(self.executable))
        self.assertEqual(result["result"], "passed", result.get("error"))
        self.assertEqual(result["fullDap"]["opcodesSent"], "00 01 02 03 04 05 06 08 09 0a 10 11 12 13 1d 7f".split())
        self.assertEqual(result["uid"], "4433221188776655ccbbaa99")
        self.assertEqual(result["vectors"][:2], ["0x20020000", "0x8000255"])
        self.assertEqual(result["disconnect"], "acknowledged")

    def test_idle_clocks_turnaround_and_read_only_boundaries(self):
        probe = StdioProbe(self.executable)
        probe.open()
        self.addCleanup(probe.close)

        def check(request, reply):
            probe.write(bytes.fromhex(request))
            self.assertEqual(probe.read().hex(), reply, request)

        check("0201", "0201")
        check("042000000000", "0400")  # 32 idle clocks, no retries.
        check("05000104000000b0", "050101")
        check("05000106", "05010100000030")  # Only the requested power domain acknowledges.
        check("05000108f0000001", "050101")
        check("0500010f", "050004")  # AP1 is absent.
        check("0500010800000000", "050101")
        check("0500010520000008", "050101")
        check("0500010f", "050004")  # Beyond the eight modeled vectors.
        for swd_config in range(8):
            check(f"13{swd_config:02x}", "1300")
            check("0500010500000008", "050101")  # TAR points to read-only Flash.
            check("0500010d01000000", "050004")
            check("0500010f", "05010100000220")
            check("05000108f0000000", "050101")
            check("0500010f", "05010111007724")  # AP0 IDR
            check("0500010d01000000", "050004")
            check("0500010800000000", "050101")
            check("05000105fc000020", "050101")  # Last writable SRAM word.
            check("0500010d44332211", "050101")
            check("0500010f", "050004")
            check("05000102", "0501017714a02b")
