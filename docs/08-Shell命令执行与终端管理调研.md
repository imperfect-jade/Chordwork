# Shell 命令执行与终端管理调研

单 Agent 阶段已确认首版支持前台命令和后台任务。已核对公开文档、源码和仓库锁定的 Pi 1.10.0，在 Windows 做了独立工具实验。Windows 前台 PowerShell 已接入 Pi 与 MXC。后台任务、Linux Bash、进程输入和跨端提问仍在规划中。

2026-12-16 补充了 [Git Bash 与 MXC 兼容性实测](19-Git-Bash与MXC兼容性实测.md)。Git for Windows 2.49.0 的 Bash 无法启动。2.98.0-rc2 便携版及安装版在调整工具路径与临时目录后均可执行前台任务。当前产品仍使用 PowerShell，后续按[Git Bash 优先重构指南](20-Git-Bash优先重构指南.md)实施。

[运行时](modules/runtime.md) · [权限与审批](modules/policy.md) · [沙箱选型](06-沙箱实现调研.md) · [文件恢复现状](modules/files.md#按轮恢复与历史检查点)

## 1. 建议先让一个真实工程跑起来

用户在 Web 中要求「启动开发服务器，再跑测试」。理想情况下，服务端只启动一次开发服务器。用户能看到启动输出，Agent 可以在服务就绪后继续测试。用户关闭网页，稍后用终端连接同一服务，仍能查看日志和停止原进程。

这个例子涉及三项可分开交付的能力。

| 能力 | 用户需要什么 | 建议 |
| --- | --- | --- |
| 前台命令 | 运行构建或测试，实时看输出，能取消，结束后拿到结果 | 首先验证 Pi 原生工具与 MXC 的执行接口 |
| 后台任务 | 开发服务器保持运行，Agent 能继续工作，用户可以查看和停止 | 第二步验证，同一进程只启动一次 |
| 交互式终端 | 向正在运行的程序输入内容、调整终端大小、使用全屏命令行程序 | 独立评估。Linux 上通过 SSH 使用 Chordwork TUI 并不要求每条命令分配伪终端 |

优先复用 Pi 的工具和 MXC 的进程接口。Web 与 TUI 共用本地服务中的进程状态。首版交付前两项，范围见第 7 节。

## 2. 可以直接借鉴的实现

| 来源 | 核对结果 | 对 Chordwork 的意义 |
| --- | --- | --- |
| [Codex App Server](https://learn.chatgpt.com/docs/app-server) 与 [统一执行源码](https://github.com/openai/codex/blob/main/codex-rs/core/src/unified_exec/process_manager.rs) | 模型执行路径可在等待一段时间后返回运行中进程的标识，后续读取或输入。独立的 `command/exec` 接口支持输出增量、写入、窗口调整和终止。线程后台终端的列举和停止接口标为实验性 | 借鉴按进程继续操作、分离等待与终止。两组接口用途不同，不依赖安装 Codex，也不假定能跨服务重启接管进程 |
| [Claude Code 工具说明](https://code.claude.com/docs/en/tools-reference#background-commands) 与[交互方式](https://code.claude.com/docs/en/interactive-mode) | 允许直接后台启动，也能用 Ctrl+B 将运行中的任务转入后台，通过 `/tasks` 查看和停止。主会话启动的后台进程可在回复后继续，交互和无人值守会话的时限不同 | 将「停止等待」和「终止进程」明确分开。用户无需离开对话查找后台进程 |
| [DeepSeek Harness Shell](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/shell/shell/README.md)、[Bash](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/shell/tool-bash/README.md)、[PowerShell](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/shell/tool-pwsh/README.md) | 每次新建 Shell。配置任务管理组件后，前后台共用一次启动的执行句柄。工具可按任务 ID 读输出、停止。默认支持前台等待到期后继续后台执行 | 适合复用其职责划分。服务端持有句柄，客户端按标识查询。同一命令不能为转后台重新执行。Pi 已有的超时约定应单独保留 |
| [MXC 1.2.0 Node SDK](https://github.com/microsoft/mxc/blob/v1.2.0/sdk/node/README.md) | `spawn` 提供标准流、等待、终止和释放。另有 `spawnWithPty` 支持输入和尺寸调整，终端模式合并输出。Windows ProcessContainer 的 PTY 在超时结束时也可能报告 `timedOut=false` | 优先验证标准管道。交互式终端可先试原生 PTY，单独验证 Windows 超时判定，暂不引入其他终端后端 |

## 3. Pi 原生能力和真实缺口

| 项目 | Pi 1.10.0 行为 | 接入决定或待验证点 |
| --- | --- | --- |
| 工具注册 | 公开提供 [Bash](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/tools/bash.ts) 和 [PowerShell](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/tools/powershell.ts) 的工具定义、调用和本地执行实现。默认编程工具包含 Bash，PowerShell 也可单独注册 | 沿用原生工具定义、参数、超时、取消与输出处理。生产路径验证通过后只注册当前授权允许的工具 |
| Shell 选择 | [解析逻辑](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/utils/shell.ts)在 Windows 优先查找 Git Bash，再查 PATH 中的 Bash。PowerShell 优先找 pwsh，支持 Windows PowerShell。Unix 优先 Bash，找不到时可能返回 sh | Windows 优先 Git Bash，保留 PowerShell 选项。Linux 计划使用原生 Bash。显示实际解释器。命令按选定解释器生成和审批，不把失败命令换语法环境重跑 |
| 执行入口 | `spawnHook` 可调整命令、目录和环境。`operations.exec` 接收命令、工作目录、输出回调、取消信号、秒级超时和环境，完成时返回退出码。PowerShell 的 UTF-8 设置与 5.1 退出码修正位于本地执行实现中 | 只有替换执行入口才能接入 MXC。不能假设换掉本地实现后仍会做这些处理。核对中文、引号、管道、非零退出及秒到毫秒转换 |
| 输出 | [输出累积器](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/tools/output-accumulator.ts)合并两路输出，文本展示保留尾部，最多 2,000 行或 50 KiB。超限时尝试写临时日志。结构化输出另有 1 MiB 上限 | 同一工具的更新覆盖原显示。面向模型使用有界文本，避免把结构化全文重复注入。临时日志按当前会话权限读取，不为读取日志授予整个系统临时目录权限 |
| 进程生命周期 | 原生工具每次启动独立进程，等待结束。超时可选，默认没有超时。没有向模型返回可继续操作的运行中句柄，工具参数不含后续输入、调尺寸或转后台 | 不能把「已启动」伪装成退出码 0。先验证能否用 Pi 扩展提供后台启动、查看和停止，底层仍复用同一条 MXC 执行路径 |

另查了社区扩展 [pi-bg-bash](https://pi.dev/packages/pi-bg-bash) 和 [pi-async-shell](https://pi.dev/packages/pi-async-shell)。前者自行启动进程并管理输出，后者标注 Linux 和 macOS。尚未确认能直接覆盖 Windows PowerShell、现有 MXC 授权和双端接续，暂不引入。无需重写 Pi 的命令工具或自行实现 PTY。

## 4. Windows 独立实验

环境为 Windows 11 25H2、Node.js 24.15.0、仓库锁定的 Pi 1.10.0。使用包的公开入口直接调用工具，命令只产生合成输出、短暂等待或设置进程内测试变量。未调用真实模型。大输出通过模拟 Operations 注入，核对临时文件后已清理。

| 实验 | 结果 |
| --- | --- |
| 解释器探测 | 当前进程从 PATH 直接查 bash 会先命中 System32 的启动器。Pi 选中 Git for Windows 的 Bash。PowerShell 解析到当前 Codex 运行环境的 pwsh，不能据此认定独立安装后的服务也能找到它 |
| Bash 分两次写标准输出和错误输出，PowerShell 分两次输出中文，均退出 7 | 两者均在结束前收到更新。PowerShell 第一次显示「一」，第二次已包含「一、二」。最终工具结果均带退出码 7。不能将第二次更新追加到第一次之后 |
| PowerShell 设置测试变量，下一次调用再读 | 新调用读不到该变量。另用合成标记证实即使关闭 `exposeSessionEnvironment`，宿主普通环境变量仍会进入 `spawnHook`，实验在启动前剔除了标记 |
| PowerShell 等待 2 秒，分别设置 0.6 秒超时和主动取消 | 分别返回超时与取消。未验证所有后代进程均退出 |
| PowerShell 注入模拟执行接口 | 收到原始测试命令及 `onData`、`signal`、`timeout`、`env`，没有本地 PowerShell 的编码前缀。模拟输出通过原生工具返回 |
| 注入 2,050 行及 55,004 字节单行，模拟退出 7 | 分别触发行数和字节截断。前者保留最后 2,000 行，两次临时日志均与原数据一致。结构化输出仍含完整样本，退出码为 7，工具标为错误 |

这些结果只证明 Pi 的工具行为。没有验证沙箱内的 Shell、Linux、网络、开发服务器、应用重连或任意命令撤销。

## 5. Chordwork 的接入边界

### 启动之前

- [Pi 运行时](../packages/adapters/src/pi/runtime.ts)使用虚拟目录 `/chordwork`，仅注册宿主选择的工具。`cw_check` 供固定检查，`powershell` 在满足运行环境条件的 Windows 普通项目对话中使用。服务端从当前项目绑定解析实际目录，在启动前核对项目和输出目录身份。
- 现有文件写权限不自动授予执行命令权限。按[审批规则](modules/policy.md#智能审批范围)核对实际解释器、命令、目录、可写范围和联网需求。沙箱无法实现已要求的限制时说明缺失能力，不在宿主自动重试。Pi 的搜索子进程仍须按[沙箱调研](06-沙箱实现调研.md)单独验证。
- 命令环境由服务端按已获准的开发环境构造。保留必要的工具路径和运行目录，不整体复制服务环境。验证 Node、Python 虚拟环境、Conda、编译器和 Git 能否找到。不能假定用户在另一个终端里执行的激活或切换目录会在服务进程中生效。

### 运行中与退出后

- 建议在对话内显示一条可展开的命令记录，展示工作目录、解释器、运行状态、近期输出、用时和退出结果。Web 与 TUI 的重连只恢复显示。客户端关闭、模型本轮回复结束、命令结束和服务重启分别处理。
- 前台工具沿用 Pi 的超时与主动取消。后台任务区分前台等待时长与用户设定的执行时限。前者到达时可以交还控制权，后者到达时请求终止。用户点击停止后等待退出证据，不能仅凭终止请求成功就显示已退出。服务重启后无法核对进程身份时标为状态未知，不用旧 PID 直接终止，也不重放命令。
- 进程存活不能证明服务已就绪。依赖服务的测试需等到获准的就绪检查通过。子进程访问本机端口也受网络策略约束。日志刷新不反复调用模型，不逐行写入对话。任务结束后只记录一次结果。
- [现有文件恢复](modules/files.md#按轮恢复与历史检查点)覆盖 Pi 已记录的文本写入。命令可能修改源码和构建产物，不能用 Git 全部未提交差异推断归属。未可靠跟踪时，在执行与审查界面说明撤销范围。可能仍在写入的后台任务需要先停稳再恢复相关文件。

## 6. 建议逐步验证

| 阶段 | 临时工程中的验证 | 通过标准 |
| --- | --- | --- |
| 一、前台命令 | Windows PowerShell、Linux Bash 各执行一次本地构建和失败测试。覆盖中文空格路径、长输出、取消、超时、禁网、越界读写、服务环境标记、项目换绑 | 输出无重复，结果区分启动失败、命令失败、权限拒绝、取消与超时。受限内容不可读，标记不泄露，拒绝后零重跑 |
| 二、后台任务 | 启动一个本地服务，返回任务标识，从另一入口查看并停止。覆盖启动失败、持续输出、客户端掉线、服务崩溃、旧标识、并发写入 | 一次启动，同一任务，两端一致。模型能继续做其他工作，无重复执行，能核实进程及后代状态。工作区恢复不会覆盖仍在进行的写入 |

沿用 [T08、T14、T15、T17、T20、T116 至 T126](modules/acceptance.md) 中的恢复、权限、双端和文件保护约束。上述是待执行的专项设计，不代表已有测试通过。

## 7. 已确认的首版范围

先验证前台命令，再接入可查看和停止的后台任务。以启动开发服务器后能继续测试为验收场景。首版不内置完整交互式终端。联网例外遵循[命令联网授权范围](modules/policy.md#命令联网授权范围)。命令写入和进程停止的详细规则随对应阶段确认。见[验收用例](modules/acceptance.md) T128。

后台服务运行、测试进程连接该服务、宿主浏览器预览分别验收。MXC 的 Linux Bubblewrap 后端未提供宿主到沙箱的端口转发。各平台的限制和验证方案见[网络访问与信息检索调研](09-网络访问与信息检索调研.md)。

### Windows 前台命令验收

Windows 实时管道使用 MXC SDK `spawn`。Windows 服务需运行在支持该接口的 Node 24.21+ 或 26.8+。内置 Windows PowerShell 5.1 使用隔离临时目录。已接入服务使用的 Node、配套 npm 与 Git for Windows。下方完整实机用例需要安装这三项，详见[开发工具链验收](16-Windows沙箱开发工具链验收.md)。Python、Conda 和其他宿主编译器仍需单独接入。

在仓库根目录执行以下 PowerShell 命令。测试使用合成项目和本地模拟模型，Windows MXC 运行时可能产生微软要求的执行诊断。

```powershell
node --version
npm run sandbox:probe -- --live --container-ui
npm run build
$env:PI_OFFLINE = '1'
$env:CHORDWORK_TEST_MXC = '1'
node --test tests/sandbox-command.test.mjs
Remove-Item Env:CHORDWORK_TEST_MXC, Env:PI_OFFLINE
```

## 8. 用户提问与进程输入

开发服务器启动前发现端口已占用时，Agent 可以询问「改用 3001，还是保留原配置并暂停？」用户也可以直接输入其他端口。若用户选择暂停，无需追问端口号。若新操作需要额外权限，仍走已有审批流程。

| 输入类型 | 接收方 | 处理方式 |
| --- | --- | --- |
| Agent 需要用户决定 | 提问的 Agent | 在当前会话显示[问题卡片](modules/sessions.md#用户问题卡片)，仅等待依赖该答案的工作 |
| 操作需要授权 | 本地服务的审批流程 | 沿用「询问我」或「帮我批准」。回答问题不授予额外权限，自动审查也不能替用户决定需求 |
| 运行中的程序等待输入 | 对应进程的标准输入或伪终端 | 普通问题卡片不直接写入进程。可预知的选项优先在启动前问清，再用程序支持的非交互参数执行。若无法继续，说明阻塞原因，不自动重跑已产生副作用的命令 |

[Codex App Server](https://learn.chatgpt.com/docs/app-server) 提供实验性的 `tool/requestUserInput`，支持简短问题、选项和自填。向运行中的命令输入则另有 `command/exec/write`。不应仅根据一段日志或问号生成可执行操作。

仓库锁定的 [Pi 1.10.0 扩展接口](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/extensions.md) 提供 `ctx.ui.select`、`ctx.ui.input` 和等待用户交互的事件。随包示例 `examples/extensions/question.ts` 使用 `ctx.ui.custom`，只在 TUI 下提供该界面。建议先验证通过 SDK 的 `session.bindExtensions` 绑定宿主 UI，复用提问工具模式。问题状态由 Chordwork 服务端管理，Web 与 TUI 分别展示。当前尚未验证端到端接续。
