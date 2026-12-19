# 运行时与接入

[开发总览](../03-开发规格.md) · [产品设计](../02-产品设计.md) · [验收用例](acceptance.md)

## 内置运行时

普通会话继续使用 Pi Coding Agent。用户提问与后台 Agent 的候选接入路径、SQLite 恢复实验和重发风险见[Pi Durable 与 pi-kit 运行时调研](../23-Pi-Durable与pi-kit运行时调研.md)。当前未引入 Pi Durable。

### M0 实现进度

已固定 Pi Coding Agent SDK 1.10.0。运行 `npm run typecheck` 后执行 `node --test tests/pi.test.mjs` 可单独复现。测试使用真实 SDK 和回环 HTTP 服务，模拟 Chat Completions 的流式响应，另外通过 tests/services.test.mjs 模拟 Responses、Anthropic Messages、Gemini 流式接口和两种订阅账户回调。未连接用户账号或外部厂商。

- `createPiRuntime` 显式接收端点、模型、API 密钥、上下文窗口与最大输出。每次 `open` 新建内存配置、模型运行时和会话。普通项目在文件授权有效时向模型提供经校验的真实工作目录。SQLite 保存 Pi 生成的摘要和已完成的文本轮次。[Pi 本地资源](plugin-center.md)按约定目录自动发现。仅用户选中的 Skill 正文进入本轮请求。项目指令和第三方扩展不自动执行。
- `run` 输出文本增量、压缩状态和已报告的用量。活跃时可用 `followUp` 排队，`cancel` 中止当前回合，`close` 释放会话。错误经归类后返回。测试覆盖连续对话、并发隔离、取消和重新创建会话，属于 T26、T96 的内置部分。
- 每个实际 HTTP 请求前计数，设置上限后同时扣减本轮额度。关闭预热、自动重试和重定向。纯文本为摘要单独预留一次请求，文件回合与回复和工具后续请求共用上限。压缩失败时保留已生成的完整回复并记录压缩结果。请求次数用于执行限额，计价、金额账本和待审批恢复尚待接入。

### 受控工具验证

沿用 [Codex 的工作目录上下文](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/core/src/context/world_state/environment.rs#L591-L595)。服务每轮核对项目身份，Pi 会话、文件工具和本轮 Shell 以同一项目根为起点。模型收到的 `<cwd>` 使用正斜杠，路径中的标记字符转义。文件工具只接受项目相对路径，审批显示主机原生路径。Pi 的内部配置目录独立于项目。

[项目根规则](context.md)通过 Pi getAgentsFiles 加载，每个授权回合重新读取。规则变化时不使用旧摘要。

Pi 1.10.0 默认在自定义提示中也加入 cwd。通过内置 `before_agent_start` 钩子，无工作区时直接使用宿主提示，独立对话、关闭文件访问的项目回合和工作流讨论都不附加目录。手动输入或历史问答中已有的路径仍可能在模型上下文内。

普通项目在符合要求的 Windows 主机提供按项目和会话策略审批的前台命令。按[Git Bash 优先重构指南](../20-Git-Bash优先重构指南.md)由服务端选定本轮解释器，Pi 只注册对应的命令工具。执行边界见[权限与工作区](policy.md)，其余终端功能及调研见[Shell 命令执行与终端管理调研](../08-Shell命令执行与终端管理调研.md)。

普通项目会话遵循[工作区权限](files.md)。Pi 使用原生 ls、find、grep、read、edit、write。模型、Web 和 CLI 通过同一入口在只读 MXC 内运行 Pi 的 find、grep 及其 fd、rg 子进程。宿主解析授权起点，在返回结果前核对路径和敏感内容，并负责读取与修改的版本检查。

`node --test tests/pi-tools.test.mjs` 通过真实 Pi 工具循环和脚本化响应验证。无工作区时工具清单为空。只有宿主提供固定检查函数时才启用 `cw_check`，普通项目对话不提供检查命令。工具事件标明动作、调用 ID、目标文件名和结果，底层异常不会直接发送给模型。

宿主的写入函数负责在落盘前核对授权、取消状态和旧内容。测试工程在临时目录验证 T22、新旧存档读数、T23 同一会话续改、T24 拒绝与冲突、T26 只读清单和 T60 压缩后不重复写入。测试中的授权与检查函数是本地夹具。普通项目的权限、直接写入、持久化差异与跨入口撤销由 `tests/files.test.mjs` 验证。工作流节点审批和多文件事务尚未接入。

### 服务进程验证入口

`apps/server/src/direct.ts` 按需装配内置会话。启动状态页不会初始化 Pi。开发命令在独立进程内调用同一装配入口，未向浏览器或终端开放未认证的会话接口。

| 命令 | 行为 | 证据与边界 |
| --- | --- | --- |
| `npm run pi:demo` | 无需配置，使用回环服务和内存游戏设置副本 | 五次模拟模型请求。核对实际工具结果，模型回答由脚本给定 |
| `npm run pi:probe -- --live` | 从进程环境读取 `CHORDWORK_PI_BASE_URL`、`CHORDWORK_PI_MODEL`、`CHORDWORK_PI_API_KEY`。端点使用 HTTPS 或回环 IP 的 HTTP，程序追加 `/chat/completions`。缺少显式开关或配置时停止 | 发送内置系统说明和固定短问句，最多一次请求，输出上限 64 token，30 秒后发起取消。可能计费。返回 `ok`、文本增量与用量是否可见、回合状态。只有收到预期短语才通过。不能据此判断工具、长上下文、认证套餐或计价能力 |

本地模拟端点实际收到了指定的 64 token 输出上限。Pi 1.10.0 的这条调用路径会保留 4096 token 余量，传入 4096 的窗口在测试中仅剩 1 token 输出。连接检查采用 8192 的测试窗口，不写回任何模型能力记录。真实厂商连接均未测。

### 主 Agent 的运行环境

首版优先采用内置 Pi Coding Agent SDK。工作流模式下主 Agent 主要与用户讨论、维护文档、制定计划、协调节点和核对验收证据。开发由工作节点承担。关闭工作流时，主 Agent 仍能独立编辑文件、使用工具和验证结果。外部 Harness 作为执行端接入，首版不做主运行环境切换。

[Pi SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md)提供会话持久化、流式事件、消息排队、上下文压缩和自定义工具等基础能力。建议通过自定义工具让主 Agent 读取已授权的项目记录、保存文档草稿、提交计划草稿、查询节点状态和请求变更。服务端独立执行两次用户确认、依赖检查、预算预留、权限判定、死锁处理和进程恢复。模型不得调用用户确认接口。

M0 先用模拟服务验证“讨论 → 保存草稿 → 等待用户 → 跨入口接续 → 提交计划 → 等待第二次确认 → 接收节点事件 → 汇总证据”。等待用户或节点时，项目服务保存状态并释放模型执行名额，无需主模型持续轮询。只有出现可复现、无法用适配层解决的关键缺口，才重新评估运行环境。单一模型缺少工具能力或账号未授权时先排查连接。

### 方案 A 的接入边界与取舍建议

- 只在运行时适配器内引用 Pi 类型。向服务提供创建或恢复会话、提交输入、追加指令、订阅事件、中止和释放资源等操作。界面、任务图、预算和项目表使用自有类型与 ID。Pi 会话引用只在适配器边界解析。
- 首轮用受控工具和模拟模型验证，不默认加载用户已有的 Pi 扩展、配置或凭据。优先用公开接口解决差异。能通过适配器内的配置、事件转换或自定义工具处理的小差异可接受。
- 如关键路径必须长期维护源码补丁、让调度器依赖 Pi 内部会话树，或无法在调用前落实授权和费用上限，先复现最小失败案例。只针对受阻部分比较方案 B（Pi Agent Core + Pi AI），不同时建设两套运行时。

### 内置 Agent 与项目服务的职责

1. **单任务。** 提问可直接回答。需要执行时，在同一服务登记一次任务尝试，按需多轮调用工具，返回差异与证据。简单修改不额外调用规划模型，也不强制启动外部 Harness。若已有活动运行，检查写入冲突。直接模式不得借追加任务绕过工作流审查或启动待审节点。
2. **多任务。** 工作流开启后，主 Agent 先在主会话与用户讨论并确认[开发文档](planning.md)，再制定或绑定计划。用户审查并单独确认本次工作流后，主 Agent 才可按计划提交子任务、询问角色、等待结果和汇总证据。任务进入同一调度器。等待时释放执行名额。限制嵌套委派，避免底层运行时另起一组不可见的并行任务。
3. **状态归属。** 单次模型对话、工具回合和上下文压缩可交给运行时。项目服务保存决定、任务、成果版本、审批、预算和恢复记录。原生会话 ID 只是可选引用。后端切换后可从项目快照重建必要上下文。
4. **统一授权。** 主 Agent、子任务和外部工具均遵循[预算与权限](policy.md)。运行时需显式配置可用工具、资源加载、凭据和工作目录。验证模型重试、压缩摘要和工具内部调用是否都能在发生前纳入权限与费用检查。无法约束的路径不进入严格模式。
5. **交互。** 两个客户端共享[独立对话与项目记录](projects.md)，各自保存当前选中的会话。普通进度按角色和动作展示。展开详情可见后端、尝试、费用和输入范围。能转发的授权请求在应用内完成，首次登录或其他必须使用第三方界面的步骤明确提示。

## 连接与适配器

适配器至少提供 probe、estimate、start、cancel 和事件流。resume、追加输入、审批、工具调用、用量回报按实际探测声明。probe 区分程序存在、登录可用、模型可用、已通过真实测试。默认不为探测发起付费请求。start 接收任务快照、隔离目录、截止时间、预算许可和尝试 ID，返回外部调用引用。统一事件包括 started、progress、question、approval_required、artifact、usage、completed、failed 和 cancelled。

| 连接 | 建议首版路径 | 必测边界 |
| --- | --- | --- |
| Codex | 交互节点使用 [App Server](https://learn.chatgpt.com/docs/app-server)，仅明确的批处理任务可用非交互执行 | 协议版本、流式事件、审批、追加指导、恢复、取消。不得把仅返回终稿的连接标为可交互 |
| Claude Code | 候选路径为 [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) 的 TypeScript 接口，验证能否使用用户选定的模型与配置 | 实际模型、会话续接、工具审批、工作区限制和内部委派控制 |
| DeepSeek Harness（DSH） | [headless JSON 事件](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cli-help.md)，通过标准输入传任务 | 中文目录、多行输入、会话 ID 失效、进程树退出、权限不满足 |
| Antigravity | 用 [Antigravity CLI 非交互模式](https://antigravity.google/docs/cli/headless/) 的模型选择与流式 JSON 验证批处理路径。仅有事件流时不承诺实时介入 | 已登录状态、目标模型、工具与图片输出、权限、能否追加指导和恢复 |
| Claude、OpenAI、DeepSeek API | 各自独立适配，统一成文本、工具请求和结构化结果 | 限流、内容截断、无效 JSON、用量缺失、工具权限 |
| Gemini API | 文本与图片理解、[图片生成](https://ai.google.dev/gemini-api/docs/image-generation)分开声明和选择模型。Pi 承载会话时可通过受控工具调用图像服务 | 能看图但不能出图、工具额外授权、空图片、格式尺寸不符、生成成本 |
| 本地检查程序 | 注册过的构建、测试、资源解码及报告引用检查 | 超时、失败码、无图形环境、截图与构建版本不一致 |

以上为接入与验证路径。[选型模块](routing.md)应依据具体连接和工具的探测结果推荐，不能将公开接口文档视作本机兼容性测试结果。

### Codex 节点接入

本机 Codex CLI 0.177.1 的 App Server 非实验字段协议清单已核对以下方法。尚未以真实账号跑通交互。上线前按实际版本做能力探测。

| 用户行为 | 协议与处理 |
| --- | --- |
| 打开开发节点 | 服务通过 `thread/start` 建立受管线程并保存绑定。用 `thread/read` 核对可用历史，恢复交互使用 `thread/resume`。不依赖扫描其他客户端的记录 |
| 指导正在开发的节点 | 活跃回合用 `turn/steer` 携带 threadId 和 expectedTurnId。空闲线程用 `turn/start`。回合已变化时显示未送达，禁止误投或自动重复。中断用 `turn/interrupt` |
| 查看开发过程 | 按 `item/started` 和 `item/completed` 归档条目。收集 `item/agentMessage/delta`、`item/commandExecution/outputDelta` 和文件变化条目。用 `turn/diff/updated` 更新回合差异 |
| 处理授权 | 接收 `item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/permissions/requestApproval`，按原请求类型答复。根据 `serverRequest/resolved` 等事件同步待办，审批与最终执行状态分别记录 |

其他连接分别声明能否实时查看、继续对话、审查差异、转发审批和恢复历史。仅返回终稿的连接只可用于明确允许的批处理节点。缺少必需能力时提示选择其他连接，不静默丢失监督能力。

## 本地客户端接口

### 终端行为

- `wf` 无参数且标准输入、输出均是[交互终端](https://nodejs.org/api/tty.html)时进入 TUI。按当前目录提示匹配项目，无匹配时可直接开始独立对话，也可选择或创建项目。无终端且无参数时输出用法并退出。显式子命令直接执行，管道不显示动画、颜色和交互提示。
- 持续输入框支持中文、多行粘贴、输入历史、角色选择和斜杠命令。窄屏切换为单列，日志分批刷新并限制缓冲区，确保键盘操作不被大量事件阻塞。过滤工具输出中的终端控制序列。
- `/tasks` 查看[后台任务](gui.md#后台任务列表)及当前运行的并行分支。`/diff`、`/approvals` 读取差异和待审批项。`/impact`、`/adopt`、`/pause` 复用下表命令。`/exit` 只退出当前客户端，最后一个客户端退出也不[关闭本地服务](../08-Shell命令执行与终端管理调研.md#退出客户端与关闭本地服务)。脚本遇到审批返回待处理状态和审批 ID，禁止默认同意。

### 命令与 API

### 已实现的独立对话接口

默认监听端口为 41731。如果系统返回 EADDRINUSE 或 EACCES，服务只重试一次，交给系统分配空闲端口。显式设置 `CHORDWORK_PORT` 则按指定端口监听，失败时报告地址与系统错误码。数据目录由 SQLite 独占，端口回退不会绕过单实例限制。

服务成功绑定后先写本次凭据，再原子发布只含端口号的 `server.port`。正常停止时清理两者。CLI 优先使用显式端口，否则读取同一数据目录的 `server.port`，文件不存在时兼容旧版默认端口。CLI 只连接回环地址，发送凭据前先检查公开健康接口。浏览器使用启动或重新配对时给出的实际地址。

只监听 127.0.0.1。公开 `GET /v1/health` 仅返回服务标识、接口版本和状态。CLI 从用户数据目录下的 `cli-端口.token` 读取启动时生成的凭据。浏览器通过 `POST /v1/pair` 用一次性配对码换取本次服务运行期间有效的 Bearer 令牌。配对码 5 分钟有效。CLI 可用 `POST /v1/pairing-code` 换新码。校验 Host 和 Origin，写操作只接受 JSON。

| 认证后接口 | 行为 |
| --- | --- |
| GET /v1/conversations、GET /v1/conversations/:id | 读取对话和模型列表、单对话时间线 |
| GET /v1/projects | 按执行主机、规范化目录和文件系统标识复核项目状态。失联或目录已变更时仍可查询历史和讨论文本 |
| POST /v1/permissions | 用 projectId 或 chatId、mode 和 bindingVersion 更新权限 |
| POST /v1/files/diff、POST /v1/files/undo | 按 turnId、path 获取差异，撤销时另传预期文件写入版本 version 和项目 bindingVersion |
| POST /v1/files/recovery/preview、POST /v1/files/recovery/apply | 按会话、锚点回合和模式预览整轮撤销或历史恢复。可限定路径，确认时提交当前预览确认码 |
| POST /v1/files | [项目文件](files.md)的目录、搜索、读取、新建与版本化保存操作，提交当前项目的 bindingVersion |
| POST /v1/projects | 提交稳定的 id、name、绝对路径 root、createFolder。仅显式选择创建才新建末级目录。可传 chatId，在同一 SQLite 事务内登记项目、变更独立对话归属并记录转入。磁盘目录不受数据库回滚影响 |
| POST /v1/projects/rebind/preview、POST /v1/projects/rebind/apply | 传项目 ID、绑定版本和目标路径以预览目录变更。确认提交预览凭据。换绑递增绑定版本，跨目录换绑同时重置文件权限与模型上下文起点 |
| POST /v1/projects/pick-folder | 点选时在 Windows 执行主机打开系统目录选择器。空请求体使用 JSON 对象，返回规范化的 root，取消返回 null。一个服务同时处理一个选择窗口。目录登记仍走项目接口 |
| POST /v1/projects/transfer | 将 chatId 整段转入 projectId。重复转入相同项目无副作用，已属于其他项目返回 409。转入不增加消息版本 |
| POST /v1/workflows | 用主会话 id、projectId、name、modelKey 登记讨论中的工作流和空主会话，不派发。项目或归属变化后推送 projects 通知 |
| GET、POST /v1/services | [模型服务管理](connections.md)提供持久化配置及 actions、catalog、discover、check 子接口。密钥不写入 SQLite |
| GET /v1/host、POST /v1/host/inspect | 查看执行主机清单，主动检查工具版本和受支持的登录状态 |
| POST /v1/models | 兼容旧版单模型连接，只注册到本次服务进程。旧临时对话可通过原端点和模型 ID 的临时连接或启动环境恢复 |
| POST /v1/messages | 提交会话 ID、消息 ID、预期版本、模型连接标识与文本。项目对话携带匹配的 projectId 和 bindingVersion，独立对话省略。第一条消息创建普通会话。重复提交同一消息返回已有回合。归属不符、过期版本、连接不符或并发发送返回 409 |
| GET /v1/events | NDJSON。首条 ready 后可读取快照，后续逐行发送模型列表变动通知或当前回合快照。接收方按回合 ID 更新，重连重新读取历史 |
| POST /v1/cancel | 同时指定会话 ID 与回合 ID。旧请求不能取消后来发送的消息 |

应用内 Pi 会话默认启用[上下文压缩](memory.md)。纯文本每轮最多一次回复请求和一次摘要请求。普通项目对话启用[文件工具](files.md)后，默认不设请求次数上限，设置上限后摘要与模型回复共用次数。连续 120 秒无进展时停止，等待用户审批命令期间暂停计时。单条输入最多 8000 个 UTF-16 码元。触发阈值随连接配置的上下文窗口变化。回合的 `compaction` 记录状态、摘要请求次数和供应商返回的摘要用量，`usage` 包含本轮已报告的总用量。未纳入模型上下文的成功轮次由 `omitted` 返回，受有效摘要覆盖的轮次仍属于本轮上下文。旧客户端历史可继续读取。浏览器或 CLI 断开后服务继续运行。服务异常退出时，仍在生成的回合标记为 `interrupted`，重开会话继续保留完整记录。

回合可附带 `cacheUsage` 和 `contextUsage`。Pi 原始流事件仅用于判断供应商是否明确报告缓存命中值，实际用量沿用 Pi 归一化结果。`cacheUsage` 记录可量测请求的输入和命中 Token。`contextUsage` 采用 Pi 的 `getContextUsage()`，紧接成功压缩时可用 Pi 的压缩后估算值。原始事件和上下文文本不进入这两个字段。旧回合没有这两个字段时仍可读取原用量。

### 后续项目与工作流接口

下表为后续设计，统一使用 /v1 前缀。CLI 的 wf 为临时命令名。读命令支持 --json，运行事件支持按序号续读。写命令携带幂等键和预期版本，重复命令返回原结果，版本冲突返回 409 与最新版本，权限拒绝返回 403。

| 用户动作 | CLI 示例 | 本地接口 |
| --- | --- | --- |
| 新建独立对话 | `wf chat new` | POST /conversations，明确独立类型，无项目引用 |
| 将独立对话完整转入项目 | `wf chat move C2 --project game` | POST /conversations/C2/move，提交目标项目与预期归属版本，返回原会话 ID。重复请求不得创建副本 |
| 建项目、绑定目录 | `wf project create game --root .` | POST /projects |
| 新建项目对话 | `wf chat new --project game` | POST /projects/game/conversations |
| 新建与查看项目工作流 | `wf workflow new game "游戏开发"`、`wf workflow list game` | POST 与 GET /projects/game/workflows，新建时只创建工作流和主会话 |
| 查看工作流对话 | `wf chat list --workflow W1` | GET /workflows/W1/conversations，可按运行和节点筛选 |
| 查连接与能力 | `wf doctor --project game` | GET /projects/game/connections |
| 设置授权与角色 | `wf config apply game --file settings.json` | PUT /projects/game/config |
| 创建与查看库角色 | `wf agents save --file reviewer.json`、`wf agents list` | POST /agent-templates、GET /agent-templates |
| 从库添加节点 | `wf plan add P1 --agent shader-review@2` | POST /plans/P1/nodes，指定模板版本与覆盖项，校验计划修订权限 |
| 调整运行或节点的子 Agent 权限 | `wf delegation R3 off`、`wf delegation R3 --node T2 allow` | PATCH /runs/R3/delegation，提交预期策略版本，返回实际许可及原因 |
| 直接执行或自动规划 | `wf run game "修改音量" --mode direct`、`wf run game "完成图形学大作业" --mode auto --preview`，主模型取用户设置或显式指定 | POST /projects/game/runs |
| 查看与确认开发文档 | `wf spec show game`、`wf spec confirm game --version 3` | GET /projects/game/spec 与 POST /projects/game/spec/confirm，校验预期版本和内容哈希 |
| 审查工作流 | `wf plan show P1` 可读取，浏览器或 TUI 的 `/plan` 提供交互审查和确认 | GET /plans/P1 与 POST /plans/P1/reviews，写入要求独立用户交互凭据及所展示版本，普通脚本、模型与工具无确认权限 |
| 查节点记录、追加指导 | `wf history C2`、`wf send C2 "保留兼容逻辑"`，提交时带预期绑定版本 | GET /conversations/C2/items 与 POST /conversations/C2/messages |
| 查看、跟踪 | `wf status R3`、`wf watch R3 --after 80` | GET /runs/R3 与 /runs/R3/events |
| 查差异、审批列表 | `wf diff R3`、`wf approvals R3` | GET /runs/R3/diff 与 /runs/R3/approvals |
| 联系美术 | `wf ask game artist "先试试黄昏配色"` | POST /projects/game/messages |
| 预览影响、采用 | `wf impact D8`、`wf adopt D8 --version 2` | GET /proposals/D8/impact 与 POST /proposals/D8/adopt |
| 干预和重试 | `wf pause R3`、`wf resume R3`、`wf reassign T2 --to codex`、`wf retry T2`、`wf cancel T2` | POST /runs/R3/actions 或 /tasks/T2/actions |
| 审批和导出 | `wf approve A2`、`wf deny A2`、`wf export R3 --out ./delivery` | POST /approvals/A2/actions 与 /runs/R3/exports |
| 改计划和复用 | `wf plan update R3 --file change.json`、`wf template save R3 game-flow`、`wf run game --template game-flow` | POST /runs/R3/revisions、/templates、/projects/game/runs |

自动与模板模式下，未确认开发文档时返回主会话 ID、文档状态和待决问题。确认后才生成或绑定执行计划。付费规划需事先取得授权。计划校验通过后返回 `pending_review`、请求 ID、计划 ID 和版本，等待用户审查。即使省略 `--preview` 也不得直接执行。脚本可提交、读取和修改草稿，不能代替用户确认。通用工具审批、恢复命令和批量批准均不处理工作流确认。

服务端在用户确认新工作流后生成运行 ID。事件流可用 SSE，事件含序号、请求 ID、计划 ID、运行 ID（如有）、任务 ID、尝试 ID、类型、时间和脱敏负载。客户端发现序号缺口先重新加载快照再接续。客户端不直接调用服务商或读取别的执行者的凭据。

### 项目请求与思考展示

2026-12-15 核对 [DeepSeek Harness 主循环](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/core/agent-loop/src/agent.ts#L310-L360)与[并行工具配置](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/core/agent-loop/README.zh.md#L27)。默认 10 控制一批安全并发工具的数量。Chordwork 继续使用 Pi 的工具循环。只有启用文件权限的项目对话在省略 `maxRequests` 时不限次数。手动限额仍在请求发出前强制执行，`turn.requests` 记录实际请求次数。生成文本、思考增量、工具参数和执行进度会重置无进展计时。命令自身时限仍单独执行。

[DeepSeek 思考模式](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/)可通过 `reasoning_content` 返回思考文本。Pi 1.10.0 已能将其解析为 `thinking_delta`，并在同轮工具调用后按协议回传。适配器只转发公开的文本增量，忽略签名及不透明数据，不额外发起模型请求，不强制改变供应商的思考模式。可选的 `turn.thinking` 随会话写入本机 SQLite，配对客户端可读，可能包含项目片段。重建后续回合只使用原有问答和有效摘要，展示字段不追加到提示中。
