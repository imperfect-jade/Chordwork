# 外部系统适配器

使用方从 `@chordwork/adapters` 导入 `createPiRuntime`。当前已接入 `src/pi`，其余目录按需创建。SDK 的类型、事件格式、配置和错误在这里转换。

| 模块         | 存放内容                                           |
| ------------ | -------------------------------------------------- |
| `pi`         | Pi Coding Agent SDK 会话、工具、压缩事件与模型连接 |
| `harnesses`  | Codex、Claude Code、DSH 等本机进程及其协议         |
| `providers`  | 需要独立实现的模型 API、认证和能力探测             |
| `storage`    | SQLite 连接、迁移、事务、文件索引                  |
| `workspaces` | 本机目录、隔离副本、工作树、文件差异和生命周期     |

项目规则见[运行时与接入](../../docs/modules/runtime.md)和[模型服务管理中心](../../docs/modules/connections.md)。不得通过更改用户的全局配置来切换并行节点。
