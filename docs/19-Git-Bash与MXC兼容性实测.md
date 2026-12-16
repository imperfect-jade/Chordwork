# Git Bash 与 MXC 兼容性实测

2026-12-16 · Windows 前台命令调研 · [Shell 设计](08-Shell命令执行与终端管理调研.md) · [工具链验收](16-Windows沙箱开发工具链验收.md)

**结论为有条件兼容。** Git for Windows 2.49.0 的 Bash 在 MXC 内初始化失败。官方 2.98.0-rc2 便携版和安装版均通过前台执行实验。已确定后续优先使用 Git Bash。现有应用已支持新版原生 Git，普通命令仍使用 PowerShell。安装版测试和接入条件见[第 5 节](#5-安装版升级复测)。

## 1. 为什么现有 Git 能工作，Bash 却失败

Chordwork 当前从 Git for Windows 选取原生 `git.exe` 和配套运行库。Git Bash 的 `bin/bash.exe` 是启动器，还要访问 `usr/bin/bash.exe` 和 MSYS2 运行库。只给启动器读取权限时，旧版报告找不到实际程序。补齐只读依赖后，无论通过启动器还是直接执行实际程序，旧版都在执行命令前失败，连 `--version` 也返回同样的错误。

错误为 `NtCreateDirectoryObject(\BaseNamedObjects\msys-…): 0xC0000022`。与 [微软 MXC #1061](https://github.com/microsoft/mxc/issues/1061) 一致，旧运行库初始化共享对象时访问被拒。[上游修复 #148](https://github.com/git-for-windows/msys2-runtime/pull/148) 同时处理容器内的共享状态和管道等问题。[Git for Windows 2.98.0-rc2 发布说明](https://github.com/git-for-windows/git/releases/tag/v2.98.0-rc2.windows.1)明确列出 MXC 支持，且标记为预发布。此次只验证下列两套发行包，不据此推断所有中间版本的表现。

## 2. 实验边界

- Windows 11 25H2，构建 26200.10251，Node 24.24.0，npm 11.21.3，Pi 1.10.0，MXC SDK 1.2.0，ProcessContainer。以仓库 `79999a2` 的前台命令实现为对照。PowerShell 5.1 经现有 `prepareWindowsCommand` 启动，读取中文文件并查询 Git、Node、npm 版本，退出码为 0。
- 旧版为 Git 2.49.0.windows.1，MSYS 3.5.7。对照组为官方 `PortableGit-2.98.0-rc2-64-bit.7z.exe`，MSYS 3.6.12，Bash 5.3.20。核对官方 SHA-256 为 `c13f2614df47bf2e2630b5a4a16add35af77af422de9b4be1cffc382c43bfb5a`。独立解压，无系统安装或全局 PATH 变更。
- 测试宿主直接启动 MXC。嵌套在开发环境的外层沙箱时，连 PowerShell 对照组也无法创建 MXC 进程，故未用该结果判断 Bash。两个 Shell 的实际测试命令均在 MXC 内运行。
- 临时探针复用 [离线请求与 UI 隔离](../packages/adapters/src/sandbox/mxc.ts)、[进程执行器](../packages/adapters/src/sandbox/process.ts)、项目目录权限和 [工具链环境](../packages/adapters/src/sandbox/toolchain.ts)。仅增加测试所需程序、DLL、配置的只读访问及目录枚举。项目只读，单独开放合成输出目录和命令临时目录。入站、出站及宿主回环均为拒绝，不继承宿主全量环境。
- 依据 [Pi Windows 文档](https://docs.pi.dev/latest/windows) 和 [锁定版本的 Shell 实现](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/utils/shell.ts)，显式选定 Git 安装内的 Bash，使用 Pi `getShellConfig` 的 Windows 环境变量传参，增加 `--noprofile --norc`。未使用系统 WSL 启动器。探针绕开上层会话与审批 UI，仅检验命令执行层，未调用付费模型。

## 3. 候选版验证结果

| 项目 | 观察结果 |
| --- | --- |
| 启动 | 仅授权 MSYS 相关文件时，实际 Bash 能运行，标准启动器报告 `Top-level not found`。补齐工具目录枚举和新版 Git 运行文件后，两种入口均能启动 |
| 路径与管道 | 在含中文和空格的项目中，带引号的中文文件名、UTF-8、命令替换、管道和 `&&` 均通过。覆盖 cat、grep、head、sed、ls、sort、awk 和 Node 子进程 |
| npm 与构建 | 只提供现有 `npm.cmd` 时，`npm.cmd test` 成功，`npm test` 返回 126。允许读取 Node 同目录的 `npm` 脚本并提供依赖后，两者均成功。用项目内已安装的 TypeScript 离线构建到指定输出目录，执行产物得到预期值 |
| Git | 排除旧 Git 后，`git --version` 确认为 2.98.0.rc2.windows.1。`git status --short` 返回状态，`git diff --no-index` 输出差异并返回 1。受限目录和系统 gitattributes 有访问警告，尚未验证所有 Git 行为 |
| 文件隔离 | 读取合成源文件成功。项目内显式拒绝文件、项目外标记文件读取均被拒。源文件覆盖被拒，宿主核对原文未变。指定输出目录写入并回读成功 |
| 网络 | 宿主先成功连接自己的临时监听端口。Bash 启动的 Node 子进程连接同一端口超时，监听端只观察到一次宿主对照连接。未访问公网，未覆盖所有网络协议 |
| 退出和停止 | 显式退出 37 原样返回。超时和主动取消分别得到对应状态。等待超过原命令的 3 秒延时后，两项测试均无后续标记文件生成 |
| 临时目录 | 默认启动提示找不到 `/tmp`。在容器内创建映射对应的实际目录后，父 Bash 和新启动的子 Bash 均能通过 `/tmp` 读到同一测试文件。首个进程初始化时的警告仍存在 |

## 4. 便携版实验发现的问题

1. **安装布局。** 调研时工具发现固定查找 `mingw64/bin/git.exe`，这份便携包实际位于 `ucrt64/bin/git.exe`。候选实验加入该目录枚举及相应的 Git、MSYS 程序和 DLL 只读权限，读取随包的 `etc/fstab`。早期遗漏 `msys-gcc_s-seh-1.dll` 时部分管道返回 127。生产接入需沿用现有安装来源与文件身份复核，避免对整个 Git 安装树授权。仅替换 PowerShell 的可执行文件路径无法复现实验结果。
2. **临时目录。** 该版本的 `fstab` 使用 `usertemp`。实测 `cygpath -w /tmp` 指向命令专用目录内的 `Packages/<容器标识>/AC/Temp`，首次启动时该目录不存在。单独设置 `TMPDIR` 能让 `mktemp` 工作，但原生 Node 仍可能指向不存在的目录。验证时在同一容器内核对原生临时路径属于专属目录后创建它，随后测试 `/tmp` 和派生 Bash。正式接入前还需验证首次启动、并发命令独立性和清理，禁止共用宿主临时目录。
3. **产品集成。** 保留 Pi 原生命令工具、单次审批和现有 MXC 边界。服务端应按实际安装做容器内能力探测。启用前另验安装版、完整 Pi 调用、命令预览与传参一致性、输出过滤、变更追踪及撤销。失败应提示具体原因，不能将获批命令切换到另一解释器或宿主重跑。

本次未变更默认 Shell、在线权限、Git 专用工具或用户配置。也未比较模型在两个 Shell 下的任务成功率和 Token 费用，不能据此判断切换后一定更省。

## 5. 安装版升级复测

2026-12-16，仓库 `1aedb1a`。本机已升级到 Git `2.98.0.rc2.windows.1`、Bash `5.3.20(3)`、MSYS `3.6.12`。Pi 1.10.0 的 `getShellConfig()` 自动选择安装目录下的 `bin/bash.exe`。系统 PATH 中首个同名程序是 Windows 自带入口，直接输入 `bash` 不能验证 Pi 选择的程序。

**现有产品路径。** Chordwork 自动识别 `ucrt64/bin/git.exe`。类型检查通过。设置 `CHORDWORK_TEST_MXC=1`，串行执行 `tests/sandbox-command.test.mjs`、`tests/git.test.mjs`、`tests/git-edit.test.mjs` 和 `tests/git-version.test.mjs`，28 项通过，零跳过。涵盖 PowerShell、离线构建、Git 历史、分块暂存、提交、钩子、分支切换和一次性 SSH 签名。使用临时仓库和测试身份。与前次相同，从宿主启动测试，外层沙箱内的 T177 无法创建 MXC 进程。

**Git Bash 实验路径。** 在当前工具链上单独授权 Bash、必要的 MSYS 程序和 DLL、`etc/fstab` 与 npm 启动脚本。临时探针通过 Pi 原生 `createBashToolDefinition` 和自定义 `operations.exec` 调用仓库的 `runMxc`，工具返回了含中文与特殊字符的管道输出和 Node 运行结果。另测 npm 测试、离线 TypeScript 构建、退出码 37、超时、取消均符合预期。项目内拒绝路径与项目外标记文件不可读，源文件不可写，指定输出目录可写。宿主回环对照连接成功，容器子进程连接超时。未访问公网。直接从 Bash 查询 Git 仍有受限目录与系统 gitattributes 访问警告。

**临时目录复测。** 默认启动仍会提示 `/tmp` 不存在。单设 `TMPDIR` 能运行 `mktemp`，直接写 `/tmp` 仍失败。MXC 将 `LOCALAPPDATA` 重定向至尚未创建的容器路径，不能用它定位已存在的命令私有目录。验证有效的步骤如下。

1. 每条命令独用一个临时目录，仅开放该目录写入。将目录路径通过 `TMPDIR` 传给容器中的原生 Node 启动进程。
2. 在启动 Bash 前解析已存在的专属目录，核对容器内 `os.tmpdir()` 位于其下，再创建实际目录。整个过程在同一个 MXC 实例内完成。
3. 同时启动两个实例，各向 `/tmp/same.txt` 写入不同标记。父 Bash、子 Bash 和 Node 均读回自己的标记。两个实例退出码均为 0，标准错误均为空。宿主核对文件位于各自临时目录并确认清理完成。

该实验验证了启动顺序与目录隔离。尚未将 Bash 接到产品的审批、输出过滤、文件变更追踪和撤销流程，也未测试其他 Git 发行版本。上述 28 项回归不包含临时 Bash 探针。
