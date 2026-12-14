# 单 Agent 工具修复与验收

2026-12-14 · 普通项目对话 · Pi 1.10.0 · Windows PowerShell

后续工作目录、编码和分页修复及最新验收数据见[单 Agent 基础修复计划与验收](11-单Agent基础修复计划与验收.md)。下列实测数量对应上一阶段。

**本次实测** 在 Windows、Node 24.24.0 上，静态检查和构建成功，106 项测试通过，失败、取消和跳过均为 0。MXC 实机探针八项全部通过。测试中模型由本机模拟服务提供，未使用真实 DeepSeek 服务。第 3 节是手动验收步骤，本次未在浏览器逐项操作。构建仍有 lucide-react 的两条 `use client` 提示。

## 1. 先看结论

曾经创建的 `test.txt` 在用户撤销后消失符合预期。验证是否写入要一起核对工具状态、历史差异、撤销记录和当前磁盘内容。不要单凭模型回复或当下目录状态推断之前的操作。

| 环节 | 现在的行为 | 验收用例 |
| --- | --- | --- |
| 文件与搜索 | 工具声明项目相对路径。搜索区分无匹配、已过滤、已截断。忽略规则影响递归搜索，不决定文件权限 | T145 |
| 整体重写 | 本轮完整读取同一版本后才能用 `write` 覆盖。重复页不能补空缺，截断部分不算已读，磁盘变化后重新累计 | T146、T148 |
| 局部编辑 | 用 `edit` 修改已读且唯一的精确原文。整批验证，任一片段未读、不匹配、重叠或不唯一则整批拒绝 | T147 |
| 多工具调用 | 同一条模型回复里的读取结果，最早在下一条模型回复时才能用于授权修改 | T152 |
| 内容保护 | 对文件完整快照、写入结果、正文命中文件和返回给模型的工具文本做本地检查。命中后隐藏敏感内容或拒绝操作 | T149 |
| 命令审批 | 每条命令单独审批，批准只生效一次。完整显示命令、工作目录、可写范围和时限。拒绝疑似凭据及影响显示的控制字符 | T143、T150、T151 |
| 命令执行 | Windows MXC 限制写入并禁网。标准输出和标准错误在发布前分别检查，保留取消、超时和真实退出码 | T143、T144 |

### 文件操作判定

- 新文件可直接用 `write` 创建，父目录必须存在。目标已存在时不能走新建路径覆盖。
- `read` 默认每页 100 行，offset 从 1 开始。按 Pi 返回的后续位置继续。单页最多 2000 行或 50 KiB，UTF-8 文本文件上限 1 MiB。单行超限、请求预算不足等情况可能无法完整读完。向用户报告限制，保留文件原样。
- 整体覆盖前，所有页必须来自本轮同一文件版本。只看过目录、搜索摘录、历史回复或上一轮文件内容都不够。写后再次整体覆盖需重读当前版本。局部读取后只能编辑已读部分，局部修改后再读需要继续修改的片段。
- `edit` 适用于局部修改。完整读取以后仍允许有意的整文件替换，服务无法判断模型是否正确理解了所有业务语义。交付前检查差异并运行项目验证。
- 手动保存继续使用版本冲突检查。撤销及检查点只覆盖记录在案的 Pi 文件写入。**命令产物、手动保存和外部编辑不在该范围内。**

## 2. 可重复的 PowerShell 验收

请在仓库根目录打开一个新 PowerShell 窗口。以下自动化测试使用临时项目、合成数据和本机模拟模型，不需要真实 API Key。真实 MXC 验收可能发送微软要求的执行诊断。

### 2.1 核对环境和构建

```powershell
Set-Location -LiteralPath 'D:\Codex\workflow'
$env:Path = 'D:\Program Files\nodejs;' + $env:Path
node -p "process.execPath"
node --version
npm.cmd --version
$env:PI_OFFLINE = '1'
npm.cmd run lint
npm.cmd run build
```

本机应优先解析到 `D:\Program Files\nodejs\node.exe`。Windows 前台执行使用 Node 24 时要求 24.21.0 或更高的 24.x。若仍指向 DevEco Studio 自带的 Node 18，先修正当前窗口的 PATH。其他电脑按实际安装路径调整。

首次检出或依赖未更新时，先在仓库根目录运行 `npm.cmd ci --ignore-scripts`，再检查和构建。此命令会重建依赖目录。离线搜索要求提前准备好 `rg` 和 `fd`，Pi 也会检查自己的 bin 目录。每条命令都应成功退出，构建失败时不要使用旧 dist 判断结果。

### 2.2 文件与模型工具

```powershell
node --test --test-timeout=45000 tests/files.test.mjs tests/pi-tools.test.mjs
```

通过标准为 T145 至 T150、T152 均通过，失败和取消均为 0。此组运行真实 Pi 工具循环与本机模拟 HTTP 模型。T149 还检查服务端历史和发给模拟模型的请求，避免只在界面上隐藏原文。

### 2.3 Windows 实机沙箱与全量回归

```powershell
npm.cmd run sandbox:probe -- --live --container-ui
$env:CHORDWORK_TEST_MXC = '1'
try {
    node --test --test-timeout=45000 "tests/*.test.mjs"
    if ($LASTEXITCODE -ne 0) { throw '测试未通过，请核对失败用例' }
} finally {
    Remove-Item Env:CHORDWORK_TEST_MXC -ErrorAction SilentlyContinue
}
```

- 探针应报告 `verified`、`processcontainer`、`ui=container`，八项 checks 全部为 true。单独的 `detected` 只说明发现后端。
- T143 覆盖审批前无写入、拒绝、跨入口批准、重复审批、目录及硬链接保护。合成凭据分块写入标准输出，标准错误另测末尾无换行。事件、历史及模拟模型结果只能收到隐藏提示。夹具主动以 7 退出，测试须通过。
- T144 检查取消和截止时间。T151 检查不可见字符及正常多行命令。若 T143 或 T144 显示跳过，就没有完成真实命令验收。
- 单独排查时，在同一窗口设置 `$env:CHORDWORK_TEST_MXC = '1'` 后运行 `node --test --test-timeout=45000 tests/sandbox-command.test.mjs`。验收完关闭该 PowerShell 窗口即可恢复原环境。

## 3. 手动核对 Web 和 CLI

如果服务正在运行，先结束当前测试任务，再重启该服务加载新版本。使用 `npm.cmd start` 和启动时打印的本机配对链接。请使用临时项目。通过真实模型手动发消息可能计费，实际工具选择由模型决定，强制拒绝分支以自动化测试为准。

在另一个 PowerShell 窗口按 2.1 设置工作目录和 Node 路径，再生成样本，保留这个窗口以便验证文件哈希。

```powershell
$sample = Join-Path ([IO.Path]::GetTempPath()) ('cw-review-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $sample
$target = Join-Path $sample 'pages.txt'
$utf8 = [Text.UTF8Encoding]::new($false)
[IO.File]::WriteAllLines($target, [string[]](1..205 | ForEach-Object { "line-$_" }), $utf8)
[IO.File]::WriteAllText((Join-Path $sample 'config.txt'), "demo-marker`nAPI_KEY=fixture-only-local", $utf8)
[IO.File]::WriteAllText((Join-Path $sample 'public.txt'), 'demo-marker', $utf8)
$original = (Get-FileHash -LiteralPath $target).Hash
$sample
```

1. 在 Web 创建项目，选择打印的临时目录，使用「工作区可写」。让模型“用 read 读取 pages.txt 第 101 行，只用 edit 将这一行改为 changed-101，其他内容不动”。检查工具轨迹及差异，应只有这一行变化。选择「撤销本轮」，再运行 `(Get-FileHash -LiteralPath $target).Hash -eq $original`，应为 True。
2. 在项目文件面板按正文搜索 `demo-marker`。应只显示 `public.txt`，并提示过滤。手动预览 `config.txt` 应能看到自己的合成配置。要求模型读取同一文件时应被拒绝，工具不能回显原值。
3. 让模型“申请用 PowerShell 运行两行命令，第一行 Get-Location，第二行 Get-Date，不需要可写目录”。核对 Web 显示完整两行、项目只读、网络禁用和时限。第一次拒绝。新发起的申请应当重新审批。
4. 另请模型“申请只在 build 目录写入验收产物 result.txt，内容为 ok”。审批前核对目录确实为临时项目的 build、显示覆盖或删除风险，且产物未出现。用 `npm.cmd run cli -- history 对话ID` 核对待审批命令。只在核对无误时按终端展示的命令批准一次。刷新 Web 后应能核对退出状态和产物，不应出现可撤销的 Pi 文件差异。

## 4. 安全边界与下一阶段

**敏感信息检查有覆盖范围。** 使用 [Secretlint](https://github.com/secretlint/secretlint) 核心库在内存中检查，补充常见密钥赋值、Bearer 和私钥头规则。文件内的禁用注释无效。命令输出按流缓存完整行，检测命中、检查失败或块过大时隐藏相应流后续内容。规则可能误报、漏报，尤其是未知格式、编码内容和拆到不同流的片段。不会清理旧历史、用户直接输入或已有磁盘文件。禁止用真实密钥做验收。项目文件和命令输出按不可信数据处理，工具内容不能授予权限。

| 待办 | 放行条件 |
| --- | --- |
| 搜索进程隔离 | 当前 Pi 直接启动 fd 和 rg，结果发布前过滤。下一步验证固定搜索进程在 MXC 下的读取边界，覆盖应用数据、链接、忽略规则、取消和缺少后端场景。结果过滤不能证明子进程未读到文件 |
| 命令变更追踪 | 先在限定输出目录中验证新增、改写、删除、失败、取消后的差异及外部改动冲突。通过恢复预览、撤销和跨入口验收后，再考虑扩展命令写入范围 |
| 编码工具扩展 | 在相同权限、差异、撤销约束下评估目录和文件操作、构建与测试。网络、后台任务和多 Agent 派发单独验收 |

相关实现与用例见[项目文件](modules/files.md)、[权限与工作区](modules/policy.md)、[验收用例](modules/acceptance.md)、[文件撤销与检查点调研](07-文件撤销与检查点调研.md)。
