# 终端客户端

## 通过对话接续工作

在普通项目会话中直接说明目标、修改要求或指名恢复旧任务。询问进度不会授权继续执行。核对中断操作需要当前项目读取权限。

## 个性化与记忆

执行 `npm run cli -- memory --json` 查看本机设置、偏好与来源。输出包含私人内容，请勿粘贴到公开日志。修改时从标准输入传入一个 JSON 对象，使用刚读取的 revision。遇到版本冲突时重新查看当前设置。

```powershell
'{"action":"settings","revision":0,"learn":false}' | npm run cli -- memory --stdin
```

settings 可分别修改 use、learn、instructions。override 带 chatId 和需要覆盖的开关，两个都省略时恢复跟随。save 带 text，可选原 id 和 projectId，省略 projectId 时全局使用。delete 带 id，undo 撤销最近一次删除，clear 需传 confirm 为 true，清除自动学习记录。所有操作均需要 revision。

## 模型服务

交互输入 `/services` 或执行 `npm run cli -- services` 查看 API 服务、本机 Harness 和账户状态。加 `--refresh` 明确运行本机版本及受支持的登录检查。下列示例省略 `npm run cli --`。脚本输出可在末尾追加 `--json`。

| 命令                                                        | 行为                                                                                                                                                                                                                             |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `services login openai` 或 `services login google-ai-ultra` | 在运行服务的本机打开授权链接。凭据仅本次启动有效，通过 services remove 服务ID --yes 退出                                                                                                                                         |
| `services add --stdin`                                      | 从管道读 JSON，必填 label、baseUrl、models（模型 ID 数组）与 apiKey（本地免密可省略）。protocol 可选 chat-completions（默认）、responses、anthropic、gemini。remember 默认 false。请从安全的密钥来源构造输入，不在命令行粘贴密钥 |
| `services edit 服务ID --stdin`                              | 用完整配置更新服务，协议和地址都未变时可省略 apiKey。与新增相同，未传的可选项使用默认值                                                                                                                                          |
| `services enable 服务ID`、`services disable 服务ID`         | 启用或停用指定服务                                                                                                                                                                                                               |
| `services discover 服务ID`                                  | 请求模型清单，不自动导入                                                                                                                                                                                                         |
| `services test-tools 服务ID 模型ID --live`                  | 仅验证工具调用格式，发送一次可能计费的请求，不执行工具                                                                                                                                                                           |
| `services test 服务ID 模型ID --live`                        | 明确同意一次可能计费的文本调用。未通过返回非零退出码                                                                                                                                                                             |
| `services remove 服务ID --yes`                              | 删除服务和保存的对应凭据，保留历史记录                                                                                                                                                                                           |

服务 ID 用于管理。发送消息时使用 `models` 输出的模型连接 ID。

## 项目和工作流讨论

项目根目录使用执行主机上的本地绝对路径，带空格时加引号。在仓库根目录执行 `npm run cli -- projects` 查看清单，后续命令同样省略前缀。

用 `projects rebind 项目ID "目标绝对路径"` 预览目录变更，核对后在同一命令追加 `--confirm 预览确认码`。同一目录移动沿用原权限、上下文和撤销记录。换到另一份目录后在项目或对话中明确重新授权。

| 命令                                                    | 行为                                                                                   |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `projects add 名称 绝对路径 [--create] [--move 对话ID]` | 默认使用已有目录。指定 `--create` 才创建末级目录。指定 `--move` 时同时转入整段独立对话 |
| `projects show 项目ID`                                  | 显示工作文件夹状态、项目内对话与工作流主会话 ID                                        |
| `projects move 对话ID 项目ID`                           | 完整转入已有项目，保留会话 ID 和消息记录                                               |
| `send new "消息" --project 项目ID [--model 连接ID]`     | 在项目内发起普通对话。不指定项目时始终新建独立对话                                     |
| `projects discuss 项目ID 名称 [--model 连接ID]`         | 创建工作流讨论。多模型时须指定主模型。此操作不发送消息或启动任务                       |
| `chat 对话ID` 或 `send 对话ID "消息"`                   | 继续项目对话或工作流主会话                                                             |

交互模式用 `/projects` 查看项目，`/project 项目ID` 列出会话并切入该项目的新对话。用 `/model 连接ID` 选择新对话模型，`/workflow 名称` 在当前项目开始工作流讨论。用 `/move 项目ID` 转入当前独立对话，`/new` 切回新独立对话。

## 项目文件

项目的默认权限由普通会话继承。新项目预选 `workspace-write`，旧项目升级后使用 `none`。可写时工具直接落盘，停止生成后已写入的文件仍然保留。开启文件工具时默认不限次数，可能持续计费。下面的脚本命令省略 `npm run cli --`。

- `projects add 名称 绝对路径 --permission read-only` 创建默认只读项目。已有项目用 `projects permission 项目ID workspace-write` 修改默认值。
- `send new "审查项目" --project 项目ID --permission read-only` 单独设置新会话权限。省略权限时跟随项目。
- `permission 对话ID none` 关闭此会话的文件访问。用 `permission 对话ID inherit` 恢复跟随。可选 `read-only` 或 `workspace-write`。
- 文件权限为只读或可写时，普通项目对话将工作目录绝对路径发给所选模型，文件工具仍使用项目相对路径。独立对话、关闭文件访问及工作流讨论不附带工作目录。历史消息中的路径不会自动删除。
- 交互终端用 `/permission` 查看权限，通过 `/permission read-only` 或 `/project-permission workspace-write` 调整。

普通项目对话按当前权限使用项目根目录。脚本可用 `send new "找出渲染入口" --project 项目ID --permission read-only --requests 8` 设置新会话为只读并限制请求次数。`--requests` 支持 1 至 100，摘要计入次数。省略时本轮不限次数。浏览器设置只在本地浏览器生效。CLI 等待命令审批时暂停无进展计时。模型公开返回的思考文本流式写入标准错误，`history` 可重看，`--json` 结果中的 `thinking` 与 `answer` 分开。

交互命令 `/files [目录]`、`/read 路径`、`/find 关键词` 只在本地列目录、查看文本、检索内容，不调用模型。路径相对项目根目录，用 `/` 分隔。脚本命令如下。

| 命令                                                 | 行为                                                         |
| ---------------------------------------------------- | ------------------------------------------------------------ |
| `files list 项目ID [目录]`、`files read 项目ID 路径` | 查看目录或文本与版本。脚本取原文请使用 `--json` 的 text 字段 |
| `files search 项目ID path 关键词`                    | 搜索路径。改用 text 可搜索内容并返回行号                     |
| `files mkdir 项目ID 路径`                            | 创建一级目录                                                 |
| `files create 项目ID 路径 --stdin`                   | 从管道读入 UTF-8 文本创建文件，同名时失败                    |
| `files save 项目ID 路径 版本 --stdin`                | 按读取时的版本保存管道传入的全文，空输入会清空文件           |
| `files review 对话ID 回合ID 路径`                    | 查看本轮在该文件上的差异                                     |
| `files undo 对话ID 回合ID 路径 --yes`                | 核对版本后撤销该文件的修改、新建或删除                       |
| `files undo-turn 对话ID 回合ID`                      | 预览仅撤销所选回合仍生效的文件修改                           |
| `files restore 对话ID 回合ID`                        | 预览恢复该回合和本会话后续仍生效的文件修改                   |

对整轮撤销或历史恢复，先预览，再在同一条命令末尾加 `--confirm 预览确认码` 执行。脚本可重复使用 `--path 路径` 预览和确认指定文件。交互终端可用 `/undo-turn 回合ID` 或 `/restore 回合ID` 处理当前会话。历史消息和差异保留，可用 `/history` 查看恢复结果。

命令结束后查看期间变化的路径和覆盖范围。Git 项目可通过 Git 核对工作区与暂存区。文件工具的差异与撤销仍使用 `files review` 等命令，Shell 修改不纳入撤销。参见[变更展示](../../docs/31-Harness权限与执行重构计划.md)。

用 `history 对话ID` 查看操作与修改。详见[项目文件限制](../../docs/modules/files.md)。

## 命令审批

默认「询问我」。项目和会话的审批方式独立于文件权限。空闲时在 Web 输入区、项目设置或终端切换。交互终端使用 `/approval` 和 `/project-approval` 加相应模式。

| 操作                           | 示例                                                                             |
| ------------------------------ | -------------------------------------------------------------------------------- |
| 项目默认帮我批准               | `npm run cli -- project-approval 项目ID review`                                  |
| 新会话单独选择                 | `npm run cli -- send new "运行测试" --project 项目ID --approval review`          |
| 已有会话提权时询问或恢复跟随   | `npm run cli -- approval 对话ID ask` 或 `npm run cli -- approval 对话ID inherit` |
| 全局指定独立审查模型或恢复跟随 | `npm run cli -- reviewer 模型连接ID` 或 `npm run cli -- reviewer follow`         |
| 仅限可信项目，明确开启宿主命令 | `npm run cli -- approval 对话ID full --confirm-full`                             |

`ask` 和 `review` 直接运行只读沙箱和可写沙箱的常规命令。其他可写命令由本人或独立 Agent 审查，识别到删除等高风险操作时询问本人。可写会话中的脚本可以修改或删除项目文件。申请单次宿主执行时，`ask` 询问本人，`review` 在可写会话中交由独立 Agent 审查，仅低风险可代为批准。风险较高或无法审查时询问本人。审查计入本轮请求次数。拒绝后不会自动重试。

**完全访问风险**　`full` 允许命令直接访问宿主文件和网络，脚本可能删除或覆盖项目以外的文件。只追踪项目内可记录的变更。专用文件工具的删除与覆盖仍须本人确认。新建项目时在 `projects add` 加 `--sandbox-required` 可强制该项目的前台命令使用离线沙箱，禁止单次提权和完全访问。

## Windows 前台命令

新旧项目对话默认优先使用 Git Bash。新建时可在 `send new` 后加 `--shell bash`。已有对话空闲时运行 `npm run cli -- shell 对话ID powershell` 选择 Windows PowerShell，改为 `bash` 固定 Git Bash，改为 `auto` 恢复优先模式。设置与 Web 同步。自动模式下 Git Bash 不可用时会说明原因，只有通过检查的 PowerShell 可接替。固定选择失败时本轮停用命令。

审批与历史显示检测到的 Node.js、npm 和 Git 程序位置。执行 `npm test` 或 `npm.cmd run build` 前请核对项目脚本和实际写入目录。沙箱保持离线，依赖需要预先安装。见[工具链验收](../../docs/16-Windows沙箱开发工具链验收.md)。

在支持实时 MXC 的 Windows 服务上，有文件访问权限的普通项目对话可申请执行一条前台命令。终端会显示待执行命令、实际路径和回合 ID。可在 Web 审批，也可在另一个终端运行 `npm run cli -- command 对话ID 回合ID 命令ID allow`。将末尾改为 `deny` 即可拒绝。审批与运行状态可用 `history 对话ID` 查看。一次批准允许该命令及子进程使用宿主账户文件和网络权限。用 `cancel 对话ID` 或交互终端的 Ctrl+C 请求停止当前回合和运行中的命令。

## 独立对话

此处管理命令解析、标准输入输出、退出码和后续的交互式 TUI。命令与 TUI 共用客户端，保持无桌面的 Linux 主机可以独立运行。机器可读结果写入标准输出，诊断写入标准错误。

用 `npm run cli -- chat` 进入逐行交互，`/list` 查看对话，`/open ID` 接续，`/history` 刷新历史，`/models` 和 `/model 连接ID` 为新对话选模型。生成时 Ctrl+C 可取消当前回复。`/exit` 退出。终端不带参数也会进入交互，管道环境显示帮助。

脚本使用 `npm run --silent cli -- send new "你好" --json`，返回结果中的 `chatId` 可替代 new。多个模型时在消息后加 `--model 连接ID`。其他命令包括 `status`、`pair`、`models`、`list`、`history 对话ID` 和 `cancel 对话ID`。凭据与服务共用同一用户目录。完整 TUI 设计见[运行时与接入](../../docs/modules/runtime.md)。

### 交互终端管理任务

在聊天输入提示符输入 `/tasks`，或编辑草稿时按 `Ctrl+G`。默认显示当前会话。任务列表和日志操作不会向模型发送消息。生成中如需同时管理任务，可另开终端运行 `npm run cli -- chat 对话ID`。

| 列表输入                 | 操作                                                               |
| ------------------------ | ------------------------------------------------------------------ |
| `chat`、`project`、`all` | 切到当前会话、当前项目或全部项目。无所属项目时不提供 `project`     |
| `r`                      | 重新读取列表和用时                                                 |
| `log 1`                  | 读取编号 1 的近期输出。运行中按事件接收新增输出，按 Enter 返回列表 |
| `stop 1`                 | 请求停止编号 1 的进程。等待退出时按 Enter 只离开等待，不撤销请求   |
| `q` 或空行               | 回到原对话，恢复快捷键打开前的草稿                                 |

编号在本次列表内固定，切换范围或任务重排后仍指向原命令。关闭后再进列表时请重新核对编号。日志中的文字可能由项目程序生成。看到较早输出省略提示时，当前记录只保留后段内容。

## 模型窗口与输出

`services --json` 的 effective 列出各模型生效值及来源。新增服务省略 limits 即自动识别。编辑时省略 limits 会保留同端点已有设置，传入空数组可全部恢复自动。指定 limits 时提交需要保留的所有覆盖项。服务顶层的 `contextWindow` 和 `maxTokens` 已移除，提交会返回 400。下例固定两个模型各自的窗口和输出。若只恢复 alpha 的自动窗口和输出，保留其 model 和 price，并完整保留 beta。

```json
{
  "limits": [
    {
      "model": "alpha",
      "contextWindow": 65536,
      "maxTokens": 4096,
      "price": { "currency": "USD", "input": 1 }
    },
    { "model": "beta", "contextWindow": 32768, "maxTokens": 2048 }
  ]
}
```

## 命令时限与任务时长

`command-timeout project <项目 ID> 480` 设置每条 Shell 命令最多运行 8 分钟。用 `command-timeout chat <会话 ID>` 查看生效值及来源，末尾加 `inherit` 恢复跟随，或加 `unlimited` 明确不限。全局示例为 `command-timeout global 600`。设置影响新回合，Agent 可为具体命令缩短时限。

`duration project <项目 ID> 720` 独立限制任务执行时长。先触及的限制生效。等待用户批准不计入命令运行时间。

## 查看与控制命令

Windows MXC 或已获授权的宿主命令启动后，可在另一个终端使用输出中的三个 ID。以下命令使用同一服务，末尾可加 `--json`。

```text
process <对话 ID> <回合 ID> <命令 ID> read
process <对话 ID> <回合 ID> <命令 ID> background
process <对话 ID> <回合 ID> <命令 ID> stop
```

`read` 末尾可加 UTF-16 偏移量。下一次从 `command.outputStart + command.output.length` 继续。返回起点大于请求偏移时表示较早的内容已经截断。命令输出保留最近 16000 个字符。`background` 只结束前台等待，命令持续运行。到 10 秒仍在运行时自动切换。命令时限先到时优先停止。`stop` 仅请求停止选定命令，退出状态以实际记录为准。关闭客户端不会停止服务端命令。

### 保留单条后台命令

`process <对话 ID> <回合 ID> <命令 ID> retain` 对应「本轮结束后保留」。该选项只适用于只读沙箱后台命令，不打断 Agent 的工作或显式等待。用户明确要求的预览启动后自动保留。可写构建和宿主临时任务会随本轮停止。本轮正常完成或点击对话框右下角终止键后，选定命令继续运行，仍可通过 `read` 查看或 `stop` 停止。命令时限和本地服务关闭清理规则继续生效。
