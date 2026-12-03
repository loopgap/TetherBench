# wireless-console 分支验证记录

执行日期：2026-11-29。产品版本保持 `0.0.1-alpha`，未修改 `VERSION`。本轮测试改进提交为 `31b312e`（`test: expand firmware and transport validation`），基于 `94766b7`。

## 本轮可验收范围

已验证主机回归入口、C5/P4 固件构建，以及已有 Gateway/P4/AP/STA 链路的身份、会话、DAP INFO 和重连。本轮没有配置目标 MCU 引脚、烧录固件、上传 OTA、激活候选镜像或改变电脑网络连接。目标调试、实际总线事务、原生 USB 枚举和掉电恢复仍需独立验收。

验证期间其他协作者持续更新 Gateway、控制台和测试。为保护这些改动，本轮提交只包含测试入口、P4 队列回归及相应文档；未暂存或提交其他协作者的文件。以下区分独立提交和包含并发改动的工作区，测试数量不能混用。

## 已修复的测试缺口

- CI 原先未运行 `npm ci`。在仓库之外解包基础提交、不提供 `node_modules` 时，检查因找不到 `tsc` 失败；安装锁定依赖后通过。CI 现先安装依赖，并覆盖 `wireless-console` 的 push、原有分支和 PR 触发。
- C5 的 `test_core.py` 原先逐个调用部分 Python 测试，遗漏 client、端口选择和 provision 用例。现使用完整 `unittest discover`，保留独立 pyOCD 传输检查，并把 C5/P4 主机回归加入现有 CI job。配置测试使用已有工具依赖 `cryptography`；CI 固定为本机已验证的 `48.0.1`。
- OpenOCD 检查原先引用不存在的 `main/probe_core.c`，并缺少组件头文件路径和 GPIO 测试替身，已实际复现编译失败。现使用组件路径，并在主机 stdio 测试程序内提供 GPIO 状态替身。
- P4 队列新增正式回归：16 个操作被接收，第 17 个返回 `p4_queue_full` 且未产生额外写入；排空后仍可继续请求，在途操作最多一个。

## 本次执行结果

环境为 Windows、Node.js `24.15.0`、npm `11.15.0`、Python `3.14.3`、MinGW GCC 和已安装的 ESP-IDF `v6.1.1`。工具位置见[本机开发环境](environment.md)。

| 检查对象 | 执行入口或条件 | 结果与边界 |
|---|---|---|
| 独立提交 `31b312e` | `git archive` 解包，只复用已安装且 lockfile 一致的隔离依赖；执行 `npm run check` | 类型检查、Web 构建、85/85 Node 测试通过，不依赖其他协作者的未提交源码 |
| 当前工作区 | `npm run check`；执行前后比较 186 个源码及配置文件的 SHA-256 | 类型检查、Web 构建、203/203 测试通过，0 失败、0 跳过；检查期间这些文件未变化。包含其他协作者的未提交内容 |
| 隔离依赖及完整主机流程 | 仓库外临时副本执行 `npm ci`，再执行 Node、C5 和 P4 检查 | 安装 25 个锁定包；工作区隔离快照的 201 项 Node 测试及 C5/P4 回归通过。随后新增的控制台测试已由上述 203 项检查覆盖 |
| C5 可移植回归 | 带 `cryptography` 的 IDF Python 执行 `firmware/probe-c5/tools/test_core.py`；独立提交和工作区快照均执行 | 7 组 C 编译/执行检查、4 项 pyOCD 传输测试、41 项 C5 Python 测试通过。C 回归涵盖 OTA、目标转发、TBLK、Wi-Fi 扫描、SPI 链路与 DAP；不证明真实 GPIO、签名验证或掉电恢复 |
| P4 主机回归 | `python -m unittest discover -s firmware/bridge-p4/tests -v`；独立提交和工作区快照均执行 | 11/11 通过，包含 C 帧处理、CRC、分帧、超时、断连恢复和 HIL 工具替身 |
| 已安装的 pyOCD | 本机隔离环境执行 `firmware/probe-c5/tools/test_pyocd_installed.py` | pyOCD `0.46.1`，2/2 通过；使用本机 responder，模拟 IDCODE 不是目标芯片证据 |
| 已安装的 OpenOCD | 设置 `OPENOCD` 后执行 `node firmware/probe-c5/tools/test_debug_backend.ts` | `v0.12.0-esp32-20260831` 完成 18 次命令交互并到达 Interface ready；观察到 64 次 Windows WSA 10035 空 socket 轮询告警。只验收初始化，不宣告传输无告警或目标调试通过 |
| 固件构建 | 激活 ESP-IDF `v6.1.1`，在隔离副本分别构建 C5 STA、AP/peer 和 P4 HS | 三种配置全部构建通过；没有烧录。镜像大小见下文 |
| 工具与格式 | PowerShell Parser、Python AST、修改的 C 测试文件 clang-format、CI YAML 解析、`git diff --check` | 3 个 PowerShell 脚本、25 个 Python 文件及其余所列检查通过；未运行 GitHub Actions 远端执行器 |
| 真实浏览器 | computer-use 浏览器入口及备用应用控制 | 未完成。浏览器访问服务不可用，备用应用控制授权超时；桌面和手机实际显示、焦点及视觉布局不能据 DOM 测试宣告通过 |

C5 构建输入来自现有 `.local/profiles/sta/` 和 `.local/profiles/ap/`，只将所需配置和 TLS 文件复制到隔离副本，未覆盖当前工作区凭据。STA 的 `TB_WIFI_AP/TB_PEER_ENABLED` 为 `0/0`，AP/peer 为 `1/1`。复制后刷新输入时间，各自使用独立构建目录。P4 显式指定 `TB_BRIDGE_USB_PORT=high`，复用已存在的 TinyUSB 组件缓存；该设置不证明本轮重新测量了 USB 协商速度。

首次 C5 构建的 ccache 进程停滞，核对进程归属后仅终止该隔离构建，改用 `idf.py --no-ccache` 成功构建。未清理其他协作者的构建目录，也未安装新 SDK。最终镜像大小为：

| 配置 | 应用镜像字节数 | 应用镜像十六进制大小 |
|---|---:|---|
| C5 STA | 1,198,064 | `0x1247f0` |
| C5 AP/peer | 1,220,192 | `0x129e60` |
| P4 HS | 273,808 | `0x42d90` |

## 本轮真实链路复验

使用已配对且固定身份的 AP/STA 配置，从本机 `COM10` 业务口进入 P4；所有 C5 请求都经 P4 路由，工具显式禁用电脑直连 C5 Wi-Fi。入口为 `firmware/bridge-p4/tools/hil-chain.ts`，运行 1000 轮并使用现有 pyOCD 隔离环境，未提供 OTA 上传参数。运行前确认两台 C5 空闲、目标总线引脚未配置、无待启动 OTA。

身份与角色、STA HE20、INFO/OTA 状态/CONFIG、租约独占/续租/释放、DAP INFO、TCP 调试适配、保留引脚拒绝及业务串口断开重连均通过。结束时确认两台设备的租约已释放。pyOCD 读取协议版本 `2.1.2`、1024 字节包，`targetIo=false`；没有向目标发出 CONNECT、SWD 或复位命令。

| 本轮样本 | 数量 | 中位数 | P95 | 最大值 |
|---|---:|---:|---:|---:|
| P4 PING | 1000 | 4.813 ms | 5.260 ms | 505.293 ms |
| 经 AP/STA 的 DAP INFO | 22 | 435.709 ms | 512.680 ms | 552.572 ms |

这些是本轮控制请求的延迟样本，不是目标 SWD 时序或有效负载带宽。本轮没有重测 USB High-Speed 协商、OTA 上传、OTA 激活、AP/STA 切频或目标事务。

## 后续复跑与验收门槛

完整离线主机检查使用以下入口。`python` 必须指向带 `cryptography` 的环境；本机可使用 [C5 README](../../firmware/probe-c5/README.md) 中已验证的 IDF Python。无需再单独重复运行 C5 `tests/` 的 discover。

```text
npm ci
npm run check
python firmware/probe-c5/tools/test_core.py
python -m unittest discover -s firmware/bridge-p4/tests -v
```

OpenOCD 和已安装 pyOCD 的互操作检查按[调试后端说明](../../firmware/probe-c5/docs/debug-backends.md)单独选择环境。固件构建按各工程 `tools/build.ps1` 激活支持的 IDF；AP/STA 输入不得覆盖其他协作者正在使用的配置。硬件复验遵守[协作规则](collaboration.md)，重新核对身份和端口，不把本次 COM 号当作通用配置。

下一步需分别取得实际浏览器验收、远端 CI 结果、授权目标 MCU 的 SWD/GDB 与 UART/SPI 事务、目标 bootloader 的安装/续传/掉电回滚、P4 原生 CMSIS-DAP v2 USB Bulk 与 Windows USB/IP VHCI 枚举，以及板级电气、SPI 误帧率和有效带宽证据。这些条件尚未满足，不能标记整机功能或发布验收完成。

原始输出和源码校验清单保留在本机忽略目录 `build/branch-validation-20261129/`。未提交凭据、私钥、构建产物或原始日志；没有推送远端、变更版本、创建标签或发布。
