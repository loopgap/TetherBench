# 2026-12-01 本地整合记录

状态：已完成本地代码整合和主机验收、P4/C5 备份及获准刷写，并通过 P4→AP PING/INFO、双 C5 预检、STM32F405 只读 SWD 实测和串口重连复验。两块 C5 在线版本均为 `0.0.1-alpha`，AP/STA 身份和角色正确，STA 实际协商 HE20；目标 23760 B Flash 数据与现有 HEX 逐字节一致，测试后 SWD 配置和租约已释放。远端 `gh` 推送、合并继续搁置。实机状态和后续条件见本文末节。

后端复核补充：本文记录的当时 `npm run check` 为 465/465，提交前复跑为 473/473（见 `build/swd-hil-20261201/workspace-check-before-commit.log`）。两种安装版后端均完成真实 F405 内存读取；首次 600 秒持续验收在约 9 分钟时断开未通过，同日复测 610.197 秒、21 轮、498960 B 逐字节一致并通过，首次断连原因仍待定位。不能将软件通过或单次读取通过写成全功能与长期稳定性已通过，详见末节。

本轮从 `wireless-console` 提交 `83b1aa5` 继续，整合本地 `main` 提交 `28c61f6`。解决合并冲突后保留较新的 TypeScript Gateway/Console、P4 TBLK/HS、C5 OTA journal 和目标 OTA 恢复实现；删除已废弃的 `apps/gateway/server.mjs`，保留 TypeScript 回归入口。根目录 `VERSION` 未修改。

## 已完成的源码工作

- Gateway 目标 OTA 上传在开始和每个目标 RPC 前核对 owner；成功 WRITE 后更新当前本地会话期限，并按 `registry.now()` 的间隔续远端 lease。输入停滞到本地会话过期后，不再发送下一次目标写入，也不会复活旧会话。
- Console 将目标状态缓存按设备和 UART/SPI 协议隔离，保存协议选择草稿；验证 C5/目标 OTA 状态结构和 phase/result 配对；对合法终态分别提示，畸形或非 200 响应保留结果未知恢复提示。会话和路径表使用无原型字典，`constructor`、`toString` 等设备 ID 不再产生继承属性误判；未读取 OTA 状态显示“尚未读取”。引脚失败只读回实际配置，不重放写入。
- C5 OTA 主机回归新增 Flash 读取、`esp_ota_end`、哈希、启动槽、确认和检查点保存失败注入，覆盖句柄释放、FAILED/VERIFIED 持久化、激活失败重试和重启恢复。UART 目标 OTA 继续复用发送完成后的同一有界缓冲区，并用非均匀最大块数据核对目标模型内存。
- C5 主机入口新增真实 `probe_dap.c` 包装层测试，覆盖未配置 SWD 的访问门控、配置读取失败、250 ms 期限超时后的 SWD 释放/DAP 重置和后续恢复。它只验证主机替身，不替代实体 SWD。
- P4 `link_round_trip()` 按发送准备和 READY 等待后的剩余预算等待，截止时刻不再发 SPI 请求；已就绪但超期报告 `TIMEOUT`，只有链路确实未就绪或断开才报告 `OFFLINE`。新增 READY、未 READY 和轮询边界回归。P4 CMake 从根 `VERSION` 设置 `PROJECT_VER`。
- 协议、ADR、C5 目标 OTA 文档统一为：有效 journal 只允许恢复同一 UART/SPI 协议；存储故障时所有 PINS 请求返回 `BUSY`；FAILED journal 继续保留锁，安全恢复策略仍待明确。

## 验收证据

| 范围 | 命令或记录 | 结果 |
|---|---|---|
| Gateway、Console、Simulator、contracts | `npm run check` | Node 24.15.0；类型检查、Web 构建和 451/451 测试通过；实测后复跑退出 0，结果相同，日志为 `build/swd-hil-20261201/workspace-check-after-hil.log` |
| Console 定向回归 | `node --test test/wireless-console.test.ts` | 61/61 通过；覆盖协议缓存、特殊设备 ID、空状态、合法终态和未知响应 |
| Gateway/C5 定向回归 | `node --test test/c5.test.ts` | 30/30 通过；覆盖目标 lease 续期、过期 owner 和上传状态边界 |
| C5 主机入口 | `CC=D:\mingw64\bin\gcc.exe` 配合 `firmware/probe-c5/tools/test_core.py` | 退出 0；生产 DAP 包装层、OTA/核心/链路 C 检查、2066 个 DAP fuzz 输入、7/7 传输、49/49 Python 通过。原始输出：`build/integration-20261201/c5-core-final.log` |
| C5 OTA 失败注入 | `gcc -std=c11 -Wall -Wextra -Werror -O2 ... tests/ota_test.c` | 通过；原始输出：`build/integration-20261201/ota-focused-final.log` |
| P4 主机回归 | `python -m unittest discover -s firmware/bridge-p4/tests -v` | 11/11 通过；原始输出：`build/integration-20261201/p4-tests-final.log` |
| P4/STA/AP 固件构建 | ESP-IDF v6.1.1，隔离快照内 `idf.py --no-ccache build` | 三项均成功，版本 `0.0.1-alpha`；P4 超期分类修复后再次构建；结果、输入哈希和日志在 `build/integration-20261201/` |
| 浏览器模拟 | 本机模拟 Gateway、五个探针；内置浏览器 | `constructor` 特殊设备 ID 可进入、获取和释放会话；OTA 未读取显示“尚未读取”；释放后更新控件禁用。视口检查和浏览器日志无错误沿用本轮复核记录 |

固件镜像摘要：STA `7d200e0b389842a060316d6d2be3b2982686c0d9e8a5448beee3c8c7dd7228bf`（1198240 B），AP `f354f87d14a97a32dc7b29800bc73c81091ed404f6f9a11b8550f54b6d8e8407`（1220368 B），P4 HS `6b2042ea74460b409c328403b35f68ed4f59506c32f1a6bf263a5535c3c263eb`（273984 B）。构建输入与镜像留在忽略目录，没有把 SDK、证书、私钥或生成目录加入 Git。

## 仍未闭环

- P4 已安装工作区镜像，本轮隔离构建的 AP/STA C5 镜像均已安装，双 C5 预检、STM32F405 只读 SWD/HEX 比对、20 轮 PING 和串口重连复验通过。目标 GDB 调试、Flash 写入、UART/SPI/I2C 真实事务、目标 bootloader、受控掉电和回滚仍未验收。
- 未验证 Gateway 的真实 TLS loopback、浏览器文件选择/上传和 OTA 激活；浏览器结果使用模拟 Gateway，不能作为硬件证据。
- AP/STA 切频补偿、P4 原生 CMSIS-DAP USB 枚举、USB/IP VHCI 和 Hosted C5 仍按各自待办推进。
- C5 `FAILED` journal 的安全恢复条件尚未确定，因此保留锁和 `ABORT` 的现有拒绝行为；没有通过清 journal 绕过 UID、状态或存储故障校验。

## 2026-12-01 实机探查、C5 恢复与只读 SWD 实测

本次实机探查由主代理独占串口完成，两名子代理仅审查源码和本地证据。原始记录保存在忽略目录 `build/swd-hil-20261201/`，没有更改电脑网络。初始枚举为 COM7、COM8、COM9；P4 更新后，业务 CDC COM10 恢复，四路端口均枚举：

| 端口 | 本轮确认的芯片或接口 | 物理身份 |
|---|---|---|
| COM7 | CH343；esptool 确认 ESP32-C5HF4 v1.0、4 MiB Flash | BASE MAC `d0:cf:13:e7:8a:98`；刷后 INFO 确认 AP |
| COM8 | ESP32-C5HF4 v1.2、4 MiB Flash；USB Serial/JTAG `303A:1001` | BASE MAC `cc:68:c7:2d:aa:b4`；刷后 INFO 确认 STA，连接 STM32 |
| COM9 | ESP32-P4 v3.2 USB Serial/JTAG | MAC `80:f1:b2:d7:2b:b4`；不是 TBLK 业务口 |
| COM10 | P4 业务 USB CDC `303A:4001` | USB 序列号 `123456`；用于 P4 TBLK 请求 |

P4 原 `ota_0` 应用头为 `esp32-lab 1.2.1`、ESP-IDF `v6.1.1`。这只证明该槽的内容，不能仅凭分区表声称它当时正在运行。用户明确批准完整备份和替换后，已读取 16 MiB 全 Flash 到 `p4-full-flash-before.bin`，SHA-256 为 `F952668E101B27133541C3B0218EBAF772A561A6BB88F802E0892AB402C44E41`；随后按 DIO、80 MHz、16 MiB 写入 bootloader `0x2000`、分区表 `0x8000` 和应用 `0x10000`，每段哈希验证成功。实际写入应用为 `firmware/bridge-p4/build/tetherbench_bridge_p4.bin`，273872 B，SHA-256 `D5A3FB1D7CF2B9AC8CE305FF4E91A84D2E890E546844AE6CB3EB908024581359`；它与前文隔离构建的 273984 B 镜像不同，不能混用两份证据。

COM10 恢复后、C5 恢复前，`hil.py --port COM10 --timeout 12` 多次收到明确的 `OFFLINE`。源码中该结果对应 P4 SPI 初始化失败，或首次请求传输前未取得 AP IRQ ready，不能证明接线有误。恢复 C5 前最后一次 `--timeout 6` 运行收到的是主机 CDC 超时，按结果未知处理，没有继续重放 RPC。C5 刷后 PING/INFO 已成功，后续只读 SWD 实测见下文。

### 两块 C5 的刷写前 Flash 证据

刷写前，两块板卡各完成 4194304 B 全 Flash 只读备份。备份和摘要如下；文件含本机设备数据，仅保存在忽略目录，不提交：

| 端口 | 备份文件（相对于实机记录目录） | SHA-256 |
|---|---|---|
| COM7 | `c5-com7-full-flash-before.bin` | `07EEE006C2354BA0182D76288BD7BC6E2DDD2F803B53E39FD4FBCD3EC34AF23C` |
| COM8 | `c5-com8-full-flash-before.bin` | `BB4A788835DC49CA45B31F5E4A5CD1A9D0881392180C42FAAA29333949579679` |

从完整备份校验分区表 MD5，并按本机 ESP-IDF 6.1.1 的 OTA 选择规则核对启动数据：两块板卡的首份 OTA 记录均为 `sequence=1`、`state=VALID(2)`，序列 CRC 匹配；第二份记录为空。备份时它们的启动配置均选择 `ota_0 @ 0x20000`，不是历史 TetherBench AP/STA 日志中的状态。

- COM7 `ota_0` 是 `esp32-lab 1.2.1`，编译于 2026-11-30 16:05:49；`ota_1` 全部为 `0xFF`。
- COM8 `ota_0` 是 `esp32-lab 1.2.1`，编译于 2026-11-30 16:12:42；`ota_1` 仍有 2026-11-28 的 `tetherbench_probe_c5 0.0.1-alpha`，但未被当时的启动记录选中。
- 三份非空槽镜像经本机 esptool 5.6.0 离线检查，checksum 和 validation hash 均有效。启动数据确认的是配置选择，不代替新应用的在线 INFO。

恢复前发现了固件身份与预期服务不一致；没有证据要求改动已给定的接线或 SPI 引脚映射。P4 依赖 AP 上的 TetherBench SPI 服务，恢复正确应用后已完成下述 SPI 和无线预检。备份解析结果在 `c5-backup-inspection.json`。

旧 C5 分区表把 `0x3E0000..0x3FFFFF` 标作 coredump，当前工程把前 64 KiB 用作 `ota_journal`。但原始字节实际仍包含有效 NVS v2 页、`update`/`target` namespace，不能依据旧标签擦除。使用本机官方 `nvs_parser.py` 离线核验的页 CRC 全部匹配，未找到有效 Written `job` 父条目；这不能替代运行固件读回 OTA/目标状态。详情在 `c5-existing-journal-inspection.json`。本轮未显式格式化、擦除或清除该 journal 分区，也不以清记录绕过 FAILED 状态或资源锁。新应用启动时，官方 NVS 可能执行自身恢复和标记，不承诺启动后逐字节不变。

### C5 安装与预检结果

已核对前文隔离 AP/STA 构建的所有已记录生产编译输入哈希；与当前源码一致，后续差异仅为文档和主机测试。两份隔离配置的角色宏、TLS 文件与各自存档 profile 一致。安装镜像为 AP 1220368 B、SHA-256 `F354F87D14A97A32DC7B29800BC73C81091ED404F6F9A11B8550F54B6D8E8407`，STA 1198240 B、SHA-256 `7D200E0B389842A060316D6D2BE3B2982686C0D9E8A5448BEEE3C8C7DD7228BF`。本轮未重新构建这两份镜像。

用户确认后，已按本地 `c5-install-candidates.json` 的 MAC、角色、三段文件路径和摘要完成安装：COM7/AP 于 2026-12-01 17:21:03、COM8/STA 于 17:22:57（均为 Asia/Shanghai）完成，两个命令均退出 0。各写入 bootloader `0x2000`、分区表 `0x8000`、应用 `0x20000`，三段数据均经 esptool 写入哈希校验并完成 RTS 复位。日志和结果保存在 `c5-restore-01/`。写入及其扇区擦除范围不覆盖 NVS `0x9000..0xEFFF`、PHY、`ota_1` 和 `0x3E0000` journal，未执行全片擦除或显式清 journal。生成的 `ota_data_initial.bin` 已排除，未擦写 `0xF000..0x10FFF` 启动数据。

共用 `.local/device_config.h` 仍为 STA 配置，`build.ps1` 只校验 C5 芯片型号，不能核验角色；后续重建 AP 须继续采用角色隔离的输入和输出。

刷后 `c5-restore-01/p4-ap-first-hil.log` 记录了成功的 AP PING 和本地 INFO：AP 身份为 `c5-d0cf13e78a98`，版本 `0.0.1-alpha`，`linkProfile=1`、`wifiReady=true`、信道 6。电脑已通过 P4 CDC 和 AP SPI 完成本地 RPC，恢复前的 `OFFLINE` 阻塞已解除。

随后 `preflight-after-c5-restore.log` 记录 `result=passed`、`mode=preflight-only`。通过 `p4-local` 核对 AP `c5-d0cf13e78a98`，通过 `p4-peer` 核对 STA `c5-cc68c72daab4`，身份和 AP/STA 角色均匹配；STA 报告 `he20=true`、PHY 6、信道 6。两端均为 `leaseActive=false`、`bandStage=0`、`pendingBoot=false`，C5 自更新 OTA phase 为 0；SWD、UART、SPI、I2C 四组 CONFIG 均为 `count=0`、`hz=0`、四脚全 `-1`。目标 OTA journal 的完整状态仍须专门查询；本次预检未执行目标 I/O、DAP 适配器或 USB 协商速度检查。

已新增只读 STM32F405 SWD 验收入口 `firmware/probe-c5/tools/hil_swd.py` 及离线回归 `firmware/probe-c5/tools/test_hil_swd.py`。它使用现有 CMSIS-DAP TCP 适配器，执行 INFO、SWD 初始化、DP/AP 身份读取、CPUID、DBGMCU、UID、Flash 容量、向量表和可选 HEX 逐字节比对；不 halt、reset、写 RAM/Flash，不加载会修改目标状态的 OpenOCD target 脚本。用户现场接线为 **C5 GPIO8→F405 SWDIO、GPIO9→F405 SWCLK**，因此 PINS 必须配置为 `[9,8]`（软件索引为 `[SWCLK, SWDIO]`），先用 1 MHz。

本轮已把 SWD 回归接入现有 `tools/test_core.py`，新增未知响应关闭连接且不 Disconnect/重发、允许的 DP/AP 写寄存器范围和 HEX 重叠回归。标准 C5 主机入口退出 0：C 核心、OTA、链路、生产 DAP 包装层和 2066 个 DAP fuzz 输入通过；传输 7/7、SWD 工具 6/6、其余 Python 49/49 通过。日志为 `c5-core-with-swd.log`，独立子代理审查通过。实体 SWD 的独立实测结果如下。

### STM32F405 只读 SWD 与 HEX 实测

`swd-chain-01.json` 和 `swd-target-01.json` 均记录 `result=passed`。电脑通过 P4 CDC、AP C5 SPI、AP 到 STA 的无线连接和现有 loopback DAP 适配器访问目标。STA SWD 配置 `[9,8]`、1 MHz 并读回后，完成 120 条 DAP 命令；两次同步 session renew 均获确认。读取结果如下：

| 项目 | 实机读数 |
|---|---|
| DP IDCODE | `0x2BA01477` |
| AP0 IDR | `0x24770011` |
| CPUID | `0x410FC241` |
| DBGMCU IDCODE | `0x10076413`；DEV_ID `0x413`，REV_ID `0x1007` |
| Flash 容量 | 1024 KiB |
| 初始 SP / Reset 向量 | `0x20001000` / `0x08000255` |
| UID | 读取到有效 UID；完整值仅保留在忽略的本地证据中 |

以 `D:\Destop\f405_motor\MDK-ARM\f405_test\f405_test.hex` 为基线，对 `0x08000000..0x08005CCF` 的 23760 B 数据逐字节比对，结果完全一致。参与比对的数据 SHA-256 为 `a767900b7a8bebd6bbaacda2c0af2675c5ce545f21d81f22b2120f01f4f9f422`，目标读取数据摘要相同；此摘要针对 HEX 的有效数据。独立审查从实际 DAP 返回数据重建目标 Flash 内容，并另行解析 HEX，确认全部 23760 B 一致。该 HEX 是已有构建产物，不等于当前电机工程源码的新构建。

本次只进行了 SWD 初始化及必要的 DP/AP 配置和目标读取，没有请求 halt/reset，也未写目标 RAM/Flash 或修改电机工程。DAP Disconnect 获确认后，已停止适配器、清空 SWD 配置并读回确认四组全空，释放 lease；另外三组配置在本次实测中始终为空。最终 STA `leaseActive=false`，四组 CONFIG 均为 `count=0`、`hz=0`、四脚全 `-1`。

### SWD 实测后的链路与主机回归

`chain-active-after-swd.log` 记录既有 `hil-chain --cycles 20` 退出 0、`result=passed`：完成 20 轮 PING、AP SPI 保留引脚拒绝、两端 lease 互斥及 renew/release、DAP TCP 适配器检查。顺序模式和分片流水模式各执行 8 条 DAP INFO，两种模式的回复逐字节一致。业务串口断开并重连后，两端身份、四组空 CONFIG 和无活动 lease 再次核对通过；本轮未执行 STA reboot。

本次 20 个 PING 样本的中位时间为 5.046 ms，p95 为 5.293 ms；无线 DAP INFO 仅采集 3 个样本，中位时间为 247.505 ms。这些是本轮应用请求往返时间，不构成长期压力或性能优化结论。USB 协商速度仍未重新测量。

硬件实测后再次运行 `npm run check`，退出 0：TypeScript 检查、Web 构建和 451/451 测试通过，失败、取消和跳过均为 0。原始输出为 `workspace-check-after-hil.log`。

## 后端与持续稳定性复核

用户确认 F405 没有连接外设，按最小开发板处理。接线保持 STA GPIO8→SWDIO、GPIO9→SWCLK，配置仍为 `[9,8]`、1 MHz；NRST 未连接。主代理独占硬件，子代理只处理主机测试和离线脚本审查。

### 软件修复与检查

- 修复 `startDapTcp()` 忽略 `socket.write(false)` 的问题：等待 `drain` 后才继续下一条 DAP，等待期间有 10 秒上限；断开、错误和停止均解除等待。新增五项回归在旧实现下全部失败，修复后通过。
- Gateway 的 OpenOCD 输出改为 `min_timeout 150`，保持普通命令 6000 ms 响应等待；本机启动诊断和真实目标读取均通过，Windows 的 64 次空 socket 警告仍保留。依据和实际耗时见[上游记录](../upstream/2026-12-01-openocd-tcp-timeouts.md)。
- 补齐四种 USB 适配器实际启动、USB/IP IMPORT、配置、bulk、主动停止和会话到期集成检查；UART 额外核对 CONFIG、8N1、波特率重配与未配置时的拒绝，共新增九项。它们是 loopback 和替身检查，不是 Windows VHCI 挂载或真实总线验收。
- `hil_swd.py` 新增 `--duration-seconds 1..1800`，在同一连接上重复完整 HEX 比对，完成最后一轮后再判断时长；失败不重放。标准 C5 主机入口通过，含 SWD 工具 9/9、传输 7/7、2066 个 DAP fuzz 输入及其余 Python 49/49。
- 当轮 `npm run check` 退出 0：TypeScript、Web 构建和 **465/465** 通过，失败、取消、跳过均为 0，测试阶段 8640.8064 ms。原始日志为 `build/swd-hil-20261201/workspace-check-complete.log`。

### 提交前独立复核发现并修复的问题

提交前由三个只读子代理分别复核控制台、固件和文档契约，主代理对每条结论回源码核实，确认以下四处并在提交前修复：

- 控制台引脚视图的新鲜度标签不会自行失效。`deviceControlsState()` 原本只在 `wifi` 视图把 `hasFreshStatus()` 纳入签名，引脚视图渲染后新鲜度过期不会触发重渲染，于是 `设备已读回：` 会一直谎报为当前读数，`writePins` 前的 GPIO 冲突预检也随之静默失效。已把该设备的新鲜度并入签名；新增回归在修复前失败、修复后通过。
- `deviceConnectionState()` 仍用 `transports[device.id] ?? 'wifi'` 读取路由，没有跟随本轮控制台改用无原型字典的改造；`constructor`、`toString` 这类设备 ID 会取到继承属性。已统一改为 `Object.hasOwn()` 判断。
- P4 `link_round_trip()` 在放弃已就绪的链路时留下 `ready_reserved`。本轮新增的预算耗尽判断，以及同函数重写的连接失效判断，都会在 `tb_bridge_link_wait_ready()` 已成功预留后直接返回，既不传输也不释放，使下一条请求跳过中断驱动的 ready 握手、复用过期 IRQ 电平，违背 `bridge_link.h` 声明的“预留只消费一次”。新增 `tb_bridge_link_release_ready()`，三条放弃路径统一释放；`ready-at-deadline` 与 `connection-during-wait` 两个场景断言释放次数，去掉修复后断言失败。
- 文档证据不一致：`remaining-implementation-todo.md` 记录的 P4 隔离构建摘要在 `build/` 全目录中无任何来源，且字节数与同一表格中的 273872 B 自相矛盾。实测隔离快照镜像为 273984 B、`6b2042ea…`，与 `firmware-results.json` 和整合记录一致，已改正并注明它与实际烧录的工作区镜像 `d5a3fb1d…` 不可混用。同时把“最新 465/465”更正为提交前的 473/473，补记同日 600 秒复测通过（`stability-02`：610.197 秒、21 轮、498960 B 一致），并把上游 OpenOCD 记录的状态从仅源码核对更正为已含本机启动诊断与真实目标读取，同时标明 10.025 秒来自纯 loopback 替身、不是硬件测量。
- 提交前复跑 `npm run check`（Node v24.15.0）退出 0：**473/473** 通过，失败、取消、跳过均为 0，含新增的引脚视图新鲜度回归；C5 主机入口退出 0（49 项 Python 与全部 C 检查），P4 主机套件 11/11 通过。原始日志为 `build/swd-hil-20261201/workspace-check-before-commit.log`。固件改动未重新构建 ESP-IDF 镜像，本轮只在主机 harness 上验证。

### 两个安装版后端的真实读取

| 后端 | 实际操作与结果 | 本地证据 |
|---|---|---|
| pyOCD 0.46.1 | 真实 DAPAccess 同步和 deferred 各完整比对 23760 B；分别 85.247 s、83.241 s，含初始化和退出的后端阶段 187.682 s。八次同步续租、Disconnect 及最终资源释放通过 | `pyocd-02-chain.json`、`pyocd-02-target.json`、`pyocd-02-wire.jsonl` |
| OpenOCD v0.12.0-esp32-20260831 | `mem_ap` 真实读取 DP/AP、CPUID、DBGMCU 并转储 23760 B；转储 13.248 s、后端阶段 37.259 s，正常退出及资源释放通过 | `openocd-03-chain.json`、`openocd-03-child.stderr.log`、`openocd-flash-read.bin` |

两者数据摘要均为 `a767900b7a8bebd6bbaacda2c0af2675c5ce545f21d81f22b2120f01f4f9f422`，与既有 HEX 的有效数据一致。pyOCD 未加载高层 CPU 目标，OpenOCD 使用 `mem_ap`；以上不能证明 CPU 控制、GDB、RAM/Flash 写入通过。

### 首次持续测试失败与保全

`stability-01` 要求至少 600 秒，但在比对阶段 541.982 s 断开：22 轮完整比对、522720 B 已一致，第 2153 条 DAP 命令在读取 `0x08005000` 的 64 个字时，2986.781 ms 后收到 TCP EOF。26 次同步续租此前均确认；失败后未发 Disconnect、未清引脚或释放远端租约，没有重放目标请求，只做本地 teardown。原始结果保留为失败，不能写成十分钟通过。

同日复测 `stability-02` 通过：`result=passed`、运行 610.197 秒、完成 21 轮、累计比对 498960 B 全部一致，30 次会话续租均获确认，DAP Disconnect 已确认，`hexComparison.byteIdentical=true`、比对 23760 B、两端摘要均为 `a767900b7a8bebd6bbaacda2c0af2675c5ce545f21d81f22b2120f01f4f9f422`。记录为 `build/swd-hil-20261201/stability-02-chain.json`。它证明该链路可完成一次超过 600 秒的只读比对，不解释 `stability-01` 的断连原因，也不代表长时稳定性已验收。

任务结束且租约到期后，新只读预检确认 P4→AP 能通信，AP 报 RSSI -127，STA 则明确 OFFLINE。AP 最低堆高于前次记录，提示运行状态发生变化，但没有足够证据判断复位、看门狗、供电、无线或具体转发阶段。COM7/COM8 各八秒被动监听均为空。随后分别读取两端 `0x3F0000` 的 64 KiB coredump 区并受控复位：两端与恢复前全 Flash 备份的对应区域完全一致，AP 仍是原有 5376 B 旧 core，STA 全 FF，没有本轮新增 core 证据。没有擦除 core、journal 或安装新固件。

复位后只读预检再次通过身份、角色、HE20、无活动 lease/OTA 和四组空 CONFIG。后续复验增加 `bridge.rpc` 与 `registry.command` 错误元数据，并保持双端控制台被动监听。原始证据统一位于忽略目录 `build/swd-hil-20261201/`；Flash、UID、日志和本机配置不提交。
