import { computed, onScopeDispose, reactive, ref } from 'vue'
import type { AiAgentEvent, AiProjectAttachment, AiAttachmentPreview, AiProject, AiProjectLanguage, AiProjectSummary, AiProjectTurn } from '../../../shared/ai-workspace-types'
import type { LocalAgentCli } from '../../../shared/local-agent-cli-types'
import type { LocalAgentCliId } from '../../../shared/local-agent-cli-types'

type AiWorkspaceApi = Pick<Window['autoforge']['ai'],
  'pickProjectFolder' | 'listProjects' | 'getProject' | 'listProjectTurns' | 'createProject' | 'renameProject' |
  'setProjectPinned' | 'setProjectAgent' | 'exportProjectTurns' | 'removeProject' | 'discoverLocalAgentClis' |
  'pickAttachments' | 'previewAttachment' | 'removeAttachment' | 'startTurn' | 'importProject' | 'cancelTurn' | 'onAgentEvent'>

interface AiWorkspaceDraft {
  name: string
  language: AiProjectLanguage
  agentCliId: string
}

interface CheckSummary {
  status?: string
  code?: string
  message?: string
  diagnostics?: string[]
}

interface ImportSummary {
  ok: boolean
  scriptId?: string
  message: string
}

export function useAiProjectWorkspace(
  api: AiWorkspaceApi = window.autoforge.ai,
  createId: () => string = () => crypto.randomUUID(),
  onActiveProjectChange: (id: string | null) => void = () => undefined
) {
  const projects = ref<AiProjectSummary[]>([])
  const activeProject = ref<AiProject | null>(null)
  const turnsByProject = reactive<Record<string, AiProjectTurn[]>>({})
  const turns = computed({
    get: () => turnsByProject[activeProject.value?.id ?? ''] ?? [],
    set: (value: AiProjectTurn[]) => {
      if (activeProject.value) turnsByProject[activeProject.value.id] = value
    }
  })
  const localAgentClis = ref<LocalAgentCli[]>([])
  const loading = ref(false)
  const busy = ref(false)
  const runningProjectId = ref<string | null>(null)
  const activeProjectBusy = computed(() => runningProjectId.value === activeProject.value?.id)
  const error = ref('')
  const prompt = ref('')
  const pendingByProject = reactive<Record<string, AiProjectAttachment[]>>({})
  const pendingAttachments = computed(() => pendingByProject[activeProject.value?.id ?? ''] ?? [])
  const attachmentPreviews = ref<Record<string, AiAttachmentPreview>>({})
  const attaching = ref(false)
  let selectionVersion = 0
  let disposed = false
  const activeTurnId = ref<string | null>(null)
  const streamingText = computed(() => {
    const id = runningProjectId.value
    const turnId = activeTurnId.value
    return id && turnId ? projectTurns(id).find(turn => turn.id === turnId)?.content ?? '' : ''
  })
  let bufferedText = ''
  let renderTimer: ReturnType<typeof setTimeout> | undefined

  function projectTurns(id: string): AiProjectTurn[] {
    return turnsByProject[id] ??= []
  }

  function updateProjectTurn(id: string, turn: AiProjectTurn): void {
    const list = projectTurns(id)
    const index = list.at(-1)?.id === turn.id ? list.length - 1 : list.findIndex(item => item.id === turn.id)
    if (index < 0) list.push(turn)
    else list[index] = turn
  }

  function restoreHistory(id: string, saved: AiProjectTurn[]): void {
    const merged = [...saved]
    const savedIndexes = new Map(merged.map((turn, index) => [turn.id, index]))
    for (const current of projectTurns(id)) {
      const index = savedIndexes.get(current.id)
      if (index === undefined) {
        savedIndexes.set(current.id, merged.length)
        merged.push(current)
        continue
      }
      const stored = merged[index]!
      if (current.content.length > stored.content.length || (current.status !== 'running' && stored.status === 'running')) {
        merged[index] = current
      }
    }
    turnsByProject[id] = merged
  }

  function flushStream(): void {
    clearTimeout(renderTimer)
    renderTimer = undefined
    const id = runningProjectId.value
    const turnId = activeTurnId.value
    if (id && turnId && bufferedText) {
      const last = projectTurns(id).at(-1)
      if (last?.id === turnId && last.status === 'running') last.content += bufferedText
    }
    bufferedText = ''
  }

  const canRetry = computed(() => !turns.value.at(-1)?.checks?.length && ['error', 'cancelled'].includes(turns.value.at(-1)?.status ?? '') && turns.value.some(turn => turn.role === 'user'))
  async function previewAttachment(attachment: AiProjectAttachment): Promise<void> {
    const projectId = activeProject.value?.id
    if (!projectId || attachmentPreviews.value[attachment.id]) return
    try {
      const result = await api.previewAttachment(projectId, attachment.id)
      if (!disposed && activeProject.value?.id === projectId) {
        const keys = Object.keys(attachmentPreviews.value)
        while (keys.length >= 8) delete attachmentPreviews.value[keys.shift()!]
        attachmentPreviews.value[attachment.id] = result
      }
    } catch {
      if (!disposed && activeProject.value?.id === projectId) {
        const keys = Object.keys(attachmentPreviews.value)
        while (keys.length >= 8) delete attachmentPreviews.value[keys.shift()!]
        attachmentPreviews.value[attachment.id] = { metadata: attachment, error: '附件不可用，请重新添加素材' }
      }
    }
  }
  async function addAttachments(): Promise<void> {
    const projectId = activeProject.value?.id
    if (!projectId || attaching.value || busy.value) return
    attaching.value = true
    try {
      const added = await api.pickAttachments(projectId)
      if (!added) return
      if (disposed || !activeProject.value || !projects.value.some(p => p.id === projectId) && activeProject.value.id !== projectId) {
        await Promise.all(added.map(a => api.removeAttachment(projectId, a.id).catch(() => false)))
        return
      }
      const pending = pendingByProject[projectId] ?? []
      if (pending.length + added.length > 8 || [...pending, ...added].reduce((sum, a) => sum + a.size, 0) > 20 * 1024 * 1024) {
        await Promise.all(added.map(a => api.removeAttachment(projectId, a.id)))
        throw new Error('每条消息最多 8 个附件，总大小不超过 20 MB')
      }
      pendingByProject[projectId] = [...pending, ...added]
      if (activeProject.value?.id === projectId) for (const attachment of added) void previewAttachment(attachment)
    } catch (cause) { error.value = cause instanceof Error ? cause.message : '添加素材失败' }
    finally { attaching.value = false }
  }
  async function removeAttachment(attachment: AiProjectAttachment): Promise<void> {
    const projectId = activeProject.value?.id
    if (!projectId || busy.value) return
    try {
      await api.removeAttachment(projectId, attachment.id)
      pendingByProject[projectId] = (pendingByProject[projectId] ?? []).filter(a => a.id !== attachment.id)
      delete attachmentPreviews.value[attachment.id]
    } catch (cause) { error.value = cause instanceof Error ? cause.message : '移除素材失败' }
  }
  const fileChanges = ref<string[]>([])
  const checkResults = ref<CheckSummary[]>([])
  const importResult = ref<ImportSummary | null>(null)
  const creating = ref(false)
  const projectDraft = reactive<AiWorkspaceDraft>({ name: '', language: 'javascript', agentCliId: '' })
  const pendingFolder = ref<string | null>(null)

  function receiveEvent(event: AiAgentEvent): void {
    const inRun = event.projectId === runningProjectId.value
    const visible = event.projectId === activeProject.value?.id
    if (!inRun && !visible) return
    if (inRun && activeTurnId.value && activeTurnId.value !== event.turnId) return
    if (event.type === 'turn_finished') {
      if (inRun) flushStream()
      const row = projectTurns(event.projectId).at(-1)
      if (event.turn) updateProjectTurn(event.projectId, event.turn)
      else if (row?.id === event.turnId) row.status = event.status
      if (inRun) activeTurnId.value = event.turnId
      return
    }
    if (event.type === 'assistant_delta') {
      const list = projectTurns(event.projectId)
      let row = list.at(-1)
      if (row?.id !== event.turnId) {
        if (!inRun || list.some(turn => turn.id === event.turnId)) return
        row = { id: event.turnId, projectId: event.projectId, role: 'assistant', status: 'running', content: '', createdAt: new Date().toISOString() }
        list.push(row)
        row = list.at(-1)!
      }
      if (row.status !== 'running') return
      if (!inRun || !row.content) row.content += event.text
      else {
        bufferedText += event.text
        renderTimer ??= setTimeout(flushStream, 100)
      }
      if (inRun) activeTurnId.value = event.turnId
      return
    }
    if (!visible) return
    if (event.type === 'file_changes') {
      const changedPaths = [
        ...event.changes.applied,
        ...event.changes.conflicts.map((path) => '冲突 · ' + path),
        ...event.changes.rollbackFailed.map((path) => '回滚失败 · ' + path)
      ]
      fileChanges.value = Array.from(new Set([...fileChanges.value, ...changedPaths]))
    } else if (event.type === 'check_result') {
      checkResults.value.push(event.check as CheckSummary)
    } else if (event.type === 'import_result') {
      importResult.value = { ok: event.ok, scriptId: event.scriptId, message: event.message }
    }
  }

  const unsubscribe = api.onAgentEvent(receiveEvent)
  onScopeDispose(() => {
    disposed = true
    clearTimeout(renderTimer)
    unsubscribe()
    for (const [projectId, pending] of Object.entries(pendingByProject)) {
      if (runningProjectId.value === projectId) continue
      for (const attachment of pending) void api.removeAttachment(projectId, attachment.id).catch(() => false)
    }
  })

  async function load(preferredProjectId?: string | null): Promise<void> {
    loading.value = true
    error.value = ''
    try {
      const [savedProjects, discoveredAgents] = await Promise.all([api.listProjects(), api.discoverLocalAgentClis()])
      projects.value = savedProjects
      localAgentClis.value = discoveredAgents
      const restoredId = preferredProjectId ?? activeProject.value?.id ?? savedProjects[0]?.id
      if (restoredId) await openProject(restoredId)
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : '无法读取 AI 项目'
    } finally {
      loading.value = false
    }
  }

  async function openProject(id: string): Promise<void> {
    flushStream()
    const version = ++selectionVersion
    error.value = ''
    try {
      const [project, savedTurns] = await Promise.all([api.getProject(id), api.listProjectTurns(id)])
      if (version !== selectionVersion || disposed) return
      if (!project) throw new Error('AI 项目不存在')
      activeProject.value = project
      onActiveProjectChange(project.id)
      restoreHistory(id, savedTurns)
      activeTurnId.value = runningProjectId.value === id ? projectTurns(id).findLast(turn => turn.status === 'running' && turn.role === 'assistant')?.id ?? null : null
      const projectTurns = turns.value
      prompt.value = ''
      attachmentPreviews.value = {}
      void (async () => {
        const recent = [...projectTurns.flatMap(turn => turn.attachments ?? []), ...pendingAttachments.value].slice(-8)
        for (const attachment of recent) {
          if (disposed || activeProject.value?.id !== id) break
          await previewAttachment(attachment)
        }
      })()
      const changedTurn = [...projectTurns].reverse().find((turn) => turn.changes?.length)
      fileChanges.value = changedTurn?.changes?.filter((change): change is string => typeof change === 'string') ?? []
      const checkedTurn = [...projectTurns].reverse().find((turn) => turn.checks?.length)
      checkResults.value = checkedTurn?.checks as CheckSummary[] ?? []
      importResult.value = project.importedScriptId
        ? { ok: true, scriptId: project.importedScriptId, message: '已关联 Autoforge 脚本' }
        : null
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : '无法打开 AI 项目'
    }
  }

  async function chooseProjectFolder(): Promise<string | null> {
    try {
      const folder = await api.pickProjectFolder()
      pendingFolder.value = folder
      if (folder && !projectDraft.name.trim()) {
        const segments = folder.replace(/\\/g, '/').split('/').filter(Boolean)
        projectDraft.name = segments.at(-1) ?? ''
      }
      return folder
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : '无法选择项目文件夹'
      return null
    }
  }

  async function createProject(input: Pick<AiWorkspaceDraft, 'name' | 'language' | 'agentCliId'>): Promise<void> {
    error.value = ''
    try {
      const folder = pendingFolder.value ?? await chooseProjectFolder()
      if (!folder) return
      const project = await api.createProject({
        name: input.name,
        language: input.language,
        rootPath: folder,
        agentCliId: input.agentCliId as LocalAgentCliId
      })
      activeProject.value = project
      onActiveProjectChange(project.id)
      pendingFolder.value = null
      projectDraft.name = ''
      projectDraft.agentCliId = ''
      creating.value = false
      turnsByProject[project.id] ??= []
      await loadProjects()
      fileChanges.value = []
      checkResults.value = []
      importResult.value = null
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : '无法创建 AI 项目'
    }
  }

  async function loadProjects(): Promise<void> {
    projects.value = await api.listProjects()
  }

  async function setProjectAgent(agentCliId: LocalAgentCliId): Promise<void> {
    const project = activeProject.value
    if (!project) return
    try {
      const updated = await api.setProjectAgent(project.id, agentCliId)
      if (updated && activeProject.value?.id === project.id) activeProject.value = updated
      await loadProjects()
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : '无法更改项目 Agent'
    }
  }

  async function renameProject(id: string, name: string): Promise<void> {
    const normalizedName = name.trim()
    if (!normalizedName || normalizedName.length > 100) {
      error.value = '项目名称必须为 1 到 100 个字符'
      return
    }
    try {
      const renamed = await api.renameProject(id, normalizedName)
      if (!renamed) throw new Error('项目不存在或无法重命名')
      if (activeProject.value?.id === id) activeProject.value = renamed
      await loadProjects()
      error.value = ''
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : '无法重命名项目'
    }
  }

  async function setProjectPinned(id: string, pinned: boolean): Promise<void> {
    try {
      const updated = await api.setProjectPinned(id, pinned)
      if (!updated) throw new Error('项目不存在，无法更改置顶状态')
      if (activeProject.value?.id === id) activeProject.value = updated
      await loadProjects()
      error.value = ''
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : '无法更改项目置顶状态'
    }
  }

  async function exportProjectTurns(id: string): Promise<string | null> {
    try {
      error.value = ''
      return await api.exportProjectTurns(id)
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : '无法导出项目对话'
      return null
    }
  }

  async function removeProject(id: string): Promise<void> {
    try {
      const removed = await api.removeProject(id)
      if (!removed) {
        error.value = '项目当前无法移除。请等待运行中的任务完成或取消任务后重试。'
        return
      }
      error.value = ''
      delete pendingByProject[id]
      delete turnsByProject[id]
      await loadProjects()
      if (activeProject.value?.id === id) {
        activeProject.value = null
        onActiveProjectChange(null)
      }
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : '无法移除 AI 项目'
    }
  }

  async function sendMessage(message = prompt.value, retryUser?: AiProjectTurn): Promise<void> {
    const project = activeProject.value
    const attachments = retryUser?.attachments ?? [...pendingAttachments.value]
    if (!project || (!message.trim() && !attachments.length) || busy.value || attaching.value) return
    error.value = ''
    busy.value = true
    runningProjectId.value = project.id
    activeTurnId.value = null
    fileChanges.value = []
    checkResults.value = []
    importResult.value = null
    const userId = retryUser?.id ?? createId()
    if (!retryUser) updateProjectTurn(project.id, {
      id: userId, projectId: project.id, role: 'user', content: message, attachments,
      status: 'complete', createdAt: new Date().toISOString()
    })
    prompt.value = ''
    try {
      const options = retryUser ? { retryUserTurnId: userId } : {
        userTurnId: userId, ...(attachments.length ? { attachmentIds: attachments.map(a => a.id) } : {})
      }
      const result = await api.startTurn(project.id, message, options)
      flushStream()
      if (!retryUser) pendingByProject[project.id] = []
      const live = projectTurns(project.id).at(-1)
      const completedTurn = !result.content && live?.id === result.id ? { ...result, content: live.content } : result
      updateProjectTurn(project.id, completedTurn)
      if (activeProject.value?.id === project.id) {
        if (completedTurn.status === 'error') error.value = '本机 Agent 任务失败。请检查 CLI 登录状态和项目权限后重试。'
        if (completedTurn.checks) checkResults.value = completedTurn.checks as CheckSummary[]
        if (completedTurn.importedScriptId) importResult.value = { ok: true, scriptId: completedTurn.importedScriptId, message: '脚本已导入 Autoforge' }
      }
    } catch (cause) {
      flushStream()
      const saved = await api.listProjectTurns(project.id).catch(() => [])
      restoreHistory(project.id, saved)
      const list = projectTurns(project.id)
      const partial = list.at(-1)
      if (partial?.id === activeTurnId.value && partial?.status === 'running') partial.status = 'error'
      const accepted = saved.some(turn => turn.id === userId) || !!activeTurnId.value
      if (!retryUser && !accepted) turnsByProject[project.id] = list.filter(turn => turn.id !== userId)
      if (activeProject.value?.id === project.id && !disposed) {
        error.value = cause instanceof Error ? cause.message : 'Agent 任务失败'
        if (!retryUser && !accepted && !prompt.value) prompt.value = message
      }
    } finally {
      flushStream()
      runningProjectId.value = null
      busy.value = false
      activeTurnId.value = null
    }
  }

  async function retryMessage(): Promise<void> {
    if (!canRetry.value) return
    const user = [...turns.value].reverse().find(turn => turn.role === 'user')
    if (user) await sendMessage(user.content, user)
  }

  async function cancelTurn(): Promise<void> {
    if (!runningProjectId.value || !busy.value) return
    try {
      await api.cancelTurn(runningProjectId.value)
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : '无法取消 Agent 任务'
    }
  }

  async function importProject(): Promise<void> {
    const projectId = activeProject.value?.id
    if (!projectId || busy.value) return
    busy.value = true
    runningProjectId.value = projectId
    error.value = ''
    activeTurnId.value = null
    fileChanges.value = []
    checkResults.value = []
    importResult.value = null
    try {
      const result = await api.importProject(projectId)
      updateProjectTurn(projectId, result)
      if (activeProject.value?.id === projectId) {
        if (result.checks?.length) checkResults.value = result.checks as CheckSummary[]
        if (result.importedScriptId) importResult.value = { ok: true, scriptId: result.importedScriptId, message: '脚本已导入 Autoforge' }
      }
    } catch (cause) {
      if (activeProject.value?.id === projectId) error.value = cause instanceof Error ? cause.message : '项目构建与导入失败'
    } finally {
      runningProjectId.value = null
      busy.value = false
      activeTurnId.value = null
    }
  }

  return {
    projects, activeProject, turns, localAgentClis, loading, busy, activeProjectBusy, error,
    prompt, streamingText, activeTurnId, fileChanges, checkResults, importResult, creating, projectDraft, pendingFolder,
    load, openProject, chooseProjectFolder, createProject, renameProject, setProjectPinned, setProjectAgent, exportProjectTurns,
    pendingAttachments, attachmentPreviews, attaching, addAttachments, removeAttachment, previewAttachment, canRetry, retryMessage,
    removeProject, sendMessage, cancelTurn, importProject
  }
}
