# Probe C5

共享 ESP32-C5 N4 固件使用 ESP-IDF 6.1.1 组件构建，版本读取根目录 `VERSION`。已实现 TLS 二进制 RPC、UDP 发现、独占租约、可配置 SWD/UART/SPI/I2C、官方 Arm CMSIS-DAP 核心、签名双槽 OTA，以及外部 MCU 的 UART/SPI OTA 转发与恢复锁。两块 C5 的 AP/STA 无线关联已通过 HE20 实测。[P4 应用 CDC](../bridge-p4/docs/validation.md#2026-12-25-p4-与双-c5-实机验收)已通过双路预检和无线 DAP_Info 实测。Gateway 已实现双 STA 共同信道测量与协调，AP/STA 自动切频和目标 MCU bootloader 闭环仍待验收。

跨工程入口：[C5 契约](../../contracts/probe-c5.md)。详细字段和恢复行为：[协议](docs/protocol.md)。Wireless-Tag TINY 排针与 P4/SWD 接线：[板级引脚配置](../../contracts/wt-tiny-pin-profile.md)。编程及格式规范：[C5 编程规范](docs/coding-standards.md)。验证结果：[验收记录](docs/validation.md)。第三方版本及补丁：[CMSIS-DAP 来源](third_party/CMSIS-DAP/UPSTREAM.md)。

`main/` 包含 ESP-IDF 应用入口和静态板级配置。`components/` 按核心协议、Wi-Fi、总线、CMSIS-DAP、C5 OTA 和 RPC 装配分层，每个组件自行声明依赖。`third_party/` 保存固定上游源码。`tools/`、`tests/` 和 `docs/` 分别保存工程工具、回归和契约记录。`.local/` 的凭据、私钥、Flash 备份和本机配置，以及 `build/` 的编译输出均不提交。当前板卡为 `WT9932C5-TINY` N4。F405 已实测运行时配置的 GPIO8（SWDIO）和 GPIO9（SWCLK）。静态配置中的 SWD 引脚及目标 UART 的 TX、RX 和控制器号仍未填写，当前 ESP-IDF 构建会在 `main/board_profile.h` 停止。接线以[板级引脚配置](../../contracts/wt-tiny-pin-profile.md)为准，P4/SPI 波形和误帧率仍待验收。

STA 模式先读取并启动 Windows 已配置的热点，再生成本机凭据和构建。AP 模式直接运行 `provision.py --ap`，不要求热点配置。WinRT 热点脚本需要 Windows PowerShell 5。下面 `<你的 IDF Python>` 指本机 ESP-IDF 的 Python 解释器（激活 IDF 后由 `IDF_PYTHON_ENV_PATH` 决定，见 [`docs/development/environment.md`](../../docs/development/environment.md)）；仓库不记录任何机器的安装路径：

```powershell
powershell.exe -NoProfile -File firmware/probe-c5/tools/windows_hotspot.ps1 -Start
& '<你的 IDF Python>/Scripts/python.exe' firmware/probe-c5/tools/provision.py
& firmware/probe-c5/tools/build.ps1
```

`provision.py --ap` 配置此 C5 为独立 Wi-Fi 6 AP；默认 STA。STA 从 `.local/wifi.json` 读取热点凭据。AP 模式无需上行热点，首次配置时生成独立网络凭据，保存在忽略提交的 `.local/ap-network.json` 并在重配时复用；连接设备时从该本机文件读取，工具不会打印密码。C5 单射频一次只工作在一个信道，AP 可按协商结果经 CSA 通知客户端切频，不是同时运行 2.4 GHz 和 5 GHz。STA 必须实际协商 HE20，否则断开并退避重连。热点已经启动不代表它支持 Wi-Fi 6。客户端在发送令牌前核对预置的完整 DER 证书，发现报文不能建立信任。每台板卡应使用独立密钥和配置。

AP 向 STA 发起 TLS RPC 时，可在被忽略的 `.local/peer.json` 配置对端身份，并把 STA 的 `server.crt` 复制为 AP 工程的 `.local/peer.crt`；不要覆盖 AP 自己的 `server.crt`。证书 PEM 必须与配置的 SHA-256 指纹一致。无 `peer.json` 时 `TB_PEER_ENABLED` 为 0。文件字段如下：

```json
{
  "TB_PEER_HOST": "auto",
  "TB_PEER_TOKEN": "<STA 的 device.json 中 token 字段>",
  "TB_PEER_CERT_SHA256": "<STA 的 device.json 中 certificate_sha256 字段>",
  "TB_PEER_PORT": 443
}
```

`TB_PEER_HOST` 支持 `auto`（由 AP 根据关联设备地址发现）、IP 地址或 DNS 主机名；端口可省略，默认 443。令牌和 64 位十六进制证书指纹必须成对提供，工具验证后写入本地生成的 `device_config.h`，不会输出其值。STA 不需要该对端文件。设备身份文件应从各自隔离的本机配置目录安全转移；不要提交 `.local/` 内容。

首次烧录前确认芯片身份并备份完整 Flash。`build.ps1 -Flash` 会先用 esptool 读取芯片身份；默认 `-Port auto` 仅在当前唯一枚举到一个 ESP32-C5 时选择端口，检测到多个 C5 会停止。本机曾确认的从机端口是 `COM8`（带日期记录见[分支验证记录](../../docs/development/branch-validation-2026-11-29.md)），端口号属机器状态、不入仓库指引；覆盖更新时用 `& firmware/probe-c5/tools/build.ps1 -Flash -Port <你的端口>`。`COM7` 是历史 AP 记录，不能作为当前默认端口。分区表保留原 NVS 的 `0x9000/0x6000` 边界。

芯片身份探测不能区分两块都为 ESP32-C5 的 AP 与 STA；同时接入 AP C5 和从机 C5 时必须按板卡角色显式传入 `-Port COMx`，并先用对应角色的 `provision.py --ap` 或 STA 配置生成 `.local/device_config.h`。P4 会被 chip-id 检查拒绝，不会被 C5 刷写入口覆盖。

主机回归需要 C 编译器和安装了 `cryptography` 的 Python 环境。迭代时先从仓库根目录运行受影响的测试。例如，改动 TCP 传输时运行 `python -B firmware/probe-c5/tools/test_pyocd_transport.py`，改动服务策略时运行 `python -B -m unittest discover -s firmware/probe-c5/tests -p test_service_policy.py`。

验收时运行一次完整的 `test_core.py`。它包含上述测试、可移植 C 自检和 `tests/` 下的全部 Python 回归，不访问真实串口。共用的核心目标文件只在本轮临时目录中复用，退出时自动清理。CI 另用 `test_pyocd_installed.py` 检查已安装的 pyOCD。涉及共享协议或 Gateway 的变更还需运行 `npm run check`。

```powershell
python -B firmware/probe-c5/tools/test_core.py
```

该入口也编译 COM RPC 的 C harness，运行 `tools/test_dap_com.py` 并发现设备端帧循环回归。P4 主机验证沿用 `python -B -m unittest discover -s firmware/bridge-p4/tests -v`；Node、CLI 和公共契约沿用 `npm run check`。这些命令已接入现有 CI，无需另建测试入口。

`dap_com/` 和 `tests/dap_ram/` 是独立的纯 RAM 实验工程，使用激活的 ESP-IDF 6.1.1 构建。前者通过 USB Serial/JTAG 提供临时认证 DAP，后者在 C5 上运行模拟 SWD 自测。二者不填写或绕过生产工程的板级引脚保护。从仓库根目录构建，生成文件放入忽略提交的 `build/`：

```powershell
$comBuild = Join-Path $PWD 'build/c5-dap-com'
idf.py -C firmware/probe-c5/dap_com -B $comBuild -D IDF_TARGET=esp32c5 -D "SDKCONFIG=$comBuild/sdkconfig" build
$ramBuild = Join-Path $PWD 'build/c5-dap-ram'
idf.py -C firmware/probe-c5/tests/dap_ram -B $ramBuild -D IDF_TARGET=esp32c5 -D "SDKCONFIG=$ramBuild/sdkconfig" build
```

RAM 加载和设备重启需在核对板卡身份及独占状态后单独执行。COM 镜像运行后，使用该构建目录生成的独立 `com.key` 检查身份、租约和无目标 I/O 的 DAP_Info：

```powershell
python -B firmware/probe-c5/tools/dap_com.py --identity <c5-USB序列号> --com <C5端口> --key <构建目录>/com.key
```

真实 F405 只读检查使用 `hil_swd.py --identity <c5-USB序列号> --com <C5端口> --key <构建目录>/com.key --swd-f405`，仅适用于已确认的 GPIO9=SWCLK、GPIO8=SWDIO、共地且 NRST 断开的接线。工具不烧录目标 Flash；`--hex` 只比较已有内容。此 COM 传输的序号、鉴权、退出和恢复规则见[临时 RAM COM 协议](docs/protocol.md#临时-ram-com-传输)。构建成功与模拟 SWD 自测不能代替真实目标验收。

双 C5 无线验收时先按角色核对当前串口，使用 `hil_two_c5.py` 被动采集。它和离线验证器 `verify_two_c5_link.py` 均输出两份日志的路径和字节数。通过时返回 `passed` 并退出 0。缺少关联或就绪证据（包括空日志）返回 `inconclusive`，身份冲突或就绪后断连返回 `failed`，两者均退出 1。

```powershell
& '<你的 IDF Python>/Scripts/python.exe' firmware/probe-c5/tools/hil_two_c5.py --ap-port <AP端口> --sta-port <STA端口> --seconds 60
```

使用三块板时，按[一台 SoftAP 和两台 STA 的实测流程](../../docs/development/multi-device.md#三块-c5-独立测量一对二无线链路)重复指定 `--sta-port`。加上 `--require-tcp` 可要求两站都完成单站和并发 ICMP、TCP 对照。

单板直连验收需要电脑能访问设备，并备好该设备的 `device.json` 和同目录的 `server.crt`。先运行只读预检，依次验证 INFO、CONFIG 和 OTA_STATUS。

```powershell
& '<你的 IDF Python>/Scripts/python.exe' firmware/probe-c5/tools/client.py discover --broadcast <当前子网广播地址>
& '<你的 IDF Python>/Scripts/python.exe' firmware/probe-c5/tools/hil.py --host <设备地址> --credentials <设备配置目录>/device.json --preflight-only
```

预检通过并确认设备可独占后，去掉 `--preflight-only` 运行主动检查。工具会申请、续期和释放租约，验证 DAP INFO、保留引脚拒绝及空引脚配置。若 RPC 结果未知，停止请求并等租约到期后再核对设备状态。

SWD 实际波形、总线电气质量、OTA 掉电和双 C5 切频仍需对应实验。其他芯片的 QEMU 结果不能证明 C5 硬件行为。当前没有启用不可逆 eFuse 配置；应用层签名更新不替代量产安全启动、防物理读出和防降级。
