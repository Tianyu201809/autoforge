# 本机 Agent CLI 工作区设计

**日期**：2026-11-29  
**状态**：Codex、Claude Code 和 Gemini CLI 驱动已实现；AI 工作区已切换为本机 Agent CLI 独占模式
**范围**：Autoforge AI 项目工作区的 Agent 执行层

## 意图

Autoforge 将项目工作区从内置模型请求、工具循环和 Provider 适配器，迁移到本机已安装的 Agent CLI。Autoforge 继续管理项目、会话界面、附件、取消、脚本构建检查与脚本库导入。Agent CLI 管理模型、工具调用和其自身的认证流程。

首阶段增加本机 CLI 发现能力，并通过设置页显示扫描结果。扫描结果不代表 CLI 已经具备工作区会话适配器。当前项目对话仍由既有 Agent 服务运行，直到某个 CLI 完成协议接入与回归验证。

## CLI 发现

发现器检查系统 `PATH` 和常见用户级安装目录，识别 Codex、Claude Code、Gemini CLI、OpenCode、Aider、Amp 与 Pi。发现器只调用可执行文件的版本命令，记录 CLI ID、命令名、绝对路径和可读取的版本。版本调用失败时仍显示已发现的可执行文件。

Windows 支持 `.exe`、`.cmd`、`.bat` 与 `.ps1` 启动器。macOS 与 Linux 搜索可执行文件。用户可以手动重新扫描。后续版本可增加手动指定命令路径和 PATH 环境配置诊断。

## 目标架构

```text
Vue 工作区
  │ typed preload API
主进程 IPC
  ├── Agent CLI Registry / Discovery
  ├── Agent Runtime Router
  │     ├── ACP driver
  │     └── per-CLI driver for stable native protocols
  ├── Session / process supervisor
  ├── project change tracker
  └── existing build, validation and script registry
```

### Runtime driver contract

每个驱动声明可用 CLI 版本范围、输入能力、流式输出、取消、会话恢复、工具活动、权限控制和结构化文件变化能力。驱动提供启动会话、发送消息、取消当前操作和释放进程等生命周期操作。驱动将协议输出映射到 Autoforge 的共享会话事件。

ACP 是首选的通用接入协议。CLI 未实现 ACP 时，只有在其维护的非交互或 JSONL 协议能完整支持所需会话生命周期时才增加专用驱动。不得根据命令存在或版本命令成功推断协议兼容。

### Project and session data

项目记录保存 Agent ID。升级时删除旧模型 profile 关联字段和模型 API 凭据文件，保留项目、对话与附件历史。旧项目需要用户为其选择已接入的本机 Agent 后才能继续会话。迁移不会删除用户项目目录。

新建项目时用户选择一个已发现且已接入的 Agent。会话表继续保存用户与助手轮次。协议专属 session ID 和续接元数据单独存为受版本约束的运行时状态，避免把进程协议字段混入通用 UI 消息。

### Change tracking and permissions

Agent CLI 在独立子进程中以项目根目录为工作目录运行。工作目录本身不构成文件系统沙箱。每种驱动必须报告并使用该 CLI 支持的审批、沙箱或权限参数。权限不足以保护项目边界时，界面明确显示能力缺口。

项目变更优先通过 Agent 协议差异事件记录，并写入当前助手轮次，供检查侧栏恢复。后续驱动若不提供差异事件，再增加限定项目根目录的文件快照兜底。检查和导入仍是用户显式触发的 Autoforge 流程。导入不运行脚本。

### Credentials

Agent CLI 自己管理的登录凭据留在 CLI 的用户级认证存储中。Autoforge 不读取或复制 CLI 凭据。模型 Profile、safeStorage 模型凭据和远程 Provider 运行时已从应用中移除。Hub 与脚本环境变量凭据属于其他功能，继续独立保存。

## 分阶段迁移

1. **发现目录**：提供跨平台 CLI 扫描、版本读取、typed IPC 与设置页结果列表。验证 Windows PowerShell、macOS 与 Linux 路径解析，并记录未适配状态。
2. **进程与会话抽象**：定义运行时能力契约、结构化事件、取消、进程退出和超时处理。对进程输出设定字节上限，确保应用关闭时清理子进程。
3. **通用协议适配**：为支持 ACP 的 CLI 实现生命周期驱动，覆盖认证状态、模型选择、审批请求、流式文本、工具活动、取消和恢复。
4. **专用 CLI 驱动**：按验证后的公开协议逐个接入非 ACP CLI。驱动能力以版本测试为准，不以产品名称猜测。
5. **项目与设置迁移**：增加项目 Agent 关联，保留旧 profile 项目和会话。增加默认 Agent、CLI 路径覆盖与能力说明。
6. **淘汰自建 Agent 路径**：所有受支持 CLI 的新建、续接、取消、退出、权限与项目导入流程通过测试后，移除模型配置 UI、远程 Provider、API Key IPC 与项目 profile 关联。

## 当前第一阶段交付

- 主进程本机 CLI 发现服务。
- `AI_AGENT_CLI_DISCOVER` typed IPC 和 preload API。
- 设置页“本机 Agent”视图，支持重新扫描并显示路径、版本和适配状态。
- 单元测试覆盖发现、多路径去重、版本读取失败和非可执行文件。
- 当前 Windows 环境实际选用原生 `codex.exe`，版本为 `codex-cli 0.171.0-alpha.13.2`。扫描器优先选择它，避免 NVM PowerShell shim 的 stdio 转发行为影响 JSON-RPC。
- 已验证本机 Codex CLI 的 `codex app-server` JSON-RPC 接口可完成初始化、thread/start、turn/start、文本流式返回和退出清理。该 API 由本机版本标为 experimental，驱动仍需在运行时处理协议版本差异。

## 当前第二阶段交付

- 项目可选择 `codex` 运行时，数据库 migration 010 保存 Agent ID 与可恢复线程 ID，旧模型 Profile 项目保持原值。
- Codex App Server 经 `workspace-write` sandbox 启动，流式消息和 turn diff 更新映射到工作区事件，线程结束后仍由 Codex CLI 保存并在下次启动时恢复。
- 工作区支持停止当前 Codex 轮次，Windows 退出时等待并清理 CLI 子进程树。
- 真实 CLI 冒烟测试在临时空目录中返回 `READY`，没有创建项目文件。
- 关闭并重启 App Server 后，`thread/resume` 能恢复同一线程并完成下一轮消息。

## 当前第三阶段交付

- 按 Claude Code CLI 官方 `--input-format stream-json` / `--output-format stream-json` 协议加入进程驱动，支持 `--resume` 线程续接、文本流、工具活动、文件持久化事件、取消和进程树清理。
- Claude 会话固定使用 `acceptEdits` 权限模式，仅向模型开放 Read、Write、Edit、Glob、Grep 工具，并要求严格 MCP 配置。项目级 settings 不加载，用户级 CLI hooks 仍按用户的 Claude 配置运行。
- 发现器仅把本机原生 Claude CLI 识别为可接入版本。用户可在新项目中选 Claude Code，项目线程 ID 和工作区状态复用 migration 010。
- 当前电脑没有安装 Claude Code，因此对真实 CLI 的端到端往返尚未验证。驱动通过官方协议结构的模拟进程测试，真实安装后的首次会话仍需测试。
- Gemini CLI 通过官方 ACP SDK 和 `gemini --acp` 接入，支持会话创建/恢复、流式文本、工具活动、取消及 ACP 文件读写回调。文件写入继续经过项目工作区的哈希冲突检查，终端能力保持关闭。
- 当前电脑没有安装 Gemini CLI，因此真实 CLI 往返尚未验证。ACP 驱动以模拟 JSON-RPC Agent 测试初始化、项目文件回调、流式更新、会话恢复和取消。

## 验收标准

1. 设置页能扫描并列出受支持目录中识别到的 Agent CLI，显示绝对路径和版本状态。
2. 不存在的 CLI 不显示，版本命令失败不会使整次扫描失败。
3. 扫描与版本读取不经过 shell 展开用户提供的命令字符串。
4. UI 明确区分已发现与已接入，避免用户把扫描结果当作可用会话运行时。
5. 旧项目的 profile、对话、附件、检查和导入行为继续可用。
6. 所有已接入驱动支持会话取消、退出清理、输出限额与权限能力声明。

## 相关入口

- `src/main/services/ai/local-agent-cli-discovery.ts`
- `src/main/ipc/handlers.ts`
- `src/preload/index.ts`
- `src/renderer/src/components/LocalAgentClisView.vue`
- `src/renderer/src/components/SettingsPanel.vue`
- `src/shared/local-agent-cli-types.ts`
- [Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference)
