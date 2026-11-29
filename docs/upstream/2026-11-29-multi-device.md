# 多设备调度的上游依据

查阅日期：2026-11-29。本轮本机运行时：Node v24.15.0；没有升级工具链或引入依赖。

1. Node.js 官方 `timers` 文档：<https://github.com/nodejs/node/blob/main/doc/api/timers.md>。定时器回调不保证精确时刻或顺序。因此 C5 和 P4 排队项除定时器清理外，还在真正开始执行前核对入场期限。回归使用模拟时间验证，不用阻塞等待代替测试。
2. Node.js 官方 `AbortController` / `AbortSignal` 文档：<https://nodejs.org/download/release/latest-v24.x/docs/api/globals.html#class-abortcontroller>。取消原因通过 `signal.reason` 传播；注册前检查已取消状态；使用一次性监听器，并在派发、过期和关闭时移除。这里只把取消用于尚未发送的操作，不将取消等同于撤回已经执行的硬件事务。

上述文档是运行时语义依据，不是设备实测或性能证据。FIFO、公平轮转、队列容量和恢复退避均由本项目实现及专项回归验证；没有据外部算法介绍宣称性能提升。
