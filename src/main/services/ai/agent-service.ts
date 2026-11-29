import { ATTACHMENT_LIMITS, type createProjectAttachmentStore } from './project-attachment-store'
import { randomUUID } from 'node:crypto'
import { isAbsolute, relative, resolve } from 'node:path'
import type {
  AiAgentEvent,
  AiProjectAttachment,
  AiTurnOptions,
  AiProject,
  AiProjectCreateInput,
  AiProjectSummary,
  AiProjectTurn
} from '../../../shared/ai-workspace-types'
import type { ScriptManifest } from '../../../shared/script-contract'
import type { AiWorkspaceRepository } from '../../db/repositories/ai-workspace-repository'
import type { ProjectCheckResult } from './project-checks'
import { validateProjectRoot, createProjectWorkspace } from './project-workspace'
import { createProjectChecks } from './project-checks'
import { createProjectBuilder } from './project-builder'
import { makeAutoforgeDevelopmentPrompt } from './autoforge-development-prompt'
import type { LocalAgentRuntime } from './codex-app-server'

const MAX_USER_MESSAGE_CHARS = 16_000
const MAX_ASSISTANT_TEXT_CHARS = 64_000

type AgentRepository = Pick<
  AiWorkspaceRepository,
  'listProjects' | 'listProjectSummaries' | 'getProject' | 'createProject' | 'updateProject' |
  'removeProject' | 'listTurns' | 'appendTurn' | 'updateTurn'
>

interface ProjectRegistry {
  importFromPath(sourcePath: string): { id: string; name: string }
  updateFromProject(scriptId: string, sourceDir: string): { id: string; name: string }
  getById(id: string): { id: string } | undefined
}

export interface AgentServiceOptions {
  buildProject?: ReturnType<typeof createProjectBuilder>
  attachments?: ReturnType<typeof createProjectAttachmentStore>
  repository: AgentRepository
  workspace: ReturnType<typeof createProjectWorkspace>
  checks: ReturnType<typeof createProjectChecks>
  registry: ProjectRegistry
  localAgents?: LocalAgentRuntime
  idFactory?: () => string
  now?: () => string
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === 'AbortError')
}

function safeEmit(callback: ((event: AiAgentEvent) => void) | undefined, event: AiAgentEvent): void {
  try {
    callback?.(event)
  } catch {
    // Renderer event listeners cannot interrupt an Agent turn.
  }
}

function parseManifest(content: string): ScriptManifest {
  const value: unknown = JSON.parse(content)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('脚本清单内容无效')
  return value as ScriptManifest
}

function requireProjectRelativePath(rootPath: string, path: string): string {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Agent 文件路径必须是项目内绝对路径')
  const relativePath = relative(resolve(rootPath), resolve(path))
  if (!relativePath || relativePath === '.' || relativePath === '..' || relativePath.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(relativePath)) {
    throw new Error('Agent 文件路径超出项目目录')
  }
  return relativePath.replace(/\\/g, '/')
}

export function createAgentService(options: AgentServiceOptions) {
  const buildProject = options.buildProject ?? createProjectBuilder()
  const idFactory = options.idFactory ?? randomUUID
  const now = options.now ?? (() => new Date().toISOString())
  const activeTurns = new Map<string, { controller: AbortController; turnId: string }>()

  function setStatus(projectId: string, status: AiProject['status']): AiProject {
    const updated = options.repository.updateProject(projectId, { status })
    if (!updated) throw new Error('AI 项目不存在')
    return updated
  }

  function emitCheck(
    callback: ((event: AiAgentEvent) => void) | undefined,
    projectId: string,
    turnId: string,
    check: ProjectCheckResult
  ): void {
    safeEmit(callback, { type: 'check_result', projectId, turnId, check })
  }

  async function runChecks(
    project: AiProject,
    turnId: string,
    callback?: (event: AiAgentEvent) => void,
    signal?: AbortSignal
  ): Promise<ProjectCheckResult[]> {
    if (signal?.aborted) throw new Error('turn cancelled')
    const buildCheck = await buildProject(project.rootPath, signal)
    emitCheck(callback, project.id, turnId, buildCheck)
    if (signal?.aborted) throw new Error('turn cancelled')
    if (buildCheck.status !== 'passed') return [buildCheck]
    const packageCheck = await options.checks.checkScriptPackage(project.rootPath)
    emitCheck(callback, project.id, turnId, packageCheck)
    if (signal?.aborted) throw new Error('turn cancelled')
    if (packageCheck.status !== 'passed') return [buildCheck, packageCheck]
    const manifestFile = options.workspace.readProjectFile(project.id, 'autoforge.json')
    const manifest = parseManifest(manifestFile.content)
    const syntaxCheck = await options.checks.checkScriptSyntax(project.rootPath, manifest)
    emitCheck(callback, project.id, turnId, syntaxCheck)
    if (signal?.aborted) throw new Error('turn cancelled')
    return [buildCheck, packageCheck, syntaxCheck]
  }

  async function registerProjectScript(projectId: string, turnId: string, callback?: (event: AiAgentEvent) => void): Promise<{ id: string; name: string }> {
    const project = options.repository.getProject(projectId)
    if (!project) throw new Error('AI 项目不存在')
    setStatus(projectId, 'importing')
    try {
      const linkedScript = project.importedScriptId ? options.registry.getById(project.importedScriptId) : undefined
      const script = linkedScript
        ? options.registry.updateFromProject(linkedScript.id, project.rootPath)
        : options.registry.importFromPath(project.rootPath)
      options.repository.updateProject(projectId, { importedScriptId: script.id, status: 'ready' })
      safeEmit(callback, {
        type: 'import_result', projectId, turnId, ok: true, scriptId: script.id, message: '脚本已导入 Autoforge'
      })
      return script
    } catch (error) {
      const detail = error instanceof Error && error.message.trim() ? error.message.slice(0, 1000) : '导入脚本失败'
      options.repository.updateProject(projectId, { status: 'error' })
      safeEmit(callback, { type: 'import_result', projectId, turnId, ok: false, message: detail })
      throw new Error(detail, { cause: error })
    }
  }

  async function recoverInterruptedTurns(): Promise<void> {
    for (const project of options.repository.listProjects()) {
      let interrupted = false
      for (const turn of options.repository.listTurns(project.id)) {
        if (turn.status !== 'running') continue
        interrupted = true
        options.repository.updateTurn(project.id, turn.id, {
          status: 'error',
          content: `${turn.content}${turn.content ? '\n' : ''}应用关闭期间任务中断`
        })
      }
      if (interrupted) options.repository.updateProject(project.id, { status: 'interrupted' })
    }
  }

  void recoverInterruptedTurns()
  for (const project of options.repository.listProjects()) {
    options.attachments?.prune(project.id, new Set(options.repository.listTurns(project.id).flatMap(turn => turn.attachments?.map(a => a.id) ?? [])))
  }

  function requireProject(projectId: string): void {
    if (!options.repository.getProject(projectId)) throw new Error('AI 项目不存在')
    if (!options.attachments) throw new Error('附件存储未初始化')
  }
  function stageAttachments(projectId: string, paths: string[]): AiProjectAttachment[] {
    requireProject(projectId)
    return options.attachments!.stage(projectId, paths)
  }
  function previewAttachment(projectId: string, attachmentId: string) {
    requireProject(projectId)
    return options.attachments!.preview(projectId, attachmentId)
  }
  function removeAttachment(projectId: string, attachmentId: string): boolean {
    requireProject(projectId)
    if (options.repository.listTurns(projectId).some(turn => turn.attachments?.some(a => a.id === attachmentId))) throw new Error('已发送附件不能移除')
    options.attachments!.remove(projectId, attachmentId)
    return true
  }
  async function createProject(input: Omit<AiProjectCreateInput, 'id'>): Promise<AiProject> {
    if (!input.name?.trim()) throw new Error('项目名称不能为空')
    if (input.language !== 'javascript' && input.language !== 'python') throw new Error('项目语言无效')
    if (!['codex', 'claude', 'gemini'].includes(input.agentCliId)) throw new Error('所选本机 Agent CLI 尚未接入')
    if (!options.localAgents) throw new Error('本机 Agent CLI 运行时未初始化')
    const root = validateProjectRoot(input.rootPath)
    return options.repository.createProject({
      ...input,
      name: input.name.trim(),
      rootPath: root.canonicalPath,
      id: idFactory()
    })
  }

  function listProjects(): AiProjectSummary[] {
    return options.repository.listProjectSummaries()
  }

  function getProject(id: string): AiProject | null {
    return options.repository.getProject(id)
  }

  function listTurns(projectId: string): AiProjectTurn[] {
    return options.repository.listTurns(projectId)
  }

  function renameProject(id: string, name: string): AiProject | null {
    const normalizedName = name.trim()
    if (!normalizedName || normalizedName.length > 100) throw new Error('项目名称必须为 1 到 100 个字符')
    return options.repository.updateProject(id, { name: normalizedName })
  }

  function setProjectPinned(id: string, pinned: boolean): AiProject | null {
    return options.repository.updateProject(id, { pinned })
  }

  function setProjectAgent(id: string, agentCliId: AiProjectCreateInput['agentCliId']): AiProject | null {
    if (!['codex', 'claude', 'gemini'].includes(agentCliId)) throw new Error('所选本机 Agent CLI 尚未接入')
    if (activeTurns.has(id)) throw new Error('项目任务进行中，暂时不能切换 Agent')
    void options.localAgents?.closeProject(id)
    return options.repository.updateProject(id, { agentCliId, agentThreadId: null })
  }

  function removeProject(id: string): boolean {
    if (activeTurns.has(id)) return false
    if (!options.repository.getProject(id)) return false
    void options.localAgents?.closeProject(id)
    options.attachments?.removeProject(id)
    return options.repository.removeProject(id)
  }

  async function runTurn(
    projectId: string,
    message: string,
    onEvent?: (event: AiAgentEvent) => void,
    turnOptions: AiTurnOptions = {}
  ): Promise<AiProjectTurn> {
    if (activeTurns.has(projectId)) throw new Error('项目已有正在运行的任务')
    if (typeof message !== 'string' || message.length > MAX_USER_MESSAGE_CHARS) {
      throw new Error('用户消息无效或超过长度限制')
    }
    const project = options.repository.getProject(projectId)
    if (!project) throw new Error('AI 项目不存在')
    if (!project.agentCliId) throw new Error('请为此旧项目选择本机 Agent CLI 后继续')
    let retry: AiProjectTurn | undefined
    if (turnOptions.retryUserTurnId) {
      const history = options.repository.listTurns(projectId)
      const index = history.findIndex(turn => turn.id === turnOptions.retryUserTurnId && turn.role === 'user')
      retry = history[index]
      if (!retry || history.slice(index + 1).some(turn => turn.role === 'user') || !['error', 'cancelled'].includes(history.at(-1)?.status ?? '')) throw new Error('只能重试最近失败的消息')
      message = retry.content
    }
    const ids = retry?.attachments?.map(a => a.id) ?? turnOptions.attachmentIds ?? []
    if (!Array.isArray(ids) || ids.length > ATTACHMENT_LIMITS.count || new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string')) throw new Error('附件数量无效')
    if (!message.trim() && !ids.length) throw new Error('用户消息不能为空')
    const attachments = ids.map(id => {
      if (!options.attachments) throw new Error('附件存储未初始化')
      return options.attachments.read(projectId, id).metadata
    })
    if (attachments.reduce((sum, a) => sum + a.size, 0) > ATTACHMENT_LIMITS.totalBytes) throw new Error('附件总大小超过 20 MB')
    if (attachments.length) throw new Error('本机 Agent CLI 暂不支持素材附件')
    if (!retry) options.repository.appendTurn(projectId, {
      id: turnOptions.userTurnId ?? idFactory(), role: 'user', content: message, attachments: attachments.length ? attachments : undefined, status: 'complete', createdAt: now()
    })
    const assistantTurn = options.repository.appendTurn(projectId, {
      id: idFactory(), role: 'assistant', content: '', status: 'running', createdAt: now()
    })
    const controller = new AbortController()
    activeTurns.set(projectId, { controller, turnId: assistantTurn.id })
    let accumulatedText = ''
    const allChecks: ProjectCheckResult[] = []

    const finishTurn = (status: AiProjectTurn['status']): AiProjectTurn => {
      const finished = options.repository.updateTurn(projectId, assistantTurn.id, {
        content: accumulatedText,
        status,
        checks: allChecks,
        importedScriptId: options.repository.getProject(projectId)?.importedScriptId
      })
      const result = finished ?? { ...assistantTurn, content: accumulatedText, status, checks: allChecks }
      safeEmit(onEvent, { type: 'turn_finished', projectId, turnId: assistantTurn.id, status, turn: result })
      return result
    }

    try {
      setStatus(projectId, 'generating')
      if (!options.localAgents) throw new Error('本机 Agent CLI 运行时未初始化')
        const localChangedPaths = new Set<string>()
        const emitLocalFileChanges = (paths: string[]) => {
          for (const path of paths) localChangedPaths.add(path)
          const changedPaths = [...localChangedPaths]
          options.repository.updateTurn(projectId, assistantTurn.id, { changes: changedPaths })
          safeEmit(onEvent, {
            type: 'file_changes', projectId, turnId: assistantTurn.id,
            changes: { applied: changedPaths, conflicts: [], rollbackFailed: [] }
          })
        }
      const finalText = await options.localAgents.runTurn({
          projectId,
          agentCliId: project.agentCliId,
          rootPath: project.rootPath,
          threadId: project.agentThreadId,
          message,
          signal: controller.signal,
          developerInstructions: [
            'Create and maintain Autoforge scripts in the selected project directory.',
            'Keep changes within the selected project.',
            'Do not run generated scripts and do not import them into Autoforge. The user triggers validation and import separately.',
            makeAutoforgeDevelopmentPrompt(project.language)
          ].join('\n'),
          onThreadId: (agentThreadId) => { options.repository.updateProject(projectId, { agentThreadId }) },
          onDelta: (text) => {
            if (accumulatedText.length + text.length > MAX_ASSISTANT_TEXT_CHARS) {
              controller.abort()
              return
            }
            accumulatedText += text
            safeEmit(onEvent, { type: 'assistant_delta', projectId, turnId: assistantTurn.id, text })
          },
          onActivity: (toolName) => safeEmit(onEvent, { type: 'tool_started', projectId, turnId: assistantTurn.id, toolName }),
          onFileChanges: emitLocalFileChanges,
          ...(project.agentCliId === 'gemini' ? {
            readTextFile: (path: string) => options.workspace.readProjectFile(projectId, requireProjectRelativePath(project.rootPath, path)).content,
            writeTextFile: async (path: string, content: string) => {
              const relativePath = requireProjectRelativePath(project.rootPath, path)
              const files = await options.workspace.listProjectFiles(projectId)
              const existingFile = files.find((file) => file.path === relativePath)
              const changes = await options.workspace.applyProjectChanges(
                projectId,
                [{ path: relativePath, content }],
                { [relativePath]: existingFile?.sha256 ?? null }
              )
              if (changes.conflicts.length || changes.rollbackFailed.length || !changes.applied.includes(relativePath)) {
                throw new Error(`写入项目文件失败：${relativePath}`)
              }
              emitLocalFileChanges(changes.applied)
            }
          } : {})
      })
      if (typeof finalText === 'string' && finalText) accumulatedText = finalText.slice(0, MAX_ASSISTANT_TEXT_CHARS)
      setStatus(projectId, 'ready')
      return finishTurn('complete')
    } catch (error) {
      if (isAbort(error, controller.signal)) {
        const status = options.repository.getProject(projectId)?.status
        if (status === 'generating') {
          options.repository.updateProject(projectId, { status: 'ready' })
        } else if (status && status !== 'ready' && status !== 'error' && status !== 'blocked') {
          options.repository.updateProject(projectId, { status: 'interrupted' })
        }
        return finishTurn('cancelled')
      }
      const status = options.repository.getProject(projectId)?.status
      if (status && status !== 'error' && status !== 'blocked') options.repository.updateProject(projectId, { status: 'error' })
      accumulatedText += `${accumulatedText ? '\n' : ''}任务失败: ${error instanceof Error ? error.message : '未知错误'}`
      return finishTurn('error')
    } finally {
      activeTurns.delete(projectId)
    }
  }

  function startTurn(projectId: string, message: string, onEvent?: (event: AiAgentEvent) => void, turnOptions?: AiTurnOptions): Promise<AiProjectTurn> {
    return runTurn(projectId, message, onEvent, turnOptions)
  }

  async function importProject(projectId: string, onEvent?: (event: AiAgentEvent) => void): Promise<AiProjectTurn> {
    if (activeTurns.has(projectId)) throw new Error('项目已有正在运行的任务')
    const project = options.repository.getProject(projectId)
    if (!project) throw new Error('AI 项目不存在')
    const controller = new AbortController()
    const turn = options.repository.appendTurn(projectId, {
      id: idFactory(), role: 'assistant', content: '', status: 'running', createdAt: now(), checks: []
    })
    activeTurns.set(projectId, { controller, turnId: turn.id })
    let checks: ProjectCheckResult[] = []
    let status: AiProjectTurn['status'] = 'complete'
    let content: string
    let importedScriptId: string | undefined
    try {
      setStatus(projectId, 'checking')
      checks = await runChecks(project, turn.id, onEvent, controller.signal)
      if (controller.signal.aborted) throw new Error('import cancelled')
      if (checks.some(check => check.status !== 'passed')) {
        setStatus(projectId, 'blocked')
        status = 'error'
        content = '构建或检查未通过，请处理诊断后重新导入。'
      } else {
        const script = await registerProjectScript(projectId, turn.id, onEvent)
        importedScriptId = script.id
        content = '脚本已导入 Autoforge。'
      }
    } catch (error) {
      status = controller.signal.aborted ? 'cancelled' : 'error'
      setStatus(projectId, controller.signal.aborted ? 'interrupted' : 'error')
      content = controller.signal.aborted ? '导入已取消。' : `导入失败：${error instanceof Error ? error.message : '未知错误'}`
      checks.push({ status: 'blocked', code: controller.signal.aborted ? 'import_cancelled' : 'import_failed', message: content, diagnostics: [] })
    } finally {
      activeTurns.delete(projectId)
    }
    const patch = { status, content, checks, importedScriptId }
    const result = options.repository.updateTurn(projectId, turn.id, patch) ?? { ...turn, ...patch }
    safeEmit(onEvent, { type: 'turn_finished', projectId, turnId: turn.id, status, turn: result })
    return result
  }

  function cancelTurn(projectId: string): boolean {
    const active = activeTurns.get(projectId)
    if (!active) return false
    active.controller.abort()
    return true
  }

  return {
    createProject, listProjects, getProject, listTurns, renameProject, setProjectPinned, setProjectAgent,
    stageAttachments, previewAttachment, removeAttachment,
    removeProject, startTurn, importProject, cancelTurn
  }
}
