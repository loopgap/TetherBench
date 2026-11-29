# WT9932C5-TINY CH343 排针资料差异

核对日期：2026-11-30，Asia/Shanghai。状态：**官方网页与本地记录的差异已确认，实板针序待核对**。

来源：[Wireless-Tag 官方 WT9932C5-TINY 板卡特性](https://wiki.wireless-tag.com/docs/zh/WT9932C5-TINY/board_features.html)，本次读取 HTTP 200。

| 右排针序号 | 当前官方表 | 本地 `contracts/wt-tiny-pin-profile.md` |
|---|---|---|
| 11 | RXD，CH343P 接收 | TXD |
| 12 | TXD，CH343P 发送 | RXD |

该差异不涉及首轮 SWD 的 GPIO8/9。此处不凭网页代替实板/原理图核验，也不直接修改既有 profile。后续接线前须确认实际板卡版本及针序，再对齐本地记录。目标 UART 仍须采用明确的 GPIO profile，不能把这组 CH343 调试串口当目标总线。

本次只读取公开资料，未操作板卡、驱动或串口。具体待办见[剩余功能与人工接线计划](../development/remaining-implementation-todo.md)。
