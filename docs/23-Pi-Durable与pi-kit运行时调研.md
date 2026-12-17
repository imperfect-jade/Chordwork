# Pi Durable 与 pi-kit 运行时调研

2026-12-17 · [开发规格](03-开发规格.md) · [运行时](modules/runtime.md) · [会话](modules/sessions.md) · [上下文](modules/context.md) · [插件](modules/plugins.md)

**建议保留现有 Pi Coding Agent 承载普通对话，优先用它完成用户问题卡片。到后台 Agent 阶段，先验证 Pi Durable 能否直接承担持久化任务执行。** 当前没有引入新依赖、切换会话存储或变更重启行为。下文记录调研和临时实验，接入建议尚未成为产品决策。

## 1. 上游归属与版本

| 对象 | 已核对的事实 | 对 Chordwork 的意义 |
| --- | --- | --- |
| [Pi Durable 1.10.0](https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/package.json) | Pi 官方单仓内独立发布的 `@earendil-works/pi-durable`。依赖 Pi AI 和 Chord 等包，提供自己的 Harness、会话、工具与存储接口。[该版本文档](https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/README.md)标注实验性 | 不能给现有 `AgentSession` 打开一个开关就获得持久任务。试验需锁定版本，升级前用旧库副本验证恢复 |
| [pi-kit 的依赖](https://github.com/Soverius-AI/pi-kit/blob/72daab3498fe477d9038d346871de0d02a908228/package.json) | 快照 `72daab3` 同时依赖 Pi Coding Agent 和 Pi Durable 1.10.0 | 可对照同版本源码，区分普通线程、后台助手和 Rooms 三种执行路径 |
| Chordwork `c50ce2d` | [适配器](../packages/adapters/package.json)使用 Pi Coding Agent 1.10.0。仓库锁文件中没有 Pi Durable。根目录 AGENTS.md 和摘要失效已经接入，见 [T295](modules/acceptance.md) | 保持当前受控资源、工作区、请求限额和审查路径。早期[盘点](22-单Agent实现度与缺口盘点.md)中的根规则缺口已推进，子目录规则仍需单独验证 |

## 2. pi-kit 实际怎样分工

| 路径 | 源码与实现 | 我们可复用的部分 |
| --- | --- | --- |
| 普通会话 | [SessionLifecycle](https://github.com/Soverius-AI/pi-kit/blob/72daab3498fe477d9038d346871de0d02a908228/apps/backend/src/pi/session-lifecycle.ts)创建或重开 Pi 会话，配置项目可信状态、资源加载、内置扩展和界面桥接。[PiSessionService](https://github.com/Soverius-AI/pi-kit/blob/72daab3498fe477d9038d346871de0d02a908228/apps/backend/src/pi/pi-session.service.ts)跟踪未完成的 prompt 和对话框 | 参考扩展注册和事件归属。Chordwork 每轮按当前授权重建会话，继续通过[受控加载器](../packages/adapters/src/pi/resources.ts)提供规则和单轮 Skill。直接重开全部历史会绕过现有上下文筛选 |
| 普通提问 | [ask_user](https://github.com/Soverius-AI/pi-kit/blob/72daab3498fe477d9038d346871de0d02a908228/apps/backend/src/pi/ask-user-extension.ts)注册顺序执行的工具，通过 `ctx.ui.select` 或 `input` 等待。[UiBridge](https://github.com/Soverius-AI/pi-kit/blob/72daab3498fe477d9038d346871de0d02a908228/apps/backend/src/pi/ui-bridge.ts)按 ID 保存待处理 Promise，AG-UI 传递中断与回复 | 可复用 Pi 的调用方式和取消信号。浏览器断开时本地服务仍存活。进程退出后内存中的 Promise 无法恢复 |
| 后台助手 | [BgAgentsService](https://github.com/Soverius-AI/pi-kit/blob/72daab3498fe477d9038d346871de0d02a908228/apps/backend/src/bg-agents/bg-agents.service.ts)持有存储写锁，在单个 Harness 内管理多个会话。先恢复和核对，再 `resume()`。独立任务简报、模型、权限、工作树和报告由宿主管理 | 复用 Durable 的持久任务、收件箱、信号和用量统计。任务所有者、授权、消息去重、重启核对仍由应用负责。共享 Harness 不提供进程级隔离 |
| 后台提问 | [扩展](https://github.com/Soverius-AI/pi-kit/blob/72daab3498fe477d9038d346871de0d02a908228/apps/backend/src/bg-agents/agent-extension.ts)把问题写入文档，[AgentQuestions](https://github.com/Soverius-AI/pi-kit/blob/72daab3498fe477d9038d346871de0d02a908228/apps/backend/src/bg-agents/agent-questions.ts)负责恢复、转交主会话和接收用户答案 | 等待跨进程时保存问题身份和处理状态。pi-kit 用了自己的问题文档。下文的 Durable 信号方案是我们单独验证的另一条官方路径 |
| Rooms | [RoomAgents](https://github.com/Soverius-AI/pi-kit/blob/72daab3498fe477d9038d346871de0d02a908228/apps/backend/src/rooms/room-agents.ts)管理角色线程，[WorkerRunner](https://github.com/Soverius-AI/pi-kit/blob/72daab3498fe477d9038d346871de0d02a908228/apps/backend/src/rooms/room-worker-runner.ts)处理工作树与返工，[Playbooks](https://github.com/Soverius-AI/pi-kit/blob/72daab3498fe477d9038d346871de0d02a908228/doc/designs/room-playbooks.md)定义阶段、角色、工具和审批 | 参考模板、提问、审查和运行记录。工作流确认、版本依赖和成果采用保留在 Chordwork 核心。不能把 Rooms 的全部能力算作 Durable 自带功能 |

[pi-kit 的 ADR-0033](https://github.com/Soverius-AI/pi-kit/blob/72daab3498fe477d9038d346871de0d02a908228/doc/docs/adr/0033-durable-background-agents.md)描述早期 1.3 的取舍。当前版本已有持久休眠和重试机制。该 ADR 关于早期 API 的限制不能直接作为 1.10.0 的结论。

### 插件怎样接入

pi-kit 用 Pi 包与进程内事件总线扩展宿主。请求带 ID，宿主按契约校验，回复与原请求关联。详见[插件协议](https://github.com/Soverius-AI/pi-kit/blob/72daab3498fe477d9038d346871de0d02a908228/doc/docs/plugins.md)。可以借鉴它把输入区按钮、只读数据请求和耗费模型额度的操作分开的做法。

Chordwork 先继续使用已审核的内置扩展。只有具体功能需要时再加宿主接口。事件结构校验约束数据格式，已加载的第三方代码仍拥有所在进程的能力。项目文件不能自行加载代码、连接服务或取得历史。不要为问题卡片引入完整的 AG-UI、CopilotKit 或第二套前端状态管理。

## 3. 本机实验

Windows，Node.js 24.24.0。使用合成消息、回环服务和临时数据库。没有使用真实模型账号、外部付费请求、用户会话或项目文件。未启动 pi-kit 整个桌面应用。

### A. 普通对话可以直接等待用户

用仓库构建后的 [Pi 连接](../packages/adapters/src/pi/connection.ts)、受控资源加载器和[回环模拟服务](../tests/support/model.mjs)创建真实 SDK 会话。临时注册一个顺序执行的 `ask_user`，用 `session.bindExtensions({ uiContext })` 绑定模拟的选择与输入回调。首次请求要求调用工具，保留待回复对象，等待 200 毫秒后回答或取消。

| 场景 | 实测发往回环模型的请求数 | 结果 |
| --- | --- | --- |
| 选择一个选项 | 等待时 1，答复后 2 | 第二次模型请求带上第一次答复 |
| 自由输入 | 等待时 1，答复后 2 | 重复完成同一 Promise，只有首个值进入请求 |
| 等待时调用 `session.abort()`，回调响应取消信号 | 共 1 | 未继续调用模型 |

这证明了 SDK 接口能与现有连接配合。实验没有接入 Web、CLI、HTTP 提交去重或多题表单。两次完成同一 Promise 不能证明两个客户端并发提交安全。

**建议的产品接入顺序**见 [T129–T131](modules/acceptance.md)。先由服务持有带会话、回合和问题 ID 的待办，Web 刷新和 CLI 读取同一份。沿用[现有等待审批时暂停超时的做法](../packages/core/src/chat.ts)，避免等待用户时触发 120 秒无进展取消。把答案与权限审批分开校验。选择与自填并存、多个独立问题一次提交需要宿主提供结构化表单，相关问题等前一答复再发。取消或回合结束后拒绝旧答案。服务重启仍沿用中断规则，待持久恢复单独验收。

#### 补测：同一条模型回复里既提问又调用工具

Pi 1.10.0 的[多题示例](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/examples/extensions/questionnaire.ts)通过 `ctx.ui.custom` 实现分题切换和统一提交，要求 `ctx.mode === "tui"`。Web 可以沿用题目和答案的组织方式。原生 `select` 和 `input` 每次返回一个字符串或取消，无法直接表达跨端的整张多题卡。建议保留 Pi 工具执行、等待和取消接口，由宿主呈现同一份结构化问题。参考 [Codex App Server](https://developers.openai.com/codex/app-server/) 的请求标识与完成通知，客户端收到通知后按服务端状态收起待办。已回答、取消和中断需分别显示。

沿用上面的回环环境，以 `mode: "rpc"` 绑定模拟 UI。临时注册 `exposure: "model-only"`、`executionMode: "sequential"` 的 `ask_user`，使用 `ctx.ui.input` 和工具的取消信号。另一个模拟工具仅在内存中记录端口，不启动进程。模型首条回复同时给出提问和端口 3000 的调用。等待 120 毫秒后回答 5173 或取消。四组等待时均只有一次模型请求，收到成对的 `ui_prompt_start` 和 `ui_prompt_end`。

| 场景 | 模拟工具实际记录的端口 | 累计模型请求 |
| --- | --- | --- |
| 仅使用 Pi 顺序执行，先问后调 | 3000，回答 5173 后仍执行旧参数 | 2 |
| 通过 Pi 事件阻止同批其他调用，先问后调 | 5173，来自下一条模拟模型回复 | 3 |
| 同样处理，模型将工具排在提问前 | 5173，来自下一条模拟模型回复 | 3 |
| 先问，等待时中止会话 | 无 | 1 |

**已确认[仅暂停提问者](modules/sessions.md#提问者如何暂停和继续)。** 提示模型单独发起一次提问。若混在同一批里，可在 Pi 的 `message_end` 识别完整调用清单，通过 `tool_call` 阻止该批其他调用并告知模型原因。同批独立读取也跳过，不自动补跑。其他会话和已运行的后台进程不在此范围内。示例中的 5173 来自脚本预置回复，实验只验证执行顺序和阻止能力。真实模型能否正确采纳答案、多题交互和跨端接续仍需另测。

#### 补测追问与重新提问的顺序

沿用 Pi 1.10.0、回环模型与模拟 UI。第一条脚本回复询问渲染方式，第二条先输出解释再调用一次提问工具，第三条结束。第一张卡片等待时排入追问，观察 100 毫秒未新增请求，再让工具返回「转入讨论，未作答」。另测排入后清空队列并中止。以实际发出的 HTTP 消息和 Pi 事件核对顺序。

| 排入方式 | 第二次请求中的追问 | 本次脚本的请求总数 |
| --- | --- | --- |
| `session.prompt` 指定 `streamingBehavior: "steer"`、`expandPromptTemplates: false` | 紧随工具结果，以用户消息出现。收到解释正文后再收到第二次提问 | 3 |
| `session.followUp` | 此时尚未送达，第二次提问回答且模型结束工具循环后才处理 | 4 |
| 排入后调用 `clearQueue()`、`abort()` | 没有第二次请求 | 1 |

建议通过 `preflightResult` 核实追问已入队，再结束原提问等待。仅入队不会唤醒仍在等答案的工具。上表只验证 SDK 时序，解答内容和再次提问由模拟模型预设。实际产品仍需验证跨端竞争、停止、历史重建、模型采纳和界面顺序。详见[交互规格](modules/sessions.md#先讨论再发新卡片)。

#### 普通消息也可直接作答

沿用上述环境，分别发送明确答案附带新要求、部分回答附带追问、委托选择和暂停请求。先用 `steer` 排入原话，再让工具返回中性的 `replied_in_chat`。四组第二次请求中，工具结果后都只出现一次用户原话。部分回答组的脚本另发一张卡片，共 3 次请求，其他组各 2 次，均未调用额外的分类模型。这验证了[普通对话作答](modules/sessions.md#通过普通对话作答)的传递方式。模型回答由脚本预设，真实意图理解和任务暂停效果尚未验证。

### B. Durable 的跨进程恢复行为

在仓库外独立临时目录安装 `@earendil-works/pi-durable`、`@earendil-works/pi-ai`、`@earendil-works/chord`，全部为 1.10.0，禁用安装脚本。每组使用独立 SQLite 文件和两个 Node 进程。使用 Pi 的 `fauxProvider`，用追加日志记录模型入口和模拟工具入口，计数跨进程保留。设置 `settings.retry.maxRetries = 0`。

首进程用 `openNodeSqliteStorage` 和 `Harness.open` 创建根会话，提交带稳定 `requestId` 的输入，记录 submission ID。模拟异常中断用 `process.exit(0)` 直接退出，跳过 Harness 清理。第二个进程用相同注册表和数据库重开，调用 `await harness.submission(id, context)` 取回提交，按下表恢复。结束后用相同请求 ID 再提交相同输入，七组均返回原提交 ID。

| 场景 | 第二个进程的观测 | 两进程累计模型调用 |
| --- | --- | --- |
| 工具已返回 `kind: "sleep"` 等待信号后退出 | 重开时仍为 sleeping。错误类型返回 invalid，首答 delivered，重复答 duplicate，结束后再答 closed。只处理首答 | 2，提问和回答各一次 |
| 模型请求进行中直接退出 | 恢复后提交为 unanswered，原因为 interrupted | 1 |
| 模型请求进行中只调用 `harness.close()` | 重开并恢复后再次请求模型，提交完成 | 2 |
| 同上，重开后先只查提交，再调用 `submission.wait()` | 查询后等待 300 毫秒时累计 1 次，未显式调用 resume，调用 wait 后增加一次 | 2 |
| 模型请求进行中先 `await root.abort(context)` 再 close | 恢复后原因为 aborted，未重发 | 1 |
| 模拟工具留下执行标记后直接退出，未声明可重放 | 工具标记共 1 次，模型继续生成回答。回答完成无法证明工具成功 | 2 |
| 同样的工具显式声明 `replay: "safe"` | 工具标记共 2 次，表明重复执行。实验刻意用无害标记观察次数 | 2 |

**提交去重与外部动作去重是两个问题。** `maxRetries: 0` 也无法保证所有恢复场景都无新增请求。单纯打开详情不能调用会驱动任务的等待接口。主动停止使用明确取消语义，保留待续任务则在重新调度前核对权限、请求预算和外部效果。文件落盘、脚本、Git 提交和外部写请求的结果未知时先查证，不能只凭一次提交 ID 就声明可重放。

实验采用模拟模型入口计数，未验证实际供应商是否计费、断电、多个进程同时写入或真实沙箱进程接管。参考[官方恢复语义](https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/README.md#persist-and-resume)、[信号示例](https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/test/examples/38-signals.ts)、[工具等待示例](https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/test/examples/40-tool-waits-for-webhook.ts)和[审批门控示例](https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/test/examples/44-approval-gate.ts)。

### C. 等待一个任务会影响同一存储的其他会话

分别使用两个新数据库做对照。首进程在同一个 Harness 中创建根会话甲和独立会话乙，分别提交唯一标记，两个模拟模型调用都进入等待后执行 `harness.close()`。次进程只取回甲的 submission，只调用甲的 `wait(context)`，没有显式调用 `resume()`。记录等待返回后 350 毫秒内的模型调用标记。

| 次进程打开方式 | 等待甲的结果 | 模拟模型日志 |
| --- | --- | --- |
| 普通可写 | 甲完成 | 甲、乙均重新进入模型 |
| `Harness.open` 设置 `readOnly: true` | 抛出 `ReadOnlySession` | 甲乙均无新请求 |

**会话 ID 不能限定调度范围。** 实验未模拟撤权。若乙在停机期间被撤权，单独核对甲就开始等待，仍有触发乙的风险。只读查看可优先用宿主已有记录，必要时再用上游只读打开能力。恢复执行需要在允许调度前核对所有未完成工作，并在模型和工具实际调用前按所属任务检查。向用户展示单个任务的进度不应隐式启动执行。

## 4. 后续复用边界与验证顺序

1. **先完成单 Agent。** 用户问题卡片走现有 SDK。长期运行的开发服务器由进程管理模块负责启动、输出、停止与核实。持久化 Agent 无法凭数据库记录重新接管已消失的进程。
2. **后台只读试点。** 先试一个按指定版本审查代码的 Agent。只传目标、约束和获准证据，创建独立会话。上游的 fork 会带入父历史。仅在授权范围一致并确实需要继承时考虑使用。普通询问可排到本次运行结束，需尽快纠正时再用 `steer` 在当前工具轮后送达。见[繁忙会话](https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/README.md#busy-conversations)。
3. **验证宿主能否管住每一次请求。** 同一存储只允许一个写入者。宿主记录任务尝试与 Durable 提交的对应关系，正文与运行态避免重复保存。恢复前复核项目绑定、规则版本、模型、授权与额度。验证两个任务共享 Harness 时，允许恢复甲不会顺带运行被撤权的乙。测试重启、只读浏览、工具结果不明、用户取消、重复回报和压缩请求，核对真实发出的请求数。未完成前不开放自动恢复。
4. **再评估工作流。** [任务图](https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/README.md#task-graph)适合查看活动任务和等待关系，可给调试面板提供数据。已结束的任务会离开活动图。计划版本、两次用户确认、跨 Harness 调度、死锁处理、成果采用、按依赖重跑和预算预留仍由 Chordwork 核心负责。先验证一条子任务链能完整追溯，避免提前开发第二套通用调度系统。
