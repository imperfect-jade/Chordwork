# 本地服务

这里负责服务启动、回环地址监听、版本化 API、配置装配和关闭流程。HTTP 路由把输入转成用例参数。只有服务进程可以调度 Agent 和更新项目状态。

入口协议见[运行时与接入](../../docs/modules/runtime.md)。后续业务用例在 [core](../../packages/core/README.md)，系统资源由 [adapters](../../packages/adapters/README.md) 提供。
