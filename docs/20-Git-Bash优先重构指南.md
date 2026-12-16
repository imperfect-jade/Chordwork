# Windows 前台命令重构指南 · Git Bash 优先

> 本文记录 Shell 选择重构时的接口。后续已移除命令参数 `outputDirectory`。当前沙箱按会话读写权限执行，单次提权见[命令审批](modules/policy.md)。

[开发规格](03-开发规格.md) · [Shell 调研](08-Shell命令执行与终端管理调研.md) · [MXC 实测](19-Git-Bash与MXC兼容性实测.md) · [验收用例](modules/acceptance.md)

2026-12-16 · 以 `4e43a7a`、Pi 1.10.0、MXC SDK 1.2.0 为基线。**已确认 Windows 优先使用 Git Bash，保留 PowerShell 选项。** 已接入单 Agent 前台命令。下文保留重构依据，实际验证范围见文末。

## 1. 用户应当看到什么

用户在已授权的 Windows 项目里要求「运行测试，成功后构建到 dist」。若 Git Bash 可用，Pi 只看到一个名为 `bash` 的 Shell 工具。Web 和 CLI 都显示「Git Bash」、实际解释器位置、完整命令、工作目录、可写目录和时限。用户批准一次后，服务在同一项目的 MXC 容器内执行一次。产物进入原有变更审查与撤销流程。

例如项目的构建脚本已配置输出到 `dist`，模型可以提出下面的请求。

~~~json
{
  "command": "npm test && npm run build",
  "outputDirectory": "dist",
  "timeout": 60
}
~~~

如果测试失败，Bash 按原命令语义跳过构建。服务保留退出码和已经发生的文件变化。不得拆成两条独立执行、改写成 PowerShell、在宿主补跑或沿用本次批准重试。

范围限于内置 Pi 在 Windows 上的普通项目前台命令。沿用原有命令可用条件。独立对话、仅做需求讨论的工作流、外部 Harness、Pi 文件搜索、专用 Git 操作和系统文件夹选择器维持原行为。Linux 将来使用原生 Bash 与对应沙箱，后台任务、交互式终端及 Shell 配置编辑器另行设计。

## 2. 对齐 Pi 的位置与边界

| 环节 | Pi 已提供的能力 | Chordwork 保留的责任 |
| --- | --- | --- |
| 选择程序 | [Windows 文档](https://docs.pi.dev/latest/windows)和[版本源码](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/utils/shell.ts)说明 Git Bash 优先，支持显式路径 | 校验安装来源、所需文件与 MXC 能力，避免从项目目录启动程序 |
| 提供模型工具 | [Bash 工具](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/tools/bash.ts)和 [PowerShell 工具](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/tools/powershell.ts)均支持自定义 Operations | 一次只注册选定的 Shell 工具。沿用项目输出目录、命令长度、时限、敏感信息检查和逐条审批 |
| 传递命令 | Windows Git Bash 使用 `getShellConfig` 返回的启动参数和环境变量传输方式 | 在 MXC 内按 Pi 的方式启动，校验传参一致性。自定义 `operations.exec` 接管执行后，Pi 自带的本地进程启动逻辑不会自动运行 |
| 进程生命周期 | Pi 提供工具调用、信号、超时、结果及错误语义 | 继续使用现有 `runMxc` 管理进程和输出。任何失败均不启用 Pi 默认的宿主执行路径 |

### 2.1 发现可信的 Git Bash

Pi 的查找顺序为显式 `shellPath`、两个 Program Files 下的 Git Bash、PATH 中 Git 所属的 Bash、PATH 中其他 Bash。最后一步可能选中 Cygwin、MSYS2 或 WSL。本机实测 Pi 找到 Git 安装目录的 `bin/bash.exe`，单独查找 `bash.exe` 却先得到 Windows 系统入口。

1. 沿用 [windowsToolchain](../packages/adapters/src/sandbox/toolchain.ts) 的项目外目录、真实路径及文件身份检查。支持标准安装目录和非默认盘符。解析同一套 Git 安装中的 `bin/bash.exe`、`usr/bin/bash.exe`、运行库和 `mingw64/bin` 或 `ucrt64/bin`。仅有原生 Git 的安装仍可提供 Git 功能。
2. 优先使用 Pi 的公开选择逻辑。注意 1.10.0 的无参 `getShellConfig()` 在查找非标准安装时可能先在宿主执行 PATH 命中的 `git var GIT_SHELL_PATH`。不得先执行未经核对的候选程序再检查路径。复用现有工具链发现可信安装，向 `getShellConfig(已验证的启动器绝对路径)` 显式传参。不要复制 Pi 的引号处理算法或读取项目提供的 Shell 配置。
3. 保持 Git Bash 优先的顺序，仅启用已验证的 Git for Windows 安装。首版不自动采用通用 PATH Bash、WSL 或登录脚本。未通过来源检查的程序不得参与宿主或容器探测。不得把开发机路径、候选版本号或此次实验的 DLL 清单写成通用判断条件。
4. 在临时合成项目中按生产执行路径做能力检查。至少核对启动、命令确实执行、UTF-8、短管道、临时文件读写和正确退出。只报告实际可用的辅助工具。缺少 npm 不应单独导致 Bash 不可用。禁止把安装程序的 `--version` 或 MXC 平台探测成功当作完整结果。

### 2.2 何时选定解释器

先由服务端在构造本轮 Pi 工具和提示词前选定 Shell。模型、Web 或 CLI 发来的命令参数均无权指定可执行文件。以下选择规则已经确认。

| 条件 | 建议行为 |
| --- | --- |
| 默认选择，Git Bash 通过检查 | 使用 `bash`。对话中显示 Git Bash |
| 默认选择，未安装 Git Bash 或已确认其不兼容 | 若现有 PowerShell 通过独立检查，生成命令前明确告知原因和本轮选用的 PowerShell。可手动固定解释器 |
| 明确选择 Git Bash 或 PowerShell | 只使用指定项。不可用时说明原因，允许用户修改选择，不代用户改选 |
| MXC 无法落实本轮隔离，或两个解释器均不可用 | 不注册前台命令工具，保留可用的对话和文件能力。显示诊断原因 |
| 审批中或执行前，安装、工作目录、权限或工具身份变化 | 原请求失效，保留历史。重新准备命令并重新申请批准 |
| 已发起执行后失败、超时或取消 | 只报告该次结果。不得更换解释器、移出沙箱或自动重放 |

用户可在会话空闲时选择「Git Bash 优先 / Git Bash / Windows PowerShell」，Web 与 CLI 共用服务端设置。首版不接受任意可执行路径。新旧会话默认均为 Git Bash 优先，允许在发出模型请求前切换到已验证的 PowerShell。历史记录始终按实际执行的 Shell 展示。

## 3. 按调用链重构

**核心约束。** 同一轮里，服务端确定的解释器、Pi 工具名称、系统提示、审批展示、进程启动和历史记录必须一致。Shell 的选择由已准备好的执行能力携带，避免各层重复探测。

| 修改位置 | 实现要点 |
| --- | --- |
| [工具链](../packages/adapters/src/sandbox/toolchain.ts) 与 [前台执行](../packages/adapters/src/sandbox/foreground.ts) | 从 `projectAccess` 提供本轮已选解释器及与之绑定的 `prepareCommand`。保留一条公共的权限检查、输出目录、追踪、MXC 执行和清理路径。按解释器分别构造启动参数与环境 |
| [核心工作区](../packages/core/src/workspace.ts) 与 [对话服务](../packages/core/src/chat.ts) | 将已选 Shell 从 `ProjectAccess` 传到 `TaskWorkspace`。由 `PreparedCommand` 提供用于审批的解释器信息。创建 `CommandRecord` 时固定该信息，审批后核验本轮准备的工具和目录。不要给模型的 `CommandRequest` 增加程序路径 |
| [命令协议](../packages/contracts/src/chat.ts) 与 [客户端](../packages/client/src/chat.ts) | 建议增加 `CommandRecord.shell`，包含 `kind`（`bash` 或 `powershell`）和 `path`，版本仅在可靠取得时记录。旧记录缺字段时显示「PowerShell（历史记录）」，不从当前机器推断旧路径。新记录必须携带实际值。批准接口仍只接收既有标识和决定 |
| [Pi 适配](../packages/adapters/src/pi/foreground-tool.ts) 与 [运行时](../packages/adapters/src/pi/runtime.ts) | 按本轮能力使用 `createBashToolDefinition` 或 `createPowerShellToolDefinition`。复用工具参数校验和执行回调。保持 `exposeSessionEnvironment: false` 和 `executionMode: 'sequential'`。确认 `customTools` 与 `tools` 都只有一个 Shell，且未额外启用 Pi 本地 Shell |
| [服务端提示](../apps/server/src/direct.ts) | 清理关于 PowerShell 起始目录、授权和语法的固定描述。只给当前解释器适用的说明。工具与启动提示取自同一次选择，未开放命令时不宣称能执行。Bash 下说明实际可用的 npm 入口 |
| [Web 审批](../apps/web/src/Commands.tsx) 与 [CLI 输出](../apps/cli/src/terminal.ts) | 移除写死的 PowerShell 标签。待批、执行中、结束和历史视图都读取服务端记录，完整展示多行命令。命令字符和换行不得因预览折叠而改变。批准和拒绝仍只处理一次 |

若能力探测需要异步执行，在准备回合的阶段等待，避免在同步的 `prepareCommand` 内阻塞。复用已有的项目绑定和取消机制。不要在应用启动、每次渲染或每次工具调用时反复跑完整合成工程。可复用同一安装与策略的探测结果，安装身份或运行环境变化即失效。每条命令的 MXC 策略预检、权限检查与审批仍逐次执行。

## 4. MXC 适配的关键细节

### 4.1 启动和临时目录

沿用 [offlineMxcRequest](../packages/adapters/src/sandbox/mxc.ts)、`configureContainerUi` 和 [runMxc](../packages/adapters/src/sandbox/process.ts)。项目只读、单个授权输出目录可写、每条命令拥有独立临时空间。保留显式拒绝路径、禁网、宿主回环限制及桌面隔离。工具目录只授予必要枚举及具体程序、库和配置读取权限。

**已实测的启动顺序**见[安装版升级复测](19-Git-Bash与MXC兼容性实测.md#5-安装版升级复测)。

1. 宿主在项目外创建专属临时目录，传入受控环境和 `TMPDIR`。不得透传用户环境全集、服务密钥或登录配置。保留现有 Git 与 npm 的离线配置。
2. 在同一 MXC 实例中，先用受控的原生启动进程获取容器实际临时目录。实验使用已获准的 Node 和 `os.tmpdir()`。核对路径属于本次专属目录，创建所需目录后再启动 Bash。容器内 `LOCALAPPDATA` 可能已被重定向，不能假设它是现成的根目录。只设置 `TMPDIR` 不能保证 `/tmp` 可写。
3. 如需启动辅助程序，采用仓库内固定代码并纳入工具身份检查，参考[搜索子进程](../packages/adapters/src/sandbox/search-worker.ts)的打包与验证方式。辅助程序不接收任意可执行文件，不在宿主运行用户命令。启动准备失败时报告具体阶段，不吞掉警告。Bash 退出后透传退出码，取消和超时仍由 MXC 处理，最终清理专属目录。
4. 使用 Pi 返回的 Bash 参数和 `SHELL_COMMAND_ENV_VAR`，保留非登录、非交互的 `--noprofile --norc` 启动方式。执行的命令文本与审批时完全一致，不能拼接到 PowerShell、cmd 或辅助程序源码中。验证变量不会作为原始命令副本继续传给普通子进程。

### 4.2 结果、工具与副作用

- **同批与审批。** 沿用每条命令单独审批、同批顺序执行和服务端单条活动命令检查。保留 8,000 字符限制、默认 30 秒、可选 1 至 60 秒。拒绝一条只结束该条，停止回合取消后续执行。
- **输出。** 共用现有流式敏感内容检查、尾部保留与模型侧 Pi 截断。保持 Web 和 CLI 输出顺序及截断提示。验证 Pi 默认完整输出临时文件不会把未检查内容或宿主路径交给模型。空输出不代表目录为空。保留退出码，包括 `git diff --no-index` 表示有差异时的 1。
- **语义。** PowerShell 的编码默认值、表格刷新、退出码处理和 npm 别名仅限其自身。Bash 直接执行获批内容，不能自动加入 `set -e` 或 `pipefail`。保留脚本自身的退出语义。没有只读授权的 npm 脚本时，不承诺裸 `npm` 可用。
- **变更。** 继续调用 [trackOutput](../packages/adapters/src/storage/command-changes.ts) 和[回合变更归集](../packages/core/src/files.ts)。非零退出、超时和取消可能已经写入产物，按实际结果记录。不能回滚的变化继续标明限制。详见[变更追踪与撤销验收](15-命令变更追踪与撤销验收.md)。
- **独立能力。** 现有原生 Git 查询、暂存、提交、签名和分支切换保持各自的授权与执行路径。Bash 探测失败不得关闭已可用的 Git。Shell 选择不改变文件工具、搜索工具或远程服务权限。

## 5. 开发顺序与完成标准

在调试面板具备用量观测能力后开始默认切换工作。每阶段独立验证、检查暂存差异并按项目约定提交。未打通审批和历史展示前，不在用户会话中启用 Bash。

| 阶段 | 交付物 | 验收 |
| --- | --- | --- |
| 1. 发现与选择 | 复用工具链校验与 Pi API，加入合成安装目录和真实 MXC 能力探测。确认默认不可用时的选择行为及旧会话策略 | T248–T249。T178、T179 继续通过 |
| 2. 沙箱执行 | 提取共享流程，保留 PowerShell 专属启动逻辑。加入 Bash 执行和独立临时目录，在临时工程直接测试 | T250–T252。先跑 PowerShell 对照组，再跑真实 Bash |
| 3. 贯通单 Agent | 一次性同步协议、核心、Pi 工具、提示、Web 和 CLI。确认两端审批与历史一致后才开放默认选择 | T253–T256。覆盖审批、变更、取消、重启与旧记录 |
| 4. 默认行为验证 | 对照应用前后台记录和真实安装。用调试面板比较固定任务的请求次数、失败重试、重复带入量、缓存与输出。仅报告实际观测 | T257。更新当前能力说明、用户设置文档与实机证据 |

**回归基线。** 在仓库根目录执行以下命令。第二组需要具备 Windows MXC 实机条件，测试使用一次性工程和身份。已有测试不能代替新增 Bash 用例。测试脚本应显式指定需要的 Shell，避免升级机器上的 Git 后改变原 PowerShell 回归语义。

~~~powershell
npm.cmd run typecheck
npm.cmd run lint
npm.cmd run build
node --test tests/pi-tools.test.mjs tests/files.test.mjs tests/workspace-review.test.mjs
~~~

~~~powershell
$env:CHORDWORK_TEST_MXC = '1'
node --test --test-concurrency=1 tests/sandbox-command.test.mjs tests/sandbox-bash.test.mjs tests/git.test.mjs tests/git-edit.test.mjs tests/git-version.test.mjs
~~~

上线前还需人工核对 Web 与 CLI 各发起一次审批、跨入口处理、查看历史、检查变更与撤销。区分模拟模型、真实 MXC 和真实模型三类结果。没有实际账单或同等任务对照时，不承诺切换降低 Token 费用。

## 6. 2026-12-16 接入验证

本机 Node 24.24.0、Git for Windows 2.98.0.rc2、真实 MXC，使用临时项目与模拟模型。

- 前台命令与 Bash 测试共 18 项通过。两种解释器都完成同一离线 npm 测试和 TypeScript 构建，生成可追踪的 `build/result.js`。Bash 验证了近上限多行命令、子进程环境、并发临时目录、超时和取消。隐藏 Git 安装后，自动模式选用独立检查通过的 PowerShell，固定 Bash 时没有注册命令。
- 配对 Web 客户端发起命令、CLI 批准，反向由 CLI 客户端发起、Web 客户端拒绝。写入后返回 7 的命令仍可查看差异并恢复可撤销文本。SQLite 重启测试保留原命令解释器并中断待批请求。
- T253 通过调试面板使用的 `debugPage` 接口读取模拟任务。两边均为 2 次请求，3 条命令中拒绝第 2 条，无请求重试，无重复带入的工具结果。按调试记录长度，Bash 三条结果为 12、10、33，PowerShell 为 78、10、33。首条分别使用字节计数与目录表格，输出形式不同。模拟连接未报告缓存数据。
- 尚未人工操作浏览器和交互终端，未对真实模型做 T257 成本对照。原生 Git 的独立回归与上述命令测试分开统计。
