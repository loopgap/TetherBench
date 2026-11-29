# 控制台开发与产物体积

日期：2026-11-29。控制台保持 TypeScript、原生 ES modules 和现有 CSS，不增加前端运行时框架或打包依赖。后端仍是同一 Node Gateway。

## 日常开发

首次安装使用 `npm ci`；依赖未变化时无需重复安装。

1. 运行 `npm run dev`，完成一次 Web 构建并启动 loopback Gateway。
2. 修改控制台 TypeScript 时，另开终端运行 `npm run dev:web`。TypeScript 自带 watch 仅在输入变化时重编译；浏览器刷新后读取新文件。HTML/CSS 原文件由 Gateway 提供，修改后刷新即可。
3. 后端改动需要重新启动 Gateway。纯软件开发可在先执行 `npm run build:web` 后使用 `node --watch apps/gateway/server.ts` 自动重启；这会丢失内存会话并关闭适配器，硬件验收期间使用固定进程 `npm run dev`，不要开启后端 watch。
4. 合并前运行 `npm run check`；其中 Web 构建、类型检查、交互回归和产物预算一起检查。不要让多个对话同时重建 `build/console/`，由负责集成的对话执行最终构建。

`dev:web` 仅提供显式的增量构建命令，不改变现有 `dev` 的生命周期。

设备操作以设备 ID 独立占用，允许一台上传时操作另一台；发现与 P4 连接管理仍与本页设备操作互斥，双端切频同时占用双方。续租按设备并发，迟到响应只更新原设备；上传进度按设备和更新类型保存。队列、恢复和专项验证见[多设备操作](multi-device.md)。

## 体积预算

`test/console-budget.test.ts` 读取实际 `build/console/` JavaScript、HTML 和 CSS，随 `npm run check` 执行：

| 项目 | 上限 |
|---|---:|
| 所有 JavaScript | 96 KiB |
| 所有首屏资源合计 | 160 KiB |
| 各资源独立 gzip 后的合计参考值 | 40 KiB |

构建目录只应含浏览器 JavaScript，不生成 source map、声明文件、凭据或 SDK。预算包含输出目录的全部 JavaScript；新增模块仍需同步 Gateway 的静态路由及模块导入。

2026-11-29 本机实际输出：JavaScript **67453 字节**，含 HTML/CSS 合计 **105717 字节**；独立 gzip 参考合计 **30790 字节**。Gateway 当前不启用 HTTP 压缩，gzip 数值仅用于比较产物复杂度，不是实际网络传输量，也不是加载时延测量。

预算为当前轻量控制台保留明确余量，不是生产性能最优值。确有功能需要突破时，应先核对新增代码和资源，再明确调整预算；不要增加打包器或删除功能以单纯满足数字。
