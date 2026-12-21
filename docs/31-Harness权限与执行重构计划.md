# Harness 权限与执行重构计划

[产品设计](02-产品设计.md) · [权限模块](modules/policy.md) · [后台任务验收](29-后台任务管理开发计划.md) · [并发调研](28-后台任务与工作区并发调研.md)

本文承接 B9。第 1 至 7 节保留设计和重构前的调查。当前实现与实测边界见第 8 节和 [H5 综合验收](#h5-综合验收)。

## 1. 已确认的边界

1. 常规开发优先使用沙箱。明确需要本机软件、设备、守护进程或凭据时，Agent 可以直接提出单次宿主执行申请，无需先失败一次。宿主执行使用当前账户，不自动获取管理员权限。
2. 已授权的常规操作直接执行。「帮我批准」允许独立审查低风险操作，包括低风险提权。用户拒绝、项目强制隔离、资料范围和预算继续有效。
3. 获准的宿主进程可以在后台运行。按实际冲突安排并发，前后台切换沿用同一进程，进程存活本身不阻塞开发。
4. 优先用 Git 展示项目文件变化。取消 Shell 必须完整撤销的要求。保留专用文件工具有可靠前后版本时的安全撤销。外部资源另报结果。

## 2. 可以直接复用什么

| 参考 | 核对结果与采用方式 |
| --- | --- |
| Codex [审批与隔离](https://developers.openai.com/codex/agent-approvals-security/) · [自动审查](https://developers.openai.com/codex/auto-review/) · [执行编排](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/orchestrator.rs) | 采用工作区写入配合按需审批的常规路径。隔离限制进程可访问的资源，审批决定能否扩大范围。独立审查是可选的审批方式。保留 Chordwork 的项目限制与本人确认项。 |
| Codex [命令规则](https://developers.openai.com/codex/rules/) · [进程管理](https://github.com/openai/codex/blob/8aedba0c4f5e0f52abb8e49388d9cc8b1f84ec1e/codex-rs/core/src/unified_exec/process_manager.rs#L839-L889) | 按实际调用判断授权，复杂 Shell 不能套用首词许可。工具可以先返回进程标识，随后等待退出或按需读输出。公开实现没有为任意脚本证明写集合的保证。 |
| DeepSeek Harness [工具管线](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/core/tools/src/pipeline.ts#L164-L175) · [本地任务](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/jobs/jobs-local) · [沙箱扩展](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/shell/bash-sandbox) | 工具声明并发能力，任务控制器管理运行中的工作，执行后端负责隔离。区分可配置扩展与默认行为，不把其 Unix 后端当成 Windows 方案。 |
| Pi 1.10.0 本地安装包 `@earendil-works/pi-coding-agent/dist/core/tools/bash.d.ts` 和 PowerShell Operations | 复用命令、工作目录、输出回调、取消、超时、环境和退出码。跨回合持有进程、授权与审计继续放在现有服务端。复用 MXC 和宿主启动器，不另写终端、沙箱或通用插件平台。 |

即使关闭后台、代审或某个软件集成，已授权的前台能力、本人审批、撤权、项目隔离、预算与记录仍须成立。关闭后台不能把保留服务的请求悄悄改成前台阻塞。

## 3. 造成过度限制的实际耦合

| 现有入口 | 当前问题 | 重构方向 |
| --- | --- | --- |
| [chat.ts](../packages/core/src/chat.ts) 的命令准备与审批 | 已有 `require_escalated`。直接后台任务会影响只读选择，后台宿主特判预览，任意后台命令仍运行可触发 409。持久产物及提权预览直接送本人，代审另受会话写权限约束。 | 先确定可授权的执行环境，再判断用途和并发。沿用现有申请和审批记录，逐项审查例外。 |
| [foreground.ts](../packages/adapters/src/sandbox/foreground.ts) 与 [writers.ts](../packages/adapters/src/sandbox/writers.ts) | 沙箱预检影响 Shell 可用性。可写命令和宿主命令以工作目录申请写占用，放开上层 409 后仍可能一直排队。 | 分开报告沙箱与宿主能力。写占用只覆盖真实冲突期，保留分支切换与未知退出保护。 |
| [command-changes.ts](../packages/adapters/src/storage/command-changes.ts) 与 [files.ts](../packages/core/src/files.ts) | Shell 前后捕获与文件工具撤销合并，归因和恢复需求牵制并发。 | 分开工作区观察、专用工具撤销和进程管理。先查清版本失效、审查、恢复和跨端消费者，再删重复快照。 |
| [command-processes.ts](../packages/core/src/command-processes.ts) | 后台保留和结果交付已有基础。 | 延用持有者、事件、停止、日志与恢复。把有限宿主任务纳入同一生命周期。 |

## 4. 一条命令的决策顺序

1. **确认实际调用。** 沿用 Pi Shell 入口。能确定程序和参数时使用已解析路径及独立参数，保留原生 Shell 对管道、重定向、环境初始化的语义。记录工作目录、执行环境、需要的资源、用途和保留意图。模型说明提供理由，服务端核对实际范围。
2. **选择执行环境。** 在权限内优先使用 MXC 已有目录、临时空间和网络能力。明确需要宿主可直接申请。MXC 不可用时单独报告原因，项目允许时仍能走显式宿主申请。强制沙箱项目只阻止越界部分。缺少安装、版本错误、语法错误和构建失败按原错误处理。
3. **决定谁来批准。** 先查项目限制、会话授权、本人拒绝与必须本人确认项。常规授权内操作直接执行。询问模式将越界申请交本人。帮我批准模式逐次审查可代批项，无法查明影响或代审不可用时转本人，明确拒绝后停止该操作。完全访问沿用其已授范围，后台能力独立判断。禁止工作模型自批，禁止从一次代批生成长期授权。
4. **让审批对应实际效果。** 展示程序、参数、目录、为何要离开沙箱、预期写入、服务或远端目标、持续时间和已知风险。宿主脚本可能使用当前账户的全部权限，预计输出目录只能用于调度。审批绑定调用和项目上下文，排队后重验权限、目标、关键脚本与配置，发生实质变化重新判断。只传必要环境，凭据不写进提示、日志或审批摘要。
5. **派发一次。** 未启动可在获批后启动。已启动后遇到权限错误先查部分成果与外部副作用，明确重试范围再发起新调用。未知启动结果先核实，禁止自动重放。前后台切换仅改变等待方式。

低风险候选包括来源可信、参数明确、不会加载项目代码的版本查询。执行项目脚本、加载构建目标、运行 Python、控制 Docker daemon、使用账号发布都要结合实际内容判断。不为 `npm`、`powershell`、`python`、`docker`、`gh` 整体放行。复杂调用可以送审完整命令，不因无法静态解析就禁用 Shell。

### 并发与完成

- 预览监听源码期间允许编辑、查询、常规测试和独立构建。有限编译写独立输出时允许编写文档。输入正在变化时提示产物可能过期，依赖步骤等结果并核实版本。
- 同一不可并写的输出、同一端口、同一外部资源或破坏现有工作树的操作才协调等待、换目标或请用户决定。未知写范围的两个构建先串行协调冲突部分。监听服务不长期持有工作区写锁。不要为单 Agent 常规操作自动创建工作树。
- 工具返回、服务就绪、进程退出、外部资源存活和用户目标完成分别记录。服务就绪需要实际可达证据。有限任务检查退出码和目标产物。回合内以事件续接，按需读日志。回合结束不自动发起模型请求。
- 停止本轮保留用户要求的预览，清理受管的临时进程树。只展示长任务和重要资源。退出未知时保护受影响资源，保留核实与停止入口，不按同名程序杀进程。

## 5. 如何调用本机软件

先按需发现已安装的 CLI 与版本，优先采用用户配置、系统安装查询和可信路径。不要每轮扫描全部软件或注入整套手册。重复流程可整理为 Skill。需要结构化交互或持续控制时再评估官方 SDK、MCP 或薄适配器。所有入口共享授权与审计。

| 任务 | 调用与验证 | 需核对的实际影响 |
| --- | --- | --- |
| VS 和交叉编译 | 用 [vswhere](https://github.com/microsoft/vswhere/wiki/Find-MSBuild) 按版本和组件选择工具链。VS 2022 可指定 `-version "[17.0,18.0)"`。在同一个子进程环境通过 [开发者命令行](https://learn.microsoft.com/en-us/cpp/build/building-on-the-command-line?view=msvc-170) 初始化目标架构，再执行 MSBuild 或 CMake。只有 IDE 特有需求才用 [devenv](https://learn.microsoft.com/en-us/visualstudio/ide/reference/devenv-command-line-switches?view=vs-2022)。检查目标架构、退出码、产物与诊断。 | 交叉编译可在具备工具链的沙箱内完成。依赖本机 SDK 时直接申请宿主。项目 targets、还原源和构建事件可能执行程序或联网。避免污染服务进程环境。 |
| Blender | 依照[命令行参数顺序](https://docs.blender.org/manual/en/5.1/advanced/command_line/arguments.html)，例如 `blender -b --factory-startup --disable-autoexec scene.blend -o //out/frame_##### -f 1`。显式脚本前设置 `--python-exit-code 7`。确认输出帧可读，需要交互、GPU 或桌面时说明原因。 | 禁用自动脚本不能隔离显式 Python。审查脚本、外部资产、输出覆盖和插件。临时验证关闭自己创建的实例，保留用户原有窗口。 |
| Docker | 确认实际 context、环境覆盖和目标 daemon。先用 [Compose config](https://docs.docker.com/reference/cli/docker/compose/config/) 查看解析后的配置，`--services` 只列服务名。按需使用 [up -d --wait](https://docs.docker.com/reference/cli/docker/compose/up/)，核验服务健康及目标端口。 | [daemon 权限](https://docs.docker.com/engine/security/)可能扩大到宿主或远程机器。检查挂载、特权、网络、拉取、重建和已有资源。配置可能包含秘密，只展示摘要。CLI 退出后容器仍可运行，记录目标和资源 ID，只停止已授权对象，不默认清卷或关闭整组。 |
| GitHub CLI | 按 [gh 环境](https://cli.github.com/manual/gh_help_environment)核对主机、仓库与账号。查询例如 `gh pr view 42 --repo OWNER/REPO`。使用 [gh api](https://cli.github.com/manual/gh_api) 时核对实际方法和数据，带字段默认可能变成 POST。GraphQL 要区分查询与变更。 | 核对远端写入和资料外发范围。[创建 PR](https://cli.github.com/manual/gh_pr_create) 还可能涉及推送或派生仓库。授权覆盖后再执行，返回仓库、分支、PR 链接。禁止读取令牌给模型，网络超时先查远端结果。 |

**H0 前的探测记录**　在 Windows 当前开发终端直接调用，未经过 Chordwork 的 Pi、MXC 与审批链。

- vswhere 找到三套 MSBuild 安装，按 17.x 选择 VS 2022，临时空项目的 Message 目标成功。尚未验证实际跨架构编译。
- Blender 不在 PATH。通过安装路径运行 4.5.14 LTS，后台模式执行自写的版本查询并正常退出。未打开用户工程或验证渲染。
- Docker CLI 29.9.3、Compose v5.7.0 对内存样例执行 `config --services` 返回预期服务名。未连接目标 daemon 验收容器生命周期。
- gh 2.96.0 的本地帮助确认了字段和方法行为。未访问真实仓库或发布内容。

## 6. Git 优先的项目变更展示

**工作区全部改动**沿用 [Git 适配器](../packages/adapters/src/sandbox/git.ts)，用 [status](https://git-scm.com/docs/git-status) 的机器格式区分暂存、未暂存、未跟踪、删除和重命名，按需查看差异。保留安全配置，禁用外部 diff 和 textconv。观察不应暂存、提交、清理或重置用户文件。

**本轮期间变化**在首次可能写入前和收尾时比较 HEAD、索引与工作区状态。已脏文件和未跟踪文件在读取授权、大小和数量允许时额外比较内容指纹，不保留全文。临时仓库实测，一个已暂存文件先后写入两份等长内容，两次 `git status --porcelain=v2 -z` 完全相同，`git diff` 已变化。仅相减文件名会漏报。

- 例子：开始前 A 已暂存，B 已修改。运行中再次改 B、新增 C。工作区显示 A、B、C，本轮显示 B、C。若编辑器同时写 B，标为来源未确定。打开 B 默认说明差异基准，不能把相对 HEAD 的整份差异称为本轮补丁。
- HEAD 变化时检查提交区间与索引，切换分支或基线失效时标明无法准确区分。后台跨回合写入在任务完成时刷新并标出观察时间，不把变化全部记给下一轮。未采样、超限、忽略文件、改后复原和工作区外影响无法完整归因。已知构建产物和外部结果单列。
- 非 Git 项目不自动初始化。列出工具明确修改的路径和可低成本观察的变化，覆盖不足时提示范围。Git 不可用或观察失败时显示原因，不能误报没有改动，也不据此拒绝已获授权的命令。

**可撤销变更**仅含有可靠版本证据的专用文件工具操作。撤销前重验当前内容，遇到 Shell 或用户后续修改同一文件时跳过冲突并解释。整轮操作先列可恢复和跳过项。保留原有暂存状态、覆盖前读取校验与版本失效机制。不得把 Git 恢复到 HEAD 当成撤销本轮。

## 7. 分阶段实施与验收

| 阶段 | 交付与通过条件 |
| --- | --- |
| H0 复现 | 用临时项目固化 B9 受限命令，分别记录工具是否暴露、准备、审批、排队、启动与退出。覆盖预览后写命令、无 MXC、后台宿主编译、脏文件二次修改。先分清真实工具错误和策略拒绝。 |
| H1 权限路由 | 复用现有命令入口，拆开沙箱可用性、主动申请与审批方式。覆盖询问、代审、完全访问、强制隔离、撤权、拒绝、审查额度不足和部分执行。验证未授权启动零次，获批启动一次。 |
| H2 变更展示 | 先用临时仓库验证基线、并发、非 Git、超限与撤销冲突。同步替换服务端、Web、CLI 的展示和撤销说明，移除仅为 Shell 全量撤销存在的捕获与合并分支，保留专用工具保护。 |
| H3 并发与生命周期 | 同时调整核心 409、适配器写占用和后台资格，覆盖预览加编辑和测试、有限任务加文档、同目标冲突、停止、异常退出和服务恢复。防止重复启动、锁泄漏和管理权丢失。 |
| H4 本机集成 | 用临时工程验证 VS 实际目标架构、Blender 单帧与异常脚本、Docker 独立测试资源及 gh 测试仓库。涉及真实外部写入需相应授权。先用 CLI，确认通用能力缺口后才加适配。 |
| H5 综合验收 | Web、CLI 同一服务回放六场景及拒绝路径，执行类型检查、构建、完整回归与适用的 Windows MXC、浏览器实测。分别报告模拟、真实通过、跳过与原因。 |

六场景的成功信号依次为可访问的保留预览、预览期间完成修改与验证、长编译期间推进文档并按结果续接、图形验证结束清理、终止回合后预览仍可管理、终止测试后临时进程树清理。增加反例，拒绝 Docker 申请后仍能继续本地工作，远端发布状态不明时不重复发布。

每阶段单独验证和提交，协议变化同步更新文档与测试。替换完成就删除废弃分支，不维护双轨兼容。回退代码前核实运行中任务归属，不能清库或遗失受管进程。

## 8. 实施记录

H0 已在 [会话回归测试](../tests/harness.test.mjs) 复现四项基线。模拟执行器配合真实会话和内存数据库，确认 MXC 预检失败时没有命令入口，后台宿主编译和预览后的可写命令均在准备、审批和排队前返回 409。真实临时 Git 仓库确认同一路径再次修改可产生相同状态记录。类型检查及四项测试通过。后续阶段逐项替换旧限制断言。

H1 已拆开 Windows 沙箱预检与前台宿主申请。沿用原有审批和派发前复核。沙箱不可用时 Pi 只接受显式单次提权和理由，服务端独立拒绝缺少申请的调用。强制隔离项目不探测宿主。保留既有专用 Git 可用性条件。后台资格与冲突处理留到 H3。

Windows 宿主默认检查通过 348 项，按条件跳过 72 项。随后收紧 Git 入口条件并补充实机用例，重新通过类型、lint 和 10 项定向验证。定向组包括模拟预检失败后真实 PowerShell 经审批仅写一次、拒绝和撤权零启动、真实 Pi/MXC 权限路由及 NDK 前台单次编译 AArch64 对象文件。预检失败通过测试注入，没有卸载 MXC。复跑时按 [B9 环境要求](29-后台任务管理开发计划.md) 设置 MXC 和 NDK 变量。

```powershell
node --env-file=scripts/runtime.env --test --test-concurrency=1 --test-name-pattern="H0 |H1 |T116–122|B9 ARM64 approved host" tests/harness.test.mjs tests/approval.test.mjs tests/workspace-review.test.mjs
```

### H2 文件观察与撤销分离

可写命令复用 [MXC Git 查询](../packages/adapters/src/sandbox/git.ts)和[状态解析](../packages/adapters/src/sandbox/git-output.ts)。在[命令运行前后](../packages/adapters/src/sandbox/changes.ts)比较状态、索引对象与脏文件指纹，同分支 HEAD 改变时附加提交之间的变化路径并提示部分覆盖。分支切换或 Git 不可用时提示无法核对。不会静默改用宿主 Git。非 Git 项目只比对有限文件元数据，跳过依赖子树和受限路径。

- 每次 Git 采样限时 5 秒，最多 512 条状态，单个文件指纹上限 1 MiB，合计 8 MiB。非 Git 遍历最多 512 项。每条命令最多展示 128 个路径。超限提示范围有限或无法核对，观察失败不重放命令。
- 为覆盖同一回合内先后执行的命令，按命令区间记录，Web 汇总去重。CLI 与 Web 命令明细读取同一份 `observation`。期间变化可能已还原或来自外部编辑。常驻宿主预览不建立跨回合快照，忽略文件和工作区外影响需另核对。
- 删除 Shell 文本与目录快照、与文件工具历史合并的分支和混合撤销标记。文件工具仍核验原件和当前版本，保留读取失效与构建产物并发写入检查。只改命令观察字段，没有新增数据库迁移或历史格式转换。同步修正了沙箱不可用时仍将宿主申请入口描述成离线命令的提示。
- 默认 `npm run check` 通过 345 项，跳过 74 项，失败 0 项。实机定向组 17 项通过，含真实 MXC 下的 PowerShell、Git Bash、Git 索引不变、执行期间提交以及后台产物核验。另通过 Edge 和 CLI 重启历史对照。新增非 Git 敏感路径、依赖树、指纹与路径上限、空目录测试。旧的 Shell 撤销测试已按现行需求重写。

```powershell
# 真实 MXC，设置 CHORDWORK_TEST_MXC=1
node --env-file=scripts/runtime.env --test --test-concurrency=1 --test-name-pattern="T143/T254|B6c |H2 |T212 " tests/sandbox-command.test.mjs tests/workspace-review.test.mjs tests/command-changes.test.mjs
# 浏览器组使用 Playwright 的 NODE_PATH 和 CHORDWORK_BROWSER_CHANNEL=msedge
node --env-file=scripts/runtime.env --test --test-name-pattern="B1 T409 browser" tests/approval.browser.mjs
```

### H3 并发与生命周期

已移除同一回合存在后台进程时拒绝所有可写或宿主命令的 409。复用 Pi Operations、MXC、现有命令记录和事件交付，无新增依赖。手动转后台和 10 秒自动交还控制权都不重新启动进程，也不重置执行时限。

- 后台 MXC 默认只读项目。在具备写权限的会话中，有限任务可明确指定 `background: true, workspaceWrite: true`，沿用可写前台审批。已有 `artifact` 仍用于有独立输出目录并需要核验的场景。
- 宿主有限任务支持直接后台运行、单次提权与完全访问。停止本轮清理未保留进程，不能把有限宿主任务转为跨回合常驻。用户预览仍要求原文，单次提权预览由本人批准。完全访问沿用用户明确授予的权限。核实预览地址后才提供可点击链接。
- 预览不再独占整个工作区。普通有限写命令仍按根目录或专用产物目录协调，重叠范围排队并重验授权与输入。未知退出保护和分支切换确认保留。宿主程序的外部资源、端口、缓存和未声明的脚本副作用没有通用冲突识别，预览与测试共用同一输出时仍需核对。
- Windows 默认检查 350 项通过、76 项按条件跳过。定向组 27 项通过，含模拟授权边界和真实进程。追加 Edge、分支切换、自动交还控制权、输入变化和前台命令回归 7 项通过。测试使用模拟模型服务、真实 Pi 及临时工程。Windows 进程、MXC 和 NDK 均为本机执行。MXC 内 NDK 不可用时退出 42，未认可旧产物。宿主 NDK 前后台均生成真实 ARM64 目标文件。

实机组按 B9 设置 MXC、回环、NDK 和图形验证变量。第二组额外通过 NODE_PATH 提供 Playwright，设置 CHORDWORK_BROWSER_CHANNEL 为 msedge。

```powershell
node --env-file=scripts/runtime.env --test --test-concurrency=1 --test-name-pattern="H3 |B9 ARM64|B9 T370|B9 T403|B6b T404 two|B6c T374|B7b T370|B4 T375|H1 failed sandbox|T116–122" tests/harness.test.mjs tests/workspace-review.test.mjs tests/approval.test.mjs
node --env-file=scripts/runtime.env --test --test-concurrency=1 --test-name-pattern="B7b T370.*finish|B6c T408|B4 T376|B6a writable|B9 T403|B1 T409 browser" tests/workspace-review.test.mjs tests/git-version.test.mjs tests/approval.browser.mjs
```

### H4 Windows 本机软件调用

[实机用例](../tests/host-tools.test.mjs)复用[临时项目会话](../tests/support/workspace-session.mjs)。测试用模拟模型发出真实 Pi 工具调用，Web 核对单次提权的命令、理由和未派发状态，CLI 批准后使用当前账户执行。每次调用只生成一条命令记录，通过 `wait_commands` 等待结果，检查退出码和交付状态。测试脚本负责决定下一步，真实模型如何选工具留到综合验收。

这四类任务可以复用现有 PowerShell、Pi Operations 和宿主审批，无需新增 SDK、常驻连接、全局权限或按软件名放行。未启用实机用例时不启动这些软件。默认检查 `npm run check` 通过 352 项，跳过 82 项，失败 0 项。下面 6 项实机用例全部通过。

| 调用 | 本机证据 | 边界 |
| --- | --- | --- |
| Visual Studio 2022 | 从 PowerShell 调用 vswhere，选择 17.x 且具有 x86/x64 编译器的安装。在同一个 cmd 进程初始化 x64 到 x86 的开发环境并执行 cl。目标变量为 x86，COFF 机器码为 `0x014c`，节数非零。 | 仅编译临时 C 文件，不打开 IDE。首次批处理的路径引号被截断，改由 PowerShell 传递安装目录后通过。 |
| Blender 4.5.14 LTS | 通过显式安装路径运行后台 CPU 渲染，核对 64×64 PNG 文件签名、尺寸和结束块。单独注入异常，返回指定的退出码 7，没有新图像。 | 使用出厂场景和自写脚本，不加载个人项目。只验证帧文件结构，不评价视觉质量。 |
| Docker Compose | 仅解析临时 Compose 配置，输出预期服务名。 | 不启动服务或打印完整配置。 |
| Docker Desktop | 固定本机 Linux 引擎管道，用缓存的 Debian 镜像启动只读、禁网、无挂载的隔离容器。启动命令与回合结束后确认容器仍运行。核对唯一标签、名称和完整 ID，再经单独审批按 ID 停止。复查测试资源为零。 | CLI 的退出记录不授予容器控制权。测试使用 `--rm` 和有限生存时间。Docker Desktop 启动可能恢复已有工作负载，测试不自动启停整个引擎。 |
| GitHub CLI 2.96.0 | 明确指定 github.com 和 GET，查询公开仓库 cli/cli，仅返回仓库名。 | 使用本机 gh 已有授权。未向 GitHub 提交写操作。 |

另有两项默认模拟回归。拒绝 Docker 申请后启动次数为零，后续 Pi 写入成功。模拟 PR 发布后响应丢失时，仅收到一次派发，命令记录失败，实际远端结果仍需查询。该用例只验证 Harness 不自动重放，不能替代真实外部发布审批。

**复跑方式**　在仓库根目录使用独立 PowerShell 会话，先构建。按本机实际条件启用对应项目，未启用项会跳过。Docker 组要求本机 Docker Desktop Linux 引擎已运行并有可信的 `debian:bullseye` 缓存，禁止自动拉取。gh 组会向 GitHub 发出一次真实只读请求。

```powershell
npm run build
$env:CHORDWORK_TEST_MXC = '1'
$env:CHORDWORK_TEST_HOST_TOOLS = '1' # VS 2022 与 Compose
$env:CHORDWORK_TEST_BLENDER = 'D:\软件目录\blender.exe' # 替换为实际安装路径
$env:CHORDWORK_TEST_DOCKER = '1'
$env:CHORDWORK_TEST_GH_READ = '1'
node --env-file=scripts/runtime.env --test --test-concurrency=1 tests/host-tools.test.mjs
```

### H5 综合验收

Windows 临时工程使用真实 Pi、本地服务、Web 与 CLI 客户端。模型回复和审批决定由脚本提供。Edge 实际操作了预览链接、面板、终止本轮和接管拒绝，ConPTY 驱动实际 CLI 停止预览。其余步骤通过同一服务的客户端验证。

| 场景 | 实测结果 | 真实模型手测提示词 |
| --- | --- | --- |
| 只启动预览 | 宿主申请一次，npm 启动一次，链接进入模型上下文，回合结束后仍可访问。 | 请运行 npm run dev，确认能打开页面后只发给我访问链接，保留服务。 |
| 预览并开发 | 预览期间 Pi 写入文件，页面读到新内容。可写 MXC 执行 npm 测试一次，产物进入文件观察。 | 请启动预览，把首页标题改成“联调验收”，运行 npm test 并验证修改，留着预览给我看。 |
| 慢编译与文档 | 宿主构建等待文档落盘后才可继续，Pi 独立完成写入。NDK 输出 AArch64，结果仅交付一次。限定目录 MXC 无法使用该编译器，退出 42，未采信旧产物。 | 请用本机 Android NDK 把 sample.c 编译成 ARM64 对象文件。编译期间写 BUILD.md，结束后核对目标架构。 |
| 临时图形验证 | 隐藏 WinForms 窗口绘制位图，校验像素，Agent 停止并确认退出。临时项不进入面板。未覆盖真实 GPU 渲染。 | 请运行示例图形程序，核对首帧背景色，验证结束就关闭程序。 |
| 预览中停止本轮 | 暂停后同一预览仍可访问，可从 CLI 单独停止。 | 请启动预览供我访问，再运行耗时测试。预览不要关闭。 |
| 测试中停止本轮 | 宿主验证子进程已退出。混合场景同时取消构建后处理和 MXC 辅助进程，保留已生成的 ARM64 文件与预览。 | 请运行耗时测试，完成后汇报结果。 |
| 拒绝与隔离 | 拒绝宿主预览后零启动。浏览器接管拒绝后迟到的代审同意不生效。取消对已有服务的检查后，原服务仍可访问。 | 请启动本机预览并写一份启动说明。如果我拒绝启动，仍请完成说明。 |

手测用自备可丢弃项目，先确认脚本、示例和工具链存在。停止场景等目标进程实际运行后点击输入框的终止按钮。拒绝场景选择询问审批并拒绝启动。记录真实模型是否主动说明提权理由、重复申请或轮询、错误等待以及是否报告实际结果。本轮没有指定可用于验收的模型连接，未调用个人账户。Linux、宿主崩溃后的进程树清理和真实远端发布未验收。

**取消等待。** 并行运行两套验收时，已有服务检查的取消请求超过客户端通用 12 秒期限，另有一次 Pi 原生停止超过测试的 18 秒看门狗。单独串行复测两者通过。服务端等清理结束才返回，Web 和 CLI 现在只对取消本轮采用 35 秒期限，收到结果即返回。保留真实退出检查，不重试、不提前确认。模拟 15 秒等待的客户端回归在修改前失败、修改后通过。未改变 Pi 的进程树终止实现，重负载仍可能延迟退出。

**复跑。** 默认组 `npm run check` 类型检查、构建及测试通过，352 项通过、83 项按环境跳过。保留已有 CSS 优先级警告和两条提示。Windows 专项组单独串行执行，39 项全部通过，无跳过。与默认组有重叠，结果不相加。按 H3 准备 MXC、NDK、回环、图形与 Edge 环境，另设 `CHORDWORK_TEST_PTY=1`。在仓库根目录执行以下命令。

```powershell
node --env-file=scripts/runtime.env --test --test-concurrency=1 --test-name-pattern="B7b T370|B9 |H3 ARM64|H3 cancelling|B6a writable|B6b T404 two|B6c |B1 T409 browser|T116–122|H1 failed sandbox|B7d T372 external|B4 T376|H2 real MXC Git|B6b T404 nested|H5 T393|T117 owner|B4 T375 T399|B7 T136" tests/workspace-review.test.mjs tests/git-version.test.mjs tests/approval.browser.mjs tests/preview.browser.mjs tests/approval.test.mjs tests/harness.test.mjs tests/sandbox-command.test.mjs
```
