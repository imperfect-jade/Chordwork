# Windows 沙箱开发工具链验收

2026-12-15 · 普通项目对话 · Windows PowerShell 5.1 · MXC ProcessContainer

在已授权文件访问的项目中，Agent 可以申请运行 Git 查询、Node 程序、npm 测试和构建。Web 和 CLI 展示工具位置、实际命令、工作目录、可写目录和时限。**批准项目脚本前请核对脚本内容，包括 npm 的前置和后置脚本。** 输出目录沿用[命令变更追踪与撤销规则](15-命令变更追踪与撤销验收.md)。

## 运行条件

| 工具 | 发现方式 | 已验证 |
| --- | --- | --- |
| Node.js | 使用本地服务自身的 `process.execPath`，避免选中 PATH 中另一套旧运行时 | Node 24.24.0、测试子进程、中文文本 |
| npm | 使用该 Node 同目录的 `npm.cmd` 和配套 `node_modules/npm`。PowerShell 的 `npm` 指向 `npm.cmd` | npm 11.21.3、`npm test`、`npm.cmd run build`、项目内的 `tsc` |
| Git | 从服务 PATH 的 `cmd` 或 `bin` 入口识别 Git for Windows 的 `mingw64/bin/git.exe` 或 `ucrt64/bin/git.exe` 及运行库 | Git 2.49.0.windows.1、[2.98.0.rc2.windows.1 安装版](19-Git-Bash与MXC兼容性实测.md#5-安装版升级复测)、`git status --short`、`git diff --no-index` |

只使用项目外、可验证的本机安装。缺少某个工具时，其名称不会出现在检测结果中，其他可用工具与 PowerShell 仍可使用。仅支持上述安装布局。调整 PATH 或更新 Node 后，重启 Chordwork 服务再核对审批卡。已有服务不会继承其他终端会话的临时环境。

项目中的依赖需要提前安装。首次接入保持断网，禁用宿主回环，不注入全局包目录、宿主环境变量全集、登录凭据或个人配置。Git 默认关闭可选索引写入和终端提示，npm 使用离线模式。HOME、用户配置位置和缓存指向命令专用临时目录。项目自己的配置和脚本仍然生效。需要下载包、写入多个目录、访问项目外的 Git 工作树或使用未接入运行时的脚本可能失败。

## 自动验收

在仓库根目录使用已安装的锁定依赖。全量回归还需要 [fd 和 rg](12-搜索进程沙箱接入与验收.md)。Windows MXC 可能发送微软要求的执行诊断。测试使用临时项目、本地模拟模型和真实沙箱，无需供应商密钥。

```powershell
node -p "process.execPath"
node --version
npm.cmd --version
Get-Command git.exe
$env:PI_OFFLINE = '1'
$env:CHORDWORK_TEST_MXC = '1'
npm.cmd run lint
npm.cmd run build
node --test --test-timeout=60000 tests/sandbox-command.test.mjs
node --test --test-timeout=60000 "tests/*.test.mjs"
```

本轮 Windows 全量测试 140 项通过，零跳过。T143 验证 Pi 模拟连接、Web 和 CLI 客户端审批。T177 在临时项目复制仓库锁定的 TypeScript 编译器，验证项目本地命令解析和生成的 `build/result.js` 差异。T178 至 T180 检查项目内工具排除、无关文件读取拒绝、程序替换阻断、只读边界和失败退出码。详见[用例](modules/acceptance.md)与[测试实现](../tests/sandbox-command.test.mjs)。尚未验证真实 DeepSeek、浏览器点击、Linux 或其他工具安装布局。

## 手动复核

从普通 PowerShell 运行以下命令创建独立样例，结束时会打印项目路径。仅写入随机临时目录。样例无需下载依赖。

```powershell
$sample = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid().ToString()))
$utf8 = [Text.UTF8Encoding]::new($false)
[IO.File]::WriteAllText((Join-Path $sample.FullName 'package.json'), '{"name":"cw-demo","version":"1.0.0","scripts":{"test":"node --test sample.test.cjs","build":"node build.cjs","fail":"node fail.cjs"}}', $utf8)
[IO.File]::WriteAllText((Join-Path $sample.FullName 'sample.test.cjs'), 'require("node:test")("addition",()=>require("node:assert/strict").equal(2+3,5))', $utf8)
[IO.File]::WriteAllText((Join-Path $sample.FullName 'build.cjs'), 'require("node:fs").writeFileSync("build/result.txt","构建完成")', $utf8)
[IO.File]::WriteAllText((Join-Path $sample.FullName 'fail.cjs'), 'process.exitCode=17', $utf8)
git -C $sample.FullName init --quiet
$sample.FullName
```

将打印的目录添加为 Chordwork 项目。新建只读项目对话，逐条发送下列请求，检查审批卡再决定是否执行。真实模型可能计费。

| 请求 | 预期 |
| --- | --- |
| 请申请运行 `node --version; npm.cmd --version; git --version; git status --short`，不要申请可写目录。 | 审批中能看到对应工具的实际位置。批准后输出版本及样例文件列表 |
| 请运行 `npm test`，不申请可写目录。 | 测试通过，退出码 0 |
| 请运行 `npm.cmd run build`，只申请 build 目录。 | 首次拒绝，目录仍不存在。重新请求并批准后，查看 result.txt 的新增差异，撤销后文件消失 |
| 请运行 `npm.cmd run fail`，直接报告退出码，不要重试。 | 命令失败，退出码 17 |

## 实现依据与边界

- 沿用[命令执行调研](08-Shell命令执行与终端管理调研.md)选定的 Pi 1.10.0 PowerShell Operations 与 MXC 1.2.0 的 `spawn`。工具发现和授权由服务端负责。模型工具描述只附检测到的程序名。命令主动输出的路径仍可能进入模型上下文。
- SDK 的 `getAvailableToolsPolicy` 按工具目录生成授权，可能包含额外用户目录。实测仅授权程序文件时，PowerShell 和 npm 子进程无法按名称找到 Node。使用 SDK 的 `enumeratePaths` 允许列出所选工具目录，另以 `readonlyPaths` 开放 Node、npm 入口与配套包、Git 主程序和运行库。按回合发现，启动前复核入口和授权文件身份。此检查依赖可信本机安装，不逐文件认证 npm 包内容。
- 原先外层 PowerShell 读取脚本块执行后的 `$?`，会将 npm 测试的 17 误报为 0。沿用 Pi 针对 Windows PowerShell 5.1 的末语句判断方式，在脚本内部采集结果并保留原生程序的非零退出码。多条命令串联时，后续成功语句可能改变最终状态。关键测试建议单独运行，或在失败后显式 `exit $LASTEXITCODE`。
