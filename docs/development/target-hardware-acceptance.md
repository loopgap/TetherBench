# 目标板人工接入与验收

更新于 2026-12-26。**经 P4 的双 C5 通信已通过，本轮未调试实体目标。** 此前的 F405 接线曾通过真实 SWD/DAP、23,760 B Flash 比对、CPU 停机与单步、硬件断点、DWT 观察点、可恢复 SRAM 写读及 1,000 次实际目标内存读取。其他板卡需单独确认。实测范围见 [C5 验收记录](../../firmware/probe-c5/docs/validation.md#2026-12-13-f405-swd-dap-补充实测与恢复核验)。本指南沿用 [Wireless-Tag TINY 引脚配置](../../contracts/wt-tiny-pin-profile.md)、[C5 Gateway API](../../contracts/c5-gateway-api.md) 和 [C5 协议](../../firmware/probe-c5/docs/protocol.md)。

## 先确认人工条件

开始前记录实际目标开发板型号、MCU 完整料号、板卡版本、调试连接器针序、目标 I/O 电压、独立供电方法，以及是否允许暂停正在运行的程序。只有“STM32”这个系列名不足以选择 OpenOCD target 配置、Flash 算法、复位策略或可写 RAM。

人工需准备目标板对应原理图或厂商针脚说明、短 SWD 线、受控目标电源和万用表。移除其他会驱动同组 SWD/NRST 的调试器，或按目标板说明隔离板载 ST-LINK。涉及电机、继电器等负载时，先按目标设备要求停机并隔离执行器；调试暂停会改变应用时序。

本指南的预检步骤不自动接线、改变电脑网络、配置 GPIO、烧录、复位或切断电源。目标身份及电气条件确认前，只执行下述无目标预检。

## 不碰目标引脚的链路预检

先协调串口所有权：关闭另一对话、串口终端或 Gateway 对同一 P4 应用 CDC 的占用，不关闭他人的进程。实际端口从当前系统枚举中核实；历史 COM10 不是永久身份，FS USB Serial/JTAG 口只用于烧录与板级调试。

已有隔离凭据和 AP/STA profile 时，使用当前工程根目录运行（尖括号项必须替换为本机已核实值）：

```powershell
node firmware/bridge-p4/tools/hil-chain.ts --port <P4应用CDC端口> --config <本机Gateway配置.json> --ap <AP配置ID> --sta <STA配置ID> --preflight-only
```

这个入口会开一个临时 loopback Gateway，验证 P4 PING，经 `p4-local` / `p4-peer` 读取两块 C5 的 INFO、CONFIG 和 C5 OTA 状态，检查固定硬件 ID、AP/STA 角色、STA HE20、空闲租约、无切频/待启动 OTA、OTA 服务可用及四条未配置的目标引脚记录。C5 与 P4 主机预检回归共用 `contracts/test-vectors/hil-preflight.json` 的安全状态案例，各自保留原始响应解码和类型化快照检查。成功输出 `mode=preflight-only`、两路快照和 `targetIo=false`。它不获取租约、不发送 DAP/PINS、不上传/激活 OTA；链路离线时直接失败，不自动重连或重放。结束时关闭本次 Gateway 与串口。`--preflight-only` 不能与 OTA 参数、`--pyocd-python` 或 `--reboot-sta` 同用，混用在打开串口前拒绝。

如果预检失败，先检查本次错误记录。仅在请求已完整结束且结果明确时，再核实拥有者/更新状态；超时、网络失败、无法解析响应或报告结果未知时，不继续发 RPC，按下述停止要求处理。不为了让预检通过而清除配置、终止别人的租约或 ABORT 未知更新。TARGET OTA 的持久锁不由此入口完整核实；后续 PINS 仍由固件作最终资源校验，拒绝时停止并按对应更新记录恢复。

12 月 23 日复位 AP 后，双端日志确认 HE20 重连与 DHCP。12 月 25 日，Windows 枚举到 COM7/AP、COM8/STA、COM9/P4 Serial/JTAG 和同一块 P4 的 HUSB 应用 CDC（COM10）。复验前运行 `python -m serial.tools.list_ports -v`，按[实机记录](../../firmware/bridge-p4/docs/validation.md#2026-12-25-p4-与双-c5-实机验收)核对端口和角色。原 Flash 应用使用 `303A:4001`。12 月 26 日[烧录复合应用](../../firmware/bridge-p4/docs/validation.md#2026-12-26-p4-复合固件烧录与无线时延)后，HUSB 变为 `303A:4021`，CDC 为 COM4。

双路预检通过后，去掉 `--preflight-only` 运行主动 HIL，核验租约、DAP INFO、同步与异步 INFO 字节比对、保留引脚拒绝和断开重连。重连后复核身份、租约、OTA、切频和 CONFIG。设备已有其他拥有者或目标引脚已配置时停止。

单板在已核实的 TLS 路径上使用 `python firmware/probe-c5/tools/hil.py --host <设备地址> --credentials <凭据文件> --preflight-only`，只读取 INFO、CONFIG 和 OTA_STATUS。去掉 `--preflight-only` 会额外申请、续期并释放 30 秒设备租约，检查 DAP INFO、无效 DAP、保留引脚和拒绝重启。RPC 结果未知时只关闭本地连接，等待租约到期后核查设备状态。

## P4/C5 应用链路 HIL 验收门

应用区读回确认了板上镜像内容。按下表逐阶段核对实机行为。缺少前置条件时记录阻塞点和已完成的检查。

| 阶段 | 通过条件 | 当前证据与状态 |
|---|---|---|
| 板卡与端口身份 | 核对 AP C5、STA C5、P4 Serial/JTAG 与 P4 应用 CDC 的 VID/PID、序列号和角色。 | 已核实 COM7/AP C5、COM8/STA C5、COM9/P4 Serial/JTAG 与复合应用的 COM4/P4 CDC `303A:4021`。P4 完整板型丝印仍需现场核实。 |
| C5 AP/STA 无线链路 | 同时取得 AP 与 STA 原始串口日志，核对 STA MAC、DHCP 地址、HE20/20 MHz 和就绪后的连接记录。 | **2026-12-23 通过**。AP 8,989 B，STA 5,357 B，信道 6、20 MHz、HE20、STA `192.168.4.2`，就绪后至采集结束未记录断连。 |
| P4 到 AP C5 | 通过 P4 应用 CDC 发送 TBLK PING，确认 SPI link ready，并读取 AP INFO。 | **通过**。经 HUSB 和 SPI 收到 PING 响应并读回 AP INFO。 |
| Gateway 只读预检 | 核验两块 C5 的身份、角色、STA HE20、无租约/待启动 OTA/切频，并确认四条目标引脚配置为空。 | **通过**。`hil-chain.ts --preflight-only` 在实机上核对两路快照，烧录复合应用和扫描对照测试后再次确认空闲。 |
| 租约与 DAP INFO | 完成租约获取、续期和释放，比对同步与分片 INFO 字节，验证保留引脚拒绝且 CONFIG 保持为空。 | **通过**。已验证租约互斥、续期和释放，保留引脚请求被拒绝。两路 INFO 缓存分段读回通过，TCP 顺序与流水线响应逐字节一致。 |
| 稳定性与重连 | 有界周期内重复 PING/DAP INFO；断连重连后重新核验身份、租约、OTA 与空 CONFIG。 | **通过有界测试**。两版复合 Flash 应用的三轮 Gateway 测试共完成 4,000 次稳态无线 DAP_Info、2,200 次持续 PING 和三次串口重连。新版另通过[跨会话扫描保护实测](../../firmware/bridge-p4/docs/validation.md#2026-12-26-p4-跨会话扫描保护实测)。另一次 STA 重启恢复用时 15.052 秒，预算 90 秒。 |
| 目标 SWD | 另行确认目标型号、接线、电压及允许的停机条件，再核对 DP/目标身份；RAM 或 Flash 写入另设备份和恢复方案。 | 不属于本轮 P4/C5 应用链路证据。F405 有既往分项实测记录；其他目标必须单独验收，**不得从 DAP INFO 推断通过**。 |

## Wi-Fi 直连短测

先记录电脑与探针实际使用的热点。测试 Windows 移动热点时，先确认有 C5 接入，并核对其 IP 和 STA 的 `wifi.he20=true`。接入数为零时，停止这条路径并检查 STA 的配网。电脑加入 C5 自建热点时，等本机取得该网段的 IPv4 地址再发现设备。如果 UDP 没有回复，在本机 Gateway 配置的 `host` 中填入已核实的设备地址，保留原有身份和证书校验。使用 C5 自建热点取得的结果单独记录。

已核对目标板与接线时，选择 Gateway 的 `wifi` 路径，检查 STA 身份和空闲状态，获取租约，按 `[SWCLK, SWDIO]` 配置已核实的两根引脚，然后启动 `openocd` TCP 适配器。使用现有工具读取目标识别信息并比对一次已有 HEX。

```powershell
python firmware/probe-c5/tools/hil_swd.py --identity <STA配置ID> --port <本次适配器端口> --hz 1000000 --hex <目标HEX>
```

比较完成后停止适配器、释放租约，读回空 CONFIG 和 `leaseActive=false`。出现结果未知时，关闭本地连接并等待租约到期，再人工核实设备状态。记录实际热点、引脚顺序、目标 ID、比较字节数和清理结果。稳定性循环、暂停/单步和写入各自在需要时验收。

## 可选 STA 重启恢复验收

只有显式添加 `--reboot-sta` 才会重启 STA C5；它不重启目标 MCU，仍要求目标引脚全部未配置。使用已核实的端口和配置运行：

```powershell
node firmware/bridge-p4/tools/hil-chain.ts --port <P4应用CDC端口> --config <本机Gateway配置.json> --ap <AP配置ID> --sta <STA配置ID> --cycles 20 --reboot-sta
```

工具先释放自身持有的 AP/STA 租约，再重新检查两端身份、角色、STA HE20、空闲租约/切频/OTA 和空 CONFIG，取得 STA 重启会话后只发送一次 REBOOT。**90 秒预算从 REBOOT 请求开始**，包含确认响应及响应体、串行读取 AP/STA 恢复状态、新 STA 会话、DAP INFO、释放和最终空闲 refresh；重启前释放租约、预检和取得重启会话不计入这 90 秒。

恢复时直接使用 refresh 返回的详情，每个 HTTP 请求最多使用 `min(32000 毫秒, 剩余预算)`，消费响应体后再次核对总期限。只有完整、明确的暂态 HTTP 错误才允许有界、顺序的只读观察重试。超时、网络失败、无法解析响应或报告结果未知时立即结束本轮，不再查询、续租、重绑、断连或发送清理 RPC，也不重放 REBOOT；工具只关闭本地资源，等待设备租约到期后再人工检查。预算到期也不再开始新请求。此入口的软件回归不能证明实体 STA 已通过 90 秒恢复，须保留本次最终结果和实机证据。

## 断电接线

当前完整路径是电脑 → P4 HS USB → AP C5 的 SPI link → STA C5 → 目标板。目标 SWD 线接 **STA C5**；AP C5 的 GPIO8/9 已由 P4 SPI 使用。同一块 C5 不能同时使用 P4 互连和 `wt-c5-swd-target-v1`。

先断开各板电源，按实板丝印和原理图逐根确认，而不是只看 COM 号。C5 排针位置从板顶端向 USB-C 排列：

| STA C5 | 目标板 | 本阶段要求 |
|---|---|---|
| GPIO8，右8 | F405 SWDIO（PA13） | 当前接线，已通过实体 SWD；软件索引 1 |
| GPIO9，右7 | F405 SWCLK（PA14） | 当前接线，已通过实体 SWD；软件索引 0 |
| GND，左12 或右15 | GND | 断电检查连续性、无电源短接 |
| GPIO10，右6 | NRST | 首次可不接；接入前另行确认开漏、有效电平和目标复位要求 |
| C5 3V3、目标 VTREF | 不互连 | 本 profile 没有专用 VTREF 检测或电平转换输入；分别供电、分别测量 |

两板分别用受控电源供电，先测各自电源相对 GND 的电压，核对目标 SWD 引脚支持 3.3 V I/O，再继续。不要并联两块板的 3V3 稳压输出，不接 5 V；1.8 V 等其他 I/O 电压需要另行确认适配硬件。无目标供电控制，不做自动电源时序。

## 分阶段接入

在已有本机 Gateway/控制台中选择已核对的 STA profile 与 `p4-peer` 路由，再读 INFO、CONFIG 和 OTA 状态。获取该 STA 的独占会话，确认 `allowedPins` 包含 GPIO8/9，四条 CONFIG 均空；状态必须与刚才记录一致。PINS 本身会改变 GPIO 电气状态，须在人工完成接线和电压核验后才提交。

调试期间保持控制台的会话续约有效并确认续约成功；不用控制台时，由当前拥有者每二十秒显式调用 `POST /api/v1/c5/{id}/session/{sessionId}/renew`，携带 `X-TetherBench-Transport: p4-peer`，无请求体。本地会话为六十秒，后台设备维护或持续 DAP 命令不会延长它；不要关闭页面后假定拥有权仍在。续约失败时停止后续目标操作，按下述断链流程确认状态和释放结果。

首次仅配置 SWD 两线、1 MHz，不带 NRST。API 为 `PUT /api/v1/c5/{id}/pins`，JSON 为 `{ "sessionId": "<当前会话>", "transport": "p4-peer", "protocol": 1, "pins": [9, 8], "hz": 1000000 }`，顺序是 `[SWCLK, SWDIO]`。成功且响应完整时再 GET 设备状态，确认 CONFIG 与请求一致、其他协议仍空；若超时、断连或响应无法解析，结果未知时立即停止所有设备 RPC，只关闭本地资源，等租约到期后人工检查，不查询、不重发原配置。路径和会话不要照抄历史记录。

| 阶段 | 执行内容 | 可接受的证据与停止条件 |
|---|---|---|
| DAP INFO | 启动 `openocd` TCP 适配器，用现有 `hil_pyocd.py` 读取 INFO | 包大小/能力/身份与预检一致；仅证明适配器链路，未访问目标 |
| 目标识别 | 根据已确认目标的工具配置建立 SWD，先读 DP IDCODE，再按厂商说明读取目标身份/CPUID | 记录真实值、工具版本和目标配置；DP IDCODE 是调试端口类型，不是 MCU 唯一身份。全 0、全 1、WAIT、FAULT 或超时均停止，不循环复位 |
| 无复位的运行控制 | 目标板负责人允许中断应用后，依次验收 halt/resume、单步、硬件断点和 GDB | 单独记录每项结果；工具初始化也可能写调试寄存器或暂停目标，不能仅凭命令名声称只读 |
| 写入或恢复 | 指定可破坏 RAM 区域、Flash 镜像/摘要、备份、复位与恢复方案后再验收 | 不猜地址、不把模型 RAM 范围用于真机；不执行未知目标的 `program`、`erase`、解锁或保护位修改 |

目标识别也会驱动 SWD，并可能写 DP/AP 配置寄存器；这里只承诺不主动写应用内存、不执行 Flash 或复位，实际工具脚本须逐项核对。当前没有可直接对任意 STM32 执行的通用 GDB 验收命令。OpenOCD 的接口片段和 pyOCD INFO 入口见 [调试后端文档](../../firmware/probe-c5/docs/debug-backends.md)；`hil_pyocd.py --identity` 使用启动适配器的 profile ID，`--port` 使用本次返回的临时端口。

UART/SPI/I2C 接入必须另行确定目标针脚、电压、波特率/时钟、数据帧与可执行命令，不能使用 SWD 接线代替。目标 OTA 还要求目标端实现 [Target MCU OTA 契约](../../contracts/target-mcu-ota.md) 的 HELLO、验签、检查点、试启动和回滚；C5 转发代码存在不代表 bootloader 已实现。

## 收尾与记录

先正常退出调试工具，再停止该设备的适配器。保持会话有效时释放 SWD：同一 pins 端点提交 `protocol=1, pins=[], hz=0` 并读回四条 CONFIG 均空；之后 DELETE 当前 session，重新读 INFO 确认 `leaseActive=false`。释放租约会将目标脚置为输入；关闭 TCP/浏览器不是释放证明。最后断电再拆线。

若链路中断，不能凭前端错误推断 GPIO 已释放。记录最后一次成功操作，重新验证身份与租约状态；确认设备端租约到期并读回未配置状态，或按目标板受控断电流程处理，才继续拆线或换 profile。不要自动重放 PINS、SWD 写入或 OTA 激活。

验收记录至少包含：Git 提交与未提交范围、目标板/MCU 型号及板卡版本、人工核验人及时间、实测 I/O 电压、逐线接法、三块板身份与路由、初始/结束 INFO/CONFIG/OTA、工具版本与配置、每项原始输出、通过/失败/未执行及原因。日志放忽略的本机 `build/`，凭据留在 `.local/`，公开记录不含令牌或私钥。

## 2026-12-29 DAP 与无线软件集成

**已验证：主机检查和两个独立 RAM 镜像构建。** 合并提交 `89dcc40` 保留 P4 DAP 分支 `72ceb4a` 和无线分支 `5a988fa` 的历史。冲突逐项核对了完整 DAP 帧后的 TCP 超时清除、扫描与调试互斥、共享 DAP 解析器、测量过期、两端操作结束后释放锁，以及 P4 PING 信道检查。随后单独纳入 C5 COM 实验、传输工具及设备帧循环回归。原工作区未提交内容保留，没有通过覆盖原树完成集成。

| 检查 | 本轮结果 | 证据范围 |
|---|---|---|
| `npm run check` | 715 项通过 | Node、CLI、公共契约、自身差分及已有稳定性测试 |
| 显式启用 `test/integration.test.mjs` | 5 项通过 | 本机 Gateway、模拟设备与 CLI 的端到端流程 |
| C5 `tools/test_core.py` | C 自检、7 项 TCP、13 项 SWD、9 项 COM 工具测试和 174 项 Python 自动发现通过 | 包含真实设备帧循环代码的 30 个主机故障场景；不重复累计子集 |
| P4 Python 自动发现 | 55 项通过 | 包含 native RPC、USB descriptor 和 bridge C harness |
| 已安装 pyOCD 0.46.1 | 7 项通过，`TB_REQUIRE_PYOCD=1` | 本机响应器，不是真实目标 |
| Rust | 20 项单测、格式、clippy、离线构建、51 项契约及 21 项 Node 对 Rust 差分通过 | 公共 simulation HTTP 契约；Go 工具链未找到，未执行 Go 验证 |
| ESP-IDF 6.1.1 | `dap_com/`、`tests/dap_ram/` 均构建成功 | ESP32-C5 pure RAM；本轮未加载或烧录 |

COM 协议与 HTTPS 的认证、负载上限和重放策略分开定义，见 [RAM COM 协议](../../firmware/probe-c5/docs/protocol.md#临时-ram-com-传输)。新测试直接编译执行 `dap_com/main/main.c`，覆盖分片、帧总期限、鉴权失败抑制执行、租约清理、短写和返回 Flash 路径。独立审查复现了最后一次 USB 阻塞读越过 1 秒期限后仍执行请求的问题；先补充失败回归，再在共享读取函数中增加读后期限检查。末片在 999 ms 完成可接受，在 1000/1001 ms 完成必须停止且不执行请求。USB、时间、PSA 和 WDT 使用主机替身，不能由此宣称已验证真实 HMAC、USB 电气时序或物理复位。

审查使用 gstack 清单和两个独立工作区对话。gstack 的审查记录、precision 和 gate 辅助程序在 Bun 1.3.14 崩溃，自动门禁未通过；源码审查及上表的可执行检查单独记录，不把工具崩溃当作绿测。测试和构建输出位于忽略提交的本机 `build/dap-review-20261229/`。

**仍开放：** 新 COM 镜像的实机 USB/目标验收、真实 DAP/SWD 吞吐、生产镜像的完整板级配置，以及[无线长尾、自动避让和长稳](multi-device.md)验收。本轮没有操作串口、设备、热点或 SSH；历史停顿和低恢复率仍有效，不能由软件合并或 RAM 构建抵销。

### 2026-12-29 增补：sender 统计边界、恢复故障与 RAM 实机复验

新增 [sender 时序回归](../../firmware/probe-c5/tests/test_pair_tcp_timing.py)直接编译同一源码树的 `pair_tcp.c` 和 `probe_core.c`，运行真实 `pair_lan_client`，仅替换 socket、时钟、FreeRTOS 和日志。7 个 C 场景覆盖 16 条停顿，以及第 17 条 gap 较小、相等、更大时的保留规则；另验证尾帧在 89,999,999 µs 完成时计入，在 90,000,000 和 90,100,000 µs 完成时排除。检查包含逐秒帧数、RTT、最慢帧、最长间隔及 socket/timer 清理。Windows 和现有 Ubuntu 24.04 WSL 的 focused test 均通过；独立临时变异确认峰值替换、窗口比较和资源清理的错误会使测试失败，未修改生产固件。

现有 `tools/test_core.py` 无需增加入口，即可发现新测试：本轮 C harness、7 项 TCP、13 项 SWD、9 项 COM 工具测试及 **175 项 Python 自动发现**全部通过。后四组不合并为新的总数，7 个 sender 场景计在一个 Python 测试中。

本机 `build/c5-lan-20261227/relay_flash.py` 的半写恢复阻断已用内存 Flash 复现并修复。普通写入仍要求整片匹配旧镜像；写前先持久化每板 intent，恢复时由固定板卡配置、校验过的备份和旧/新镜像重算擦写范围，范围外、metadata、MAC 和容量检查均保留。恢复完整回读 SHA256、reset 和原程序启动核验全部通过后才清除 intent。两个 trace runner 改用逐板恢复，并聚合 trial、恢复和网络重检错误。12 项本机离线回归覆盖半写、擦除、三板进度不一致、越界变化、intent 错误、持久化失败及启动核验失败；独立审查另核对双重异常仍执行网络重检。上述机器专用 helper、备份、intent 和日志继续留在忽略提交的 `build/`，不作为通用烧录入口，也未进行真实掉电/半写试验。

COM8 仅运行纯 RAM 镜像，没有调用 Flash 写入或目标引脚配置。运行前后完整 4 MiB 回读的 SHA256 均与固定备份一致：`f477021abbc762176c759d25c4d0d0f5bf8f46e761826e9280874d92aafdc91f`。

| 实机检查 | 结果与范围 |
|---|---|
| 模拟 SWD 的 RAM 自测 | 4 个通过标记各出现一次，包含 2066 个被解析器接受的既有模糊测试输入；随后原服务恢复 |
| 认证 COM 预检 | 身份、DAP_Info、空 CONFIG、租约申请与释放通过；使用真实 USB Serial/JTAG 和设备 PSA HMAC |
| 连续 DAP_Info | 100/100 正确；本机 RTT 中位数 0.366 ms、P95 0.427 ms、最大 0.506 ms，仅为本轮小样本统计 |
| 返回原程序 | REBOOT 得到确认，自然返回日志出现原服务启动；额外复位采集的分区 `0x200000`、项目名 `tetherbench_probe_c5`、ELF 摘要 `76b5a2405` 均与基线一致 |
| 最终状态 | 全片 SHA256 与启动身份再次通过；热点前后均关闭、客户端和 SSH 均为 0；COM7/COM5 未操作 |

RAM 自测镜像为 114816 字节，SHA256 `1b23a82987704d0e49f6e2b99c74f838ac39360ae880dd294183d9b6a00bb8d4`；COM 镜像为 211312 字节，SHA256 `1bf278b1fd4198fce06e5e5a872695ec72d3394246cc498035276bcfd9405aa4`。实机工具明确从隔离集成树导入。首轮未在复位前打开串口，缺少启动身份字段，保留为失败；第二轮先开串口再显式复位，正常退出 0，结果通过。原始证据分别保存在本机 `build/dap-review-20261229/ram-hil-20261229-033610/` 和 `ram-hil-20261229-033835/`，没有覆盖失败记录。独立审查核对了原始标记、加载身份、启动字段及整片摘要；100 次延迟只有汇总数据，未独立重算。

本机 RAM runner 还修复了 `KeyboardInterrupt` 可令未完成运行误报通过的问题：只有全部阶段完成且没有错误才标记 passed，中断仍执行最终完整性核验并记录异常类型。5 项纯主机编排回归通过，覆盖 30 个主阶段/最终检查故障子例；独立 AST 复验确认原反例已被拒绝。该测试不访问设备，不将正常完成的第二轮实机结果当作中断试验。

本轮仍使用 gstack 清单与独立工作区对话审查。Bun 1.3.14 的自动辅助程序仍崩溃，自动门禁没有通过。真实目标 SWD/Flash 事务与吞吐、USB 期限的物理边界、生产板级配置，以及无线自主避让和长稳验收仍开放；本轮不重新计入未变动的 Node、P4、Rust 历史检查，也没有补做 Go 验证。
