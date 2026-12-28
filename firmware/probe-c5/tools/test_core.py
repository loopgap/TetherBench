"""Run portable firmware checks with a host C compiler and Python cryptography."""
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
CORE = ROOT / "components/probe_core"
compiler = os.environ.get("CC") or shutil.which("gcc") or shutil.which("clang")
if not compiler:
    raise SystemExit("Install or select a host C compiler with CC; no firmware check was run.")
with tempfile.TemporaryDirectory(prefix="tetherbench-core-") as folder:
    executable = pathlib.Path(folder) / ("core_test.exe" if os.name == "nt" else "core_test")
    # Only the Wi-Fi harness needs section GC. The same core object works for all seven harnesses.
    core_object = pathlib.Path(folder) / "probe_core.o"
    subprocess.run([compiler, "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
                    "-ffunction-sections", "-fdata-sections", "-I", str(CORE / "include"),
                    "-c", str(CORE / "probe_core.c"), "-o", core_object], check=True)
    subprocess.run([compiler, "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
                    "-I", str(CORE / "include"), core_object,
                    str(ROOT / "tests/core_test.c"), "-o", str(executable)], check=True)
    subprocess.run([str(executable)], check=True, timeout=15)
    io = ROOT / "components/probe_io"
    io_stubs = ROOT / "tests/probe_io_stubs"
    subprocess.run([compiler, "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
                    "-I", str(io_stubs), "-I", str(io / "include"), "-I", str(CORE / "include"),
                    core_object, str(io / "probe_io.c"),
                    str(ROOT / "tests/probe_io_host_test.c"), "-o", str(executable)], check=True)
    subprocess.run([str(executable)], check=True, timeout=15)
    com = ROOT / "dap_com/main"
    subprocess.run([compiler, "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
                    "-I", str(com), "-I", str(io / "include"), "-I", str(CORE / "include"),
                    "-I", str(ROOT / "components/probe_dap/include"), "-I", str(ROOT / "tests/wifi_stubs/include"),
                    "-I", str(io_stubs), "-I", str(ROOT / "tests/stubs"),
                    core_object, str(io / "probe_io.c"), str(com / "rpc.c"),
                    str(ROOT / "tests/dap_com_test.c"), "-o", str(executable)], check=True)
    subprocess.run([str(executable)], check=True, timeout=15)
    service = ROOT / "components/probe_service"
    subprocess.run([compiler, "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
                    "-I", str(ROOT.parents[1] / "contracts" / "include"),
                    "-I", str(service / "include"), str(service / "probe_link_service.c"),
                    str(ROOT / "tests/link_service_test.c"), "-o", str(executable)], check=True)
    subprocess.run([str(executable)], check=True, timeout=15)
    wifi = ROOT / "components/probe_wifi"
    subprocess.run([compiler, "-std=c11", "-Wall", "-Wextra", "-Werror", "-Wno-sign-compare", "-O2",
                    "-ffunction-sections", "-fdata-sections", "-Wl,--gc-sections",
                    "-I", str(ROOT / "tests/wifi_stubs/include"), "-I", str(wifi / "include"),
                    "-I", str(CORE / "include"), str(ROOT / "tests/wifi_scan_test.c"),
                    core_object, "-o", str(executable)], check=True)
    subprocess.run([str(executable)], check=True, timeout=15)
    subprocess.run([compiler, "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
                    "-I", str(ROOT / "tests/stubs"), "-I", str(CORE / "include"),
                    "-I", str(ROOT / "components/probe_ota/include"),
                    core_object, str(ROOT / "tests/ota_test.c"),
                    "-o", str(executable)], check=True)
    subprocess.run([str(executable)], check=True, timeout=15)
    link = ROOT / "components/probe_link"
    link_stubs = ROOT / "tests/probe_link_stubs"
    subprocess.run([compiler, "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
                    "-I", str(link_stubs), "-I", str(ROOT.parents[1] / "contracts" / "include"),
                    "-I", str(link / "include"),
                    str(link / "probe_link.c"), str(ROOT / "tests/probe_link_test.c"),
                    "-o", str(executable)], check=True)
    subprocess.run([str(executable)], check=True, timeout=15)
    vendor = ROOT / "third_party/CMSIS-DAP"
    subprocess.run([compiler, "-std=c11", "-Wall", "-Wextra", "-Wno-unused-parameter", "-O2",
                    "-DTB_HOST_TEST", "-DTB_HOST_EXPIRE_TEST",
                    "-I", str(CORE / "include"), "-I", str(ROOT / "components/probe_dap/include"),
                    "-I", str(ROOT / "components/probe_dap/private"),
                    "-I", str(ROOT / "tests"), "-I", str(vendor / "Include"),
                    core_object, str(vendor / "Source/DAP.c"), str(vendor / "Source/SW_DP.c"),
                    str(ROOT / "tests/dap_swd_model.c"), str(ROOT / "tests/dap_test.c"),
                    "-o", str(executable)], check=True)
    subprocess.run([str(executable)], check=True, timeout=15)
    subprocess.run([compiler, "-std=c11", "-Wall", "-Wextra", "-Werror", "-Wno-unused-parameter", "-O2",
                    "-DTB_HOST_TEST", "-DTB_HOST_EXPIRE_TEST",
                    "-I", str(ROOT / "tests/probe_dap_wrapper_stubs"),
                    "-I", str(ROOT / "tests/stubs"),
                    "-I", str(CORE / "include"), "-I", str(ROOT / "components/probe_dap/include"),
                    "-I", str(ROOT / "components/probe_dap/private"), "-I", str(ROOT / "tests"),
                    "-I", str(ROOT / "third_party/CMSIS-DAP/Include"),
                    core_object,
                    str(ROOT / "components/probe_dap/probe_dap.c"),
                    str(ROOT / "third_party/CMSIS-DAP/Source/DAP.c"),
                    str(ROOT / "third_party/CMSIS-DAP/Source/SW_DP.c"),
                    str(ROOT / "tests/probe_dap_host_test.c"), "-o", str(executable)], check=True)
    subprocess.run([str(executable)], check=True, timeout=15)

for suite in ("test_pyocd_transport.py", "test_hil_swd.py", "test_dap_com.py"):
    subprocess.run([sys.executable, "-B", ROOT / "tools" / suite], check=True, timeout=15)
subprocess.run([sys.executable, "-B", "-m", "unittest", "discover", "-s", str(ROOT / "tests"),
                "-p", "test_*.py", "-v"], check=True, timeout=90)
