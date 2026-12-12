# Chordwork · 和弦

**One conversation. Many agents. Your call.**

Chordwork 是一个面向本地工作的 AI Agent 应用。简单任务在一个对话中完成。复杂项目由用户与主 Agent 一起明确需求，再让不同模型和本机 Agent 工具分工协作。用户可以随时进入任何节点，查看修改、处理审批或调整方向。

**M0 · Pi 接入验证。** 内置运行时已接入 Pi Coding Agent SDK，使用本机模拟模型测试。Web 和 CLI 目前提供只读状态检查。真实厂商连接、任务调度和交互式 TUI 仍待验证或开发。下图为使用示例数据的设计原型。

## 启动开发环境

使用 Node.js 24 与 npm 11，在仓库根目录运行以下命令。首次安装与本地验证都不需要模型密钥。

```sh
npm ci --ignore-scripts
npm run check
npm start
```

在浏览器打开 [本地状态页](http://127.0.0.1:41731)，在另一个终端执行 `npm run cli -- status`。需要纯 JSON 时使用 `npm run --silent cli -- status --json`。按 Ctrl+C 停止服务。端口冲突时，在两个终端设置相同的 `CHORDWORK_PORT` 再启动。

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 构建并启动服务，修改源码后重新运行 |
| `npm run build` | 按 TypeScript 项目依赖编译，再构建 React 页面 |
| `npm run typecheck` | 执行 TypeScript 项目构建检查，生成后端和共享包的类型及代码 |
| `npm run lint` | 检查格式、代码质量和跨包依赖 |
| `npm run format` | 应用 Biome 格式化与安全修复 |
| `npm test` | 构建并在临时回环端口运行集成测试 |
| `npm run check` | 执行 lint、构建和自动化测试，与 CI 保持一致 |

## 试运行 Pi

在根目录执行 `npm run pi:demo`。无需启动服务器或配置密钥。演示使用真实 Pi 会话、脚本化的本机模型响应和内存文件副本。可以看到文件清单、读取、修改和验证四步。演示会核对返回给模型的证据，确认新存档默认音量为 60%，旧存档仍为 35%。这次演示验证工具调用链，模型自主决策能力需要单独实测。

可选的 `npm run pi:probe -- --live` 会向你配置的 Chat Completions 端点发送一次**可能计费**的固定文本请求。只用于有明确授权的连接。先在服务进程的环境中提供 `CHORDWORK_PI_BASE_URL`（含接口前缀，例如 `https://example.invalid/v1`）、`CHORDWORK_PI_MODEL`、`CHORDWORK_PI_API_KEY`。不要把密钥写进源码或提交到 Git。命令不加载项目文件和工具，只报告检查结果。详见[验证范围](docs/modules/runtime.md)。

## 体验设计原型

![Chordwork 工作流主会话中的任务卡片](docs/prototypes/task-cards.png)

在本地浏览器打开 [workspace.html](docs/prototypes/workspace.html)，无需安装依赖。

- 打开「调整默认音量」，点击输入框上方的文件名，查看代码差异。
- 进入「游戏开发」，展开任务卡片，点击「审查配色」模拟采用或退回素材。
- 打开独立对话「阴影贴图的原理」，选择「转入项目」，在项目中继续同一段对话。

## 设计原则

- **用户决定需求。** 主 Agent 先和用户确认开发文档，再提交工作流。用户审查并确认当前计划后才执行。
- **节点各自工作，按需共享。** 各节点拥有独立会话和工作区，通过有版本的决定、交付物和结构化消息协作。局部调整只影响实际依赖它的工作。
- **减少不必要的操作。** 系统能可靠处理的上下文整理、兼容性检查和状态恢复由系统完成。涉及需求、授权、预算或工作流设计的决定交给用户。

## 从哪里开始开发

首轮验证内置 Pi 能否独立完成小任务，并在项目服务的权限与预算控制下协调多个节点。用模拟服务和临时工程验证会话接续、拒绝写入、重试计费、并行隔离与两次确认。真实连接单独测试，按实际结果记录能力边界。

| 文档 | 内容 |
| --- | --- |
| [工程结构](docs/05-工程结构.md) | 目录职责、包依赖与新功能的归属 |
| [产品设计](docs/02-产品设计.md) | 使用场景、已确认的决策与首版目标 |
| [开发规格与模块索引](docs/03-开发规格.md) | 架构、共享对象、模块边界与里程碑 |
| [运行时与接入](docs/modules/runtime.md) | Pi SDK、模型 API、本机 Harness 和客户端协议 |
| [验收用例](docs/modules/acceptance.md) | 分阶段验证的预期行为 |
| [浏览器界面](docs/modules/gui.md) | 交互原则、原型范围与限制 |
