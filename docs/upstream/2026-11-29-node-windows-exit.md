# Windows Node 退出的上游依据与本机对照

查阅与实测日期：2026-11-29。状态：**下述独立运行时场景已验证；此前 STA 恢复客户端与测试子进程中断的原因仍待验证**。

- Node 官方 PR：<https://github.com/nodejs/node/pull/61999>，`src: fix libuv assertion on windows`。其回归场景是在 loopback HTTP 重定向请求失败后调用 `process.exit(0)`；实现阻止任务调度器关闭后继续添加延迟任务。此依据适用于该具体场景，不能仅凭相同退出码归因其他事故。
- 官方 Node 24.20.0 发布记录：<https://nodejs.org/en/blog/release/v24.20.0>，包含上述修复，提交 `05ec9c4771`。这里只确认该版本包含修复，不声称它是最新版本或所有 Windows 退出问题均已修复。
- 便携包和校验：<https://nodejs.org/download/release/v24.20.0/SHASUMS256.txt>。本机下载 `node-v24.20.0-win-x64.zip`，SHA-256 为 `6cac9ffbca8f6a47091e4b5c772e0606049c3871cb67d900c0cedde630e545ba`，与官方文件一致。未安装到全局目录、修改全局 PATH 或升级项目依赖。

本机对同一份无硬件、仅绑定 `127.0.0.1` 的脚本各执行一次：当前 Node 24.15.0 实际以 signed `-1073740791` / unsigned `3221226505` / `0xC0000409` 退出，stderr 为 libuv `async.c:76` 的 `UV_HANDLE_CLOSING` 断言；临时 Node 24.20.0 退出 0、stderr 为空。新增 `firmware/bridge-p4/tools/diagnose-node.ps1` 在两个版本下均保留启动记录、输出与真实退出状态。测试中的显式 `process.exit(-1073740791)` 只验证状态记录，与此次真实断言分别记录。

证据位于忽略目录 `build/diagnostics-20261129/upstream/`：`node-61999.json`、`node-24.20.0-release.json`、`SHASUMS256.txt`、`portable-verification.json`、`exit-after-fetch.cjs`、`version-comparison.json` 及两个版本的独立运行目录。原 STA 事故没有原生栈、dump 或能定位到该关闭路径的证据；原测试文件的 13 次有界诊断也没有复现，不能用此次版本对照宣布两项原事故已修复。
