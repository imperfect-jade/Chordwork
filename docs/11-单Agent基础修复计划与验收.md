# 单 Agent 基础修复计划与验收

2026-12-14 · Windows · Pi 1.10.0 · MXC ProcessContainer

**本轮范围**　解决模型工作目录失真、PowerShell 中文乱码和文件末尾分页错误。保留文件写入前的完整读取检查、逐次命令审批、只读项目和单独授权输出目录的规则。搜索子进程接入 MXC 安排在下一阶段。

## 1. 修复计划与交付记录

| 问题 | 修复前证据 | 实现和验收标准 | 状态 |
| --- | --- | --- | --- |
| V4 文件末尾与读取授权 | 130 行读前 40 行后提示剩余 91 行，第 131 行无结果 | 只在 Pi 分页视图排除最后一个换行产生的额外字段。服务端累计相同的实际行范围。读完 40 + 90 行即可覆盖，漏页和 EOF 均不能授予新权限 | 已完成，789003f，T153、T154 |
| V3 PowerShell 中文乱码 | 在真实 Windows PowerShell 5.1 沙箱读取中文 UTF-8 无 BOM 文件，默认读取与原文不一致 | 使用进程内的标准参数默认值，验证中文、emoji、读取、写入、追加、重定向、显式编码和源文件字节 | 已完成，4b4c8fa，T155 |
| V1 工作目录 | 模拟模型收到 `D:/chordwork`，而命令从授权项目启动 | 仅在有文件权限的项目回合将经校验的实际目录传给 Pi。模型、审批、文件工具与 PowerShell 目录一致。验证换绑、关闭文件访问和独立会话 | 已完成，a56fa0a，T101、T143、T156 |

### 选择与边界

- **工作目录**　沿用 [Codex 的工作目录上下文](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/core/src/context/world_state/environment.rs#L591-L595)。普通项目只读或可写时，所选模型会收到工作目录绝对路径，可能含用户名、客户名或项目名。Windows 路径在模型请求中显示为正斜杠。文件工具依然只接受相对路径。独立对话、工作流讨论和关闭文件访问的回合不附带 cwd。关闭权限不会删除历史问答里已有的路径。项目指令和扩展仍不自动加载。
- **文本编码**　继续使用 MXC 已验证的系统 Windows PowerShell 5.1，无需额外安装 PowerShell 7。按[微软文档](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_character_encoding?view=powershell-5.1#changing-the-default-encoding)设置 Get-Content、Set-Content、Add-Content、Out-File 的默认编码，作用于单次命令进程。显式 `-Encoding` 优先。5.1 生成的 UTF-8 产物可能含 BOM。读写非 UTF-8 文件需明确原编码。外部程序、系统配置和用户全局配置未改动。
- **分页**　保留 Pi 的范围选择、字节及行数限制。末尾换行结束当前行，连续换行保留实际空行。空文件从第 1 行读取显示 0 行，视为读完。超出实际范围报告 EOF，工具状态为失败，不重试、不累计读取。末页不再要求额外读取。局部改动使用 `edit`，整份改写仍需在本轮读完同一版本，并等待模型收到读取结果。

## 2. 自动化验收

在仓库根目录打开新的 PowerShell 窗口。以下路径适用于本机。首次检出或依赖缺失时，先按 [README](../README.md) 安装锁定依赖。离线运行前请确认 Pi 的 bin 目录或 PATH 中有 fd 和 rg。

```powershell
Set-Location -LiteralPath 'D:\Codex\workflow'
$env:Path = 'D:\Program Files\nodejs;' + $env:Path
$env:PI_OFFLINE = '1'
node -p "process.execPath"
node --version
npm.cmd run lint
if ($LASTEXITCODE) { throw '静态检查失败' }
npm.cmd run build
if ($LASTEXITCODE) { throw '构建失败，不要用上次的 dist 验收' }
```

确认 Node 来自所选安装目录。使用 Node 24 时，Windows 实时 MXC 要求至少 24.21.0。本轮使用 24.24.0。下列命令只调用本机模拟模型，使用合成临时工程。Windows 实机运行 MXC 时可能发送微软要求的执行诊断。

### 快速复核本轮问题

```powershell
$env:CHORDWORK_TEST_MXC = '1'
try {
    node --test --test-timeout=45000 --test-name-pattern="T101|T143|T153|T154|T155|T156|fill an empty file" tests/files.test.mjs tests/sandbox-command.test.mjs
    if ($LASTEXITCODE) { throw '基础回归失败' }
} finally {
    Remove-Item Env:CHORDWORK_TEST_MXC -ErrorAction SilentlyContinue
}
```

本次快速复核共 9 项通过，包含 T101 的两种换绑及运行期间禁止换绑、T143、T153、T154、T155、T156 和空文件用例。若 T143 或 T155 显示跳过，实际沙箱尚未验收。T143 中夹具主动返回退出码 7，用例验证这个状态能正确上报。

### 全量回归

```powershell
$env:CHORDWORK_TEST_MXC = '1'
try {
    node --test --test-timeout=45000 "tests/*.test.mjs"
    if ($LASTEXITCODE) { throw '回归失败，请保留失败用例编号' }
} finally {
    Remove-Item Env:CHORDWORK_TEST_MXC -ErrorAction SilentlyContinue
}
```

**本轮结果**　lint、TypeScript 和 Web 构建成功。全量 110 项通过，失败、取消、跳过均为 0。Vite 仍输出 lucide-react 的两条 `use client` 提示。实际运行了 Windows MXC、PowerShell 和 Pi。模型响应使用模拟服务，未向 DeepSeek 发出真实请求。以下手动体验步骤尚未逐项执行。

## 3. 用 DeepSeek 手动复核

先等待现有任务结束。在原服务窗口按 Ctrl+C 停止旧版本，在上面的构建窗口运行 `npm.cmd start` 并重新配对。刷新旧浏览器页面不会重载后端。使用真实模型会将授权项目路径和工具结果发给所选服务，可能计费。请使用不含隐私的测试目录和新对话，避免旧回复干扰判断。

在第二个 PowerShell 窗口创建一次性样本。脚本只新建随机临时目录，不改动原来的 test 项目。

```powershell
$sample = Join-Path ([IO.Path]::GetTempPath()) ('cw-basic-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $sample | Out-Null
$utf8 = [Text.UTF8Encoding]::new($false)
$big = Join-Path $sample 'big.txt'
$lines = 1..130 | ForEach-Object { 'line {0:D3}' -f $_ }
[IO.File]::WriteAllText($big, ($lines -join "`n") + "`n", $utf8)
[IO.File]::WriteAllText((Join-Path $sample '中文 源文件.txt'), '中文注释 · 和弦 🎼', $utf8)
$hash = (Get-FileHash -LiteralPath $big).Hash
(Get-Item -LiteralPath $big).Length
$sample
```

输出大小应为 **1170**。绑定打印出的目录，先选择「只读」。每个检查都可以单独发一条消息。

| 检查 | 可直接发给模型的要求 | 如何判断 |
| --- | --- | --- |
| V1 | 告诉我本轮 cwd，列出根目录，再仅申请运行 Get-Location。对比两个目录。 | 核对审批卡片和运行结果与样本目录一致。允许斜杠方向不同。审批前检查命令全文，拒绝额外写入请求 |
| V3 | 只申请执行 Get-Content -LiteralPath '中文 源文件.txt' -Raw，不指定编码，不写入文件。 | 实际命令输出完整显示“中文注释 · 和弦 🎼”。源文件未被改写 |
| V4 | 仅用 read 读取 big.txt，先从第 1 行读 40 行，再从第 41 行读 90 行，最后单独检查 offset=131。报告每一步的剩余行提示。 | 首次剩余 90 行，第二次到 line 130 并结束，第三次明确报告 EOF。最后一次失败是预期结果 |
| 撤销 | 改为工作区可写。请用 read 只读取 big.txt 第 101 行，再用 edit 把 line 101 改为 changed 101，不要整体重写。 | 查看差异仅有一行改变。点击撤销后在样本窗口执行 `(Get-FileHash -LiteralPath $big).Hash -eq $hash`，应为 True |

模型可能自行选择不同工具。工具轨迹和命令结果用于核对本次实际操作。完整分支的判断以自动化用例为准，特别是撤权后的模型请求、同批调用和越界读取。

## 4. 下一阶段单独验收搜索沙箱

本轮未改变 `find` 和 `grep` 的执行方式。Pi 仍在宿主启动 fd 和 rg，已有起点检查、结果过滤及敏感内容检查。**目前不能声称搜索进程已获得 MXC 读取隔离。**

下一阶段先验证能否将固定的 Pi 搜索执行器和必要依赖放到只读 MXC 环境，保留 Pi 的忽略规则、结果格式、取消和截断行为。使用合成项目核对应用私有目录、硬链接、目录联接、项目外文件、网络以及后端不可用时的行为。Web、CLI 和模型入口都应经过同一搜索路径。验收时同时检查子进程读取边界与返回结果。

详细约束见[项目文件](modules/files.md)、[运行时](modules/runtime.md)、[权限与工作区](modules/policy.md)、[验收用例](modules/acceptance.md)和[上一阶段指导](10-单Agent工具修复与验收.md)。
