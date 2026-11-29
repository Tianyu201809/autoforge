import { app, dialog, ipcMain, shell, type BrowserWindow } from 'electron'
import { createHash, randomBytes } from 'crypto'
import { existsSync, statSync, writeFileSync } from 'fs'
import { join } from 'node:path'
import { IPC } from '../../shared/ipc-channels'
import { appEnv } from '../../shared/app-env'
import { MANIFEST_FILENAME } from '../../shared/script-contract'
import type { AppConfig, AppWindowConfig, EnvironmentProfile, ExecutionHistoryQuery, ScriptIcon, ScriptMeta } from '../../shared/types/script'
import { getAppUserDataPath } from '../services/app-data-root'
import { findCategoryDefinition } from '../services/category-service'
import { dependencyManager } from '../services/dependency-manager'
import { importBundledExample, listBundledExamples, readDevGuideMarkdown, readDevGuideSkillCreateInfo } from '../services/example-bundles'
import { getBrowserStatus } from '../services/browser-path'
import { buildPythonCommand, detectPythonStatus, resolvePythonExecutable } from '../services/python-resolver'
import {
  openInExternalEditor,
  resolveExternalEditorPath
} from '../services/external-editor'
import {
  computeStats,
  enrichScriptItem,
  getCategories,
  ScriptRunnerService
} from '../services/script-runner'
import { scriptRegistry } from '../services/script-registry'
import { scriptStore } from '../services/script-store'
import { scriptWorkspace } from '../services/script-workspace'
import { createHubCredentialStore } from '../services/hub-credential-store'
import { createModelCredentialStore } from '../services/ai/model-credential-store'
import { createModelProfileService } from '../services/ai/model-profile-service'
import { createOpenAiProvider } from '../services/ai/openai-provider'
import { createOpenAiCompatibleProvider } from '../services/ai/openai-compatible-provider'
import { createAnthropicProvider } from '../services/ai/anthropic-provider'
import { createGeminiProvider } from '../services/ai/gemini-provider'
import { OPENAI_COMPATIBLE_PRESETS } from '../services/ai/provider-presets'
import { registerModelProfileIpcHandlers } from '../services/ai/model-profile-ipc'
import { createProjectAttachmentStore } from '../services/ai/project-attachment-store'
import { createAgentService } from '../services/ai/agent-service'
import { createLocalAgentCliDiscovery } from '../services/ai/local-agent-cli-discovery'
import { createLocalAgentRuntime } from '../services/ai/codex-app-server'
import type { AiProjectConversationExport } from '../../shared/ai-workspace-types'
import { createProjectWorkspace } from '../services/ai/project-workspace'
import { createProjectChecks } from '../services/ai/project-checks'
import { AiWorkspaceRepository } from '../db/repositories/ai-workspace-repository'
import { getDb } from '../db/database'
import { registerAiWorkspaceIpcHandlers } from './ai-workspace-handlers'
import { createHubClient } from '../services/hub-client'
import { installScriptFromHubZip } from '../services/hub-script-installer'
import { setHubAuthorizationCallback } from '../services/hub-bridge-server'
import { broadcastToRenderers } from '../services/window-broadcast'
import type { HubPluginQuery } from '../../shared/hub-types'
import { createRuntimeContainer, type AutoforgeRuntime } from '../services/runtime-container'
import { getConfiguredMcpControlServer, getMcpClientConfig, getMcpControlStatus, rotateMcpToken, startMcpControlServer, stopMcpControlServer } from '../services/mcp-control-server'
import { executionHistory } from '../services/execution-history'
import {
  buildScriptExportPlan,
  describeExportPlan,
  exportDisplayName,
  writeScriptExportZip
} from '../services/script-package-exporter'
import { removeParamAttachment, stageParamAttachments } from '../services/script-param-inputs'
import { SchedulerService } from '../services/scheduler'
import {
  closeTerminalWindow,
  isTerminalPinned,
  isTerminalWindowOpen,
  openTerminalWindow,
  toggleTerminalPin
} from '../services/terminal-window'
import {
  broadcastEditorSaved,
  broadcastEditorSync,
  closeEditorWindow,
  getEditorSession,
  isEditorPinned,
  isEditorWindowOpen,
  openEditorWindow,
  toggleEditorPin,
  type EditorSession
} from '../services/editor-window'
import {
  applyWindowMode,
  getWindowModeState,
  hideMainWindow,
  setWindowMode,
  showMainWindow,
  toggleMainWindow
} from '../services/main-window-mode'

let runner: ScriptRunnerService
let scheduler: SchedulerService

export function registerIpcHandlers(
  getWindow: () => BrowserWindow | null,
  runtime: AutoforgeRuntime = createRuntimeContainer(getWindow)
): void {
  runner = runtime.runner
  scheduler = runtime.scheduler
  const hubClient = createHubClient({
    getHubUrl: () => scriptStore.getConfig().hub?.url ?? '',
    credentials: createHubCredentialStore(),
    request: (url, init) => fetch(url, init),
    install: installScriptFromHubZip
  })
  const modelCredentialStore = createModelCredentialStore()
  const modelProfileService = createModelProfileService({
    load: () => {
      const config = scriptStore.getConfig()
      return { profiles: config.llmProfiles ?? [], activeProfileId: config.activeLlmProfileId }
    },
    save: (state) => {
      scriptStore.setConfig({ llmProfiles: state.profiles, activeLlmProfileId: state.activeProfileId })
    },
    credentials: modelCredentialStore,
    providers: {
      openai: createOpenAiProvider({ request: (url, init) => fetch(url, init) }),
      anthropic: createAnthropicProvider({ request: (url, init) => fetch(url, init) }),
      gemini: createGeminiProvider({ request: (url, init) => fetch(url, init) }),
      'openai-compatible': createOpenAiCompatibleProvider({ request: (url, init) => fetch(url, init) })
    }
  })
  const aiWorkspaceRepository = new AiWorkspaceRepository(getDb())
  const localAgentCliDiscovery = createLocalAgentCliDiscovery()
  const localAgentRuntime = createLocalAgentRuntime({
    discover: () => localAgentCliDiscovery.discover(),
    appVersion: app.getVersion()
  })
  const aiProjectWorkspace = createProjectWorkspace((id) => aiWorkspaceRepository.getProject(id)?.rootPath ?? null)
  const projectChecks = createProjectChecks({
    resolvePython: async () => {
      const info = await resolvePythonExecutable(scriptStore.getConfig().python)
      const command = buildPythonCommand(info)
      return { executable: command.executable, args: command.baseArgs }
    }
  })
  const aiAgentService = createAgentService({
    repository: aiWorkspaceRepository,
    attachments: createProjectAttachmentStore(join(getAppUserDataPath(), 'ai-project-attachments')),
    profiles: modelProfileService,
    workspace: aiProjectWorkspace,
    checks: projectChecks,
    registry: scriptRegistry,
    localAgents: localAgentRuntime
  })
  let pendingAuthorization: { state: string; verifier: string; expiresAt: number } | null = null
  setHubAuthorizationCallback(async (code, state) => {
    const pending = pendingAuthorization
    pendingAuthorization = null
    if (!pending || pending.state !== state || pending.expiresAt < Date.now()) throw new Error('invalid authorization state')
    const session = await hubClient.exchangeAuthorizationCode(code, state, pending.verifier)
    broadcastToRenderers(IPC.EVENT_HUB_AUTHORIZED, session)
  })

  ipcMain.handle(IPC.HUB_SESSION, () => hubClient.session())
  ipcMain.handle(IPC.HUB_LOGIN, (_event, email: unknown, password: unknown) => {
    if (typeof email !== 'string' || typeof password !== 'string') throw new Error('invalid Hub login input')
    return hubClient.login(email, password)
  })
  ipcMain.handle(IPC.HUB_BEGIN_AUTHORIZATION, async () => {
    const state = randomBytes(32).toString('base64url')
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const base = scriptStore.getConfig().hub?.url?.trim()
    if (!base) throw new Error('请先在设置中配置 AutoforgeHub 地址')
    const url = new URL('/autoforge/authorize', base)
    url.searchParams.set('state', state)
    url.searchParams.set('code_challenge', challenge)
    url.searchParams.set('code_challenge_method', 'S256')
    url.searchParams.set('redirect_uri', 'http://127.0.0.1:19276/auth/callback')
    pendingAuthorization = { state, verifier, expiresAt: Date.now() + 120_000 }
    await shell.openExternal(url.toString())
  })
  ipcMain.handle(IPC.HUB_CANCEL_AUTHORIZATION, () => { pendingAuthorization = null })
  registerModelProfileIpcHandlers(
    (channel, handler) => ipcMain.handle(channel, (event, ...args) => handler(event, ...args)),
    modelProfileService,
    OPENAI_COMPATIBLE_PRESETS
  )
  registerAiWorkspaceIpcHandlers(
    (channel, handler) => ipcMain.handle(channel, (event, ...args) => handler(event, ...args)),
    aiAgentService,
    async () => {
      const window = getWindow()
      if (!window) return null
      const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'] })
      return result.canceled ? null : result.filePaths[0] ?? null
    },
    async (conversation: AiProjectConversationExport) => {
      const safeName = conversation.project.name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim() || '项目'
      const result = await dialog.showSaveDialog(getWindow() ?? undefined, {
        title: '导出项目对话',
        defaultPath: `${safeName}-对话.json`,
        filters: [{ name: 'JSON 文件', extensions: ['json'] }]
      })
      if (result.canceled || !result.filePath) return null
      writeFileSync(result.filePath, `${JSON.stringify(conversation, null, 2)}\n`, 'utf8')
      return result.filePath
    },
    async () => {
      const window = getWindow()
      const options = { title: '添加图片或文本素材', properties: ['openFile', 'multiSelections'] as Array<'openFile' | 'multiSelections'> }
      const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
      return result.canceled ? null : result.filePaths
    }
  )
  ipcMain.handle(IPC.AI_AGENT_CLI_DISCOVER, () => localAgentCliDiscovery.discover())
  let stoppingLocalAgents = false
  app.on('before-quit', (event) => {
    if (stoppingLocalAgents) return
    event.preventDefault()
    stoppingLocalAgents = true
    void localAgentRuntime.closeAll().finally(() => app.quit())
  })
  ipcMain.handle(IPC.HUB_LOGOUT, () => hubClient.logout())
  ipcMain.handle(IPC.HUB_LIST_TEAMS, () => hubClient.listTeams())
  ipcMain.handle(IPC.HUB_LIST_PLUGINS, (_event, query: unknown) => {
    if (!query || typeof query !== 'object') throw new Error('invalid Hub plugin query')
    return hubClient.listPlugins(query as HubPluginQuery)
  })
  ipcMain.handle(IPC.HUB_GET_PLUGIN, (_event, id: unknown) => {
    if (typeof id !== 'string' || !id.trim()) throw new Error('invalid Hub plugin id')
    return hubClient.getPlugin(id.trim())
  })
  ipcMain.handle(IPC.HUB_INSTALL_PLUGIN, async (_event, id: unknown) => {
    if (typeof id !== 'string' || !id.trim()) throw new Error('invalid Hub plugin id')
    const result = await hubClient.installPlugin(id.trim(), (progress) => {
      _event.sender.send(IPC.EVENT_HUB_INSTALL_PROGRESS, progress)
    })
    if (result.status !== 'duplicate_cancelled') {
      broadcastToRenderers(IPC.EVENT_HUB_SCRIPT_INSTALLED, result)
    }
    return result
  })

  ipcMain.handle(IPC.SCRIPTS_LIST, () => {
    const sessions = runner.listSessions()
    const items = scriptRegistry.listAll().map((meta) => enrichScriptItem(meta, sessions))
    return {
      scripts: items,
      stats: computeStats(items),
      categories: getCategories(items)
    }
  })

  ipcMain.handle(IPC.SCRIPTS_GET, (_event, id: string) => {
    const meta = scriptRegistry.getById(id)
    if (!meta) return null
    return enrichScriptItem(meta, runner.listSessions())
  })

  ipcMain.handle(IPC.SCRIPTS_INSPECT_IMPORT, (_event, sourcePath: string) => {
    return scriptRegistry.inspectImport(sourcePath)
  })

  ipcMain.handle(IPC.SCRIPTS_IMPORT, (_event, sourcePath: string, selectedEntry?: string) => {
    const script = scriptRegistry.importFromPath(sourcePath, { selectedEntry })
    scheduler.reload(scriptRegistry.listAll())
    return enrichScriptItem(script, runner.listSessions())
  })

  ipcMain.handle(IPC.SCRIPTS_EXPORT_ZIP, async (_event, id: string) => {
    const script = scriptRegistry.getById(id)
    if (!script) throw new Error('脚本不存在')
    const manifest = scriptWorkspace.readManifest(script.workspacePath)
    const plan = buildScriptExportPlan(script, manifest)
    const win = getWindow()
    const saveResult = await dialog.showSaveDialog(win ?? undefined, {
      title: '导出脚本 ZIP',
      defaultPath: plan.defaultFileName,
      filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }]
    })
    if (saveResult.canceled || !saveResult.filePath) return null
    writeScriptExportZip(script, plan, saveResult.filePath)
    return {
      path: saveResult.filePath,
      fileName: exportDisplayName(saveResult.filePath),
      fileCount: plan.files.length,
      totalBytes: plan.totalBytes
    }
  })

  ipcMain.handle(IPC.SCRIPTS_EXPORT_PREVIEW, (_event, id: string) => {
    const script = scriptRegistry.getById(id)
    if (!script) throw new Error('脚本不存在')
    const manifest = scriptWorkspace.readManifest(script.workspacePath)
    const plan = buildScriptExportPlan(script, manifest)
    return {
      fileCount: plan.files.length,
      totalBytes: plan.totalBytes,
      message: describeExportPlan(plan)
    }
  })

  ipcMain.handle(IPC.SCRIPTS_UPDATE, (_event, id: string, patch: Partial<ScriptMeta>) => {
    const updated = scriptRegistry.update(id, patch)
    if (!updated) return null
    scheduler.reload(scriptRegistry.listAll())
    return enrichScriptItem(updated, runner.listSessions())
  })

  ipcMain.handle(IPC.SCRIPTS_DELETE, (_event, id: string) => {
    const scriptId = typeof id === 'string' ? id.trim() : ''
    if (!scriptId) return false
    runner.stopAllForScript(scriptId)
    const ok = scriptRegistry.delete(scriptId)
    if (ok) scheduler.reload(scriptRegistry.listAll())
    return ok
  })

  ipcMain.handle(IPC.SCRIPTS_TOGGLE_STAR, (_event, id: string) => {
    const script = scriptRegistry.getById(id)
    if (!script) return null
    const updated = scriptRegistry.update(id, { starred: !script.starred })
    return updated ? enrichScriptItem(updated, runner.listSessions()) : null
  })

  ipcMain.handle(IPC.SCRIPTS_TOGGLE_ARCHIVE, (_event, id: string) => {
    const script = scriptRegistry.getById(id)
    if (!script) return null
    const updated = scriptRegistry.update(id, { archived: !script.archived })
    return updated ? enrichScriptItem(updated, runner.listSessions()) : null
  })

  ipcMain.handle(IPC.SCRIPTS_OPEN_FILE_DIALOG, async () => {
    const win = getWindow()
    const result = await dialog.showOpenDialog(win ?? undefined, {
      properties: ['openFile', 'openDirectory'],
      filters: [
        { name: 'Autoforge 包与脚本', extensions: ['zip', 'js', 'mjs', 'cjs', 'py', 'exe'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    })
    if (result.canceled || !result.filePaths[0]) return null
    return result.filePaths[0]
  })

  ipcMain.handle(IPC.SCRIPTS_OPEN_DIR_DIALOG, async () => {
    const win = getWindow()
    const result = await dialog.showOpenDialog(win ?? undefined, {
      properties: ['openDirectory']
    })
    if (result.canceled || !result.filePaths[0]) return null
    return result.filePaths[0]
  })

  ipcMain.handle(IPC.SCRIPTS_OPEN_ATTACHMENT_DIALOG, async () => {
    const win = getWindow()
    const result = await dialog.showOpenDialog(win ?? undefined, {
      properties: ['openFile', 'multiSelections']
    })
    if (result.canceled || !result.filePaths.length) return null
    return result.filePaths
  })

  ipcMain.handle(
    IPC.SCRIPTS_STAGE_ATTACHMENTS,
    (_event, scriptId: string, paramKey: string, sourcePaths: string[]) => {
      return stageParamAttachments(scriptId, paramKey, sourcePaths)
    }
  )

  ipcMain.handle(IPC.SCRIPTS_REMOVE_ATTACHMENT, (_event, filePath: string) => {
    return removeParamAttachment(filePath)
  })

  ipcMain.handle(IPC.SCRIPTS_GET_CONTENT, (_event, id: string) => {
    const script = scriptRegistry.getById(id)
    if (!script) return null
    return {
      entryPath: script.entry,
      content: scriptWorkspace.readEntryContent(script),
      manifestPath: MANIFEST_FILENAME,
      manifestContent: scriptWorkspace.readManifestContent(script)
    }
  })

  ipcMain.handle(IPC.SCRIPTS_LIST_FILES, (_event, id: string) => {
    const script = scriptRegistry.getById(id)
    if (!script) return null
    return {
      entryPath: script.entry,
      manifestPath: MANIFEST_FILENAME,
      files: scriptWorkspace.listWorkspaceFiles(script)
    }
  })

  ipcMain.handle(IPC.SCRIPTS_READ_FILE, (_event, id: string, relativePath: string) => {
    const script = scriptRegistry.getById(id)
    if (!script) return null
    try {
      return scriptWorkspace.readWorkspaceFile(script, relativePath)
    } catch {
      return null
    }
  })

  ipcMain.handle(IPC.SCRIPTS_WRITE_FILE, (_event, id: string, relativePath: string, content: string) => {
    const script = scriptRegistry.getById(id)
    if (!script) return false
    scriptWorkspace.writeWorkspaceFile(script, relativePath, content)
    if (relativePath === MANIFEST_FILENAME || relativePath === 'scriptbox.json') {
      const manifest = scriptWorkspace.readManifest(script.workspacePath)
      const metaPatch = scriptWorkspace.manifestToMeta(id, manifest)
      scriptRegistry.update(id, metaPatch)
    }
    return true
  })

  ipcMain.handle(IPC.SCRIPTS_SET_CONTENT, (_event, id: string, content: string, manifestContent?: string) => {
    const script = scriptRegistry.getById(id)
    if (!script) return false
    scriptWorkspace.writeEntryContent(script, content)
    if (manifestContent) {
      scriptWorkspace.writeManifestContent(script, manifestContent)
      const manifest = scriptWorkspace.readManifest(script.workspacePath)
      const metaPatch = scriptWorkspace.manifestToMeta(id, manifest)
      scriptRegistry.update(id, metaPatch)
    }
    return true
  })

  ipcMain.handle(IPC.SCRIPTS_INSTALL_DEPS, async (_event, id: string) => {
    const script = scriptRegistry.getById(id)
    if (!script) return { ok: false, stdout: '', stderr: '脚本不存在' }
    return dependencyManager.installScriptDeps(script.workspacePath, script.language, { force: true })
  })

  ipcMain.handle(IPC.SCRIPTS_SET_ENV_CONFIG, (_event, id: string, envId: string, values: Record<string, string>) => {
    const plainValues = JSON.parse(JSON.stringify(values)) as Record<string, string>
    const updated = scriptStore.setScriptEnvConfig(id, envId, plainValues)
    if (!updated) return null
    return enrichScriptItem(updated, runner.listSessions())
  })

  ipcMain.handle(IPC.SCRIPTS_SET_PARAMS, (_event, id: string, envId: string, values: Record<string, string>) => {
    const plainValues = JSON.parse(JSON.stringify(values)) as Record<string, string>
    const updated = scriptStore.setScriptParams(id, envId, plainValues)
    if (!updated) return null
    return enrichScriptItem(updated, runner.listSessions())
  })

  ipcMain.handle(IPC.SCRIPTS_GET_INSTANCE_SLOTS, (_event, id: string) => {
    return scriptStore.getInstanceSlots(id)
  })

  ipcMain.handle(IPC.SCRIPTS_SET_INSTANCE_SLOTS, (_event, id: string, slots: unknown) => {
    const updated = scriptStore.setInstanceSlots(id, slots as import('../../shared/types/script').ScriptInstanceSlot[])
    return enrichScriptItem(updated, runner.listSessions())
  })

  ipcMain.handle(
    IPC.SCRIPTS_UPDATE_META,
    (_event, id: string, patch: { name?: string; icon?: ScriptIcon; category?: string; categoryLabel?: string; browser?: { headless?: boolean } }) => {
      const script = scriptRegistry.getById(id)
      if (!script) throw new Error('脚本不存在')
      const definitions = scriptStore.getCategoryDefinitions()
      let categoryLabel = patch.categoryLabel
      if (patch.category !== undefined && categoryLabel === undefined) {
        const def = findCategoryDefinition(definitions, patch.category)
        categoryLabel = def?.label
      }
      const manifest = scriptWorkspace.updateManifestMeta(script, {
        name: patch.name,
        icon: patch.icon,
        category: patch.category,
        categoryLabel,
        browser: patch.browser
      })
      const metaPatch = scriptWorkspace.manifestToMeta(id, manifest, definitions)
      const updated = scriptRegistry.update(id, metaPatch)
      if (!updated) throw new Error('无法更新脚本元数据')
      return enrichScriptItem(updated, runner.listSessions())
    }
  )

  ipcMain.handle(IPC.CATEGORIES_LIST, () => scriptStore.getCategoryDefinitions())

  ipcMain.handle(
    IPC.CATEGORIES_CREATE,
    (_event, label: string, colorPreset: string, parentId?: string | null) => {
      return scriptStore.addCategory(label, colorPreset, parentId ?? null)
    }
  )

  ipcMain.handle(
    IPC.CATEGORIES_UPDATE,
    (_event, id: string, patch: { label?: string; colorPreset?: string; parentId?: string | null }) => {
      const updated = scriptStore.updateCategory(id, patch)
      if (!updated) return null

      const definitions = scriptStore.getCategoryDefinitions()
      if (patch.label) {
        for (const script of scriptRegistry.listAll()) {
          if (script.category !== updated.key) continue
          const manifest = scriptWorkspace.updateManifestMeta(script, { categoryLabel: patch.label })
          const metaPatch = scriptWorkspace.manifestToMeta(script.id, manifest, definitions)
          scriptRegistry.update(script.id, metaPatch)
        }
      } else if (patch.colorPreset) {
        for (const script of scriptRegistry.listAll()) {
          if (script.category !== updated.key) continue
          const manifest = scriptWorkspace.readManifest(script.workspacePath)
          const metaPatch = scriptWorkspace.manifestToMeta(script.id, manifest, definitions)
          scriptRegistry.update(script.id, metaPatch)
        }
      }
      return updated
    }
  )

  ipcMain.handle(IPC.CATEGORIES_DELETE, (_event, id: string) => {
    const result = scriptStore.deleteCategory(id)
    if (!result.ok) return result
    return { ok: true }
  })

  ipcMain.handle(IPC.ENV_LIST, () => scriptStore.getEnvironments())
  ipcMain.handle(IPC.ENV_ENCRYPTION_AVAILABLE, () => scriptStore.environmentEncryptionAvailable())

  ipcMain.handle(IPC.ENV_CREATE, (_event, profile: Omit<EnvironmentProfile, 'id'>) => {
    return scriptStore.addEnvironment(profile)
  })

  ipcMain.handle(IPC.ENV_UPDATE, (_event, id: string, patch: Partial<EnvironmentProfile>) => {
    return scriptStore.updateEnvironment(id, patch)
  })

  ipcMain.handle(IPC.ENV_DELETE, (_event, id: string) => {
    return scriptStore.deleteEnvironment(id)
  })

  ipcMain.handle(
    IPC.RUNNER_START,
    async (
      _event,
      scriptId: string,
      envId?: string,
      params?: Record<string, string>,
      options?: {
        trigger?: 'manual' | 'scheduled'
        persistParams?: boolean
        instanceSlotId?: string
        instanceName?: string
        browserOverride?: { headless?: boolean }
      }
    ) => {
      const plainParams = params ? (JSON.parse(JSON.stringify(params)) as Record<string, string>) : undefined
      const plainOptions = options
        ? (JSON.parse(JSON.stringify(options)) as typeof options)
        : undefined
      return runner.start(scriptId, envId, plainParams, { ...plainOptions, interactive: true })
    }
  )

  ipcMain.handle(IPC.RUNNER_START_BATCH, async (_event, scriptId: string, slotIds: string[]) => {
    const plainIds = Array.isArray(slotIds) ? slotIds.map((id) => String(id)) : []
    const result = await runner.startBatch(scriptId, plainIds)
    // 回传结果也需可 structured clone（避免 session 上意外挂载不可克隆字段）
    return JSON.parse(JSON.stringify(result)) as typeof result
  })

  ipcMain.handle(IPC.RUNNER_STOP, (_event, sessionId: string) => {
    return runner.stop(sessionId)
  })

  ipcMain.handle(IPC.RUNNER_STOP_BY_SCRIPT, (_event, scriptId: string) => {
    runner.stopAllForScript(scriptId)
  })

  ipcMain.handle(IPC.RUNNER_LIST_SESSIONS, () => {
    return runner.listSessions()
  })

  ipcMain.handle(IPC.RUNNER_GET_SESSION, (_event, sessionId: string) => {
    return runner.getSession(sessionId)
  })

  ipcMain.handle(IPC.HISTORY_QUERY, (_event, query?: ExecutionHistoryQuery) => {
    return executionHistory.query(query)
  })

  ipcMain.handle(IPC.HISTORY_QUERY_PAGE, (_event, query?: ExecutionHistoryQuery) => {
    return executionHistory.queryPage(query)
  })

  ipcMain.handle(IPC.HISTORY_FOR_SCRIPT, (_event, scriptId: string, limit?: number) => {
    return executionHistory.listForScript(scriptId, limit)
  })

  ipcMain.handle(IPC.HISTORY_TODAY_COUNT, () => {
    return executionHistory.getTodayCount()
  })

  ipcMain.handle(IPC.HISTORY_DELETE, (_event, id: unknown) => {
    if (typeof id !== 'string' || !id.trim()) return 0
    const record = executionHistory.getById(id.trim())
    if (!record || record.status === 'running') return 0
    return executionHistory.delete(id.trim())
  })

  ipcMain.handle(IPC.HISTORY_DELETE_MANY, (_event, ids: unknown) => {
    if (!Array.isArray(ids)) return 0
    const normalized = [...new Set(ids.filter((id): id is string => typeof id === 'string').map((id) => id.trim()))].filter(Boolean)
    if (normalized.length === 0) return 0
    const deletable = normalized.filter((id) => executionHistory.getById(id)?.status !== 'running')
    return executionHistory.deleteMany(deletable)
  })

  ipcMain.handle(IPC.CONFIG_GET, () => {
    return scriptStore.getConfig()
  })

  ipcMain.handle(IPC.CONFIG_SET, (_event, config: Partial<AppConfig>) => {
    const previousHubUrl = scriptStore.getConfig().hub?.url?.trim()
    const saved = scriptStore.setConfig(config)
    if (config.hub && previousHubUrl !== saved.hub?.url?.trim()) hubClient.logout()
    if (config.window) {
      applyWindowMode()
    }
    return saved
  })

  ipcMain.handle(IPC.MCP_GET_STATUS, () => getMcpControlStatus())

  ipcMain.handle(IPC.MCP_SET_ENABLED, async (_event, enabled: boolean) => {
    if (typeof enabled !== 'boolean') throw new Error('invalid_params: enabled must be boolean')
    const current = scriptStore.getConfig().mcp ?? {}
    scriptStore.setConfig({ mcp: { ...current, enabled } })
    const server = getConfiguredMcpControlServer()
    if (!server) return getMcpControlStatus()
    if (enabled) return startMcpControlServer()
    await stopMcpControlServer()
    return getMcpControlStatus()
  })

  ipcMain.handle(IPC.MCP_ROTATE_TOKEN, async () => {
    const status = getMcpControlStatus()
    if (!status.enabled) throw new Error('app_not_ready: MCP is disabled')
    return rotateMcpToken()
  })

  ipcMain.handle(IPC.MCP_GET_CLIENT_CONFIG, () => getMcpClientConfig(appEnv))

  ipcMain.handle(IPC.WINDOW_SHOW, () => {
    showMainWindow()
  })

  ipcMain.handle(IPC.WINDOW_HIDE, () => {
    hideMainWindow()
  })

  ipcMain.handle(IPC.WINDOW_TOGGLE, () => toggleMainWindow())

  ipcMain.handle(IPC.WINDOW_GET_MODE, () => getWindowModeState())

  ipcMain.handle(IPC.WINDOW_SET_MODE, (_event, patch: AppWindowConfig) => {
    setWindowMode(patch)
    return getWindowModeState()
  })

  ipcMain.handle(
    IPC.DEPS_INSTALL_GLOBAL,
    async (_event, packageName: string, version?: string, language?: import('../../shared/script-language').ScriptLanguage) => {
      return dependencyManager.installGlobal(packageName, version, language ?? 'javascript')
    }
  )

  ipcMain.handle(
    IPC.DEPS_LIST_GLOBAL,
    (_event, language?: import('../../shared/script-language').ScriptLanguage) => {
      return dependencyManager.listGlobal(language ?? 'javascript')
    }
  )

  ipcMain.handle(
    IPC.DEPS_REMOVE_GLOBAL,
    async (_event, packageName: string, language?: import('../../shared/script-language').ScriptLanguage) => {
      return dependencyManager.removeGlobal(packageName, language ?? 'javascript')
    }
  )

  ipcMain.handle(IPC.EXAMPLES_LIST, () => listBundledExamples())

  ipcMain.handle(IPC.EXAMPLES_IMPORT, (_event, exampleId: string) => {
    const meta = importBundledExample(exampleId)
    const script = scriptStore.addScript(meta)
    scheduler.reload(scriptRegistry.listAll())
    return enrichScriptItem(script, runner.listSessions())
  })

  ipcMain.handle(IPC.DEV_GUIDE_GET, () => readDevGuideMarkdown())

  ipcMain.handle(IPC.DEV_GUIDE_SKILL_CREATE_GET, () => readDevGuideSkillCreateInfo())

  ipcMain.handle(IPC.SYSTEM_MEMORY, () => {
    const mem = process.memoryUsage()
    return {
      workingSetSize: mem.rss,
      peakWorkingSetSize: mem.rss
    }
  })

  ipcMain.handle(IPC.SYSTEM_BROWSER_STATUS, () => {
    const status = getBrowserStatus()
    return {
      bundled: status.bundled,
      browsersPath: status.path,
      executable: status.executable,
      installed: status.installed.map((b) => ({ id: b.id, label: b.label, path: b.path }))
    }
  })

  ipcMain.handle(IPC.SYSTEM_OPEN_PATH, async (_event, targetPath: string) => {
    if (!targetPath || !existsSync(targetPath)) return false
    if (statSync(targetPath).isDirectory()) {
      await shell.openPath(targetPath)
    } else {
      shell.showItemInFolder(targetPath)
    }
    return true
  })

  ipcMain.handle(IPC.SYSTEM_OPEN_EXTERNAL, async (_event, url: string) => {
    if (typeof url !== 'string' || !url.trim()) return false
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return false
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    try {
      await shell.openExternal(parsed.toString())
      return true
    } catch {
      return false
    }
  })

  ipcMain.handle(IPC.SYSTEM_USER_DATA_PATH, () => getAppUserDataPath())

  ipcMain.handle(IPC.SYSTEM_PYTHON_DETECT, () => {
    return detectPythonStatus(scriptStore.getConfig().python)
  })

  ipcMain.handle(IPC.SYSTEM_PICK_PYTHON, async () => {
    const win = getWindow()
    const result = await dialog.showOpenDialog(win ?? undefined, {
      properties: ['openFile'],
      filters:
        process.platform === 'win32'
          ? [{ name: 'Python', extensions: ['exe'] }]
          : [{ name: 'Python', extensions: ['*'] }]
    })
    if (result.canceled || !result.filePaths[0]) return null
    return result.filePaths[0]
  })

  ipcMain.handle(IPC.SYSTEM_PICK_EXTERNAL_EDITOR, async () => {
    const win = getWindow()
    const result = await dialog.showOpenDialog(win ?? undefined, {
      properties: ['openFile'],
      filters:
        process.platform === 'win32'
          ? [{ name: '可执行文件', extensions: ['exe', 'cmd', 'bat', 'com'] }]
          : [{ name: '应用程序', extensions: ['*'] }]
    })
    if (result.canceled || !result.filePaths[0]) return null
    return result.filePaths[0]
  })

  ipcMain.handle(IPC.SYSTEM_OPEN_IN_EXTERNAL_EDITOR, async (_event, workspacePath: string) => {
    if (!workspacePath || !existsSync(workspacePath)) {
      return { ok: false, reason: 'invalid-path' as const }
    }

    let editorPath = resolveExternalEditorPath(scriptStore.getConfig())
    if (!editorPath) {
      const win = getWindow()
      const result = await dialog.showOpenDialog(win ?? undefined, {
        properties: ['openFile'],
        filters:
          process.platform === 'win32'
            ? [{ name: '可执行文件', extensions: ['exe', 'cmd', 'bat', 'com'] }]
            : [{ name: '应用程序', extensions: ['*'] }]
      })
      if (result.canceled || !result.filePaths[0]) {
        return { ok: false, reason: 'cancelled' as const }
      }
      editorPath = result.filePaths[0]
      scriptStore.setConfig({ externalEditor: { executablePath: editorPath } })
    }

    const opened = openInExternalEditor(workspacePath, editorPath)
    if (!opened.ok) return opened
    return { ok: true, editorPath: opened.editorPath }
  })

  ipcMain.handle(IPC.TERMINAL_OPEN, () => {
    openTerminalWindow()
    return true
  })

  ipcMain.handle(IPC.TERMINAL_CLOSE, () => {
    closeTerminalWindow()
    return true
  })

  ipcMain.handle(IPC.TERMINAL_TOGGLE_PIN, () => toggleTerminalPin())

  ipcMain.handle(IPC.TERMINAL_IS_OPEN, () => isTerminalWindowOpen())

  ipcMain.handle(IPC.TERMINAL_IS_PINNED, () => isTerminalPinned())

  ipcMain.handle(IPC.EDITOR_OPEN, (_event, payload: EditorSession) => {
    openEditorWindow(payload)
    return true
  })

  ipcMain.handle(IPC.EDITOR_CLOSE, () => {
    closeEditorWindow()
    return true
  })

  ipcMain.handle(IPC.EDITOR_TOGGLE_PIN, () => toggleEditorPin())

  ipcMain.handle(IPC.EDITOR_IS_OPEN, () => isEditorWindowOpen())

  ipcMain.handle(IPC.EDITOR_IS_PINNED, () => isEditorPinned())

  ipcMain.handle(IPC.EDITOR_GET_SESSION, () => getEditorSession())

  ipcMain.handle(
    IPC.EDITOR_SYNC,
    (
      _event,
      payload: { scriptId: string; activeFilePath: string; filePath: string; content: string }
    ) => {
      broadcastEditorSync(payload)
      return true
    }
  )

  ipcMain.handle(IPC.EDITOR_NOTIFY_SAVED, (_event, scriptId: string, filePath?: string) => {
    broadcastEditorSaved(scriptId, filePath)
    return true
  })

  scriptRegistry.refreshFromWorkspace()
  scheduler.reload(scriptRegistry.listAll())
}

export function getRunner(): ScriptRunnerService {
  return runner
}
