---
schema_version: kdd-knowledge/v1
id: FEATURE-AUTOFORGE-AI-AGENT-WORKSPACE
title: AI 项目工作区与手动脚本导入
document_type: feature
summary: Autoforge 在用户选择的本机项目目录中调用已接入的本机 Agent CLI；用户手动触发构建、固定校验和脚本注册表导入。
repos: [autoforge]
modules: [ai-local-agent-cli, ai-project-workspace, script-registry, workspace-ui]
symbols:
  - src/main/services/ai/agent-service.ts#createAgentService
  - src/main/services/ai/project-workspace.ts#createProjectWorkspace
  - src/main/services/ai/project-checks.ts#createProjectChecks
  - src/renderer/src/components/AiProjectWorkspace.vue
contracts:
  - src/shared/ai-workspace-types.ts
  - src/shared/local-agent-cli-types.ts
  - src/shared/ipc-channels.ts
tags: [AI 项目, 本机 Agent, 手动导入, Electron IPC]
authority: draft
valid_from: v2.1.0
valid_until: null
supersedes: []
refs:
  - ../v2.1.0.md
  - ../v2.0.0.md
  - ../architecture.md
  - ../superpowers/specs/2026-11-29-local-agent-cli-workspace-design.md
evidence:
  - src/main/services/ai/agent-service.test.ts
  - src/main/services/ai/project-workspace.test.ts
  - src/main/services/ai/project-checks.test.ts
  - src/renderer/src/composables/useAiProjectWorkspace.test.ts
---

# AI 项目工作区与手动脚本导入

> 本文描述当前单仓实现；用户功能概览见 [v2.1.0 版本说明](../v2.1.0.md)。

**skills 触发词**：AI 项目、本机 Agent CLI、Agent 生成脚本、手动导入脚本、项目构建导入、AiProjectWorkspace、createAgentService

| 仓库/服务 | 角色 |
|-----------|------|
| autoforge | Electron 桌面端，管理本机 Agent 会话、项目文件、脚本校验和导入 |

Autoforge 通过已接入的本机 Agent CLI 执行 AI 项目会话。Autoforge 不提供模型供应商配置、远程模型 API 请求或 API Key 管理。CLI 登录、模型选择和认证由对应 CLI 自己管理。

## 整体架构

```mermaid
flowchart TB
  subgraph UI[渲染进程]
    Views[Vue 工作区与本机 Agent 设置]
    Preload[preload.ai IPC API]
  end
  subgraph Main[主进程]
    Handlers[IPC handlers]
    Agent[Agent Service 与本机 CLI Runtime]
    Discovery[本机 CLI 发现服务]
    Files[ProjectWorkspace 与固定检查器]
    Registry[用户触发后 ScriptRegistry 导入或更新]
  end
  subgraph Storage[持久化]
    Database[SQLite 项目与对话]
    ProjectFiles[用户选择的项目目录]
  end
  Views --> Preload --> Handlers
  Handlers --> Agent
  Handlers --> Discovery
  Agent --> Files
  Agent --> Registry
  Agent --> Database
  Files --> ProjectFiles
```

设置页可扫描本机 CLI 并显示发现路径和接入状态。当前接入 Codex App Server、Claude Code stream-json 和 Gemini ACP。项目创建时必须选择已接入的 CLI，Agent CLI 自己管理模型与认证。

## 项目和会话数据

`AiProject.agentCliId` 保存本机 Agent ID，`agentThreadId` 保存可恢复会话 ID。SQLite migration 011 移除旧 `profile_id` 字段。升级时保留项目、对话和附件历史，旧项目需要先在工作区选择一个本机 Agent 才能继续发送消息。更换 Agent 会清除专属线程 ID，旧对话仍可查看和导出。

项目目录由用户选择，主进程校验规范化目录、写入权限与符号链接。普通文件保留在原位，Agent CLI 按所接入协议访问项目文件。Agent CLI 不通过 Autoforge 访问远程模型 API。

## Agent 与手动导入流程

Agent Service 限制每个项目的并发会话、取消和输出大小。它按所选 JavaScript / Python 语言向 CLI 提供 Autoforge 开发规范。各 CLI 驱动将文本、工具活动、文件变化、会话恢复和取消映射到共享工作区事件。

用户点击“导入脚本”后，`importProject` 按顺序执行以下步骤。该流程不调用 Agent，也不自动修复文件：

1. 项目存在 `package.json` 的 `scripts.build` 时，`project-builder` 执行 `npm run build`，无构建脚本时跳过。
2. `scriptWorkspace.validatePackageDirectory` 校验清单和入口。
3. JavaScript 使用 Node 固定语法检查，Python 使用固定 AST 检查器。
4. `ScriptRegistry.importFromPath` 新增脚本，或 `updateFromProject` 更新已关联脚本。

构建失败或任一检查失败都会停止导入并返回诊断。检查器不会运行生成入口文件，导入成功后也不会触发 runner。

## 界面与导航

`WorkspaceShell` 提供导航轨、上下文侧栏、主工作区和检查器尺寸状态。`useWorkspaceNavigation` 持久化视图、项目/脚本上下文、折叠状态和宽度。

`AiProjectWorkspace` 显示项目列表、持久化对话、流式 Agent 输出、取消操作和提示词输入。用户可在项目会话中选择已接入的本机 Agent。工作区保留历史附件预览，但当前本机 CLI 会话不支持发送素材附件。检查器汇总文件变化、冲突、包与语法检查及手动导入结果。项目操作菜单支持打开项目目录、重命名、置顶、导出对话和删除。

旧版本的模型 Profile 配置和 `ai-model-credentials.json` 在升级时清理。Hub 登录凭据和脚本运行环境变量属于其他功能，不受此次清理影响。

## 代码路径

| 用途 | 路径 |
|------|------|
| CLI 发现与接入状态 | `src/main/services/ai/local-agent-cli-discovery.ts`、`src/renderer/src/components/LocalAgentClisView.vue` |
| CLI Runtime 和项目 Agent 路由 | `src/main/services/ai/codex-app-server.ts`、`claude-cli-agent.ts`、`gemini-acp-agent.ts` |
| 项目 SQLite migration/repository | `src/main/db/migrations/007-ai-workspace.ts`、`011-ai-local-agent-only.ts`、`src/main/db/repositories/ai-workspace-repository.ts` |
| 项目文件读写和冲突保护 | `src/main/services/ai/project-workspace.ts` |
| 包与语法校验 | `src/main/services/ai/project-checks.ts` |
| Agent 编排与默认开发规范 | `src/main/services/ai/agent-service.ts`、`autoforge-development-prompt.ts` |
| preload API 与项目 IPC | `src/preload/index.ts`、`src/renderer/src/env.d.ts`、`src/main/ipc/ai-workspace-handlers.ts` |
| AI 项目视图与状态 | `src/renderer/src/components/AiProjectWorkspace.vue`、`src/renderer/src/composables/useAiProjectWorkspace.ts` |
| UI 路由工作台 | `src/renderer/src/App.vue`、`WorkspaceShell.vue`、`useWorkspaceNavigation.ts` |

## 调试建议

1. CLI 未显示时检查设置页的发现结果、绝对路径和版本读取状态。
2. CLI 无法启动时检查它是否已安装、是否可从当前用户环境启动以及自身登录状态。
3. 文件访问问题检查对应 CLI 驱动、项目路径校验和工作区文件冲突结果。
4. 手动导入失败时检查 `importProject`、`project-builder`、检查状态和 ScriptRegistry 事务。
5. 重开项目问题检查 `AI_PROJECT_GET`、`AI_PROJECT_TURNS_LIST` 与 `agentThreadId` 是否属于同一项目。

独立验证使用 `npm run test:unit`、`npm run test:ai-browser`、`npm run lint` 和 `npm run build`。
