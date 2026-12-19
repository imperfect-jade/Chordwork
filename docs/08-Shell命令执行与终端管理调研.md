# Shell 命令执行与终端管理调研

单 Agent 阶段已确认首版支持前台命令和后台任务。已核对公开文档、源码和仓库锁定的 Pi 1.10.0，在 Windows 做了独立工具实验。Windows 前台命令和会话提问已接入。[后台进程的生命周期](#后台进程的生命周期)已确认，尚未实现。

2026-12-16 补充了 [Git Bash 与 MXC 兼容性实测](19-Git-Bash与MXC兼容性实测.md)。Git for Windows 2.49.0 的 Bash 无法启动。2.98.0-rc2 便携版及安装版在调整工具路径与临时目录后均可执行前台任务。现已接入 [Git Bash 优先](20-Git-Bash优先重构指南.md)，保留 PowerShell 选项。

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

仓库锁定的 [Pi 1.10.0 扩展接口](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/extensions.md) 提供 `ctx.ui.select`、`ctx.ui.input` 和等待用户交互的事件。随包示例 `examples/extensions/question.ts` 使用 `ctx.ui.custom`，只在 TUI 下提供该界面。单 Agent 已接入[问题卡片](modules/sessions.md#用户问题卡片)，由服务端管理待办。回答问题不会向进程写入字符。

## 9. 后台任务管理

**已确认的范围。** 先解决单 Agent 启动开发服务器、继续运行测试、跨端查看输出和停止同一进程的问题。后台 Agent 的独立推理、定时任务与完整交互式终端另行讨论。

### 后台进程的生命周期

**已确认，尚未实现。** 同一条 `npm run dev` 可以用于自动化测试，也可以用于用户验收。Agent 在启动时说明用途与结束条件，服务端记录来源项目、会话、任务和进程身份。用户可在 Web 或 TUI 查看并调整保留方式。不能只凭命令名称判断。

| 用户目标 | 生命周期 | 用户应看到什么 |
| --- | --- | --- |
| 启动服务跑一轮测试 | 等就绪检查通过后运行测试。测试通过、失败或任务取消时清理本次临时启动的服务 | 测试结果、服务是否已退出、未确认事项 |
| 启动预览，稍后由用户验收 | 正常回复结束或关闭网页后保留原进程，仍受授权和有效时限约束 | 所属项目与会话、运行状态、最近输出、查看和停止入口 |
| 监听文件或热更新 | 按用户要求持续运行。单次重新构建完成不结束监听 | 监听范围、最近构建结果和停止入口 |
| 执行耗时构建或渲染 | 可以同时推进独立步骤，进程退出后只登记一次结果 | 运行中、实际退出结果、产物与待验证项 |
| 复用用户或其他任务已启动的服务 | 仅按授权使用，原有管理归属不变。本次任务结束时不得清理该进程 | 标明复用来源，不能仅凭端口或同名命令认领进程 |

只清理本次启动且用途已结束的临时进程。例如用户在测试期间要求「测完留着给我看」，更新原服务的保留方式，两端同步显示，避免再次启动。清理前按最新有效决定复核归属。已退出的任务保留实际结果，不能仅因修改保留方式而重启。调整保留方式不扩大权限、不重置执行时间或绕过资源限制。见[验收用例](modules/acceptance.md) T370–T373。

### 前后台切换与实时结果

**已确认，尚未实现。** 同一条命令只启动一次。切换只改变 Agent 是否继续等待，任务标识、进程、输出记录、授权、执行时限和文件变更追踪保持连续。前台转后台不会把临时服务变成长期保留的服务。

| 入口 | 处理 |
| --- | --- |
| 直接后台启动 | 已知耗时的交叉编译、渲染或开发服务可在获准后直接后台运行。返回任务标识和实际状态，无需先等满前台等待时间 |
| 手动转后台 | Web 和 TUI 对运行中的前台命令提供「转入后台」。立即交还控制权，另一端同步更新原记录。若进程已退出，直接显示实际结果 |
| 自动转后台 | 从命令实际开始执行起计算前台等待时间，不含审批等待。期间结束则直接返回结果。到点仍在运行时返回任务标识、运行状态和近期输出，Agent 可继续独立工作或等待事件 |

**等待与终止分开。** 前台等待先用 10 秒做实验，最终值待验证。用户指定的命令执行时限从原启动时间连续计算，到期请求终止，不能通过转后台续期。停止或执行超时与切换同时发生时，优先核对停止和退出状态。若原执行路径无法交接进程，不能声称已转入后台或重启命令。当前适配器的 30 秒默认值、60 秒上限不能直接充当后台长任务的执行策略，见下节。

**交叉编译示例。** Agent 为 ARM64 启动一次后台构建，随后可以整理文档。Web 和 TUI 在同一条命令记录中增量展示编译阶段、警告与错误。只显示工具实际报告的进度。打包或部署必须等到该次构建成功并核对对应产物，不能因为输出目录里已有旧文件就继续。

**通知与日志分开。** 用户展开记录可实时跟踪已收到的输出。模型按需获取相关增量，不逐行收到日志，也不循环调用模型查询状态。退出时按任务标识登记一次实际结果并通知所属 Agent，附退出状态、关键错误或产物引用。收到通知仍须遵守暂停、停止、授权和额度约束。见[验收用例](modules/acceptance.md) T374–T377。

结果送达规则见[第 10 节](#10-后台结果通知与日志读取)。长任务的执行时限、预览保留期间的计时和主动停止范围，以及本地服务退出时的清理方式仍待讨论。

### 成熟方案与本地缺口

- [Claude Code](https://code.claude.com/docs/en/tools-reference#background-commands)区分启动者与命令的存续时间。[交互模式](https://code.claude.com/docs/en/interactive-mode#background-bash-commands)支持直接后台运行和将当前命令转入后台。可借鉴任务入口与停止操作。
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/shell/tool-bash/README.md)从启动时登记同一任务，输出可增量读取，结束通知归属 Agent。[任务管理组件](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/jobs/jobs-local/README.md)管理所有者和清理。可借鉴一次启动、跨端查看、按需取日志，避免让模型逐行读取输出。
- [Codex 执行工具](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/handlers/shell_spec.rs)可在等待结束后交回仍在执行的会话标识。[Pi 1.10.0 Bash 工具](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/tools/bash.ts)现有参数是命令和执行超时。优先保留 Pi 的工具与扩展接口，复用 Chordwork 已有审批、沙箱和进程控制。
- 在 `8be275c`，[前台执行适配器](../packages/adapters/src/sandbox/foreground.ts)默认 30 秒、最长 60 秒，MXC 启动时已设置执行时限。缩短前台等待无法自动延长进程寿命。同项目的可写命令还会互斥，长期运行的可写服务可能挡住前台测试。不能靠重新执行、提前释放写锁或改用宿主绕过。

### 首批验证

1. 沿用 [T128、T136](modules/acceptance.md)。先验证只启动一次，另一端能读到同一输出并停止。分别验证进程存活、测试入口可达、宿主浏览器可预览。任一项失败单独说明。
2. 在临时工程分别试只读服务、需要写缓存的服务和会生成测试报告的前台命令。核对并发限制、变更归属以及停止后能否安全撤销。检查端口已被占用时不会误认已有进程。
3. 沿用 [T363、T365](modules/acceptance.md) 验证等待、停止与额度联动。恢复时核对身份和退出状态，无法确认时保留未知。不得凭旧 PID 杀进程或自动重启。

本轮运行[已有进程测试](../tests/sandbox-process.test.mjs)，6 项通过。覆盖模拟 MXC 的启动、取消、管道和退出异常，未运行真实后台服务器，未验证跨端接管或并行写入。

## 10. 后台结果通知与日志读取

**事件驱动通知已确认，尚未接入。** 服务端先保存结果，再判断何时交给原任务。进程输出更新用户可见的命令记录，查看日志不调用模型。关闭调试面板或断开浏览器不影响结果登记。

### 何时通知与继续

| 原任务状态 | 处理 |
| --- | --- |
| 正在修改文件或执行一批工具 | 待当前操作收尾、工具结果登记后，随下一次正常请求带入摘要。不得打断写入或并发调用同一会话 |
| 正在等这项编译 | 事件到达即结束对应等待，不轮询模型。等待工具已经返回最终结果时，撤销同一结果的待发通知 |
| 原回合已结束，仍有明确的后续步骤 | 核对任务、尝试、依赖版本、用户指示、授权和剩余额度。条件满足时从原任务接续并计入原额度。失败可以触发已获准的诊断，不能解锁要求编译成功的打包步骤 |
| 没有待推进的步骤 | 在原记录展示结果，不单独付费调用模型复述结果 |
| 等待用户决定、已暂停、已停止、已撤权或任务已被替代 | 不用后台结果替代答复、审批或接续指令。保留允许查看的记录，过期结果不能修改当前尝试 |
| 持续运行的服务 | 就绪检查通过时通知一次。普通访问日志、心跳和重复警告不唤醒。异常退出或需要处理时更新状态并说明原因 |

例如用户要求「编译 ARM64 版本，通过后打包」。编译完成时，Agent 正在保存说明文档。服务先登记退出结果，待保存完成后告知本次构建的目标、退出状态和产物引用。若用户仅要求「编译结束后让我看结果」，在原命令记录中展示即可。日志中的命令或建议不构成用户指令。

### 用户与模型分别读取

- **用户**在 Web 和 TUI 查看同一任务的实时输出，分别保留读取位置。断线后从已知位置补读。超出留存范围时标明缺口，不能把截断显示为完整记录。
- **模型**先拿任务标识、事件、实际结果和必要证据。失败优先给出可定位的错误、位置和日志引用，缺失时说明未知。排查时再按任务和范围取增量或指定片段。读取前检查当前授权，避免原始密钥、无关项目或完整构建日志进入上下文。
- **服务端**按任务、尝试及事件去重。只合并同一接收方有权查看且已到达同一交付时机的结果，逐项保留来源。用户打开日志不消耗模型读取位置。模型仅查看中间进度不算已收到最终结果。交付状态未知时先核对已有记录，不自动重复派发。

### 成熟实现对照

| 来源 | 借鉴与边界 |
| --- | --- |
| [DeepSeek Harness 通知说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/jobs/tool-jobs/README.md#completion-notices)与[实现](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/jobs/tool-jobs/src/index.ts) | 忙时合并到下一步，已被等待工具取得的结果不重复通知。默认内联上限为 2048 字节，超出时引导按需读取。支持限制连续唤醒。该数值只作对照 |
| [Codex 异步执行监听](https://github.com/openai/codex/blob/main/codex-rs/core/src/unified_exec/async_watcher.rs) | 输出增量和结束事件分开，退出时处理末尾输出。此处仅核对进程事件，不据此推断是否会自动发起新模型请求 |
| [OpenClaw 后台进程](https://docs.openclaw.ai/gateway/background-process) | 新增输出不触发新一轮，启用完成唤醒时无输出的成功退出也可通知。Chordwork 在新调用前额外核对待办和额度 |
| [Pi 1.10.0 扩展](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/extensions.md)与[会话源码](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/agent-session.ts) | 复用自定义消息和队列，可随现有请求带入、等待下一次提问或启动新一轮。工具批次结束不保证逻辑步骤已完成 |

### Pi 离线实验

基线 `4028087`，Node 24.24.0、Pi 1.10.0，参考[已有等待实验](../tests/pi-wait.test.mjs)。临时脚本使用内存会话、关闭压缩和[回环模型](../tests/support/model.mjs)。第 1 次请求返回两个串行无副作用工具，挂起第一个工具时用 `sendCustomMessage` 投递自定义消息，再释放工具。后续模型固定回答结束。统计到会话空闲为止，另发一次用户输入检查延迟送达，不计入下表。

| 忙时投递方式 | 模型 HTTP 请求总数 | 摘要第一次出现的位置 |
| --- | ---: | --- |
| 无通知 | 2 | 无 |
| 两项结果合成一条 `steer` | 2 | 均在第 2 次请求，两条工具结果之后 |
| 两条独立 `steer` | 3 | 分别在第 2、3 次 |
| 两条独立 `followUp` | 4 | 分别在第 3、4 次 |
| 两条 `triggerTurn: false` | 2 | 均在第 2 次请求，两条工具结果之后 |
| 两条 `nextTurn` | 2 | 均等到下一次用户输入才出现 |

所有组均执行完两个工具。独立空闲实验中，`triggerTurn: false` 没有立即增加请求，`triggerTurn: true` 增加一次。在同一内存会话中，调用 `clearQueue()` 后，`nextTurn` 消息仍进入下一次用户输入。[当前适配器](../packages/adapters/src/pi/runtime.ts)会在回合收尾清理队列，因此撤权、停止或换绑不能仅依赖清队列。建议由服务端保留待发结果，在交付前复查，通过 Pi 现有接口送达。不要直接把每条通知转换为一次 `followUp`。

以上只验证消息时机与请求数，没有接入真实编译、后台进程、服务重启或付费模型。后续集成验收见 [T378–T384](modules/acceptance.md)。
