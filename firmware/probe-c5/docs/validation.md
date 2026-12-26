# 验收记录

日期：2026-11-27。只有实际执行结果才能标记通过；源码存在不代表硬件已验证。

| 检查 | 证据 |
|---|---|
| Gateway/控制台/模拟器 | 2026-11-26 复跑 npm run check：严格类型检查、Web 构建通过，37/37 测试通过；包括证书指纹拒绝、临时会话恢复、OTA 未知结果恢复、上传中断保留在线设备、双 C5 协商补偿和 USB/IP 回归 |
| 可移植核心 | 帧、租约、引脚、DAP、五轮扫描聚合与首样本年龄、双频状态机、候选扫描 RTT 哨兵、切换确认门槛、15 秒确认后补偿回滚和幂等取消测试通过 |
| Arm 解析器 | 固定真实源码编译运行通过；Transfer/TransferBlock 最大批量、TransferConfigure 默认重试值、SWD 序列超时检查及 2066 条 fuzz 输入的响应边界检查通过 |
| Python 客户端 | 客户端 3 项通过：帧边界、凭据发送前匹配证书、丢失回复不重放；pyOCD 适配器 4 项通过：TCP 分帧、单并发、错误响应断连、注册和 ID 过滤（pyOCD API 使用替身） |
| OpenOCD 互操作 | ESP-IDF 配套 v0.12.0-esp32-20260831 初始化真实 Arm 解析器，共 18 条命令，退出码 0；Windows 空 socket 轮询仍打印 64 次 WSA 10035。GPIO 为桩，不是 C5 SWD 验证 |
| OTA 状态回归 | 真实 probe_ota.c 加 SDK/密码算法替身测试通过：先持久化再擦写、重启检查点、重复块、存储/写入失败、确认；不代表密码算法和真实掉电验证 |
| IDF 构建 | 本机 ESP-IDF v6.1.1 工作树构建通过；最新镜像 0x11e4b0 字节，1.875 MiB OTA 槽剩余 0xc1b50 字节（约 40%）。COM8 已用此前的 0x11e450 镜像烧录并完成校验 |
| 2026-11-27 main 恢复契约回归 | `main` cherry-pick `fix(firmware): preserve target status and band recovery` 后，`tools/test_core.py` 通过、Python 单测 11/11、根目录 `npm run check` 8/8、C5 自有 35 个 C/C++ 文件 clang-format 检查通过，ESP-IDF v6.1.1 构建通过；镜像 0x120a70 字节，最小 OTA 槽余 0xbf590 字节。IDF 列出 `esp32c5` 构建目标，但当前 PATH 未发现 QEMU 系统模拟器；不能据此声称 C5 仿真已通过。随后已将当前 `main` 镜像写入 COM7 并通过哈希校验；启动日志确认 ESP-IDF 6.1.1、4 MiB Flash、TLS RPC 443 和 UDP 4440。Windows 热点完成关联并分配 IP，但 PHY 为 802.11n/he:0，固件按 Wi-Fi 6 契约断开并退避；这不是无线 RPC 验收。无外接 MCU，目标 OTA/SWD 仍未实测 |
| 2026-11-27 PINS 请求边界复验 | RPC 5 先区分帧格式错误与设备当前状态：长度非 12 或 reserved 非零返回 `INVALID`；合法配置在 OTA/切频期间仍返回 `STATE`。新增 C 核心解码回归覆盖截短、超长、reserved、空指针和字段小端解析。`tools/test_core.py` 通过、Python 单测 11/11、根目录 `npm run check` 8/8、自有 C/C++ 格式检查和 `git diff --check` 通过。ESP-IDF v6.1.1 构建通过，原镜像为 0x120aa0 字节，最小 OTA 槽余 0xbf560 字节 |
| 2026-11-27 INFO HE20 契约与 COM7 复验 | 本机 ESP-IDF v6.1.1 头文件确认 `WIFI_PHY_MODE_HE20=6`、值 5 为 HT40；旧的 `wifi.phy===5` 判断会误拒绝 HE20 STA。C5 INFO 新增稳定的 `wifi.he20`（STA 为实际协商布尔值，AP 为 null），HIL 改查此字段，`wifi.phy` 留作 IDF 诊断。核心与传输回归、Python 11/11、`npm run check` 8/8、自有 C/C++ 格式检查及 ESP-IDF v6.1.1 构建通过；镜像 0x120ae0 字节，最小 OTA 槽余 0xbf520 字节。镜像已写入 COM7（C5HF4 rev1.0、4 MiB），esptool 哈希校验通过；串口确认 ESP-IDF 6.1.1、TLS RPC 443 和 UDP 4440 启动，无新 panic。Windows 热点仍报告 `he:0`，设备按契约断开并退避；未能通过该链路运行 HIL。`wireless-console` 分支现有 `=== 5` 消费者仍待迁移到 `he20 === true` |
| 本轮复核 | ESP-IDF v6.1.1 构建退出码 0，最新镜像 0x11e4b0；`python firmware/probe-c5/tools/test_core.py` 通过，包含核心、OTA SDK/密码算法替身、Arm CMSIS-DAP 与 pyOCD TCP 测试（pyOCD unittest 4 项） |
| 2026-11-27 main OTA journal 修复复验 | `14b9d55` 后 `tools/test_core.py` 通过（核心、OTA SDK/密码替身、Arm CMSIS-DAP 与 pyOCD TCP 的 4 项 unittest）；ESP-IDF v6.1.1 构建通过，镜像 0x11e900，OTA 槽剩余 0xc1700（约 40%）。本次只构建，未烧录；不构成掉电或真机 OTA 证据 |
| 2026-11-27 C5 组件分层和格式规范 | 按 ESP-IDF 组件拆分的源码、公开头文件和依赖通过 ESP-IDF v6.1.1 构建；主机 `tools/test_core.py` 通过，包含核心、OTA SDK/密码替身、Arm DAP 边界与 2066 条 fuzz 检查，以及 4 项 pyOCD 传输单测；Python 工具单测 6/6 通过；clang-format 22.1.7 对 C5 自有 30 个 C/C++ 文件执行格式检查通过。镜像 0x11e910 字节，OTA 槽剩余 0xc16f0 字节（约 40%）。这些检查不代表外设电气或掉电行为 |
| 原 Flash | COM7，C5HF4 rev1.0，4 MiB；完整备份 4194304 字节，留在 .local |
| COM8 烧录前备份 | 2026-11-26 只读识别 COM8 为 ESP32-C5HF4 rev1.2、4 MiB XMC Flash；烧录前将当前 4194304 字节 Flash 单独备份到忽略目录，未复用 COM7 备份 |
| COM8 烧录与启动 | ESP-IDF v6.1.1 将 0x11e450 字节固件写入 COM8；快速差异写入校验未通过后，esptool 自动全量重写且最终哈希校验通过。IDF monitor 确认应用启动、分区加载及 TLS RPC 443 监听，无 panic 或启动回滚 |
| COM8 无线连接 | Windows 热点可关联并取得 192.168.137.20，信道 11、20 MHz、RSSI -28 dBm，但协商为 11bgn/he:0；固件按 Wi-Fi 6 要求以 reason=8 断开并退避。因此发现、TLS 客户端认证、DAP、OTA 和双设备协商仍未完成真机端到端验收 |
| COM7 最新烧录与启动 | 2026-11-26 将最新 0x11e4b0 镜像写入 COM7（ESP32-C5HF4 rev1.0、4 MiB），esptool 哈希校验通过；15 秒串口记录确认 ESP-IDF 6.1.1、分区加载、TLS RPC 443 和 UDP 4440 服务启动，无 panic。目标引脚仍未分配 |
| 2026-11-27 组件版烧录与启动 | ROM 识别 COM7 为 ESP32-C5HF4 rev1.0、4 MiB XMC；对应 4 MiB 原始 Flash 备份在 `.local/original-flash.bin`。组件版 0x11e910 镜像烧录且哈希校验通过；复位日志确认应用、TLS RPC 443 和 UDP 4440 服务启动，15 秒内无新 panic 或重启。Wi-Fi 随后以 reason=201 断开，未完成 HE20 或端到端无线控制验证 |
| 2026-11-27 目标 MCU 查询期限与编程规范复验 | C5 主机回归通过，新增 UART/SPI 全事务 100 ms 截止时间、发送阶段耗尽期限、非成功响应携带负载、分片 UART、SPI BUSY 轮询等检查；ESP-IDF v6.1.1 构建通过，镜像 0x11f8e0 字节、OTA 应用槽余量约 40%；IDF Python 环境单测 6/6、clang-format 检查通过、`npm run check` 8/8。未刷写本次镜像；未连接目标 MCU，因此不构成目标 OTA 或目标总线实机验证 |
| 2026-11-27 动态状态缓存与规范回归 | `TB_TARGET_OTA_STATUS` 从成功响应缓存中排除，新增源码策略回归通过；ESP-IDF v6.1.1 Python 环境 `unittest discover` 11/11、pyOCD 传输 4/4、核心回归和 clang-format 检查通过，`npm run check` 8/8。系统 Python 3.14 未安装 `cryptography`，未将该环境结果作为固件工具验收依据 |
| 2026-11-27 wireless-console 合入复验 | 组件化 C5 工程在 ESP-IDF v6.1.1 下重新构建通过，镜像 0x120950 字节，最小 OTA 槽剩余 0xbf6b0 字节（40%）；`tools/test_core.py`、Python 单测 11/11、clang-format 检查和根目录 `npm run check`（40/40）通过。本次未烧录，未连接目标 MCU，不构成无线、目标 OTA、掉电或 SWD 电气验收 |
| 2026-11-27 COM8 组件版烧录与启动 | ESP32-C5HF4 rev1.2、4 MiB XMC；0x120950 镜像写入 COM8，快速差异校验失败后自动全量重写，最终哈希校验通过。20 秒串口记录确认 ESP-IDF 6.1.1、分区加载、TLS RPC 443 和 UDP 4440 服务启动，无 panic 或重启；Wi-Fi 仍因接入点不满足 HE20 以 reason=201 退避，目标引脚未分配。此记录不构成无线、目标 MCU OTA、掉电或 SWD 电气验收 |
| 2026-11-27 目标状态/租约契约固件 | `tools/test_core.py`、Python 单测 11/11、`npm run check` 48/48 和 ESP-IDF v6.1.1 构建通过；0x120a70 镜像烧录 COM8 并通过哈希校验。IDF monitor 确认 TLS RPC 443 和 UDP 4440 启动；Windows 2.4 GHz 热点协商为 11bgn、`he:0`，C5 按 Wi-Fi 6 要求以 reason=8 断开，发现为空，HIL TLS 连接超时。目标引脚未分配，未连接目标 MCU；无线端到端及目标 OTA 仍未验收 |
| 2026-11-27 Gateway target OTA 路由回归 | TypeScript C5 client 增加 39..45 编解码；Gateway 完成 target info/upload/status/activate/abort 路由，模拟 UART 分片上传、能力拒绝、状态检查和协议选择测试通过；目标 MCU bootloader、签名验签、回滚和 UART/SPI 真机仍未验证 |
| 2026-11-27 无线总线与 Gateway 复验 | 根目录 `npm run check`：严格 TypeScript 检查、Web 构建、48/48 测试通过；Gateway 验证 UART/SPI 原始字节事务映射及协议参数拒绝；`tools/test_core.py` 通过核心/目标链路/OTA/DAP 主机检查。持续 UART/SPI 串流与目标 MCU 真机未实现或验收，不作为本次通过范围 |
| COM7 已存 core dump | 组件版启动时发现 Flash 中有 5376 字节旧 core dump；读取到 `.local/com7-coredump-20261127.bin`。其记录的应用 SHA-256 前缀为 `50f8ff3e0`，与当前 ELF 的 `dbb060624` 不同，不能用当前符号文件可靠解析；当前启动日志没有新 panic。原始转储保留在忽略目录，未擦除 |
| 热点和 HE20 | 未通过：2026-11-26 Windows 热点 2.4 GHz 测试为 phymode=3、he:0、ht:1；临时切换 5 GHz 后为 phymode=3、he:0、vht:1，信道 40、20 MHz、RSSI -50 dBm。两种配置均被固件按 Wi-Fi 6 要求拒绝并退避；热点频段已恢复 2.4 GHz 且保持开启。已确认本机 RZ608 支持 5/6 GHz 11ax，仍需能提供 HE20 的独立接入点 |
| AP 端 RSSI | IDF 编译通过，核心聚合规则测试通过；AP 关联真机读数尚未验证 |
| AP 带宽初始化回归 | 2026-11-27 使用 ESP-IDF 6.1.1 将 AUTO 双频下不支持的单频带宽 API 改为双频 `esp_wifi_set_bandwidths()`；COM7 AP 镜像写入哈希校验通过，串口确认 softAP、DHCP `192.168.4.1`、TLS RPC 443 和 UDP 4440 正常启动，15 秒内无 abort、重启或带宽错误。后续 COM8 的 C5 STA 在 COM7 SoftAP 上以 WPA3/11ax、HE20 关联并取得 `192.168.4.2`；这证明 AP/STA 无线链路，不证明 Gateway RPC、发现或双端切频通过。STA 镜像已恢复并在 COM7 启动 |
| 发现/TLS/租约/DAP Info | 因热点不满足 HE20，发现返回空，无线真机验证尚未通过 |
| OTA 故障 | 签名、摘要、断电、确认和回滚仍待真机检查 |
| SWD/总线 | 无目标接线与测量，实际速度和电气行为未验证 |
| 双 C5 切频 | COM7 SoftAP 与 COM8 STA 的 HE20 关联已通过；`main` 的 C5 端无线链路具备真机证据。Gateway 双 STA 协调仍只存在 `wireless-console` 分支；当前分支的 AP/STA 双设备事务、发现及协商回滚尚未执行，且 Windows 热点 STA 路径因无 HE20 被拒绝 |
| pyOCD | pyOCD 0.46.1 安装在忽略的 `.local/debug-venv`。真实 `DAPAccessCMSISDAP` 经本机 TCP 有界 responder 完成 open、SWD connect 与 DP_IDCODE 读取，得到 `0x2BA01477`，并断言使用了 `DAP_TransferBlock` 请求；测试 1/1、TCP 传输测试 4/4。ESP-IDF Python 环境不含 pyOCD；这不代表完整 Cortex-M attach、GDB server、USB、C5 探针或目标 MCU 已验证 |
| IDF 模拟器 | 本机 SDK QEMU 目标没有 C5，没有替代硬件结果 |
| 虚拟 USB | USB/IP 描述符、导入和传输模型有主机测试；Windows VHCI 驱动安装和实际枚举未验证 |
| 2026-11-27 协议边界与目标 OTA 断点语义 | 通用帧解码器/编码器新增空指针与非法状态码拒绝回归；目标 OTA 测试覆盖 `received` 超过持久化 `checkpoint` 后按 checkpoint 重传。主机 C/C++ 回归、Python 11/11、`npm run check` 8/8、clang-format 和 IDF v6.1.1 构建通过；镜像 0x120b00 字节，最小 OTA 槽余 0xbf500 字节。镜像已烧录 COM7，esptool 哈希校验通过；复位后 20 秒日志确认 IDF 6.1.1、TLS RPC 443、UDP 4440 启动且无 panic，STA 因网络协商 `reason=201` 退避。无目标 MCU，断点语义仅由 C5 主机替身测试覆盖。 |
| 2026-11-27 目标 OTA 完成态与回滚计数器不变式 | C5 拒绝非完整 `VERIFIED/TRIAL/CONFIRMED/ROLLED_BACK` 状态，并要求 `CONFIRMED` 的回滚计数器等于签名 manifest、其他阶段严格小于该值；异常状态查询保持持久更新锁。核心/目标链路回归、Python 11/11、`npm run check` 8/8、格式与差异检查通过；ESP-IDF v6.1.1 构建镜像 0x120b40 字节，OTA 槽余 0xbf4c0 字节。已烧录 COM7 且哈希校验通过；15 秒串口捕获确认应用、TLS RPC 443 与 UDP 4440 启动，无 panic。热点广播探测为空，STA 报 `reason=201`；没有目标 MCU，不能据此验收目标 bootloader。 |
| 2026-11-27 OTA phase/result 契约与 Gateway 会话撤销竞态 | C5 解码器拒绝全部不匹配的状态阶段/启动结果组合，核心回归穷举 8×4 组合；状态矩阵已同步到跨项目契约和 C5 协议文档。Gateway 在接收交换请求体期间若会话被撤销，返回 404；分块请求竞态回归通过。`tools/test_core.py` 通过、IDF Python 单测 11/11、`npm run check` 9/9、clang-format 与 `git diff --check` 通过。ESP-IDF v6.1.1 构建通过，镜像 0x120b70 字节，最小 OTA 槽剩余 0xbf490 字节。本次只构建，未烧录；无目标 MCU，未验证目标 bootloader。Gateway 仍是本机模拟 API。 |
| 2026-11-27 SWD 目标模型与安全 I/O 重配 | Host CMSIS-DAP 回归新增有界 SWD 目标模型，覆盖 DP IDCODE、AP 内存单次/块读写、WAIT 重试/耗尽、FAULT、奇偶校验和期限取消；`tools/test_core.py`、IDF Python 单测 12/12、`npm run check` 9/9、相关 clang-format 与 `git diff --check` 通过。设备端在目标 OTA 锁（包括状态存储故障）下拒绝全部 PINS，主机策略回归通过；协议规定先读 INFO/CONFIG 预览冲突，等待在途有界 DAP/BUS RPC 完成后再二次确认，分步配置后逐步读回。ESP-IDF v6.1.1 构建镜像 0x120b20 字节，OTA 槽余 0xbf4e0 字节。COM7 确认为 ESP32-C5HF4 revision 1.0、4 MiB；烧录镜像 SHA 校验通过，串口日志确认 IDF v6.1.1、TLS RPC 443、UDP 4440 服务启动且未映射目标 GPIO。SWD 模型不代表目标芯片或 GPIO 电气验收；未配置 SWD 引脚、未运行实体 SWD，总线自动错线试探未启用。 |

| 2026-11-27 IO 组件边界与 HIL 安全前置 | `probe_io.h` 不再导出可变引脚表或 GPIO 寄存器操作；跨组件读取经校验后复制配置，SWD 快速内联接口仅供 IO/DAP 内部使用。HIL 在获取租约前验证 INFO、48 字节 CONFIG 和 28 字节 C5 OTA 状态，活动租约、已映射引脚、未完成事务或异常状态都会中止。主机核心测试通过、Python 17/17、`npm run check` 9/9、clang-format 与 `git diff --check` 通过。ESP-IDF 6.1.1 镜像 0x120cd0 字节，最小 OTA 槽余 0xbf330 字节（40%）。COM7 烧录哈希校验通过；20 秒串口确认 IDF 6.1.1、4 MiB Flash、应用、TLS RPC 443 与 UDP 4440 启动，无新 panic。STA 报 `reason=201` 且发现为空，本次未运行 HIL；真实 SWD、GPIO 电气与目标总线仍未验收。 |
| 2026-11-27 Wi-Fi 扫描资源回收 | 扫描失败事件与 `esp_wifi_scan_get_ap_records()` 失败后显式清除驱动 AP 列表；超时只在 `esp_wifi_scan_stop()` 成功后清理，停止失败则保留扫描状态等待完成事件。新增主机 API 替身回归，覆盖读取失败、失败事件、超时停止成功/失败、启动失败和五轮正常扫描。`python firmware/probe-c5/tools/test_core.py` 通过（核心、目标链路、OTA 替身、DAP 边界及 pyOCD 传输测试）；`cmake --build build` 用现有 ESP-IDF v6.1.1 配置构建通过，镜像 0x120f80 字节，OTA 槽余 0xbf080 字节（40%）。PowerShell 的 IDF export 因工具注册数据未识别已安装工具而失败，因此本次复用既有 IDF CMake/Ninja 配置直接构建；未烧录或运行无线 HIL。 |

| 2026-11-28 双 C5 只读 HIL 复核 | `tools/hil_two_c5.py --ap-port COM7 --sta-port COM8 --seconds 60` 在不复位、不烧录条件下同时打开两路串口并保留日志；两份新日志均为 0 字节，严格校验失败：缺少新的 AP 侧 802.11ax/20 MHz 关联事件。端口失败、截止时间和空采集回归已接入 `tools/test_core.py`，6 项 Python 测试通过。该结果只说明当前运行态没有可用的新链路证据，不能替代纯 C5 应用层 RPC/DAP/OTA HIL。 |

## 2026-12-01 本地整合与 UART 栈占用

状态：主机回归已验证，ESP32-C5 实机栈占用与目标 OTA 尚未复测。保留较新的 P4/TBLK、peer TLS、OTA journal 恢复和完整测试发现入口；旧分支中重复的 SWD 模型与编译步骤不再叠加。协议文档统一为有效 journal 只允许恢复同一 UART/SPI 协议的引脚，存储故障仍拒绝所有 PINS。

目标 OTA 的 UART 请求先同步发送，再接收响应，因此两个阶段复用一个有界缓冲区。MinGW GCC 使用 `-O2 -fno-inline -fstack-usage` 编译同一源文件，`uart_exchange` 静态栈帧从 2192 降为 1168 字节，SPI 为 2224 字节未变；这是主机编译器测量，不是 ESP32-C5 运行时测量。回归用非均匀字节上传 983 字节最大块并逐段核对目标替身内存，保留分片接收、100 ms 期限和失败恢复检查。

使用已安装且包含 `cryptography 48.0.1` 的 IDF Python 运行 `firmware/probe-c5/tools/test_core.py` 通过：可移植 C 检查、生产 DAP 包装层的引脚门控/期限清理回归、7 项 pyOCD 传输测试及 49 项 Python 测试均成功；修改的 C 文件通过 `clang-format --dry-run --Werror`。本节没有新增烧录、目标接线或硬件验收结果。

## 合并保留的历史验收

以下两条来自本地 `main` 的既有记录，保留原执行日期和当时的能力边界，不代表本轮重新运行。

| 检查 | 证据 |
|---|---|
| 2026-11-27 标准 IDF 构建与 COM7 验证 | `tools/build.ps1` 激活本机 ESP-IDF 6.1.1 并完成全量构建；`python tools/test_core.py` 通过。镜像 0x120f80 字节，OTA 槽余 0xbf080 字节（40%）。esptool 识别 COM7 为 ESP32-C5HF4 rev1.0、4 MiB，写入 `ota_0` 应用后哈希校验通过；20 秒串口日志确认运行 ELF SHA 前缀 `560a39202`、IDF 6.1.1、TLS RPC 443 和 UDP 4440 已启动，未观察到新 panic。STA 曾关联 Windows 移动热点，但实际协商为 2.4 GHz `11bgn/he:0`；热点广播/单播发现均为空，直连 TLS `INFO` 超时，因此无线控制未验收，HIL 未执行。启动仍发现 5376 字节旧 coredump，其应用 SHA `50f8ff3e0` 与当前 ELF 不符，未解码或擦除。未映射 GPIO、未运行 SWD 或目标 MCU OTA。 |
| 2026-11-28 双 C5 AP/STA 真机无线链路 | ESP-IDF 6.1.1 STA 镜像（0x1214f0，OTA 槽余 40%）构建并烧录 COM7，写入哈希校验通过；COM8 AP 串口记录到 COM7 MAC、802.11ax/20 MHz 与 DHCP 分配 192.168.4.3；COM7 记录信道 6、HE20 和同一地址。随后连续 60 秒双串口无断连事件；电脑未连接 C5 AP。`tools/verify_two_c5_link.py` 从两份串口日志核对 MAC、IP、信道、HE20 与断连，并已并入 `tools/test_core.py`。验证范围为两台 C5 的 Wi-Fi 关联与 DHCP。固件当前没有 C5→C5 的发现/RPC 发起端，`tools/hil.py` 仍是主机连接单台设备的测试，因此应用层双机 HIL 未通过；不能把本项记作完整 HIL。串口日志保存在忽略目录 `.local/`。 |

构建日志、串口原始日志、本机凭据在忽略提交的 `.local/`。协议与可复现工具留在源码目录。不得提交私钥、密码或原始 Flash。

本机无线适配器为 RZ608 Wi-Fi 6E 80MHz，但客户端支持 11ax 不代表 Windows 热点以 11ax 提供服务。没有静默降级到 11n，也没有把 TLS 服务启动日志当作无线端到端通过。当前仅保留本地 main 基线，完整验收前不推送远端。

## 2026-11-29 P4 中转路线与 SPI 恢复基线

本节是当前实测，前面的历史 `OFFLINE`、空发现和热点 HE20 失败记录保留。电脑网络保持原连接，未加入 C5 AP，也未切换或配置 Windows 热点。COM7 是 AP `c5-d0cf13e78a98`（C5 N4 revision 1.0），COM8 是 STA `c5-cc68c72daab4`（C5 N4 revision 1.2）；角色以实际 INFO 校验，不按串口号猜测。

SPI 恢复版经本机 ESP-IDF 6.1.1 分别构建：AP 1218576 字节（`0x129810`），STA 1198064 字节（`0x1247f0`）。COM7 烧录各段哈希校验通过并正常复位。COM8 各段写入与哈希校验均完成，但 watchdog-reset 后 USB 消失，esptool 报串口配置错误并以 1 退出；不能将整个烧录命令记为成功，也未盲目重刷。随后完整 1000 轮链路检查确认该 STA 应用正常在线。

SPI 短事务、连续坏 CRC、driver 未归还 descriptor、pending-stop 与 free 失败的回归通过；其中六个新增场景在旧实现中先确认失败。服务保留 DMA、GPIO 和组包/结果/序号状态，运输错误不会删除 link task 或重放硬件操作。`tools/test_core.py` 通过，包含 Arm DAP 的 2066 条 fuzz 边界检查；不能据此推断最初物理故障的原因。

电脑实际经过 P4 HS USB、AP SPI、AP 到 STA TLS 完成 1000 次 PING 及 22 次无线 DAP INFO。租约、TCP DAP、pyOCD 0.46.1 INFO、保留引脚拒绝和串口重连通过。STA 报告 HE20=true、PHY=6、信道 6、RSSI -47 dBm。初始 AP 空闲/最低堆为 112724/108252 字节，STA 为 122160/115524 字节。重启 P4 后，无需复位 AP 即可恢复 PING/INFO。

复用 TLS 之前的无线 DAP INFO 中位时延为 1261.341 ms，PING 中位时延为 4.687 ms；完整分位数与原始日志入口见 [P4 验证记录](../../bridge-p4/docs/validation.md)。这不是目标 SWD、电气速度、有效带宽、OTA 安装或掉电恢复的验收。纯 C5 电脑直连路线也仍须独立验证。

## 2026-11-29 TLS 复用与非活动槽 OTA

最终源码在 ESP-IDF 6.1.1 下分别构建 AP `0x129e60`（1220192 字节）和 STA `0x1247f0`（1198064 字节）成功；AP OTA 槽仍剩 38%。仅 AP 需要更新 TLS peer 功能，COM7 的身份已核对，最终应用写入哈希校验及复位通过。STA 保持已验证的恢复版运行镜像，本次没有激活 OTA 候选。

单条认证 TLS 连接由 link task 独占。原样抽取固件 C 区域运行的 31 个默认场景及 1 个 trace 场景通过，覆盖身份校验前不发送令牌、冷热复用、部分收发、失败不重放、5000 ms 总期限、HTTP/TBC5 边界与连接回收。完整 `tools/test_core.py` 通过，修改涉及的自有 C/C++ 文件符合项目 clang-format；默认镜像未启用逐请求 trace。

真实 Gateway/P4/AP/STA 最终 HIL 通过 1000 次 PING、22 次无线 DAP INFO、pyOCD 0.46.1 INFO、租约独占/续租/释放、保留引脚拒绝及串口重连。无线 DAP INFO 中位时延 491.889 ms，p95 519.372 ms；PING 中位时延 4.704 ms，p95 5.120 ms。最终 AP 空闲/最低堆 86288/70716 字节，STA 121928/114592 字节。电脑未加入 C5 网络，前后 WLAN 配置一致。

STA 非活动槽实际接收 1198064 字节镜像，上传耗时 74.984 秒，包含协议和 Flash 开销的有效镜像速率为 15977.7 字节/秒。P-256 manifest、Flash 全镜像摘要、项目和版本检查通过，状态达到完整 `VERIFIED`；随后取消并读回空 journal、无 pending boot、运行身份和版本不变。未发送激活或复位命令，因此不代表启动确认、掉电或回滚已通过。HIL 先释放 OTA 期间不用的 AP 会话，完成后重新获取，避免把正确的租约到期误判为设备故障。

根目录 `npm run check` 最终 83/83 通过。Gateway acquire/显式续租/后台续租统一为 60000 ms，后台维护不延长本地截止时间；四处 HE20 消费者均使用稳定 `wifi.he20` 字段。AP/STA 双频实机切换、纯 C5 电脑直连路线、目标 MCU 和原生 USB DAP 仍待各自验收。完整命令、失败保留记录和原始日志入口见 [P4 验证记录](../../bridge-p4/docs/validation.md)。

## 2026-12-01 STM32F405 只读 SWD 验收

在获准恢复 P4、COM7/AP 和 COM8/STA 后，电脑经 COM10 P4 CDC、AP SPI、无线 peer 和 STA 完成真实 SWD。两端身份与角色正确，STA `he20=true`。现场 GPIO8 接 F405 PA13/SWDIO，GPIO9 接 PA14/SWCLK，软件按 `[SWCLK,SWDIO]=[9,8]`、1 MHz 配置并读回；AP 的 SPI 引脚保持不变。

DP IDCODE 为 `0x2BA01477`，AP IDR 为 `0x24770011`，CPUID 为 `0x410FC241`，DBGMCU 为 `0x10076413`，Flash 容量为 1024 KiB；读到有效 UID 和向量表。现有 `D:\Destop\f405_motor\MDK-ARM\f405_test\f405_test.hex` 的 `0x08000000..0x08005CCF` 共 23760 B 与目标逐字节一致。共完成 120 条 DAP 命令及两次顺序会话续期；独立审查从原始响应重建 Flash 再次确认一致。没有 halt/reset、目标 RAM/Flash 写入或电机工程修改。

DAP Disconnect 已确认，停止适配器、清空 SWD 并读回四组空 CONFIG、释放 lease 后，STA 空闲状态通过复核。现有链路验收追加 20 轮 PING、顺序/分片 DAP TCP、会话互斥、AP 保留引脚拒绝与串口重连，全部通过；`npm run check` 451/451 和 SWD 工具离线回归 6/6 通过。完整范围、摘要和忽略目录中的日志入口见[整合记录](../../../docs/development/integration-2026-12-01.md#stm32f405-只读-swd-与-hex-实测)。

本次仅验证已有 HEX 对应范围的读取，不代表当前源码重建、运行控制、目标写入、其他总线、USB 协商速度、波形或长时稳定性已通过。

## 2026-12-12 COM8 从机刷写与热点实测

通过 USB-Serial/JTAG 确认 COM8 为 ESP32-C5HF4 rev 1.2、4 MiB XMC Flash，基准 MAC 为 `cc:68:c7:2d:aa:b4`。完整读取 4194304 字节 Flash 后核对分区表及 `ota_0` 启动记录。第一次写入的应用使用另一套 STA 配网。比对原镜像后，在隔离目录用原配网、RPC 身份及更新公钥重新构建。最终用 ESP-IDF 6.1.1 生成 1197904 字节应用，SHA-256 为 `7a63adf7a5948eee21b12b506d3e603bc98079cc7b638bb42166c8808ff62818`。esptool 写入 `ota_0`（`0x20000`）并完成哈希校验，写入范围仅为该应用槽。

打开原先关闭的本机热点 `GONGKE-C5-LAB` 后，串口记录到从机自动重试，在 5 GHz 信道关联时报告 `11an`、`he:0` 和 RSSI −42 dBm。固件拒绝连接并按 30 秒退避。未取得 HE20 IPv4 地址，UDP 发现为空，TLS RPC、租约、DAP INFO、切频回退及 AP 到 STA 的吞吐均未验收。热点已恢复为关闭。原始串口、刷写日志和整片备份保存在忽略目录 `.local/hil-sta-20261212/`。

## 2026-12-12 双 C5 RPC 与 CSA 回退实测

本节更新同日仅有 COM8 的验收状态。刷新串口后确认 COM7 为 AP `c5-d0cf13e78a98`（ESP32-C5HF4 rev1.0），COM8 为 STA `c5-cc68c72daab4`（rev1.2），两台均为 4 MiB Flash。刷写前各自保存完整 4194304 字节备份，后续只写 `ota_0`（`0x20000`）。使用已配对的本地配置、设备身份和证书；密码、私钥、Flash 备份及原始日志保留在忽略目录 `.local/hil-two-c5-20261212/`。电脑保持原 WLAN 连接，没有接入 C5 AP，没有 P4，也没有配置目标 MCU 引脚。

AP 的临时测试入口位于隔离构建目录，在原有 link task 中调用生产 `peer_rpc()`。它通过证书固定校验和实际 TLS/HTTP/TBC5 链路访问 STA，并通过本机 `link_rpc()` 操作 AP。串口只用于刷写和采集日志，不是正式 RPC 入口。测试未覆盖 Gateway/P4/USB 的完整路径。切频评分采用注入样本，实际执行两端 PREPARE/COMMIT、信道 6 与 11 的切换及 INFO 核验；这不构成自动选频评分准确性的验收。

本轮按证据完成以下固件修改：

- 认证后的 HTTP RPC 设置 `TCP_NODELAY`，在读取正文和执行操作前确认设置成功。SDK 继续负责 TLS 和 HTTP 响应，保留证书、令牌、正文长度、部分读写、总期限和失败不重放检查。
- 查询 STA 是否已就绪时，先检查事件维护的 IPv4 状态，再查询关联 AP 的实际信道，避免离线时反复调用驱动。恢复全信道扫描配置遇到 `ESP_ERR_WIFI_STATE` 时等待当前连接事件，其他连接失败仍进入退避。
- STA 已随信道切换公告（CSA）到达目标且关联、HE20、IPv4 持续有效时保留连接；尚未到达时由控制任务最多等待 1000 ms，不增加阻塞延时。到期、断线、丢失 IP 或 HE20 失效后执行原有重连路径。取消和租约结束会覆盖待执行切频，回退完成仍由 INFO 的旧信道、IDLE、HE20 和有效 IPv4 确认。

同一对设备、同一 100 次 DAP INFO 测试入口在启用 `TCP_NODELAY` 前后分别得到以下 RTT。它包含 RPC 开销，没有目标 SWD 事务，也不是有效吞吐率：

| 指标 | 设置前 | 设置后 |
|---|---:|---:|
| 中位数 | 245.026 ms | 20.752 ms |
| p95 | 276.786 ms | 232.090 ms |
| 最大值 | 299.243 ms | 247.608 ms |

随后 `csa` 记录完成 1000 次 DAP INFO，全部成功，中位数 18.714 ms、p95 245.990 ms、最大值 255.855 ms。该阶段显式取消虽最终恢复，但 STA 在 AP 完成 CSA 前主动断开，取消后仍等待约 27.8 秒。最终 1000 ms 非阻塞等待版本使用关闭 UDP 诊断、TCP/ARP 快照和逐请求 peer trace 的 AP 测试镜像，STA 使用正式镜像。两次独立运行结果如下：

| 检查 | `csa-wait` | `csa-wait-repeat` |
|---|---:|---:|
| 连续 DAP INFO | 100/100 成功 | 100/100 成功 |
| DAP INFO RTT 中位数 / p95 | 17.401 / 147.922 ms | 15.626 / 219.821 ms |
| 未确认时自动回退，从 peer COMMIT 到双方 INFO 确认 | 18.414 s | 18.486 s |
| 显式取消，从双方取消应答记录到双方 INFO 确认恢复 | 0.860 s | 0.570 s |
| 切频期间关联和 IPv4 | 保持，无断连 | 保持，无断连 |
| 收尾状态 | 双方信道 6、IDLE、无租约、四组空 CONFIG | 双方信道 6、IDLE、无租约、四组空 CONFIG |

两轮均无 panic。`TB_BAND_CANCEL` 的 BUSY 应答只表示已开始回退，表中恢复时间包含后续真实 INFO 核验。上述取消前后对照是本地测试观察，不是恢复时限保证。第二轮 AP 复位后的初始重新认证曾出现原因 202 并经历重试；获得 HE20/IPv4 后，所有测试及四次 CSA 信道变更均通过。

历史失败未被删除：`final-hil` 曾在 STA 已恢复 HE20/IPv4 后出现超过 80 秒的 TCP 建连超时；`tcp-diag` 遇到扫描失败，`no-udp` 曾遇到 `INVALID_PMKID` 认证拒绝并错过候选信道窗口。带 UDP 诊断流量的部分测试虽通过，但流量和时序不同，未将其作为生产行为已修复的证明。最新两轮没有复现长时间 TCP 超时，其根因仍未确定，不能据此声称所有断连恢复问题均已解决。

最终源码通过 ESP-IDF `v6.1.1`（提交 `051e4c4eb20346e043cdd47bc388fde75ff8af63`）分别构建。两份正式镜像均核对生产源文件一致、镜像与 ELF 摘要一致，且不含临时 HIL、TCP 诊断或 peer trace 标记：

| 正式应用 | 大小 | 最小 OTA 槽剩余 | 镜像 SHA-256 |
|---|---:|---:|---|
| COM7 AP，`ap-production-v4.bin` | 1222176 B | 743904 B，约 38% | `748051899068cb1668d5caca091ab2a1c3b93f3aeed1562fec272f1b284a7123` |
| COM8 STA，`sta-production-v4.bin` | 1198576 B | 767504 B，约 39% | `88b009591d23f62aa676a7aaee5b41bcac6c36de6db8a551b660ab3a1e9a2817` |

两台均已写入上述正式应用，esptool 写入哈希校验通过；COM7 的临时测试应用已经替换。随后采集 60 秒双串口，只复位 AP；启动 ELF SHA 前缀与正式 AP 镜像一致，TLS RPC 正常启动，没有自动执行 HIL 或 peer trace。双端新日志核对 MAC、信道 6、20 MHz、HE20 和 `192.168.4.2`，取址后未观察到断连。该收尾检查确认正式镜像启动和无线链路，未在正式 AP 上重新运行 RPC 性能测试。构建及源码摘要见本地 `final-build-manifest-v4.json`，收尾结果见 `production-v4-result.json`。

最终 C5 宿主回归通过，包括 Wi-Fi、HTTP TCP_NODELAY、租约、DAP、OTA 替身和 51 项 Python 测试；新增延迟 CSA 用例在旧实现上先确认失败。改动 C 文件的 clang-format 检查通过。本轮较早的 `npm run check` 为 544 项通过，此后没有新增 Gateway 行为改动。

仍未实测有效持续吞吐、最大 DAP 响应、引脚释放电平和时序、目标 SWD/总线、OTA 激活/掉电和长时间可靠性。最大 DAP 响应需要映射 SWD，本轮保持空引脚配置，未执行。正式 AP 依赖原有 P4/link 入口发起业务；本轮没有将串口测试入口加入生产固件。

## 2026-12-12 冷连接与实际断线补测

继续使用上述 COM7 AP、COM8 STA、配对身份和证书。逐项核对 `final-build-manifest-v4.json` 的 49 个生产源文件摘要，均与当前源码一致。本次没有新增生产逻辑改动；两份 AP 临时测试镜像分别在隔离目录用 ESP-IDF v6.1.1 构建成功，只写 COM7 的 `ota_0`。COM8 全程运行上述生产 v4 镜像，电脑保持原 WLAN 连接。测试关闭 UDP 诊断、TCP/ARP 快照及逐请求 peer trace，没有配置目标引脚。

`recovery-iteration` 在 94.460 秒内完成以下检查。每次主动关闭 TLS 后仅发送一条具有新请求 ID 的 INFO，并校验原 STA 身份、信道 6、IDLE、HE20、有效 IPv4 和无租约：

| 检查 | 实测结果 |
|---|---|
| 基线冷 TCP/TLS INFO | 10/10 成功，0.906093–1.184313 s |
| 切频回退后关闭旧连接，再建立 TCP/TLS 并查询 INFO | 4/4 成功，1.040922–1.266030 s |
| 连续 INFO 有效响应 | 100/100 成功，正文总计 42000 B，循环墙钟时间 4.655961 s，约 9020 B/s |
| INFO RTT 中位数 / p95 / 最大值 | 19.138 / 242.050 / 250.202 ms |
| 两次未确认自动回退，从 peer COMMIT 到双方 INFO 确认 | 18.549 / 18.476 s |
| 两次显式取消，从双方取消应答记录到双方 INFO 确认 | 0.930 / 1.320 s |
| 最终状态 | 双方信道 6、IDLE、无租约、四组空 CONFIG；无 panic |

上述速率仅计算 INFO JSON 正文字节，包含 RPC 和串口日志开销，既不是目标数据吞吐，也不是最大响应能力的测量。四个切频场景均保持关联及 IPv4。相比此前只验证缓存 TLS 的 CSA 测试，本次补上了回退后新建连接的证据，但仍没有经过实际断线。

随后 `disconnect-iteration` 由 AP 对已核对 MAC 的唯一 STA 主动解除关联，分别测试断线前已关闭 TLS、断线前保留缓存 TLS 两种状态。STA 串口观察到两次原因 2 的断线，且每次随后重新报告 HE20 和 `192.168.4.2`。每轮以实际 INFO 确认恢复，再主动关闭连接并进行一次额外冷连接核验：

| 断线前 TLS 状态 | AP 解除关联到 INFO 确认恢复 | 恢复后的额外冷 TCP/TLS INFO |
|---|---:|---:|
| 已关闭 | 14.541 s | 0.958834 s |
| 保留缓存连接 | 15.490 s | 0.961115 s |

缓存连接一轮先在旧连接上返回 I/O 错误；下一条 INFO 使用新的请求 ID 建立新连接成功。测试没有重放失败请求，也没有将第一次失败解释为成功。整个测试用时 63.071 秒，最终双方仍为信道 6、IDLE、无租约和四组空 CONFIG，无 panic。通用日志解析器的连续连接检查报告了预期的主动断线；本场景另行核对两次断线、两次新的 GOT_IP/HE20、RPC 恢复和最终状态，没有将该通用检查记为通过。初始发现阶段另有一次原因 202 的认证失败，随后按现有策略恢复，未据此认定复位后的认证时延已解决。

两组测试未复现历史长时间 TCP 超时，也未确定其根因。本次只增加可复现的实测记录，没有据此增加重试、重启服务或调整安全配置。原始日志和带断言的解析工具保留在忽略目录 `.local/hil-two-c5-20261212/`，结果为 `recovery-iteration-measurements.json` 和 `disconnect-iteration-measurements.json`；保留此前失败日志。

测试后 COM7 已重新刷入上述 `ap-production-v4.bin`，写入哈希校验通过；COM8 生产镜像未改动。恢复隔离目录的生产源码并更新时间戳，避免后续构建误用测试源文件。最终 `production-recovery-result.json` 的 60 秒双串口采集通过：AP 启动 ELF SHA 与生产清单一致，TLS RPC 正常启动，无 HIL 或 peer trace；双端核对信道 6、20 MHz、HE20、`192.168.4.2`，取得地址后未观察到断线。正式镜像摘要仍为上表 v4 值。本次未修改 Gateway，也未将较早的 544 项检查描述为重新执行。

## 2026-12-12 RPC 响应合并与在途断线迭代

本节在同一对 COM7 AP、COM8 STA 上继续定位尾延迟。电脑保持原 WLAN，测试未配置目标引脚，也未操作目标 MCU。先交替关闭、开启 AP 客户端 `TCP_NODELAY`，四组各 300 次 INFO 全部成功，p95 依次为 177.535、208.906、185.593、202.246 ms；没有观察到收益，因此未加入该客户端选项。

STA 分段计时显示，旧实现的慢请求虽然在约 0.9–1.1 ms 内执行、约 4–7 ms 内完成发送 API 调用，AP 仍可能在 150–250 ms 后才收到完整响应。核对 ESP-IDF 6.1.1 后确认 `httpd_resp_send()` 分别发送多段 HTTP 头和正文。生产处理器现在复用执行结束后的请求缓冲区，把固定头和响应合并，经公开 `httpd_send()` 发送；满帧余量从原响应缓冲区继续发送。发送仍经过 TLS override，所有段均处理部分发送和失败，不新增静态缓冲或堆分配。`rpc_mutex` 覆盖完整收发过程，执行阶段已复制重放缓存；认证、TCP_NODELAY 和失败不重放机制保留。SDK 依据 4096 字节 TLS 记录上限自行分段，HTTP 调用次数不等于实际 TLS 记录数。

以下按旧实现、合并响应、切回旧实现顺序测试，每组 200 次 INFO 均成功。分位数取排序后第 190 个样本：

| 实现 | 中位数 | p95 | 最大值 | 至少 150 ms |
|---|---:|---:|---:|---:|
| 旧分段响应，`latency-stages` | 17.5755 ms | 150.289 ms | 249.826 ms | 11/200 |
| 合并响应，`compact-response-retry` | 11.759 ms | 21.900 ms | 44.012 ms | 0/200 |
| 恢复旧响应，`latency-reverse` | 18.0785 ms | 231.382 ms | 250.301 ms | 22/200 |

首次 `compact-response` 在 RPC 前因 STA 原因 201、未发现 AP 而失败，日志保留；复位 STA 后同一镜像的独立重试通过。反向对照的 STA 分段计时任务已结束，没有服务端计时，表中该行仅使用完整的 AP 侧请求样本。该对照支持本轮响应合并有效，不能推导长期最大时延或全部低层网络故障的根因。SDK 位置和接口语义见 [上游记录](../../../docs/upstream/2026-12-12-c5-rpc-tcp-nodelay.md)。

`inflight` 在 82.002 秒内进行了四次真实解除关联，分别在请求写完后立即或延迟 10 ms 触发；后两轮同时处于候选信道 11 和未确认回退流程。三条 INFO 在约 5 秒后失败，一条已在 9.775 ms 内完成，随后旧连接访问失败。四轮均用新的请求 ID 恢复，解除关联到 INFO 确认分别为 14.447、14.698、14.512、14.233 秒；各轮重新关联后未出现新连接失败，额外冷 TLS INFO 为 0.966–1.021 秒。STA 日志核对四次原因 2 断线及其后的 HE20/GOT_IP，最终双方为信道 6、IDLE、无租约和四组空 CONFIG，无 panic。通用连续连接检查会拒绝这些预期断线，本场景由专用断言校验，没有把通用检查记为通过。原生产调用没有增加失败请求的重放路径。

最终 `v5-acceptance` 使用正式 STA v5 源码和 AP 隔离测试入口，在 73.973 秒内完成以下验收。定时循环先将结果保存在 RAM，循环结束后再输出统计，逐请求日志不计入循环时间：

| RPC | 次数 | 中位数 | p95 | 最大值 | 至少 150 ms |
|---|---:|---:|---:|---:|---:|
| INFO | 1000/1000 | 11.812 ms | 22.917 ms | 60.610 ms | 0 |
| DAP INFO，无目标 I/O | 1000/1000 | 10.380 ms | 21.317 ms | 62.405 ms | 0 |

INFO 正文共 420000 B，循环 13.434662 秒，约 31262 B/s；这是包含 RPC 开销的 INFO 正文速率，不代表目标吞吐。另完成 10/10 次冷 TCP/TLS、带有效租约的 4096 B 最大请求（不支持的操作）、原样 ACQUIRE 重放返回同一租约、自动回退及显式取消，并在每次回退后重新建立 TLS。最终双方信道 6、IDLE、无租约、空 CONFIG，HE20/IPv4 有效，无 panic。最大请求验收不代表最大 DAP 响应已实测。

本轮 C5 可移植宿主回归通过，包括 51 项 Python 测试和新增 HTTP 输出字节校验：固定头、准确 Content-Length、小响应与最大帧响应、部分发送、首段及后续发送失败、零或越界发送返回值。生产处理器和 HTTP 回归通过 clang-format 检查。历史超过 80 秒的重新建连故障本轮仍未复现，根因未证实；没有依据增加重试、重启 HTTPS 服务或调整 socket 数量。目标 SWD、引脚释放电平及时序、最大实际 DAP 响应、目标持续吞吐、OTA 激活/掉电和长时可靠性仍未验收。

按后续同步授权，使用本机 GitHub CLI 的 REST 接口核对默认分支为 `main`，并执行 `git fetch --prune origin`、`git pull --ff-only origin main`。2026-12-12 的远端 `main` 与本地基线均为 `c87ff7d662ac2e9e591d361f4cf40fb404f1be52`，旧 `wireless-console` 分支没有未合入 `main` 的提交，因此没有需要合并的新代码。保留本地未提交修改，未创建提交或推送。同步后重新运行根目录 `npm run check`，严格 TypeScript 检查、Web 构建及 544/544 测试通过。

两份生产 v5 镜像均用上述 ESP-IDF v6.1.1 构建。AP 初次增量构建虽成功，但镜像扫描仍发现 `band_summary`、`v5_timing`；生产源码恢复后的旧时间戳让构建复用了 HIL 目标文件。该候选未刷写，保留为本地拒绝样本，随后执行 `idf.py clean build` 重建。最终两端隔离工程的 49 个生产源文件逐项匹配当前源码，镜像未发现 HIL/trace 标记，内嵌 ELF 摘要匹配独立 ELF 文件；清单为 `final-build-manifest-v5.json`。

| 正式应用 | 大小 | 最小 OTA 槽剩余 | 镜像 SHA-256 |
|---|---:|---:|---|
| COM7 AP，`ap-production-v5.bin` | 1222384 B | 743696 B，约 38% | `d8776b72019f8b38fccd96b75cdddda4fc5ea75ff500d88de67dec9308fd2440` |
| COM8 STA，`sta-production-v5.bin` | 1198784 B | 767296 B，约 39% | `c59b1e39427aab4640d08ea1aa97fef706ea30fe6d8d86639ab50386b8d1be5c` |

COM7 和 COM8 均已只写入 `0x20000` 应用槽，esptool 写入哈希校验及复位通过，保留配对配置和其他 Flash 区域。刷写前刷新串口，COM7 CH343 序列号为 `5ABA079221`，COM8 USB Serial/JTAG 序列号为 `CC:68:C7:2D:AA:B4`；COM7 ROM 再次核对基准 MAC 与清单一致。首次 60 秒收尾采集从既有 STA 就绪记录开始，主动复位 AP 后出现原因 209 断线，随后重新取得 HE20/IPv4；严格连续链路校验失败，该日志以 `production-v5-final` 保留，没有记为通过。

清空两路串口输入缓存后独立运行 `production-v5-confirmed`，仍只复位 AP，完整采集 60 秒通过。AP 启动 ELF SHA 前缀 `121713912` 与清单一致，TLS RPC 正常启动，没有 HIL、TCP 诊断或 peer trace；新日志核对两端 MAC、信道 6、20 MHz、HE20 和 `192.168.4.2`，本次取址后没有断线。COM8 的实际生产镜像已由刷写哈希及上述完整 RPC 验收核实；本次仅复位 AP，没有声称新捕获了 STA 启动摘要。电脑 WLAN 仍为原 SSID、5 GHz 信道 40，未加入 C5 AP。

原始证据均保留在忽略目录 `.local/hil-two-c5-20261212/`：对照及断线断言结果为 `latency-iteration-measurements.json`、`inflight-measurements.json`，最终性能提取结果为 `v5-acceptance-measurements.json`，正式收尾为 `production-v5-confirmed-result.json`。最终文档及差异检查通过；本节新增的是响应合并生产修复、对应回归和实测证据，未新增 Gateway 行为。

## 2026-12-12 持续负载、大帧与 C5 OTA 生命周期

`comprehensive` 继续使用同一对 AP/STA 和 v5 响应合并实现，由 AP 隔离测试入口调用生产 RPC；电脑保持原 WLAN，没有 P4，目标引脚始终未配置。全轮耗时 927.072 秒。独立解析工具核对两路原始日志摘要、完成记录、逐轮断线及清理标志，生成 `comprehensive-measurements.json`；未观察到 panic。此前 200 次旧实现、合并响应、反向旧实现的 INFO 对照 p95 分别为 150.289、21.900、231.382 ms，本次补充持续交替负载与恢复证据，不把不同负载的速率直接比较。

| 检查 | 次数 | 平均 RTT | p95 所在桶的上界 | 最大 RTT |
|---|---:|---:|---:|---:|
| 主动关闭连接后的冷 TCP/TLS INFO | 50/50 | 762.870 ms | 1000 ms | 1006.437 ms |
| 持续负载中的 INFO | 22027/22027 | 13.992 ms | 32 ms | 94.557 ms |
| 持续负载中的 DAP INFO | 22027/22027 | 12.818 ms | 32 ms | 97.804 ms |

持续阶段交替执行 INFO 与 DAP INFO，墙钟时间为 600.042 秒。统计采用累积直方图，表中 p95 是桶上界，不是逐样本排序得到的精确分位数。INFO 正文累计 9229313 B，DAP INFO 正文累计 88108 B，合计约 15528 B/s；该值包含租约续期与状态采样时间，字节数不含 HTTP/TLS 开销，也不代表最大帧或目标数据吞吐。定时循环关闭逐请求日志，每分钟记录一次堆状态，共十次。

| 设备 | 持续阶段开始，可用堆 / 历史最低值 | 持续阶段结束 | 全轮结束 |
|---|---:|---:|---:|
| AP | 75152 / 67496 B | 78332 / 67496 B | 77452 / 67496 B |
| STA | 121764 / 114324 B | 121784 / 114324 B | 121776 / 113692 B |

持续阶段两端的历史最低可用堆未下降；经历后续断线和握手后，STA 历史最低值减少 632 B。以上为有限时间的采样，不能据此证明不存在内存泄漏或已通过长期可靠性验收。

随后交替执行六轮保留缓存 TLS、六轮预先关闭 TLS 的实际解除关联。AP 每轮均观察到离线、重新关联及成功 INFO；STA 日志独立核对十二次 `Disconnected (reason=2)`，每次随后重新报告 `192.168.4.2` 与 HE20。解除关联到成功 INFO 为 14.030–14.951 秒，每轮额外关闭 TLS 后的新连接 INFO 为 0.728–1.000 秒。六次旧缓存连接访问均先返回 I/O 错误，随后使用新的请求 ID 建立连接成功；所有恢复请求均核对 `fresh_id=1`，新连接失败计数为零，没有重放失败请求。

最后保持空闲 90.004 秒，入口尚有缓存对象时的 INFO 为 736.921 ms，随后主动关闭连接的新 TLS INFO 为 744.965 ms。生产 `peer_connection_reap()` 会在 RPC 开始时回收空闲至少 15 秒的连接，因此前一次也会新建 TLS，不能据此声称同一 TLS 连接保持 90 秒并被复用。固件通过 INFO/CONFIG 校验后报告：双方信道 6、IDLE、无租约、无待启动镜像、OTA 可用、四条协议配置均空，STA 保持 HE20/IPv4，最终关闭测试连接。原始 INFO/CONFIG 正文未逐条打印，离线解析核对的是固件验证后的清理标志，不将其描述为独立解码原始设备状态。

后续首次 `max-frame` 在 `cold normal INFO` 发现阶段失败，大帧完成数为零，STA 清理未确认。检查发现该次采集仅切换 RTS，没有让原生 USB STA 有效复位，日志包含其既有状态；失败原始日志和结果以 `first-attempt-max-frame-*` 保留，不记为最大帧通过。最大实际 DAP 响应仍需已核对的 SWD 配置和真实目标；空引脚下生产入口只允许 INFO、HostStatus、Disconnect，最长单条 INFO 响应为 24 B，不能据此构造 1024 B DAP 响应。

修正临时采集的 USB 复位顺序后，`max-frame` 独立运行通过。隔离测试固件的诊断操作码 254 沿用真实认证、租约及生产 HTTP/TLS，顺序完成 1000/1000 次交换，每次请求和响应分别携带 4096 B 正文、4120 B TBC5 帧。定时循环共 31.754065 秒，每向正文累计 4096000 B、TBC5 帧累计 4120000 B；正文速率每向 128991 B/s，两向合计 257982 B/s。墙钟时间包含生成测试数据、逐字节核对和续租，字节数不含 HTTP/TLS 开销；两向合计仅将顺序请求与响应字节相加，不是同时全双工容量。平均 RTT 为 31.023 ms，p95 桶上界为 64 ms，最大值为 269.404 ms。

大帧测试前后 AP 可用堆差为 0 B，STA 为 +4 B，历史最低值分别从 71332 / 115188 B 降至 62428 / 104164 B。双方 INFO/CONFIG 清理核验通过，信道 6、无租约、四条协议配置均空，测试连接关闭。`max-frame-measurements.json` 核对原始日志摘要和测试镜像标记；数据内容由两端测试固件校验，串口未保存原始大帧，也未独立逐次打印 STA 诊断调用数。该结果证明此隔离诊断的最大 TBC5 传输帧交换，不构成最大 DAP 响应或目标吞吐验收。

`ota-lifecycle` 随后通过生产 OTA RPC 完成 STA 自身更新测试，全轮 162.239 秒，使用 1198784 B 的 `sta-production-v5.bin` 及两个独立签名任务，私钥未嵌入测试固件。错误签名被拒绝且状态保持 EMPTY；相同已写块重复提交成功，内容冲突和乱序块返回 CONFLICT，另一任务 BEGIN 返回 BUSY，原进度保持不变。

第一个任务先上传 24504 B，再软件重启 STA；重新连接后持久进度为 16384 B，按同一签名任务从检查点续传剩余 1182400 B，耗时 13.854055 秒。完整校验达到 VERIFIED 后再次重启，仍读回完整 VERIFIED；随后激活、显式 BOOT_CONFIRM，固件核对 CONFIRMED 且 `pendingBoot=false`。第二个任务重新完整上传同一镜像，耗时 15.462560 秒，激活后不发送确认。STA 记录 `Boot confirmation timed out; rolling back`，随后 AP 观察到 FAILED（phase 5）且 `pendingBoot=false`。配置的确认期限为 45 秒；从 AP 记录不确认决定到读回该状态为 46.640 秒，包含回滚后的启动、无线恢复与查询时间，不是超时器的精确测量。

`ota-lifecycle-measurements.json` 核对状态顺序、断言标记、原始日志摘要及超时记录。最终清理验证更新状态 EMPTY、租约释放、两端四组 CONFIG 为空；打印出的最终 STA INFO 显示信道 6、IDLE、HE20/IPv4 有效、无待确认启动。CONFIRMED 和 EMPTY 的原始状态正文未打印，其依据是固件解码后的断言标记。本次 STA 实际启动日志按顺序记录 `0x20000`、`0x20000`、`0x20000`、`0x200000`、`0x20000`、`0x200000`：初始、检查点及 VERIFIED 重启在 ota_0，首次激活进入 ota_1，第二次进入 ota_0，超时后返回 ota_1。

测试后 COM7 重新写回 `ap-production-v5.bin`，写入哈希校验通过，并清除 AP ota_1 中的临时 OTA 镜像。随后分别完整读回两台 4194304 B Flash，`comprehensive-final-manifest.json` 的独立比较通过：AP 选中 `0x20000` 的 ota_0，序号 1、VALID；STA 选中 `0x200000` 的 ota_1，序号 2、VALID，失败试启动的 ota_0 为序号 3、INVALID，两个 STA otadata 条目的 CRC 均有效。当前选中应用均逐字节匹配保存的生产 v5 镜像，STA 两槽均含同一 v5 正式应用；AP ota_1 的完整 `0x1e0000` 区域恢复为擦除值，与测试前备份相同。两端 bootloader、分区表、主 NVS 和 coredump 区域均与各自测试前备份相同。该读回与实际启动序列共同支持激活、确认及超时回滚结论，没有仅凭相同版本字符串判断槽位。

本轮未新增生产逻辑，当前源码及两份隔离工程的 49 个生产源文件均与先前 ESP-IDF v6.1.1 构建的 v5 清单一致，正式镜像未含测试或 trace 标记。此前同一实现的 C 宿主回归、51 项 Python 测试和根目录 544/544 项检查继续适用，本次未将这些结果描述为重新执行。

最终 `production-comprehensive-result.json` 的完整 60 秒双串口采集通过。两台重新启动后，AP ELF SHA 前缀 `121713912`、STA 前缀 `d27d4951e` 均匹配生产 v5 清单；启动槽分别为 `0x20000`、`0x200000`，TLS RPC 服务正常启动。新日志核对设备 MAC、信道 6、20 MHz、HE20 和 STA 地址 `192.168.4.2`，取得地址后未观察到断线，无 panic、HIL 或 peer trace。两块板均已运行正式镜像，临时入口未留在当前应用中，电脑没有加入 C5 AP。

目标 SWD/总线、最大 DAP 响应、外部 MCU OTA、引脚释放电平与时序、受控掉电及长期运行仍需分别验收；软件复位或 USB 复位不能替代真实断电。本次原始证据及断言工具位于 `.local/hil-two-c5-20261212/`，凭据和 Flash 备份不纳入公开记录。

## 2026-12-12 HTTP 读取期限与 AP 无线中断验收

定向回归发现，HTTP 正文最后一片在 5000 ms 期限后到达时，原处理器仍会执行 RPC：四次各 1300 ms 的接收在累计 5200 ms 后返回成功。生产代码现在在每次接收返回后再次检查期限，并保留接收前检查。正式用例在旧代码上先失败、修复后通过；新增接收返回零或负值、累计读取超时、锁获取失败和执行失败检查，每次失败后均验证正常请求仍可成功。

`ap-radio-recovery` 使用隔离 AP 入口和生产 STA v6，在 123.960 秒内通过真实 TLS 测试。慢速 ACQUIRE 在 5208 ms 后未收到成功响应，服务端关闭连接；新请求 ID 的 INFO 和 CONFIG 确认无租约、目标配置为空。随后分别停止 AP 无线 1、3、8 秒，核对 STA 实际断线、新的 HE20/IPv4、恢复 INFO，以及下列额外查询。停止开始到首条成功 INFO 的时间包含无线停止、STA 重连退避和 RPC；失败请求均未重放，新连接失败计数为零，第一轮旧缓存连接先返回一次预期 I/O 错误。最后双方为信道 6、IDLE、无租约、各四条空 CONFIG，测试连接关闭，无 panic。

| AP 无线停止时间 | 停止开始至首条成功 INFO | 随后强制冷 TLS INFO | 后续连续 INFO |
|---|---:|---:|---:|
| 1 s | 16.431 s | 739.065 ms | 10/10 |
| 3 s | 49.611 s | 739.158 ms | 10/10 |
| 8 s | 25.094 s | 737.040 ms | 10/10 |

前两次测试入口失败均保留：第一次没有计入 SDK 收到首个正文后才进入处理器的行为，慢正文计时未覆盖目标边界；第二次慢正文检查已通过，但测试错误拒绝了无线停止后 SDK 返回的 `ESP_ERR_WIFI_CONN`。修正测试计时和 SDK 状态断言后独立运行通过，没有据此修改无线生产逻辑。AP 停止后的 `ready` 仅作诊断观察；恢复依据为新的关联、取址事件和认证 RPC。证据为忽略目录 `.local/hil-two-c5-20261212/` 下的 `ap-radio-recovery-result.json`、`ap-radio-recovery-measurements.json` 及保留的失败日志。

两端 v6 生产镜像均通过 ESP-IDF v6.1.1 构建，AP 为 1222416 B、STA 为 1198816 B；分别写入 AP `0x20000`、STA 当前活动槽 `0x200000`，写入哈希及独立 `verify-flash` 均通过。49 个生产源文件及两份隔离工程的源码逐项匹配 `final-build-manifest-v6.json`，正式镜像不含测试或 trace 标记。AP 镜像 SHA-256 为 `6fef59c04e6c8807da4778b7011b498e37a487d32dea31f04ca682bfa6ebc461`，STA 为 `7722ef4ce11f84891b88fdd7f05597b49163ede4aec632e45c3a4372a16a022a`。最终 `production-radio-result.json` 的完整 60 秒双串口采集通过：AP ELF SHA 前缀 `afd24d15a`、STA 前缀 `76b5a2405` 均匹配正式镜像，TLS 服务正常，双方信道 6、20 MHz、HE20、STA 地址 `192.168.4.2`；取址后无断连、无 panic、无 HIL 或 peer trace。两块板均留在正式固件运行态，电脑没有加入 C5 AP。

最终 C5 宿主回归退出码为零，7 个 C 回归流程及 67 项 Python 测试通过，包含上述期限缺陷用例；改动 C 文件格式检查通过。既有持续负载中的 44054 次 RPC、4096 B 传输帧和 OTA 生命周期结果继续适用，本次未重跑 npm。历史超过 80 秒的建连故障发生于旧版 CSA 断链场景，其根因仍未证实；目标 SWD/总线、最大实际 DAP 响应、外部 MCU OTA、引脚电平及时序、真实断电和长期运行仍需各自验收。

## 2026-12-12 双 C5 GPIO 释放实测

本节只验收已接入的 COM7 AP 与 COM8 STA。AP 隔离入口通过原认证 TLS/RPC 配置 STA 的 GPIO9、GPIO8，并用 DAP Connect 启用两路输出。测试只使用 C5 本身，不发送 SWJ 序列、目标读取或目标写入；GPIO 映射沿用已有板卡实测记录。

STA 隔离镜像保留生产 `release_lease()` 的原有操作，仅在函数前后通过 ESP-IDF v6.1.1 的 `gpio_get_io_config()` 读取两路 GPIO 寄存器并记录微秒时间。主动 RELEASE 与 5000 ms 自然到期分别验证如下。表中间隔是前后寄存器采样完成时间之差，包含释放操作和后置采样，不是外部波形边沿测量，也不是最坏时间保证。

| 场景 | 清理前两路输出使能 | 清理后两路输出使能 | 前后采样间隔 | 到期至后置采样 |
|---|---|---|---:|---:|
| 主动 RELEASE | 1 | 0 | 162 µs | 不适用 |
| 5000 ms 租约自然到期 | 1 | 0 | 167 µs | 19.511 ms |

两路清理后均为输入开启、输出关闭、上拉开启、下拉关闭、无外设输出使能。这与生产 `gpio_reset_pin()` 后设置 INPUT 的行为一致，不能写成完全浮空。数字输入读数均为 1；未将其换算为电压。自然到期后的新租约、无目标 I/O 的 DAP INFO 和最后 RELEASE 均成功。完整入口耗时 19.486 秒，最终双方信道 6、IDLE、无租约、四组 CONFIG 均空，测试 TLS 已关闭，无 panic。

离线分析器对原始双串口日志计算摘要，核对八份前后 GPIO 快照、两次计时、原始 INFO/CONFIG 及最终清理状态，结果通过。证据位于忽略目录 `.local/hil-two-c5-20261212/`：`gpio-acceptance-{ap,sta}.log`、`gpio-acceptance-result.json`、`gpio-acceptance-measurements.json`；分析器自检另覆盖 panic、错误输出使能、错误到期时间、未释放租约和目标事务的拒绝。

两份隔离镜像均通过 ESP-IDF v6.1.1 构建。实测结束后两台恢复已校验的生产 v6 镜像，AP 写入 `0x20000`，STA 写入当前活动槽 `0x200000`；两端写入哈希及独立 `verify-flash` 均通过。正式镜像和生产源码继续匹配 `final-build-manifest-v6.json`，本轮没有新增生产逻辑。

恢复后的 `production-target-result.json` 完整采集 60.001 秒，结果通过。两端启动 ELF SHA 前缀分别为 `afd24d15a`、`76b5a2405`，与生产镜像一致；TLS 服务已启动，信道 6、20 MHz、HE20、STA 地址 `192.168.4.2`，取址后无断线、无 panic、无测试入口或 GPIO 采样日志。两台均留在生产固件运行态。本次未执行外部目标、外部总线、外部波形或真实断电验收，未重新追查历史 TCP 超时。

## 2026-12-12 F405 SWD 与 DAP 命令实测

`swd-dap-full` 在现有 COM7 AP、COM8 STA 与真实 F405 上运行，沿用 `[SWCLK,SWDIO]=[9,8]` 接线。AP 隔离入口使用生产认证 TLS/RPC，STA 始终运行正式 v6 应用。身份确认成功后，才执行会暂停 CPU 或写入 SRAM 的测试；不擦写目标 Flash，不发送目标复位。完整入口耗时 72.512 秒，结果通过。

| 检查 | 实机结果 |
|---|---|
| SWD 身份与存储信息 | DP `0x2ba01477`、AP `0x24770011`、CPUID `0x410fc241`、DBGMCU `0x10076413`；有效 UID、1024 KiB Flash 和八个向量均通过 |
| Flash 内容 | `0x08000000..0x08005ccf` 的 23760 B 与既有 F405 HEX 逐字节相同，数据 SHA-256 为 `a767900b7a8bebd6bbaacda2c0af2675c5ce545f21d81f22b2120f01f4f9f422` |
| DAP 控制命令 | INFO 字段、HostStatus、自动及显式 SWD Connect、Disconnect、TransferConfigure、WriteABORT、Delay、SWJ Pins 采样、SWJ/SWD Sequence、ExecuteCommands 通过 |
| Transfer | DP/AP 与目标内存读取、时间戳、值匹配及预期不匹配、255 次 Transfer 的 1023 B 响应均通过；1 kHz、100 kHz、1 MHz 时钟配置后均读回正确 IDCODE，未测量实际引脚频率 |
| CPU | halt、r0/SP/LR/PC/xPSR 读取、r0 原值回写和单步通过；单步 PC 同为 `0x08004814`，DHCSR 在事先读取清除旧标志后报告新的指令退休位 |
| SRAM | 备份 `0x2001fc00..0x2001ffff` 的完整 1024 B，单字与 254 字块写、255 字块读、8/16 位独立写读及相邻字节校验通过，随后完整写回备份并逐字确认 |
| 最大 DAP 响应 | 100/100 次真实 1024 B IDCODE 块响应通过，25500 个目标返回字全部正确；目标 SRAM/Flash 读取也返回了真实 1024 B DAP 响应 |
| 所有权与清理 | 主动 RELEASE、5000 ms 自然到期、新租约及 DAP INFO 通过；最终双方信道 6、IDLE、无租约、四组 CONFIG 全空 |

九组不支持或越界请求按预期返回 `TB_INVALID`，后续合法命令仍成功。`ResetTarget` 只核对现有空实现的 `0a0000` 返回，不将其计为真实复位；NRST 未接。CPU 测试先恢复 SRAM，再执行一次单步，最后恢复 DCRDR、CSW 和原 running/debug 控制状态；单步自身执行的一条目标指令不回滚。原 DHCSR `0x03010000` 与恢复后 `0x01010000` 的差异来自读清状态位，恢复检查针对有效控制位及 halt 状态。

最大响应阶段的平均 RPC 为 38.718 ms，最大为 63.630 ms；100 次完整响应共 102400 B，墙钟 24.372091 秒包含逐条完整串口日志，不用该墙钟计算生产吞吐。独立分析器从原始请求与响应重建 DP/AP、存储读取、SRAM 备份/模式/恢复及全部 25500 个 IDCODE 值，并独立比对期望 Flash 数据；双串口日志摘要、最终原始 INFO/CONFIG 和清理结果均通过。证据位于忽略目录 `.local/hil-two-c5-20261212/`：`swd-dap-full-{ap,sta}.log`、`swd-dap-full-result.json`、`swd-dap-full-measurements.json`、`swd-dap-full-expected-flash.{bin,json}`。分析器自检另拒绝七种错误证据；CPU/SRAM 辅助的主机模型在正常路径及 138 个执行前/后单次故障下验证恢复，不把模型结果当作实机证据。

本轮完整 C5 宿主入口退出零，7 个 C 回归流程及 67 项 Python 测试通过。随后在 `dap_test.c` 补充 INFO、控制命令、时间戳、匹配/不匹配和不支持命令的定向断言，用 GCC 的严格告警编译并执行通过，原 2066 个接受的 fuzz 输入保持通过。未修改生产逻辑或 Gateway，未重复 npm。AP 隔离镜像通过 ESP-IDF v6.1.1 构建，实测后恢复正式 AP v6；AP `0x20000` 与 STA `0x200000` 的完整应用均经独立 `verify-flash` 匹配正式镜像。`production-after-swd-full-result.json` 的 60.001 秒双串口采集通过，启动摘要、TLS、信道 6、HE20 和 IPv4 正常，取址后无断线、无 panic、无测试入口。

## 2026-12-13 F405 SWD/DAP 补充实测与恢复核验

前一轮扩展入口 `swd-debug-extra2` 发现测试辅助程序把 DHCSR 的 `MASKINTS` 清除和恢复运行合并处理，实板保留了暂停态控制位 `0xb`；该轮按失败记录标记为失败，没有覆盖原始证据。修正后的 `swd-debug-extra3` 在已暂停状态分步清除 `MASKINTS`、恢复 DFSR/CSW 并回到原始运行控制位 `0`，但随后发现 F405 在 `DEMCR.TRCENA=0` 时 DWT 寄存器读回为零，因而未继续执行调试扩展；该轮同样不计为完整通过。两轮结束后目标均核对为运行态，C5 生产恢复均通过。

最终 `swd-debug-extra4` 先识别干净运行态并只核对 CSW，再在保存 DEMCR 后开启 `TRCENA` 读取 DWT 能力，完成以下实体目标操作：R0 异值写读回；Flash 处硬件断点（PC `0x08004814`，DFSR BKPT）；SRAM 读观察点（地址 `0x2001fc04`，载入值 `0x3c69a596`，DFSR DWTTRAP）；DCRDR、寄存器、FPB/DWT、DEMCR、DFSR 和 CSW 恢复。随后完成 CPU halt、r0/SP/LR/PC/xPSR 读取、1024 B SRAM 备份、32 位单字及 254 字块写入、255 字块读取、8/16 位访问与相邻字节校验、完整恢复和单步；单步前后 PC 均为 `0x08004814`，指令退休位为 1。主动 Disconnect 后重新初始化并读回 DP IDCODE 成功。

最后的连续目标读取执行 1000 次，每次先写 TAR 到 `0x08000000`，再读取 255 个目标字；共校验 `1,020,000` 个目标字节和 `1,024,000` B DAP 响应，全部与已保存 F405 HEX 数据一致。计时区间不记录逐条串口日志，包含 TAR 写入和续租；1000 次读取总耗时 `52.649978 s`，单次 RPC 平均 `38.069 ms`、最大 `113.956 ms`，该数据用于链路实测，不等同于去除串口和 TAR 操作的纯目标总线吞吐。

原始双串口日志和独立分析器位于忽略目录 `.local/hil-two-c5-20261212/`：`swd-debug-extra4-{ap,sta}.log`、`swd-debug-extra4-result.json`、`swd-debug-extra4-run.json`。入口摘要为 `target_debug_summary passed=1`、`target_cpu_summary passed=1`、`completed=1000`、`cleaned=1`、无 panic；独立分析器另核对原始 DAP 字节、目标 Flash 内容、恢复标签和最终配置。测试 AP 已恢复正式 v6，AP `0x20000` 与 STA `0x200000` 写入哈希及独立 `verify-flash` 通过；恢复后的双串口生产采集退出零，HE20、IPv4、TLS 和空闲配置正常。

本轮仍未执行目标 Flash 擦写、真实 NRST 复位、其他 UART/SPI/I2C 总线、外部波形、电源掉电或 GDB 协议验收；`ResetTarget` 仍只是现有空实现的返回值核对。上述结果证明当前 F405 接线上的 SWD/DAP、CPU 调试控制、SRAM 访问与恢复路径，不扩展到未接入的硬件功能。

## 2026-12-13 SWD_Configure 参数复核

`tests/dap_test.c` 现对 `SWD_Configure` 的 8 个有效参数值逐项检查响应、turnaround（1–4 个周期）和 data phase（关闭/开启）；C5 宿主回归、格式检查和文档检查通过。标准参数 `0x00` 已在 F405 实机链路中验证。

针对其余 7 个参数的只读 F405 实测入口完成了源码准备和 COM7/COM8 USB 身份预检，但隔离 AP 镜像构建未能启动编译器：ESP-IDF v6.1.1 配置调用 `riscv32-esp-elf-gcc.exe` 时发生 Windows 系统 DLL 重定位错误。构建在生成镜像和任何设备写入之前停止；AP、STA 与 F405 均未因该尝试而刷写、复位或发出新的 SWD 请求。因此非默认 `SWD_Configure` 参数仍未完成实机验收，不能用宿主测试替代。构建失败记录保存在忽略目录 `.local/hil-two-c5-20261212/build-ap-swd-config-variants.log` 和 `swd-config-variants-run.json`。

## 2026-12-13 F405 SWD/DAP 与后端补充验收

使用 COM7 AP、COM8 STA 和已接线 F405 完成了两段隔离实测。ESP-IDF v6.1.1 的隔离 AP 镜像构建成功；实测后 COM7 已恢复正式 v6，COM8 保持正式 v6。两端 `verify-flash` 摘要匹配生产镜像，随后 60 秒双串口生产链路采集通过，确认 HE20/IPv4、TLS 服务正常且无测试入口。

第一段全量验收的 DAP/SWD 子项通过：先以普通 DAP Transfer 读取 DP IDCODE `0x2ba01477`，再完成 DP/AP 身份与供电、F405 UID/容量、向量、DAP 命令、SWD 序列、目标 Flash 读取、CPU/SRAM 操作和租约清理。目标 Flash `0x08000000` 起的 23760 B 与既有 HEX 逐字节相同；CPU 和 1024 B SRAM 状态已恢复。100/100 次 1024 B DAP 响应、主动释放、5000 ms 租约到期及新租约复用均通过，目标 Flash 未写入且未复位。该子项日志为 `swd-backend-attempt9-ap.log`，摘要为 `target_coverage commands=1 reset_noop=1 swd=1 flash=1 cpu_memory=1 cpu_restored=1` 和 `summary result=passed`。

该轮后续的 turnaround 矩阵曾失败，原因是隔离测试入口的原始 SWD 请求写到了 DP SELECT，而非已选中的 WCR。修正请求后，另一段目标专用实测通过 2、3、4 周期 turnaround，并分别关闭/开启 DataPhase；六组均读回对应 WCR（`0x143`、`0x243`、`0x343`），每组随后都读回默认 `0x43`。目标 DP/AP 身份仍有效，矩阵入口未写目标内存或 Flash，也未复位目标。

OpenOCD 与 pyOCD 随后经 C5 DAP TCP 后端对真实 F405 发出 71 条 DAP 命令。两者在 SWD 切换后增加 8 个 SWJ 时钟后均建立目标访问。OpenOCD 退出码为 0，读取到 DP IDCODE 和恢复后的 WCR。pyOCD 0.46.1 读到 DP IDCODE、AP IDR `0x24770011`、CPUID `0x410fc241`，并逐字节比较 Flash 的 1024 B；该验证没有目标内存写入、Flash 写入或复位。隔离入口使用的 8 个时钟属于本次实测初始化序列；未据此修改生产 Gateway 或固件。

attempt11 的硬件过程完成且两台生产固件恢复通过，但原运行器最终状态因命令校验白名单遗漏了只读 `SWJ_Pins` 采样、`HostStatus` 状态灯请求及 pyOCD 使用的受限 `TransferBlock` 形式而报错。已扩展校验器，只允许本轮观察到的只读引脚采样、状态灯值、DP/AP 控制读写与 64 字 AP 读取；随后对保存的完整请求/响应重新执行报文、WCR 矩阵、清理、OpenOCD、pyOCD 和生产恢复断言，全部通过。原始结果仍保留在 `swd-backend-attempt11-result.json`，独立重核结果为 `swd-backend-attempt11-verified.json`；生产恢复记录为 `production-after-swd-backend-attempt11-result.json`。这里的离线复核使用的是本轮串口及 DAP 实测记录，不替代硬件操作。

完整 DAP/SWD 子项与参数矩阵分两段执行，前者没有在更正测试帧后重跑；生产固件逻辑没有变化。两段均未写入 F405 Flash 或发出目标复位。与接线相关的 NRST、外部总线、电压波形和真实掉电不在本次接入范围内。

## 2026-12-13 SWD_Configure 参数验收结论

第 351–355 行记录的是较早阶段的失败状态，后续实测已补齐非默认参数。默认 `0x00` 随全量 DAP 验收通过；`0x04` 在 `swd-config-variants-attempt4-ap.log` 中收到成功响应，随后普通 DAP Transfer 仍读到 F405 DP IDCODE `0x2ba01477`。该次入口后来在独立的 WCR 写入步骤失败，因此整次入口仍保留失败状态，不将其计作整套测试通过。

`swd-backend-attempt11-verified.json` 基于 attempt11 保存的实机报文核验了 2、3、4 周期 turnaround 与 DataPhase 关闭/开启的六种组合，并确认每组 WCR 恢复为默认值。连同默认 `0x00` 和前述 `0x04`，8 个有效 `SWD_Configure` 参数均有 F405 实测覆盖。attempt11 原运行器的失败仍按第 367 行记录；独立离线重核通过，未把原运行器失败改写为成功。

## 2026-12-14 C5 默认构建与板卡保护

使用 ESP-IDF 6.1.1 在隔离构建目录执行完整构建。首次构建发现 `main/CMakeLists.txt` 未编译 `board_profile.c`，因此在完整静态 profile 未配置的情况下仍生成了应用镜像。该镜像已删除且未烧录。现已把 `board_profile.c` 加入主组件源文件，并移除没有连接到编译保护宏的 Kconfig 开关；新增主机回归确认默认构建入口包含板级保护，并验证未完成 profile 会触发编译错误。WT9932C5-TINY 板型与 GPIO8/9 的 F405 SWD/DAP 路径已确认，但完整静态 profile 中未验证的 UART、NRST、JTAG 和电源控制字段仍保持未配置。

修正后的默认构建在 `board_profile.h` 的 `board profile not configured` 编译错误处停止，没有生成可用的 C5 应用镜像。ESP-IDF 配套 RISC-V 编译器对当前 `board_profile.c` 的定向构建也在同一门禁处停止。COM7/COM8 各被动读取 5 秒，DTR/RTS 关闭、未发送数据，均未收到串口输出；C5 UDP discovery 返回零设备。未设置或猜测 GPIO，没有烧录或执行目标操作。`python firmware/probe-c5/tools/test_core.py` 的 Python 回归通过 **70/70**，包括主套件 54 项、pyOCD 传输 7 项和只读 SWD 工具 9 项；7 个主机 C 自检通过。该结果验证了默认构建门禁，不代表 C5 固件镜像或硬件验收通过。

同一轮修正了 ESP-IDF 组件边界：`probe_io_dap.h` 现在通过 `probe_io` 的 include 接口供 `probe_dap` 使用，后者把仅供实现使用的依赖声明为私有依赖。重配后不再出现 TetherBench 组件引用 `probe_io/private` 的告警；ESP-IDF 自身组件仍有上游依赖告警。

## 2026-12-16 单从机 C5 USB Serial/JTAG 直接调试

本轮按用户要求直接操作唯一连接的从机，不依赖主机 C5 或 P4。当前 COM8 的 USB 序列号为 `CC:68:C7:2D:AA:B4`，串口与 JTAG 设备状态均为 OK；esptool 5.6.0 识别为 ESP32-C5HF4 revision 1.2、4 MiB XMC，基准 MAC 为 `cc:68:c7:2d:aa:b4`。芯片身份读取成功，但第一次命令的 watchdog-reset 在 USB 重枚举时触发串口配置错误，命令退出 1；该次整体操作不计作通过。

本机 OpenOCD `v0.12.0-esp32-20260831` 通过 `board/esp32c5-builtin.cfg` 识别 USB JTAG、TAP ID `0x00017c25` 和 32 位 RISC-V 核。默认 GDB 连接因内存保护触发复位，并在尚未运行应用时读到无效描述；该失败记录保留。改用 OpenOCD 已有的 `ESP_FLASH_SIZE=0` 关闭 Flash 驱动、`ESP_RTOS=none` 关闭任务解析后，GDB 17.1 成功读取运行中的应用内存。最终步骤未执行 `load`、Flash 擦写或软件断点。

运行中的 256 B `esp_app_desc` 为 `tetherbench_probe_c5`、`0.0.1-alpha`、ESP-IDF `v6.1.1`；其中完整 ELF SHA-256 为 `76b5a2405d5bed0c5744083e18110a9f1b2c14292296b0accb34f5c8878693df`，与忽略目录中的正式 STA v6 清单及 `sta-production-v6.elf` 实际哈希一致。GDB 能读取 PC/SP/RA，调用栈包含 `esp_cpu_wait_for_intr`、`esp_vApplicationIdleHook`、`prvIdleTask` 和 `vPortTaskWrapper`。硬件断点命中 `esp_cpu_wait_for_intr` 的 `0x4080a05c`；单指令步进后 PC 为 `0x4080a05e`，随后删除断点并 detach，最终 GDB 退出 0。初始化时出现一次 program-buffer 读警告，后续应用描述、寄存器、回溯和断点操作成功，未据此宣称全部内存访问路径通过。

复用时先把 OpenOCD 和 GDB 所在目录加入当前终端 PATH，并把 `$staElf` 设为与运行镜像匹配的本地 ELF 路径；先重新确认 USB 序列号。第一个终端运行：

```powershell
openocd -c 'set ESP_FLASH_SIZE 0' -c 'set ESP_RTOS none' `
  -f board/esp32c5-builtin.cfg -c 'adapter serial CC:68:C7:2D:AA:B4' `
  -c 'bindto 127.0.0.1' -c 'gdb port 3333' `
  -c 'tcl port disabled' -c 'telnet port disabled'
```

第二个终端运行下列命令连接；可使用 `bt`、`info registers`、`hbreak esp_cpu_wait_for_intr`、`continue`、`stepi` 和 `detach`。`ESP_FLASH_SIZE=0` 用于本次不刷写的运行态调试，不启用 Flash 下载。

```powershell
riscv32-esp-elf-gdb --nx $staElf `
  -ex 'set trust-readonly-sections off' `
  -ex 'target extended-remote 127.0.0.1:3333'
```

最终执行 OpenOCD `reset run` 和 `shutdown` 退出 0。串口采集复用了既有生产 HIL 的重连方式，避免 USB 重枚举使采集中止；完整采集 **45.006 秒、1814 B**，退出 0。新日志确认 `mode : sta (cc:68:c7:2d:aa:b4)`、HTTPS 443、TLS RPC 与 UDP discovery 服务启动、目标引脚未分配，且 `app_main()` 正常返回；本段未观察到 panic。调试服务已退出。原始证据保存在忽略目录 `build/`：`hardware-com8-20261216-gdb-final.log`、`hardware-com8-20261216-openocd-no-flash.log`、`hardware-com8-20261216-app-desc.bin`、`hardware-com8-20261216-final-reset.log`、`hardware-com8-20261216-capture-startup.log`，首次失败及空采集记录继续保留。

本轮验证的是从机 C5 自身的直接调试。没有更改 Wi-Fi、分配 GPIO、烧录或擦除 Flash，也没有发送外部目标请求。当前生产固件没有 COM 串口 RPC；从机的目标 DAP、租约和引脚配置通过认证 TLS 提供。因此本次不代表 STA 联网、实际 TLS RPC、经单从机调试外部 F405、目标总线或当前源码镜像构建已验收。

## 2026-12-16 单 STA 连接本机热点实测

本轮继续使用唯一连接的 COM8 从机 C5，尝试通过电脑热点建立认证 TLS 路径，不依赖主机 C5 或 P4。复用 WinRT 热点配置接口，将临时热点的 SSID 和密码设为 `work-sta` 正式 v6 镜像编译时使用的配网值。设备保留原正式镜像，测试过程中执行一次 C5 重启，没有烧录、擦除 Flash、分配目标 GPIO 或发送外部目标操作。

| 热点与采集 | 实际记录 | 结论 |
|---|---|---|
| Auto，55 秒、3079 B，采集退出 0 | C5 在 5 GHz 信道 40、BW20 完成初始关联，日志为 `11an`、`he:0`；随后明确输出 `Access point did not negotiate Wi-Fi 6; connection rejected`，并以 reason 8 断开 | 本次热点连接未协商 HE20，固件按现有要求拒绝连接 |
| 2.4 GHz，65 秒、198 B，采集退出 0 | 仅有残缺 VHT 行和 reason 201 重试记录 | 未取得完整关联与协商证据，不据此判定协商通过或失败 |
| 2.4 GHz，重启后采集 45.0042036 秒、4019 B，采集退出 0 | C5 在信道 11、BW20 初始关联，日志为 `11bgn`、`he:0`；随后明确拒绝未协商 Wi-Fi 6 的连接，并以 reason 8 断开 | 本次 2.4 GHz 热点同样未协商 HE20 |

三份串口记录均未出现 `PHY_HE20` 或 `he:1`；对应 UDP discovery 结果均为 `[]`。Windows 虚拟热点适配器事件中的 `802.11ax` 记录不能替代 C5 自身的 HE 协商结果。由于 C5 没有建立满足固件要求的 HE20/IPv4 链路，本轮没有执行实际 TLS RPC、租约、DAP INFO、pyOCD、外部目标或 OTA 验收。

最终使用 Windows PowerShell 5.1 执行只读网络复核，退出 0。`network-verified.json` 确认原物理 WLAN 的配置文件、IPv4 地址和默认路由均未变，上游连通性为 `InternetAccess`，原网关可达。采集区间的物理 WLAN 连接事件为 0，热点虚拟适配器事件为 6；这些快照与事件记录未显示物理 WLAN 断开，但没有连续测量每个时刻的网络可用性。恢复检查在内存中精确比较原热点 SSID、密码、频段和开关状态，结果 `hotspotRestored=true`，最终热点为 Off、Auto；凭据未写入公开结果。

原始证据保存在忽略目录 `build/`，文件均以 `hotspot-c5-20261216-` 为前缀：`auto-serial.log`、`24ghz-serial.log`、`24ghz-restart.log`、`auto-discovery.json`、`24ghz-discovery.json`、`24ghz-restart-discovery.json`、`auto-state.json`、`24ghz-state.json`、`restore-state.json`、`network-before.json`、`network-during.json`、`network-after.json`、`wlan-events.json`、`wlan-events-final.json` 和 `network-verified.json`。`verify.py` 从日志和网络快照重新断言两频段 HE20 拒绝、发现为空、物理 WLAN 不变及恢复结果，并确认 COM8 可独占打开再关闭；退出 0，带证据哈希的 `result.json` 明确标为 `blocked`，不把证据自检通过写成无线业务通过。本轮没有修改生产源码，Node **647/647** 沿用前次已完成的软件验证，本次没有重复运行。

## 2026-12-17 双 C5 主机接入复核（无线链路通过，应用层验收未完成）

Windows 当前枚举到 COM7 `USB-Enhanced-SERIAL CH343` 和 COM8 `Espressif USB serial/JTAG`。esptool **5.6.0** 通过 COM7 的常规复位流程识别出 ESP32-C5HF4 v1.0、4 MiB XMC，基准 MAC 为 `d0:cf:13:e7:8a:98`，随后通过 RTS 硬复位设备；未读写或擦除 Flash。

使用 `python firmware/probe-c5/tools/hil_two_c5.py --ap-port COM7 --sta-port COM8 --seconds 60` 被动同步采集两次，串口读取时 DTR/RTS 均关闭。两次都因缺少 AP 的 802.11ax/20 MHz 关联记录而失败，四份串口日志全为 **0 B**：`build/c5-link-20261217/two-c5-20261217T063120.672522Z-ap.log`、`build/c5-link-20261217/two-c5-20261217T063120.672522Z-sta.log`、`build/c5-link-after-host-reset-20261217/two-c5-20261217T064022.148812Z-ap.log` 和 `build/c5-link-after-host-reset-20261217/two-c5-20261217T064022.148812Z-sta.log`。这两次空日志不能说明射频链路失败或通过。

之后分别执行单端采集：COM8 使用 `python firmware/probe-c5/tools/serial_log.py --port COM8 --seconds 60 --output build/c5-link-triggered-20261217/sta.log`，记录 **0 B**；随后 COM7 使用 `python firmware/probe-c5/tools/serial_log.py --port COM7 --seconds 60 --reset --output build/c5-link-triggered-20261217/ap.log`，记录 **8,989 B**。两次采集没有重叠：COM8 日志于 14:57:03 关闭，COM7 日志于 14:59:35 关闭，因此不能把它们作为配对采集结果。COM7 日志确认运行镜像为 `tetherbench_probe_c5` **0.0.1-alpha**、ESP-IDF **v6.1.1**，并记录 AP 地址 `192.168.4.1`。AP 观察到 MAC `cc:68:c7:2d:aa:b4` 的 STA 以 `11ax`、`he:1`、`CBW20` 加入；第一次 join 后出现一次 leave reason 49，随后第二次 join，DHCP 分配 `192.168.4.2`。第二次 join 后直到 60 秒 AP 日志结束没有再记录 leave。该结果是 AP 侧 HE20/20 MHz 关联与 DHCP 租约证据；COM8 的 0 B 日志发生在 AP 复位之前，不能证明 STA 在 AP 关联期间的状态。

最终使用以下两个 `serial_log.py` 命令同步采集 60 秒：

```powershell
python firmware/probe-c5/tools/serial_log.py --port COM7 --seconds 60 --reset --output build/c5-link-synchronized-20261217/ap.log
python firmware/probe-c5/tools/serial_log.py --port COM8 --seconds 60 --output build/c5-link-synchronized-20261217/sta.log
```

COM7/AP 使用 RTS 复位；COM8/STA 被动采集。两份文件时间均为本地 **15:05:58–15:06:58**，确认采集窗口重叠；本次没有 Flash 读写/擦除，也没有目标 GPIO 或 SWD 操作。`python firmware/probe-c5/tools/verify_two_c5_link.py --ap-log build/c5-link-synchronized-20261217/ap.log --sta-log build/c5-link-synchronized-20261217/sta.log` 退出 0，报告 `passed`：STA MAC `cc:68:c7:2d:aa:b4`、IP `192.168.4.2`、信道 6、20 MHz、HE20，且就绪后无断连。AP 日志记录启动地址 `192.168.4.1` 和 STA 的 `ax, 20` join；STA 日志记录连接到 `TetherBench-C5-912D58`、信道 6/BW20 及 `PHY=HE20`。STA 在 ready 前有一次 `Disconnected (reason=201)` 并重试；验证器确认从 HE20 就绪后到采集结束没有再次断连。该结果仅通过两台 C5 之间的 AP/STA Wi-Fi 链路检查。

电脑 WLAN 地址为 `192.168.31.155/24`；向对应广播地址 `192.168.31.255` 发送 C5 UDP discovery 返回 `[]`。这只能说明当前电脑网络未发现 C5，不能据此称设备离线。未取得电脑可达的 C5 地址，因此本轮没有运行设备 INFO、TLS RPC、租约、Gateway 会话或 DAP/目标操作。C5 主机回归 `python firmware/probe-c5/tools/test_core.py` 通过 **54/54**。旧的 Windows 热点 `he:0` 记录继续作为历史受阻结果保留；本轮通过的 AP/STA 链路不替代电脑到设备的应用层验收。

## 2026-12-22 三 ESP 被动复核（无线状态未能判定）

本轮三条 COM 就是三块已接入的板：COM7/AP C5、COM8/STA C5、COM9/P4 USB Serial/JTAG。`303A:4001` 是同一块 P4 可能额外枚举的应用 CDC 逻辑接口，历史上曾分配为 COM10，不代表第四块板。刷写前 pyserial 仅枚举到 COM7 `1A86:55D3`（CH343 USB-UART）、COM8 `303A:1001` 和 COM9 `303A:1001`，但未枚举该 P4 应用 CDC 接口。COM8/COM9 的 USB 序列号与既有 STA C5/P4 记录相符；本轮未用会触发芯片复位的 `esptool chip_id` 重新探测。刷写前 COM7、COM8、COM9 分别被动打开 5 秒，DTR/RTS 均保持低，读取均为 0 B；刷后仍没有 `303A:4001`，且 COM9 被动打开 5 秒后仍读取 0 B（DTR/RTS 低、未发送数据）。

随后以 `python -B firmware/probe-c5/tools/hil_two_c5.py --ap-port COM7 --sta-port COM8 --seconds 60 --output-dir firmware/probe-c5/.local` 被动同步采集 60 秒，DTR/RTS 均关闭、未发送数据。采集退出 1，报 `missing AP 802.11ax/20 MHz station association`；AP 与 STA 日志均为 0 B，文件为 `two-c5-20261222T061238.322259Z-ap.log` 和 `two-c5-20261222T061238.322259Z-sta.log`。没有关联记录不等于无线链路断开，本轮结果为**证据不足/未判定**。

由于没有 P4 应用 CDC 端口，本轮无法运行 P4 PING 或三设备链路预检；未发送 C5 RPC、未取得租约、未配置 GPIO、未重启或烧录 C5，也未执行 DAP 或目标操作。P4 的独立应用区刷写记录见 [P4 validation](../../bridge-p4/docs/validation.md)；本轮没有写入 C5。

## 2026-12-22 Current-source ESP-IDF build and board-profile gate

稍后再次以同一 AP/STA 端口被动采集 60 秒，AP 与 STA 日志仍各为 0 B；文件为 two-c5-20261222T102146.941574Z-ap.log 和 two-c5-20261222T102146.941574Z-sta.log，关联验证仍因缺少 AP HE20 记录而未判定。

本机 `D:\esp-idf\v6.1.1\esp-idf` 的准确标签为 `v6.1.1`，配套 Python
环境为 3.14.11。`IDF_TOOLS_PATH` 指向包含 `tools/` 的根目录 `C:\Espressif`。
较早的激活尝试曾在 GCC 版本检查时报 Windows **WinError 623**；随后本机
RISC-V 和 Xtensa GCC 均可直接输出版本 **15.2.0**，正式 IDF 激活也成功。
此前错误曾暂时未复现；2026-12-22 隔离 P4 全量构建再次在 IDF 激活阶段
遇到 WinError 623，未进入 CMake。当日激活输出报告 Windows 启动
`riscv32-esp-elf-gcc.exe` 时发生 `Illegal System DLL Relocation`，ESP-IDF 将该
`OSError` 包装成“工具未找到”；2026-12-17 保留的隔离日志也记录了同一错误。
GCC 文件与版本目录存在，IDF Python 为 64 位且可启动。现有证据没有指向
仓库源码缺陷，Windows DLL/策略根因仍未确定，没有安装或替换工具链。

本轮正式 `tools/build.ps1` 完成 ESP-IDF 激活与 CMake 配置，并执行 ESP32-C5
目标编译；编译在 `main/board_profile.h:42` 按预期触发
`PROBE_BOARD_IDENTIFIED=0` 的安全门禁并退出 **1**。没有绕过门禁或猜测 GPIO。
本轮没有生成新的 C5 应用镜像；忽略目录中现存 `build/tetherbench_probe_c5.bin`
时间为 2026-12-11，不作为本轮构建结果。本轮未烧录 C5。P4 的独立应用区
刷写不改变这一 C5 门禁结论。
配置后忽略目录中的 `.local/sdkconfig` 修改时间更新到本轮；开始前未记录哈希，
因此无法判断内容是否改变。保留当前本机配置。

使用同一 IDF Python 运行 `firmware/probe-c5/tools/test_core.py` 退出 0；完整
输出包含生产 C host harness 检查和 **52** 项 Python 回归。这些主机检查不等于
C5 目标编译通过或当前三设备 HIL 通过。

另以 IDF Python 和本机 MinGW GCC 运行现有
`test_service_policy.ServicePolicyTests.test_normal_build_rejects_incomplete_board_profile`，
专项 **1/1** 通过：默认 profile 被拒绝，主机开发模式可通过，定义
`ESP_PLATFORM=1` 后不能用 `PROBE_BOARD_PROFILE_REQUIRED=0` 绕过。正式 ESP-IDF
目标编译也到达同一安全门禁；该 profile 尚未补齐，不能生成可运行 C5 固件。

同日后续 P4 隔离全量源码构建已完成 **817/817**，与本节较早记录的 WinError 623 失败是两次独立尝试；Windows DLL relocation 根因仍未确定。当前工作站只读 C5 UDP discovery 返回空列表，P4 应用 CDC `303A:4001` 仍未枚举，因此本轮没有运行单板 C5 TLS HIL 或 P4/C5 Gateway HIL。COM7/8 10 秒被动复采成功打开两个端口，但 `two-c5-20261222T155631.464181Z-ap.log` 与 `two-c5-20261222T155631.464181Z-sta.log` 均为 **0 B**，验证器因缺少 AP 802.11ax/20 MHz 关联记录退出 1；这仍不能判定无线链路通过或失败。当前主机回归 `python firmware/probe-c5/tools/test_core.py` 为 **55/55**；该结果验证未知 RPC 后不重放清理请求等软件行为，不替代实体设备 HIL。

## 2026-12-23 双 C5 无线重连通过，当前源码构建受板级配置限制

本机证据位于 `build/idf-hil-20261223/`。COM7/AP 与 COM8/STA 首次同步被动采集 60 秒，两端各 **0 B**，`paired-capture-host.json` 记录 `inconclusive`。随后先打开 COM8 被动监听 65 秒，再用 `serial_log.py --port COM7 --reset --seconds 60` 经 RTS 复位 AP 一次。重叠采集得到 `ap-start.log` **8,989 B** 和 `sta-listen.log` **5,357 B**。

AP 启动日志显示 `tetherbench_probe_c5`、`0.0.1-alpha`、ESP-IDF `v6.1.1`，ELF SHA-256 前缀 `afd24d15a` 与 12 月 12 日归档的 AP 正式 v6 镜像一致。AP 记录了 STA 首次加入后离开（原因 49）。STA 第二次以 802.11ax、20 MHz 加入后，AP 通过 DHCP 分配地址 `192.168.4.2`。STA 端在就绪前记录一次断连（原因 209），重连后报告信道 6、BW20、`PHY=HE20` 和同一 IPv4 地址。STA 记录的 BSSID 与 AP 的 SoftAP MAC 均为 `d0:cf:13:e7:8a:99`。就绪后至采集结束，两端均无再次断连记录。

`verify_two_c5_link.py` 在 12 月 17 日和 23 日的配对日志上均通过，双方都记录接入点地址时会核对 BSSID。本次结果见 `wireless-result.json`。用 `loadC5Profiles` 核对了 `gateway-chain.json` 中的身份，`c5-ap` 对应 `c5-d0cf13e78a98`，`c5-sta` 对应 `c5-cc68c72daab4`。P4 应用 CDC `303A:4001` 仍未枚举，实机应用 RPC、租约和目标操作仍待验收。

ESP-IDF `v6.1.1` 使用 `idf.py --no-ccache` 隔离构建 C5，因静态 SWD 引脚及目标 UART 的 TX、RX 和控制器号仍未填写，`main/board_profile.h:42` 触发编译保护，`idf.py` 退出 **2**（`c5-build.log`）。本轮未烧录 C5。主机 `test_core.py` 的 C 自检和 **83/83** 项 Python 回归通过，含主套件 67 项（其中双 C5 13 项）、pyOCD 传输 7 项和 SWD 工具 9 项，详见 `c5-host.log`。

## 2026-12-25 C5 信道回退与 P4 SPI 诊断

**主机回归与 AP、STA 两种配置的组件编译通过。AP 完整构建仍受板级引脚配置限制，未部署新版 C5。** 本轮经 P4 采集的实机时延来自板上原有 C5 固件，无法据此量化下列改动的收益。

- `BAND_PREPARE` 对原信道和候选信道使用同一许可列表。驱动读取信道失败时返回 0，避免把无效值当成可回退的信道。STA 回退时重新核对有效 IPv4、HE20 和所关联 AP 的信道。SoftAP 检查自身就绪状态和实际信道，不要求已有客户端重新关联。
- 设备处理 `BAND_PREPARE` 和 `BAND_CONFIRM` 时会核对实际关联。模型复现了射频在信道 6、STA 仍关联信道 11 的错误准备。修复后，未就绪或所关联 AP 的信道不符时返回 `TB_STATE`，保留原阶段。切换后还要同时核对射频信道、关联信道与候选信道。SoftAP 获取站点列表失败、列表为空、存在不支持 11ax 的站点或最弱信号为 −81 dBm 时均拒绝确认。全部支持 11ax 且最弱信号达到 −80 dBm 时允许确认。
- `link_service_task` 只为有效的 PING 请求采集诊断。主机测试依次送入分片写请求、空轮询、读请求、非空 PING 和带响应标志的 PING，均未触发诊断读取。随后一次合法 PING 读取五项数据，返回的 8 字节逐字节匹配。空轮询仍清理到期分片与序号，每轮仍检查对端连接是否过期。

从仓库根目录执行 `python -B firmware/probe-c5/tools/test_core.py`，C 自检和 **99/99** 项 Python 测试通过。主机模型还验证了两端较差评分改善 9 分时拒绝、改善 10 分时接受，PREPARE 满 5 秒后拒绝提交，驻留满 30 秒且样本年龄恰为 30 秒时允许再次准备。回退测试覆盖 HE20 丢失、驱动查询失败、租约释放和到期。

本机证据位于 `build/p4-timing-20261225/`。主机最终回归见 `qa/.qa-evidence/007/`。AP、STA 的 `project_description.json` 均记录 ESP-IDF `v6.1.1` 和目标 `esp32c5`。`probe_core`、`probe_wifi`、`probe_service`、`probe_dap` 四个组件在两种配置下均生成静态库。AP 全量构建在 `main/board_profile.h:42` 因静态引脚未填全而失败，STA 仅构建组件。修正关联信道校验后，两种角色都重新编译并链接了服务组件。分别见 `ap-build.log`、`ap-final.log` 和 `sta-final.log`。未绕过编译保护，未执行实机切频或回退。

## 2026-12-25 Wi-Fi 事件期限与 DAP 批命令

主机模型使完成事件先于定时检查到达。单轮扫描在 5,000 ms 完成时接受，5,001 ms 时丢弃。停止扫描失败后，迟到的成功回调也无法恢复已过期的结果。STA 关联后 9,999 ms 收到地址时就绪，10,000 ms 和 10,001 ms 时拒绝迟到地址并安排重连。已就绪的 STA 可以正常续租。

修复前，SWD 子段用完 250 ms 后仍可能切换 SWDIO 方向，ExecuteCommands 也可能继续执行 Connect。修复后，模型在 249,999 µs 时正常执行，在 250,000 µs 时停止后续操作并释放 SWD。另用一次 RDBUFF FAULT 检查未到期时仍能正确定位后续 INFO。Arm 解析器通过 2,066 个已接受输入的响应边界检查。

ESP-IDF v6.1.1 在 AP 和 STA 配置下复核了 `probe_core`、`probe_wifi`、`probe_service` 和 `probe_dap`，最后重新编译两端的 `DAP.c` 并链接静态库。构建日志位于 `build/p4-timing-20261225/functional-qa/`。完整应用仍缺少已确认的静态板级配置。未烧录、切频或操作实体目标。

12 月 26 日独立导出提交范围后，C 自检、Python **90/90** 和安装版 pyOCD 0.46.1 **7/7** 通过。上节工作区 **99/99** 中另外 9 项依赖本地直连模型，不计入经 P4 的验收。实机运行的是已验证的 AP 和 STA v6 应用。最后保留的两份 4 MiB 整片读回来自 v5，单独恢复整片会回到旧版。

## 2026-12-26 扫描超时后的重试

主机模型在单轮扫描超时后立即再次请求扫描。修复前，驱动还未通知上次扫描结束，固件就启动了新扫描。修复后，迟到的 `WIFI_EVENT_SCAN_DONE` 不再触发读取新一轮的结果，等待期间 STA 仍可重连。如果回调在 `esp_wifi_scan_stop()` 返回前到达，下一次请求可立即启动扫描。若驱动始终未送达回调，新扫描保持 `TB_BUSY`，Gateway 的 `scanForBand` 在 30 秒后报告超时。

ESP-IDF v6.1.1 在 AP、STA 两种配置下均重新编译并链接了 `probe_wifi`。日志见 `build/p4-timing-20261225/functional-qa/` 下的 `ap-wifi.log` 和 `sta-wifi.log`。未生成新整机镜像，未在板上测试这一时序。

## 2026-12-26 混合网络下的选频与回退

**主机测试。** `test/c5.test.ts` 覆盖同一信道多条记录、漏检扣分、个人和企业认证混合、不可选信道、−80 dBm 边界、改善门槛、样本过期、原链路变化及单端失败后的在途请求。过去第二端只按 RSSI 预选，交换设备次序可能改变选择。现在两端都按完整分数筛选，等待另一端和测量当前链路的时间计入样本年龄。

本机另用固定种子 20261226 生成 1,500 组双 STA 扫描，每端 1–16 条记录。当前链路固定为 −70 dBm、零丢包和零 RTT 罚分。逐对枚举同信道记录并比较得分，再交换两端和记录顺序，共 3,000 次决策均与 Gateway 一致。按原始场景计，440 组达到切换条件，747 组没有共同合格候选，313 组改善不足 10 分。运行 `node build/p4-flash-20261226/mix.mjs` 可在保留本机脚本时复算。

**C5 组件。** 主机复现了 CONFIRM 后关联从 40 回到 6，首次 FINALIZE 仍成功的问题。修复后，实际关联或射频信道不符、网络未就绪、丢失 HE20 或 RSSI 低于 −80 dBm 都会保留原回退期限。测试还覆盖成功后重复完成、补偿窗口截止和超时回退。ESP-IDF v6.1.1 在 AP 与 STA 配置下均重新编译并链接了 `probe_service`。日志见 `build/p4-flash-20261226/`。

**实机限制。** 当前板上为 AP 和 STA v6。[经 P4 的扫描对照](../../bridge-p4/docs/validation.md#sta-扫描与调试互斥)只看到了已配置网络的信道 6。新版 C5 缺少已核实的静态目标接线，未整机烧录，未实测双端切频或回退。
