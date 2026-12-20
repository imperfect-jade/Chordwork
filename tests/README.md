# 测试

本目录存放跨工作区的自动化测试。单工作区内部用例放在对应工作区的 `test/`，共享样例按需放入 `tests/fixtures/`。测试使用临时目录、回环端口和模拟连接，结束时释放资源。

[验收用例](../docs/modules/acceptance.md)是设计清单。提交时说明实际运行的检查，不将模拟结果当作真实厂商接入成功。真实服务测试应显式启用并使用获准的凭据。

## Pi 资源

`pi-discovery.test.mjs` 使用临时个人目录、两个项目和模拟模型，覆盖 T286、T287 的目录发现、项目隔离和单轮 Skill 选择部分。构建后可按下节的浏览器环境运行 `node --test tests/pi-resources.browser.mjs`，验证设置中的插件开关、MCP 配置刷新、第三方筛选、窄屏选用、输入框菜单、移除、`$` 筛选、键盘选择与发送。

## 网页 MCP

`web-access.test.mjs` 默认离线验证全局开关、三种审批模式、会话授权与撤销、强制离线、取消和 Pi 截断。默认还会用临时 Pi 配置启动本机 Node.js MCP，验证握手和工具选择。构建应用后，单独设置 `CHORDWORK_TEST_WEB_MCP=1` 运行 `node --test tests/web-access.test.mjs`，用本机 MCP 和真实 IANA 网页验证握手、连续两次工具调用、调试工具表和全局停用。模型由回环服务模拟，外部网页变更会影响断言。

## 调试图表

同一浏览器环境可运行 `node --test tests/model-limits.browser.mjs`，使用内存服务和虚构凭据检查逐模型限额、错误提示及恢复自动配置。

常规测试包含 `debug-chart.test.mjs` 的数值和字段边界。可选浏览器测试使用生产构建、临时项目与回环模拟服务。在已有 Playwright 和 Chromium 的环境中执行 `npm run build` 后运行 `node --test tests/debug-chart.browser.mjs`。外部 Playwright 可通过 `NODE_PATH` 指向其所在的 node_modules，使用已安装的 Edge 时设置 `CHORDWORK_BROWSER_CHANNEL=msedge`。测试显式模拟脚本下载失败和组件异常。

## 单 Agent 项目文件

`chat-api.test.mjs` 的项目文件压缩用例、`files.test.mjs` 和 `workspace-review.test.mjs` 默认使用真实项目文件服务和 Pi，对前台 Shell 单独模拟。文件测试验证未提供 Shell 时的工具范围，取消审批测试提供一条可计数的命令，确保取消后执行次数为零。Windows 上设置 `CHORDWORK_TEST_MXC=1` 后这些用例改用实际的探测与执行器，要求 PowerShell 通过独立检查。Node 版本满足要求不能保证执行主机支持 MXC。

需要核对磁盘实际路径的临时工程使用 `tests/support/project-temp.mjs`，避免 Windows 的 `TEMP` 短路径别名与项目绑定的完整路径不一致。

Windows 实机 T143、T177 至 T180 的环境要求见[开发工具链验收](../docs/16-Windows沙箱开发工具链验收.md)。需要 Node.js 自带 npm、Git for Windows 和仓库已有的 TypeScript 依赖。

命令变化与撤销见[专项验收](../docs/15-命令变更追踪与撤销验收.md)。`command-changes.test.mjs` 使用合成文件、真实本地历史和可控的写入时序。Windows 设置 `CHORDWORK_TEST_MXC=1` 后，`sandbox-command.test.mjs` 覆盖真实 PowerShell 退出、取消与超时。

在项目外准备 fd（或 fdfind）和 rg。运行 `npm run build` 生成搜索执行器，再运行 `node --test tests/files.test.mjs tests/pi-tools.test.mjs tests/projects.test.mjs tests/sandbox-search.test.mjs`。文件搜索用例在支持的主机上会实际运行 MXC，Windows 可能发送微软要求的执行诊断。其他测试使用临时项目与回环模型。设置 `CHORDWORK_TEST_MXC=1` 强制验收搜索后端并开启读取边界和终止测试，详见[验收说明](../docs/12-搜索进程沙箱接入与验收.md)。

1. 设置项目默认可写，让会话 A 跟随项目，会话 B 单独只读。切换项目默认值，检查 B 未被改变。用 CLI 读取权限，重启服务复测。
2. 让 Pi 用 ls、find、grep、read、edit 查找和更新 `.github/workflows/`、`.env.example` 和 `.gitignore`。验证文件名 glob、正文正则、单文件上下文和结果截断。在 Git 仓库用 `.gitignore`，普通目录用 `.ignore`，验证默认递归搜索跳过忽略项，按路径仍能读写。用占位文本验证 `.env` 可按路径读取。核对 `.git/config` 可读且不能写，应用数据和外部硬链接内容不进入搜索结果。只读对话没有 edit、write。
3. 从历史消息和输入框上方打开文件差异。先验证版本匹配时能撤销，再外部编辑，撤销应失败。撤销新建后手动重建同名文件，旧记录不能再次删除它。窄屏复测权限选择。
4. 依照 T126 比较整轮撤销与历史检查点。在浏览器预览并确认受影响路径，在 CLI 查询相同结果及历史。自动测试使用回环模型覆盖文件版本冲突、范围缩小、部分失败以及跨入口接续。

## 项目与对话归属

运行 `npm run typecheck`，再运行 `node --test tests/projects.test.mjs tests/chat-api.test.mjs`。覆盖当前库重启、事务失败、对话转入、并发写回、目录状态检查、主会话与普通对话隔离、终端脚本和跨入口接续。使用模拟端点检查请求内容，不验证真实模型的规划能力。

浏览器回归可在空的临时 `CHORDWORK_HOME` 中运行 `npm run demo`。配对后检查以下场景。

1. 先发送一条独立消息，再输入一段草稿。把侧栏对话拖到非项目区域，确认仍在原位。拖到折叠项目应整段转入并展开项目。另用一段独立对话拖到「新项目」，输入不存在的路径，失败后勾选创建并重试。成功后只在项目下显示一条会话，草稿仍可编辑。用键盘或触屏试用独立对话行的移动按钮。
2. 交替输入项目和独立对话草稿，检查两者互不覆盖。切换主会话，确认草稿和模型与标题一致。终端在同一项目新建第二条工作流，浏览器应出现新条目，原会话保持选中。
3. 在窄屏下切回原会话，展开和关闭详情，检查输入区可用。重命名测试用工作目录后点「重新检查目录」，应显示失联提示且历史仍可查。
4. 对历史接口增加延迟，快速往返两条工作流。加载中的输入框应为只读，不能把已有草稿发送给旧会话。加载完成后发送一条消息，另一条工作流的历史应保持不变。
5. 在 Windows 验证 T127。先取消系统文件夹选择，检查表单仍在，再选中一个带中文和空格的目录，确认路径回填后才提交。服务端自动用例用模拟选择器覆盖配对、取消、重复打开、断线清理及创建并转入。

构建后可用外部 Playwright 运行 `node --test tests/memory.browser.mjs`。通过 CHORDWORK_BROWSER_CHANNEL 选择已安装的浏览器。用例在内存服务验证桌面与窄屏的个性化管理，不连接模型。
