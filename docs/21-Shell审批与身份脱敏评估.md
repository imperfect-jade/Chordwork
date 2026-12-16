# Shell 审批、Git 边界与身份脱敏评估

2026-12-16 · Windows 本机 MXC · [当前权限策略](modules/policy.md)

以下为修复前的基线与设计建议，当前行为见[权限策略](modules/policy.md)。T279、T280 已覆盖项目内 Git 指针修复。文件服务仅在绑定范围内读取有大小限制的 gitfile 和 commondir，不调用宿主 Git 解析不受信任的路径，避免在授权前读取项目外目录。

## 本机验证

在一次性项目内使用 Git Bash 和 Windows PowerShell，由两种 Shell 分别启动相同的 Node 子进程。测试使用工作区可写、离线 MXC，不涉及完全访问。

| 场景 | 结果 |
| --- | --- |
| 项目根目录有普通 .git 目录 | 追加 HEAD 和新建标记均被拒绝，普通文件可写且出现在差异中。工作区快照排除 .git。见 T277 |
| 根目录没有 .git | 创建该目录被拒绝，普通文件可写。见 T277 |
| 根目录 .git 是指向项目外独立 Git 目录的文件 | 在目标目录写入测试标记被拒绝 |
| 根目录 .git 是指向项目内独立 Git 目录的文件 | **两种 Shell 都写入成功，存在保护缺口** |
| 专用 Git 操作 | T224 拒绝外部 gitdir，T241 核对分支和工作树结果，T243 核对审批和既有对话历史 |

两种指针文件布局用原生 Git 的独立元数据目录功能和临时工程手工验证。T277 只覆盖前两种。测试不证明任意脚本无风险，也没有将 Git 元数据纳入普通文件撤销。

[ProjectFiles.commandScope](../packages/adapters/src/storage/files.ts) 按固定目录名建立只读路径，未包含指针文件解析出的真实元数据目录。专用 Git 工具拒绝此布局，无法覆盖 Shell 和普通文件工具。应优先参照 [Codex 的受保护路径](https://learn.chatgpt.com/docs/agent-approvals-security) 补齐。建议复用可信 Git 的目录解析能力，校验绑定、真实路径和共享目录，令文件写入、命令、快照和恢复共用同一范围。解析失败或目标发生变化时暂停写入并提示用户，不能扩大读取范围。加入指向项目内外、目标变更和无效指针的验收用例。当前可使用普通根目录 .git 仓库，特殊布局先用只读权限。

## V2.1 建议按操作能力触发审查

[Codex 自动审查](https://learn.chatgpt.com/docs/agent-approvals-security) 处理已有审批请求，也允许规则要求沙箱内审查。[命令规则](https://learn.chatgpt.com/docs/agent-configuration/rules) 可表达受限的参数前缀。Chordwork 当前 [authorize](../packages/core/src/chat.ts) 对沙箱内命令直接放行。独立审查仅处理满足条件的提权请求。

建议保留快速路径，先在「帮我批准」模式评估以下方案，未获确认前不改变现有行为。

- 固定只读工具和只读沙箱查询直接执行。优先用已有结构化工具，避免解析任意 Shell 文本来判定安全。
- 对已明确指定的高风险操作、来源不明的项目脚本和无法判定影响的可写命令，使用现有独立审查 Agent。审查只接收目标、实际解释器、工作区范围、命令和有限的相关上下文，无工具权限。审查不能扩大权限。无法识别底层脚本时不得仅凭程序名认定安全。
- 可能大范围丢失数据、违反用户意图或触及授权外资源时，按策略阻止或转本人确认。预算耗尽、超时、解析失败都不得默许。审查结果仅绑定本次操作，项目或脚本发生变化时失效。
- 先在合成任务上测漏放、误拦、额外请求量和延迟。规则只作触发器，真正的权限上限由 MXC 和服务端保持。不要为每条命令调用模型，也不要默认预执行再重放。

[ParseGap](https://arxiv.org/abs/2611.29546) 报告了审批器解析与真实 Shell 语义的差距。[Caper](https://arxiv.org/abs/2610.40753) 研究通过快照沙箱观察实际副作用后再决定是否保留结果。当前按轮净变化无法提供这种事务隔离，不能用事后撤销模拟。两篇均为预印本，未在本项目复现实验。

## V6 建议先减少来源，再处理发送给模型的内容

[OpenAI Agents SDK 工具护栏](https://openai.github.io/openai-agents-python/guardrails/) 提供工具执行后替换输出的位置。[Redakto](https://arxiv.org/abs/2608.18260) 研究本地脱敏与假名化。[身份关联研究](https://arxiv.org/abs/2603.18382) 提醒多个弱线索仍能关联身份。建议复用现有输出检查路径，不为每段输出增加另一轮模型请求。

1. 优先使用无用户名的私有临时根，逐次创建受限目录，验证 ACL 和清理。避免直接使用共享可写目录。
2. 从可信宿主 API 取得本次临时路径、用户目录和账户名。按最长前缀、路径段和已知字段进行本地替换，覆盖 Windows、正斜杠和 Git Bash 路径表示。临时路径显示为 `<TEMP>`，用户目录为 `<HOME>`。仅对能识别的所有者字段替换账户名。保留普通源码和同名业务文本。
3. 在现有双流分行检查之后、事件发布和持久化之前处理，覆盖分块和末行。额外检查主模型及审查模型的工作目录、工具错误、历史回放、摘要、调试导出。项目绝对路径已获单独授权，若也要隐藏，需要统一改为相对路径并同步说明。占位符仅用于展示，不在任意 Shell 文本中自动反向展开。
4. 用合成中文账户、空格、短路径、跨块输出、同名文件和敏感凭据回归。以模拟供应商收到的完整请求为准，同时验证项目相对路径仍能读写。不能保证任意命令输出不可重新识别。

## V8 Git 配置

Codex 本地 [ShellEnvironmentPolicy](https://github.com/openai/codex/blob/main/codex-rs/config/src/shell_environment_policy.rs) 的环境继承基线默认为 all，可由配置调整。是否能读到 Git 配置还取决于环境、运行平台和沙箱授权。[Git 身份](https://git-scm.com/docs/git-config) 由 Git 有效配置和环境决定。未核实 Codex 桌面应用每个内部 Git 操作的实现。

Chordwork 的 [普通工具链](../packages/adapters/src/sandbox/toolchain.ts) 使用临时 HOME 和隔离的全局配置路径。[专用查询](../packages/adapters/src/sandbox/git-runner.ts) 另行禁用系统属性文件，[批准后的提交](../packages/adapters/src/sandbox/git-host.ts) 使用宿主 Git 并检查身份。建议让普通离线命令也创建空配置文件并统一系统属性策略，保留项目 .gitattributes。用临时身份验证正式提交，避免把真实凭据、全局配置和钩子暴露给沙箱。后续已在共享工具链中落实隔离配置，见 T284。
