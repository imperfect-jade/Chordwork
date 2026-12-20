# 模型服务管理中心

[开发总览](../03-开发规格.md) · [模型选择](routing.md) · [运行时与接入](runtime.md) · [预算与权限](policy.md)

首版在同一个界面管理订阅账户、API 和本机 Harness。各节点配置独立，使用原生登录或服务商提供的兼容端点。本地协议转换服务留到后续。以下列出已实现的范围和后续设计。

## 脚本接入变更

开发期已移除 Chordwork 本地 `POST /v1/models` 和 `ChatClient.configure`。外部脚本请使用已配对客户端的 `saveService`（本地 `POST /v1/services`）。供应商的 `GET /v1/models` 仍用于发现模型。以下示例在单个脚本独占配置期间新增连接，服务列表中出现多条新记录时停止并核对。

```js
const before = new Set((await client.services()).map(s => s.id));
const settings = {
  label, baseUrl, models: [model], protocol: 'chat-completions',
  billing: 'metered', tokenField: 'auto', remember: false, apiKey,
};
const added = (await client.saveService(settings)).filter(s => !before.has(s.id));
if (added.length !== 1) throw Error('请核对服务列表');
const serviceId = added[0].id;
const selected = (await client.index()).models.find(m => m.service === serviceId && m.name === model);
if (!selected) throw Error('连接不可用');
```

保留服务 ID 和 `selected.key`，不要记录密钥。重启后用 `client.services()` 按原服务 ID 查出最新修订，核对协议、地址、模型与账号，再用完整配置和 `previous: { id: serviceId, revision }` 补充密钥。遇到 409 时重新核对，避免覆盖其他入口的修改。缺密钥时历史可读，发送被拒绝。

## 按模型自动配置窗口与输出

Web 编辑页按模型展开设置，字段留空即自动，支持逐个恢复。CLI services 显示来源、生效值和扣除输出后的输入空间。服务端已接入 Pi 离线目录。POST /v1/services/limits 只用协议、地址和模型 ID 预览本地默认值。服务清单的 `effective` 按模型返回生效值，`limits` 仅记录手动设置。

保存时按 `model` 在 `limits` 中提交窗口、输出和价格。服务顶层提交 `contextWindow` 或 `maxTokens` 一律返回 400。同一地址和协议下，省略 `limits` 保留仍启用模型的覆盖，空数组清除所有覆盖，显式列表替换全部覆盖。恢复单个模型的自动窗口和输出时保留其 `price` 和其他模型的记录。重复或未启用的模型会被拒绝。更换地址或协议时清空覆盖，不沿用原密钥。

显式读取列表时识别 context_window 或 context_length 和明确的输出限制，保存时按端点和凭据匹配，未识别的字段不推断。最低输入预留暂定为 1,024 Token，实际请求仍需逐次检查。

优先处理模型能力识别、[请求预算](context.md#按模型分配请求空间已确认待实现)和超限反馈，再推进记忆功能。Web 和 CLI 共用服务端解析结果。关闭自动识别或无法命中目录时，仍可手动配置，权限、审批、计费和请求次数限制继续生效。

1. **默认自动识别。** 按服务地址、协议、模型 ID 匹配。优先使用当前端点已返回且含义明确的限制，其次复用锁定版 Pi 的模型目录。第三方代理和本地部署不能仅凭同名模型继承官方容量。未知能力明确标为估计值，初始沿用窗口 32,768、单次输出 4,096。无需后台探测或付费请求。
2. **按服务 ID 和模型 ID 独立保存。** 窗口和单次输出分别支持自动、手动与恢复自动。服务继续管理协议、地址、凭据、计费和输出字段。切换端点或协议后重新识别，旧覆盖值不跨端点继承。Pi 类型留在适配器内。
3. **当前格式持久化。** 重启保留逐模型覆盖、服务身份、协议、地址、凭据策略、启停状态、计费、输出字段和会话关联。启动不发送请求、不执行工具、不重发失败回合。开发期遇到不兼容的库时停止启动，保留原库，参见[切换测试目录](../../README.md)。
4. **配置校验。** 默认展示识别来源、模型容量、最大输出能力和实际采用的单次输出上限。高级参数预览扣除输出后的输入空间，注明还需容纳系统指令、工具及协议。服务端拒绝明显不可用的组合，例如窗口 65,536、输出 65,535。未知模型允许手动校准，不把估计值当成供应商硬限制。

本地已通过 Pi 1.10.0 公开入口 `@earendil-works/pi-ai/providers/deepseek.models` 读取官方 deepseek-flash 的 1,000,000 窗口和 384,000 最大输出。后者是能力上限，不能直接用作每次请求的预留。此验证仅覆盖目录读取。

## 按量模型价格

**已接入单 Agent 估算。** 沿用模型服务编辑页，在按量连接的模型设置内显示「价格」及来源。Web 和 CLI 共用服务端结果。套餐和本地连接不套用按量 API 价格。

| 来源 | 用户看到的行为 |
| --- | --- |
| Pi 内置 | 官方端点、协议和模型 ID 匹配时显示目录参考价。价目随 Pi 升级更新，无须单独联网刷新 |
| 手动设置 | 可为当前连接的当前模型填写费率，手动值优先。升级保留手动设置，选择「恢复自动」后重新匹配。更换端点、协议或计费方式后不沿用原覆盖 |
| 价格未知 | 未匹配的中转、未知模型或缺少适用价格时明确提示。手动值清除后若仍无适用价目，继续显示未知 |

建议只在编辑价格时展开币种和每百万 Token 的输入、输出、缓存读取、缓存写入单价。未填写的项目不当作免费。历史费用保留请求当时的价格来源与版本，更新只影响之后的请求。估算与限额条件见[计价与验证](request-limits.md#价格来源与验证)。

CLI 的 `services` 显示价格来源，`services edit <ID> --stdin` 沿用完整配置，在 `limits` 的相应模型内填写 `price`，如 `{"currency":"CNY","input":2,"output":8,"cacheRead":0.2}`。移除该模型的 price 恢复自动。每次派发保存模型、计费类型、价格来源、费率版本摘要和基础价格。以 Pi 的 calculateCost 计算分项价格，按币种的十亿分之一存储估算，缺少适用费率或用量时保留未知。未接入账单对账，不能据此承诺封顶。

## Chordwork 独立订阅登录

在「设置 → 订阅账户」点击登录，在本机浏览器打开官方授权页。三分钟内完成授权并保持设置页打开。Web 和 CLI 共用本地服务的登录状态。Pi 1.10.0 负责 PKCE、回环回调、凭据交换与刷新。只允许一个待完成的登录，每个提供方同时保留一个账户。当前只使用本机回调，不收集粘贴的令牌。

| 账户 | Pi 接入与限制 |
| --- | --- |
| ChatGPT | openai 的 Responses 路径。Pi 要求稳定的设备 UUID，首次登录在应用数据库生成。回调占用本机 1455 端口。此方式不使用 Codex CLI 的凭据 |
| Google AI Ultra | google-ai-ultra 的 Interactions 订阅端点。Google 可能记录并审阅提示词和回复，见[未付费服务条款](https://ai.google.dev/gemini-api/terms#unpaid-services) |
| Claude | 使用 Anthropic Messages API 密钥。禁止转用 Claude Code 订阅凭据，见[官方使用说明](https://code.claude.com/docs/en/legal-and-compliance) |

登录后在对话选择器中手动选择模型。模型来自 Pi 内置目录，不能证明实际套餐、可用范围和剩余额度。服务端只在内存中持有独立凭据，模型请求仍校验端点、权限与预算。退出中止连接，重启或重新登录不会将旧会话交给新的账户。退出仅清除本机授权，服务商侧撤销需在账户设置中处理。关闭此能力时，API 连接、权限和历史保持独立。

已配对客户端通过 POST /v1/services/login 传入 provider，获得短期 id 与授权 URL。POST /v1/services/login/status 传入 id 和 cancel 轮询、确认接入或取消。退出使用现有 /v1/services/actions 的 remove。服务清单只显示连接信息，不能编辑订阅目标地址。外部 Harness 的状态查询独立运行。

## 已实现的 API 服务管理

每个服务可以填写多个模型 ID。服务、协议、接口地址和模型 ID 共同决定对话绑定。同一个模型可以分别配置在个人与团队账户下。变更协议或接口地址必须重新填写密钥。移除服务、模型或更换地址后，历史仍可阅读，不能自动转移给其他连接。停用只阻止后续请求，进行中的请求继续使用原配置。配置版本冲突返回 409。

配置和检查摘要保存在本机 SQLite。默认密钥只保留在服务内存，重启后编辑原配置补充密钥。勾选记住密钥后使用[系统凭据库](https://github.com/Brooooooklyn/keyring-node)，Linux 指定 Secret Service。凭据库不可用时不自动把密钥写入文件。启动环境和演示服务在启动时注册，不写入服务配置。

| 已认证的本地接口 | 行为 |
| --- | --- |
| GET、POST /v1/services | 查看清单、新增或按版本更新配置。只回传凭据来源和是否可用 |
| POST /v1/services/actions | 启用、停用或移除。移除时清理对应系统凭据 |
| POST /v1/services/catalog | 用表单内的根地址和密钥读取候选模型，查询不创建服务，不保存密钥 |
| POST /v1/services/discover | 主动请求指定根地址下的 GET /models，列出候选 ID。禁止跟随重定向，不自动导入或改变选择 |
| POST /v1/services/check | 显式确认后只测试指定模型。默认一次固定短句请求，输出上限为配置与 64 的较小值。kind 为 tools 时改为一次模拟工具请求，上限为配置与 128 的较小值。分别保存最近结果。记录时间、延迟、文本和用量回报。配置改变后丢弃旧结果 |

保存和刷新清单均不向供应商发送请求。检查使用真实 Pi 传输链，联调使用本机模拟端点。通过检查仅证明短文本请求成功，工具、图片和工作流能力须单独核验。

### 浏览器接入与排查

在「设置 → 模型服务 → 新增服务」从国内服务、国际服务、自定义与本地三组卡片中选择连接。列表按服务名、根地址和模型 ID 搜索。点击「管理模型」直接进入模型编辑区。模型清单可搜索、多选或添加全部匹配项，合并时去重，不覆盖手动填写的 ID，每个连接最多 100 个。切换协议或地址会清空新输入的密钥与候选清单。不同账户建议分别命名。连接的 protocol 可选 chat-completions（旧配置默认）、responses、anthropic 和 gemini。Pi 原生流式请求分别使用 /chat/completions、/responses、/v1/messages 和 /models/{id}:streamGenerateContent。前两种使用 Bearer，后两种使用 x-api-key 和 x-goog-api-key。Anthropic 通过 /v1/models 读取列表，Gemini 自动移除 models/ 前缀。列表只展示首次响应，可手填其他模型。预设填入协议、地址、名称与输出字段，真实账户的授权、模型 ID 和兼容性均需实测。

| 服务商文档 | 表单根地址 |
| --- | --- |
| [DeepSeek](https://api-docs.deepseek.com/) | `https://api.deepseek.com` |
| [OpenAI](https://platform.openai.com/docs/api-reference/responses/create) | `https://api.openai.com/v1` |
| [Claude Messages](https://platform.claude.com/docs/en/api/messages/create) | `https://api.anthropic.com` |
| [Gemini](https://ai.google.dev/api/generate-content) | `https://generativelanguage.googleapis.com/v1beta` |
| [百炼 · Qwen](https://help.aliyun.com/zh/model-studio/base-url) | 北京 `https://dashscope.aliyuncs.com/compatible-mode/v1`，新加坡 `https://dashscope-intl.aliyuncs.com/compatible-mode/v1` |
| [火山方舟 · Seed](https://docs.volcengine.com/docs/82379/1494384?lang=en) | 北京 `https://ark.cn-beijing.volces.com/api/v3` |
| 智谱、月之暗面 | `https://open.bigmodel.cn/api/paas/v4`、`https://api.moonshot.cn/v1` |
| [OpenRouter](https://openrouter.ai/developers) | `https://openrouter.ai/api/v1` |
| [Ollama](https://docs.ollama.com/api/openai-compatibility)、[LM Studio](https://lmstudio.ai/docs/developer/openai-compat)、[vLLM](https://docs.vllm.ai/en/latest/serving/openai_compatible_server/) | 本机回环地址 `http://127.0.0.1`，依次使用端口 11434、1234、8000，均追加 `/v1` |

本地预设默认使用本地计费标记，不自动启动或探测服务。使用 127.0.0.1 或 [::1] 的 Chat Completions 和 Responses 连接可选择本地计费并留空密钥，不勾选记住密钥。新建的免密连接不发送 Authorization，不能自动读取其他服务的凭据。已保存密钥时留空仍保留原密钥。模型列表使用兼容接口 GET /models，未提供此接口的服务可手动输入模型 ID。

Coding Plan 预设采用锁定的 Pi 目录中的 GLM 国内与国际、千问 Token Plan 国内与国际、Kimi Coding 端点。默认选择专用套餐 Key。更改计费来源须重新提供适用凭据。只使用指定端点，不自动切换到按量接口。请核对套餐接受的客户端、地域与模型。应用不推断剩余额度。

“测文本”和“测工具”均需显式确认。工具测试使用 Pi completeSimple、固定的 chordwork_probe 定义和单次请求预算，仅验证模型能否按要求返回一次调用及其参数。没有工具执行器，不包含项目文件或历史。未通过可能与模型、网关、指令遵循或输出上限有关。用量未知不表示免费。

1. 核对地址再输入密钥。远程地址要求 HTTPS。本机 HTTP 使用 `127.0.0.1` 或 `[::1]`。不要附加 `/chat/completions`、查询参数或密钥。
2. 手填模型或部署 ID，最多 100 个。点击「读取模型列表」会把密钥发送到所填地址的 `GET /models`。若服务不提供清单或要求不同的认证方式，可直接手填。列表中的模型可能不支持文本对话。
3. 同一服务下的模型共用上下文窗口、输出上限和输出字段。限制差异大时可分开配置。高级参数里的计费来源用于标记，不查询余额或执行消费上限。
4. 保存后按模型点「测试 → 确认测试」。请求可能计费，30 秒后发起取消。401 检查密钥，403 检查权限和地域，404 检查地址和模型 ID，429 检查限流或额度。遇到参数错误，按供应商要求选择 `max_tokens` 或 `max_completion_tokens`。模型未完整回复 `CHORDWORK_OK` 时测试不会通过，例如推理耗尽这次测试的输出额度。
5. 用输入框下方的模型按钮搜索模型或服务。停用或缺失凭据的模型不会出现在可选列表中。已有对话更换连接会新开对话。旧临时接口创建的对话保留历史，同名服务和启动环境均不能接管。

## 用户如何检查现有资源

当前 `GET /v1/host` 返回服务进程所在主机的清单。启动时只在 PATH 中查找程序，显式刷新 `POST /v1/host/inspect` 才运行固定的版本查询、`codex login status` 和 [Claude Code 登录状态查询](https://code.claude.com/docs/en/cli-reference)。不读取登录文件，命令输出只归类为状态。DSH 与 Antigravity 仅探测安装与版本。显示未知的套餐、配额与模型不可用于自动派发。Windows 的 cmd、bat 包装脚本只显示路径，不通过 Shell 运行。

可在服务启动环境指定可信程序的绝对路径，分别使用 `CHORDWORK_CODEX_PATH`、`CHORDWORK_CLAUDE_PATH`、`CHORDWORK_DSH_PATH`、`CHORDWORK_AGY_PATH`。只配置路径不代表工具已经接入调度。

浏览器打开「设置 → 模型服务」，终端输入 `/services` 查看同一份清单。页面以执行主机为准。下图是后续接入外部工具执行能力时的设计。

```text
模型服务    执行主机 linux-dev     [刷新状态] [新增连接]

订阅账户                 状态          可用范围               额度
ChatGPT · Codex          已登录        Codex 节点             未知
DeepSeek · DSH           需要登录      暂不可用               未知

API 服务                 认证          模型                   计费
百炼 · 北京              已验证        [查看可用模型]         按量
火山方舟                 已配置        [检查 Seed 端点]       按量

本机 Harness             安装状态      能力                   操作
Pi                       内置          主会话、节点           [查看连接]
Codex                    已检测        可交互                 [查看详情]
Claude Code              未检测到      —                      [指定路径]
```

| 区域 | 展示与操作 |
| --- | --- |
| 订阅账户 | 脱敏账号、认证来源、登录状态、已知套餐、可用模型、剩余额度与重置时间、上次核对时间。提供登录、重新验证和查看共享额度。未暴露的信息显示“未知”，不能将登录成功等同于订阅有效 |
| API 服务 | 汇总配置的供应商、端点、区域、认证状态、计费渠道和模型。可新增、编辑、停用和测试。没有列举模型接口时允许录入准确的模型或部署 ID，验证前不标为可用 |
| 本机 Harness | 发现实际可执行文件，显示版本、路径、登录方式、可用模型和交互能力。允许用户指定路径。程序存在、账号可用、特定模型可用、满足节点要求分别判断 |

三类资源关联到同一份连接记录。点击一个模型可查看其可用执行端和受限原因。优先读取工具公开状态和非计费接口。付费试调需单独授权，不能用真实项目资料探测。明确区分未检测、无法查询、需要登录、不可用和可用。展示最近一次检查时间，配置变更后只刷新受影响连接。刷新不切换任何已选模型。

## 六类模型首版接入核对

[Pi 服务商清单](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/providers.md)列出 OpenAI、Anthropic、DeepSeek、Google Gemini 的 API 接入和 Qwen Token Plan。其他端点按 [Pi 自定义模型配置](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md)逐项验证。以下每一行都是接入候选，不能把整个系列标为全面兼容。

| 模型系列 | Pi 主会话或节点的优先验证路径 | 特别检查 |
| --- | --- | --- |
| GPT | OpenAI API，另测受支持的 ChatGPT 授权 | 账号可用的具体模型、工具、额度与 API 路径分开检查 |
| DeepSeek | Pi 内置 DeepSeek API 接入 | 多轮推理与工具结果回传。DSH 登录只证明该执行端有账号路径 |
| Claude | Pi 内置 Anthropic API 接入 | 模型权限、工具调用与缓存计量。不能从 Claude Code 登录推断 Pi 可用 |
| Gemini | Pi 内置 Google Gemini API 接入 | 文本、图片理解、实际出图和文件返回分开验证 |
| Qwen | 百炼按量兼容端点，另核对 Pi 支持的套餐 | 按地域、端点和[具体模型的工具调用能力](https://help.aliyun.com/zh/model-studio/qwen-function-calling)判断。限定交互场景的套餐不能作为通用后台连接 |
| Seed | 火山方舟兼容端点与 Pi 自定义配置 | 验证对应模型或部署 ID、流式事件、[函数调用](https://docs.volcengine.com/docs/ark/function-calling?lang=zh)与多轮工具结果 |

建议每家先选一个可用的具体模型做通用测试。先跑文本与流式输出，再用无副作用的工具完成“查询指定记录 → 接收结果 → 根据结果修订计划”，检查中断、恢复和计量。仅能生成文本的连接可用于符合要求的文本节点，不能列为具备工具能力的主会话连接。节点另测其交付、监督与隔离要求。

## 用户在连接页配置什么

每个可执行选项由模型、Harness、服务端点、认证方式和计费来源组成。同一模型可有多条连接。页面区分账号套餐、按量 API、专用套餐 Key 和本地服务。凭据仅保存受控引用。外部 Harness 自己管理的登录只登记连接和状态。

| 用户已有资源 | 优先尝试的路径 | 计费与限制 |
| --- | --- | --- |
| 已登录的 Codex | 作为节点由应用调用 Codex，探测可用模型、当前认证模式和原生事件 | 按该次实际认证与套餐处理。[Codex 登录说明](https://developers.openai.com/codex/auth/)区分 ChatGPT 订阅与 API Key |
| 希望在内置 Pi 中用 GPT，未配 OpenAI API Key | 核验 [Pi 套餐登录](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/subscriptions.md)与嵌入方式，按支持路径由用户授权 | 核验可用模型、套餐和适用场景。[OpenAI 官方授权说明](https://developers.openai.com/siwc/token-sharing-open-source)区分应用类型和符合条件的请求。不能直接继承已登录 Codex 的会话凭据 |
| 已登录的 DeepSeek Harness | 作为 DSH 节点执行，优先验证能否限定为账号路径并报告计费方式 | [DSH 认证插件](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/account/deepseek-auth/README.md)区分账号与 Key，部分能力可自动选择。无法保证只走账号时，不能标注为“仅用套餐” |
| Qwen API | 使用 Pi 的兼容端点，或验证[百炼官方 Claude Code 配置](https://help.aliyun.com/zh/model-studio/claude-code) | 用百炼对应的凭据与额度。[百炼接入说明](https://help.aliyun.com/zh/model-studio/base-url)区分按量与限定交互式工具的套餐。后者不能按通用后台 API 使用 |
| Seed API | 对照[火山方舟兼容说明](https://docs.volcengine.com/docs/ark/compatible-with-openai-sdk?lang=en)验证 Pi 直连及具体模型的工具调用 | 按方舟对应端点计费。兼容 OpenAI SDK 不保证支持 Codex 所需的全部事件和工具 |

## 主模型与节点如何使用连接

- **主模型列表**只将可供内置主会话使用的连接列为可选。仅能通过外部 Harness 执行的模型显示“仅工作流节点可用”及原因。若支持官方独立登录，给出授权入口。只有 DSH 登录且没有可用的 Pi 连接时，不能承诺 DeepSeek 可直接作为内置主模型。
- **全局审查模型**默认跟随当前执行模型。用户可改选支持独立审查的模型和连接，选择时展示资料接收方、账户与计费方式。仅能在外部 Harness 内执行的模型不一定支持独立调用。设置变更不切换执行模型，不替代项目授权。详见[审查模型选择与费用](policy.md#审查模型选择与费用)。
- **节点审查**在模型与 Harness 旁显示提供方、认证及扣费路径、可用额度或未知状态、资料接收方、是否经过转换。使用 Claude Code 调用 Qwen 时，模型请求发往所选百炼端点，不能推断会消耗 Claude 订阅。辅助工具、搜索、出图等有独立费用时单列。
- **额度管理**同一套餐通过多条连接使用时，按实际共享的额度池聚合并发和用量。不能核实时显示未知，不按零元或无限额度计算。用户可设定只用指定账户、允许按量付费上限、调用次数与并发。套餐耗尽后只允许已审查并明确授权的备选，未经授权不得转付费 API。
- **凭据边界**应用不读取或转发外部 Harness 私有登录令牌。官方授权给本应用的凭据只用于获准的目标与请求。为其他模型配置独立凭据，不将旧登录附加到新端点。若原生工具可能自行切换凭据且无法约束，拒绝要求严格限定扣费来源的任务。

## 节点独立运行

- 每次尝试绑定模型 ID、Harness、连接、授权版本、工具集合、独立会话和工作目录。内置 Pi 的模型、凭据解析与设置按实例传入，不通过修改全局环境切换模型。外部 Harness 使用受控进程配置与隔离目录，不修改用户日常客户端或其他节点的设置。
- 共享账号可共用受控凭据引用与额度账本。聊天、缓存中的私有内容、写入、工具审批、取消和重试以节点和尝试为边界。共享项目成果只通过已授权版本传递。
- 无法确保隔离的组合不列为当前节点可用选项。临时资源冲突可排队。需要改写全局配置或读取其他节点私有会话的组合，即使串行也不得自动启用。

## 兼容模块的交付顺序

1. **统一连接管理。** 用 [Pi 原生与自定义模型配置](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md)接入支持的 API。外部工具走自己的受支持接口，保留原生账号、审批与会话。优先验证无 API Key 的 Codex、DSH 节点和 Pi 中的官方登录。
2. **按节点适配配置。** 优先使用服务商已提供的兼容端点和 Harness 自带的供应商配置。每个进程使用独立配置、凭据引用和工作目录，避免更改用户日常客户端的全局设置。无法隔离的组合不并行切换。先测 Claude Code 与 Qwen 按量 API、Pi 与 Seed。
3. **首版之后再评估本地协议转换。** 借鉴 [CC Switch 的 Codex 路由说明](https://github.com/farion1231/cc-switch/blob/main/docs/guides/codex-deepseek-routing-guide-zh.md)。当 Harness 要求 Responses、上游仅支持 Chat Completions 时，可评估局部转换。只对验证通过的组合开放。转换不会增加账号权限、模型能力或套餐额度。

如采用本地转换服务，仅监听本机，按运行和节点绑定短期凭据、目标端点和模型，隔离并行请求。测试多轮工具调用与返回 ID、流式增量、取消、错误、用量、图像输入和上下文接续。禁止为完成转换静默丢弃工具、审批或输入。原生 Harness 的文件变更、用户干预和审批仍由执行适配器负责。能回答一句话只证明基础连通。

## 供应商图标来源

使用各供应商官网和控制台公开的站点图标，构建时随 Web 分发。按预设主机或本地默认端口展示，仅用于辨识，不能证明服务身份。未知地址使用通用图标。

- [deepseek](https://www.deepseek.com/favicon.ico)
- [bailian](https://img.alicdn.com/imgextra/i1/O1CN01Es0c28049TL083Vo_!!6000000002263-2-tps-64-64.png)
- [volcengine](https://portal.volccdn.com/obj/volcfe/misc/favicon.png)
- [zhipu](https://open.bigmodel.cn/static/images/favicon.png)
- [kimi](https://www.kimi.com/pwa-192.png)
- [openai](https://openai.com/apple-icon.png)
- [claude](https://claude.com/icon.png)
- [gemini](https://www.gstatic.com/lamda/images/gemini_sparkle_4g_512_lt_f94943af3be039176192d.png)
- [openrouter](https://openrouter.ai/favicon/glyph.png)
- [ollama](https://ollama.com/public/icon-64x64.png)
- [lmstudio](https://lmstudio.ai/assets/marketing/logo-192x192.png)
- [vllm](https://vllm.ai/vLLM-Logo.png)
