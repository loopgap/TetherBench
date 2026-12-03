# 剩余实现修复与验收

日期：2026-11-29，Asia/Shanghai。分支 `wireless-console`；从干净的 `67f72b3` 开始。修复已分别提交为 `1304fe4`（USB/IP）和 `ef4358c`（C5 目标 OTA 恢复）。`VERSION` 保持 `0.0.1-alpha`，未推送、发布或修改系统驱动。

本轮修复三个有失败复现的软件问题，完成受影响主机检查、AP/STA 构建及现有部署的 P4/AP/STA 联调。新的目标 OTA 恢复行为只有主机运行时和构建证据，尚未烧录或在目标板上验证；不能宣布全部硬件功能验收完成。

## 已修复与复现

| 问题 | 根因与修复 | 验证 |
|---|---|---|
| 目标 OTA 在租约释放、到期或 C5 重启后无法恢复 | 服务清空引脚但保留 journal，随后又拒绝所有 PINS，使 STATUS/RESUME/ABORT 返回 STATE。现在仅允许有效 journal 所选的 UART/SPI 重配；其他协议、存储故障和损坏 journal 继续封锁。重配不清锁，后续操作继续核对目标 UID | 修复前聚焦 7 项中 1 项运行时失败：RELEASE 后恢复 UART 返回 BUSY；修复后 7/7，通过 14 组恢复/阶段/存储故障场景。非法配置、P4 资源冲突及 UID 更换仍拒绝 |
| 取消的 USB/IP 串口参数请求仍改动硬件 | SET_LINE_CODING 排在 BUS 后，UNLINK 或断连只删除完成记录，未取消排队的 PINS。现在将请求 AbortSignal 传入控制请求，在队列派发前检查 | 排队取消与断连均不再发送 PINS，波特率保持 115200。已派发的请求不声称可撤销；成功后缓存记录真实结果 |
| 规范非等时 USB/IP 请求被断连 | 仅接收 `number_of_packets=0`，漏掉 Linux 文档的 `0xffffffff`。现在兼容输入 0/-1，RET_SUBMIT 返回 -1；真正等时请求继续拒绝 | 新增控制、批量 IN/OUT 及等时拒绝回归。USB/IP 修复前 12 通过、4 失败；修复后 17/17，包括原有同步/异步逐字节检查 |

目标 OTA 回归从当前生产服务提取实际租约检查、RELEASE、PINS、reap 和保留引脚检查，链接生产 `probe_core.c`、`probe_target_ota.c`。I/O 和 NVS 是明确的测试替身。原静态封锁断言已由运行时回归替代，`test_core.py` 仍经 Python 测试发现执行该 C 模型，没有复制生产判定或删除原目标更新场景。USB/IP 上游依据见[协议核对](../upstream/2026-11-29-usbip-cancel-and-non-iso.md)。

## 本轮实际结果

| 范围 | 结果 | 证据与限制 |
|---|---|---|
| `npm run check`，便携 Node 24.20.0 | 类型检查、Web 构建、418/418 通过，0 失败/跳过/取消 | `build/remaining-acceptance-20261129/npm-check.log`、`npm-check.json`；未修改全局 Node |
| C5 `tools/test_core.py` | 7 组 C 编译执行、7 项标准库 pyOCD 传输、49 项 Python 回归通过 | `c5-core.log`；包括实际服务分支的目标 OTA 恢复检查，不证明电气或掉电恢复 |
| P4 主机测试 | 11/11 通过 | `p4-host.log`；P4 生产源码未改变，复用既有 IDF 构建证据 |
| 已安装 pyOCD 0.46.1 | 7/7 通过 | `pyocd-installed.log`；严格本机 responder，既有旧 deferred 回调限制仍存在 |
| C5 AP 与 STA | ESP-IDF v6.1.1 各构建退出 0 | AP 1220304 B；STA 1198176 B。日志、镜像 SHA-256 在 `c5-builds.json`。仅构建未烧录；SDK 自身的弃用提示保留 |
| 构建输入恢复 | 原本地角色输入逐文件 SHA-256 一致 | `build-input-restore.json`；构建切换后恢复原输入并最后构建 STA，不输出或提交私钥、配置或镜像 |
| P4/AP/STA 只读预检 | 通过 | 固定身份、AP/STA 角色、STA HE20、空闲租约/切频/C5 OTA、四条空 CONFIG。未配置目标引脚 |
| 同一部署的完整 HIL 入口 | 20 轮 PING、租约独占/续约/释放、DAP INFO、TCP 适配器、保留脚拒绝及串口重连通过 | 顺序/异步各 8 条 INFO 字节与顺序一致；真实 pyOCD INFO 为 2.1.2、1024 B、单包在途。见 `hil-chain/` 的 stdout、stderr、exit.json |
| 新内置浏览器页面 | 通过当前真实链路操作 | 新建标签页，连接 COM10、PING、绑定 p4-local/p4-peer、核对双端身份、STA 获取会话、`00 f0` 返回 `00023100`（4 B），释放后命令禁用。断开 P4 后 0 台在线、两卡离线；页面 error/warn 为空。见 `browser-checks.json`、DOM 与 `browser-dap.jpg` |
| 本轮清理 | 通过 | 页面先释放会话、断开 P4，再核对本轮 Gateway 身份并停止；其监听数为 0。原有旧 Gateway 保留，电脑网络未改变；见 `cleanup.json` |

HIL 的顺序/异步 INFO 分别用时 3747.358/3476.655 ms；页面一次能力查询为 432.37 ms。这些是本轮单次观测，不作为性能提升、有效带宽或误帧率结论。预检及 HIL 的诊断父进程均保存真实退出码 0；本轮没有复现上轮首次 PING 的 `GetOverlappedResult: Invalid handle`，也没有证据解释其根因。

当前 Gateway 代码通过真实 P4 业务 CDC 到 AP，再无线中转 STA；HIL 与浏览器专用 Gateway 都禁止电脑直连 C5。设备运行的是原有固件，INFO 中产品版本相同不能证明已部署 `ef4358c`。本轮没有上传镜像、激活更新、重启 C5 或操作目标引脚。较早已通过、且未受本轮修改影响的主导航、移动布局、OpenOCD 模型和 STA 重启时限证据继续保留在原验收记录中，本轮未重复计算为新增测试。

从仓库根目录复跑软件检查（本机 Node 24.20.0 便携目录须先加入当前进程 PATH；不修改全局工具链）：

```powershell
npm run check
$env:CC='D:/mingw64/bin/gcc.exe'
$env:PATH='D:/mingw64/bin;' + $env:PATH
& 'C:/Espressif/tools/python/v6.1.1/venv/Scripts/python.exe' firmware/probe-c5/tools/test_core.py
& 'C:/Espressif/tools/python/v6.1.1/venv/Scripts/python.exe' -m unittest discover -s firmware/bridge-p4/tests -p 'test_*.py' -v
& firmware/probe-c5/.local/debug-venv/Scripts/python.exe firmware/probe-c5/tools/test_pyocd_installed.py -v
```

两角色构建的实际一次性命令为 `./build/remaining-acceptance-20261129/build-c5-roles.ps1`，内部调用工程的 `tools/build.ps1` 激活 IDF、切换并恢复本地输入；该证据脚本不提交为新的产品入口。硬件复跑须重新核对端口所有权及[人工接入条件](target-hardware-acceptance.md)，不能直接将历史 COM 号和空闲状态视为当前状态。已测源码 200 个文件及 18 份证据的 SHA-256 清单在同目录 `checks.json`。

## 文件归属与提交

- USB/IP 子代理唯一写入 `firmware/probe-c5/tools/usbip.ts`、`test/usbip.test.ts`，完成聚焦回归后冻结；提交 `1304fe4` 还包含主代理记录的上游依据。
- 固件子代理唯一写入 `tests/target_link_test.c`、`tests/test_service_policy.py`、`tools/test_core.py`（均在 `firmware/probe-c5/`），完成红/绿回归后冻结。主代理只改 `probe_service.c` 的条件及 `docs/protocol.md`；一起提交为 `ef4358c`。
- USB/IP 子代理独立只读复核目标 OTA 修复；主代理复核 USB/IP 调用方和差异。串口、共享构建、完整检查、浏览器和 Git 均由主代理串行操作，没有接管他人进程或租约。
- 原始证据与临时脚本全部在忽略目录 `build/remaining-acceptance-20261129/`；正式 Node 回归仍只在 `test/**/*.test.ts`，未提交可执行测试副本、SDK、缓存、凭据或构建输出。

## 仍未达到交付条件的内容

| 剩余项 | 必须补齐的条件 |
|---|---|
| 实体 SWD/GDB/Flash、UART/SPI/I2C | 目标板及 MCU 完整料号、板卡版本、实测 I/O 电压、接线、外设协议，以及允许暂停/复位/写 RAM/擦写 Flash 的范围。按[人工接入指南](target-hardware-acceptance.md)验收，不能猜测地址和引脚 |
| 目标 OTA 安装、续传及掉电恢复 | 独立目标 bootloader、目标板型和 Flash 布局、保护/双槽/试启动/回滚实现及实板。C5 同协议恢复修复不能替代目标端实现；还须部署新 C5 固件并验证真实恢复 |
| P4 原生 CMSIS-DAP v2 Bulk 与 Hosted C5 | 当前仓库只有 `firmware/bridge-p4` 和 `firmware/probe-c5` 工程；前者仍为 HS CDC/TBLK。需要各自独立实现及 USB 枚举/驱动验收 |
| USB/IP 系统枚举 | 未找到可直接使用的 `usbip`/`usbipd` 命令。系统存在 MA-USB IP 和 OrayUSBVHCI 服务，不能据服务名称视为兼容 USB/IP 客户端；未启停、安装或配置它们。须明确兼容客户端/VHCI、实验 VID/PID 使用边界，再做系统枚举与工具互操作 |
| 双端切频、纯 C5 电脑直连及新旧固件实体组合 | 需要专门测试环境及逐组合构建来源。当前电脑网络保持不变；相同产品/协议号不能代替实体兼容测试 |
| 电气连续性、时序、误帧率和有效带宽 | 目标夹具、测量设备及明确测量条件；PING、INFO 与标称 USB 速度不足以证明 |
| 历史工具与串口问题 | 上轮 Invalid handle 根因、pyOCD 0.46.1 失败批次旧回调及 OpenOCD Windows 空 socket 告警仍按原记录保留，本轮未修改上游安装包或宣称已修复 |

下一次主动目标验收需先补齐上述目标与电气条件；维护或写操作出现结果未知时停止，不自动重放。统一状态继续维护在[共享看板](implementation-status.md)。
