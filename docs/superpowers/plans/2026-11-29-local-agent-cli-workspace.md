# 本机 Agent CLI 工作区迁移计划

## 当前状态

- [x] 新建设计规格并确定新旧运行时并存迁移方式。
- [x] 实现本机 CLI 发现服务与基础测试。
- [x] 增加 typed IPC、preload API 与设置页扫描列表。
- [x] 验证最终完整单元测试、浏览器回归、lint 与构建。
- [x] 实现子进程会话生命周期抽象和 Codex workspace-write 权限说明。
- [x] 接入 Codex App Server 原生协议，验证真实线程初始化、消息流与进程清理。
- [ ] 为不支持 ACP 的 CLI 评估并实现公开原生协议驱动。
- [x] 为项目增加运行时类型和 Agent ID 迁移，保护既有 profile 项目。
- [x] 将项目创建、线程续接、取消接入 Codex 驱动与工作区 UI。
- [x] 覆盖取消、线程持久化、子进程清理、差异通知和显式导入流程。
- [ ] 根据真实兼容范围决定旧 Provider 配置的后续迁移。

## 实施约束

- CLI 发现不等于运行时兼容。
- 运行 Agent 子进程不能只依赖 `cwd` 限制文件权限。
- 不读取 Agent CLI 的登录文件或密钥。
- 数据库迁移必须默认保护旧项目及其对话。
- 只有用户显式触发 Autoforge 构建、验证与导入时才执行该流程。
- CLI 输出进入共享工作区事件前要验证结构并限制大小。

## 验证命令

- `npm run test:unit`
- `npm run lint`
- `npm run build`
- `PLAYWRIGHT_BROWSERS_PATH=resources/browsers npm run test:ai-browser`（Windows PowerShell 中设置同名环境变量）

真实 Codex CLI 冒烟测试在临时空项目中完成 `thread/start`、文本返回、关闭进程、`thread/resume` 与第二次文本往返，未创建文件，测试目录已清理。Codex 会话关闭时在 Windows 使用 `taskkill /T` 清理子进程树。浏览器测试需要将 Playwright 指向项目内 `resources/browsers`。
