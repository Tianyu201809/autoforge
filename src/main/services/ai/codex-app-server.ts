import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { extname } from 'node:path'
import type { LocalAgentCli } from '../../../shared/local-agent-cli-types'
import { createClaudeCliAgent } from './claude-cli-agent'
import { createGeminiAcpAgent } from './gemini-acp-agent'

const MAX_PROTOCOL_LINE_BYTES = 1024 * 1024
const REQUEST_TIMEOUT_MS = 20_000

interface JsonRpcMessage {
  id?: string | number
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: { code?: number; message?: string }
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface PendingTurn {
  notify: (event: CodexAppServerNotification) => void
  reject: (error: Error) => void
}

export interface CodexAppServerNotification {
  method: string
  params: Record<string, unknown>
}

export interface CodexAppServerSessionOptions {
  executablePath: string
  cwd: string
  version: string
  spawnProcess?: typeof spawn
  onNotification?: (notification: CodexAppServerNotification) => void
}

function commandFor(path: string): { executable: string; args: string[] } {
  if (extname(path).toLowerCase() === '.ps1') {
    return {
      executable: 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', path, 'app-server', '--stdio']
    }
  }
  if (extname(path).toLowerCase() === '.exe' || !extname(path)) {
    return { executable: path, args: ['app-server', '--stdio'] }
  }
  throw new Error('当前 Agent CLI 启动器不支持本机 JSON-RPC 会话')
}

export function createCodexAppServerSession(options: CodexAppServerSessionOptions) {
  const command = commandFor(options.executablePath)
  const spawnProcess = options.spawnProcess ?? spawn
  const child = spawnProcess(command.executable, command.args, {
    cwd: options.cwd,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  }) as ChildProcessWithoutNullStreams
  let nextRequestId = 1
  let lineBuffer = ''
  let closedError: Error | null = null
  const pendingRequests = new Map<number, PendingRequest>()
  const notificationListeners = new Set<(notification: CodexAppServerNotification) => void>()
  const completedTurns = new Map<string, PendingTurn>()
  let processExited = false
  let closePromise: Promise<void> | null = null
  let resolveProcessExit: (() => void) | undefined
  const processExit = new Promise<void>((resolveExit) => { resolveProcessExit = resolveExit })

  function rejectPending(error: Error): void {
    closedError = error
    for (const request of pendingRequests.values()) {
      clearTimeout(request.timer)
      request.reject(error)
    }
    pendingRequests.clear()
    for (const turn of completedTurns.values()) turn.reject(error)
    completedTurns.clear()
  }

  function notifyListeners(message: JsonRpcMessage): void {
    if (!message.method) return
    const notification = { method: message.method, params: message.params ?? {} }
    try { options.onNotification?.(notification) } catch { /* listeners do not own the CLI process */ }
    for (const listener of notificationListeners) {
      try { listener(notification) } catch { /* listeners do not own the CLI process */ }
    }
    const threadId = notification.params.threadId
    if (typeof threadId === 'string') completedTurns.get(threadId)?.notify(notification)
  }

  function receiveMessage(message: JsonRpcMessage): void {
    if (typeof message.id === 'number' && pendingRequests.has(message.id)) {
      const pending = pendingRequests.get(message.id)!
      pendingRequests.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error) pending.reject(new Error(message.error.message || 'Codex App Server 请求失败'))
      else pending.resolve(message.result)
      return
    }
    notifyListeners(message)
  }

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    lineBuffer += chunk
    if (Buffer.byteLength(lineBuffer) > MAX_PROTOCOL_LINE_BYTES && !lineBuffer.includes('\n')) {
      rejectPending(new Error('Codex App Server 输出超过协议限制'))
      child.kill()
      return
    }
    const lines = lineBuffer.split(/\r?\n/)
    lineBuffer = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      if (Buffer.byteLength(line) > MAX_PROTOCOL_LINE_BYTES) {
        rejectPending(new Error('Codex App Server 消息超过协议限制'))
        child.kill()
        return
      }
      try {
        receiveMessage(JSON.parse(line) as JsonRpcMessage)
      } catch {
        rejectPending(new Error('Codex App Server 返回了无效 JSON-RPC 消息'))
        child.kill()
        return
      }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', () => undefined)
  child.once('error', (error) => rejectPending(new Error(`无法启动 Codex App Server：${error.message}`)))
  child.once('close', (code) => {
    processExited = true
    rejectPending(new Error(`Codex App Server 已退出（${code ?? '无退出码'}）`))
    resolveProcessExit?.()
  })

  function send(message: Record<string, unknown>): void {
    if (closedError) throw closedError
    child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  function request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    if (closedError) return Promise.reject(closedError)
    const id = nextRequestId++
    return new Promise<T>((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        pendingRequests.delete(id)
        rejectRequest(new Error(`Codex App Server 请求超时：${method}`))
      }, REQUEST_TIMEOUT_MS)
      pendingRequests.set(id, {
        resolve: (value) => resolveRequest(value as T),
        reject: rejectRequest,
        timer
      })
      try { send({ id, method, params }) }
      catch (error) {
        pendingRequests.delete(id)
        clearTimeout(timer)
        rejectRequest(error instanceof Error ? error : new Error('Codex App Server 写入失败'))
      }
    })
  }

  async function initialize(): Promise<void> {
    await request('initialize', {
      clientInfo: { name: 'Autoforge', version: options.version },
      capabilities: { experimentalApi: true }
    })
    send({ method: 'initialized', params: {} })
  }

  async function startOrResumeThread(threadId: string | undefined, developerInstructions: string): Promise<string> {
    const result = threadId
      ? await request<{ thread?: { id?: string } }>('thread/resume', {
          threadId,
          cwd: options.cwd,
          sandbox: 'workspace-write',
          approvalPolicy: 'never',
          developerInstructions
        })
      : await request<{ thread?: { id?: string } }>('thread/start', {
          cwd: options.cwd,
          sandbox: 'workspace-write',
          approvalPolicy: 'never',
          developerInstructions
        })
    const resolvedThreadId = result.thread?.id
    if (typeof resolvedThreadId !== 'string' || !resolvedThreadId) throw new Error('Codex App Server 未返回有效线程 ID')
    return resolvedThreadId
  }

  async function runTurn(threadId: string, message: string, signal: AbortSignal, onEvent?: (event: CodexAppServerNotification) => void): Promise<void> {
    let activeTurnId: string | undefined
    const earlyEvents: CodexAppServerNotification[] = []
    const completed = new Promise<CodexAppServerNotification>((resolve, reject) => {
      completedTurns.set(threadId, { reject, notify(event) {
        if (!activeTurnId) {
          earlyEvents.push(event)
          return
        }
        const id = event.params.turnId ?? (event.params.turn as { id?: string } | undefined)?.id
        if (id !== activeTurnId) return
        onEvent?.(event)
        if (event.method === 'turn/completed') resolve(event)
      } })
    })
    // The process can exit while turn/start is still pending.
    void completed.catch(() => undefined)
    let abortRequest: Promise<void> | undefined
    let resolveAborted: (() => void) | undefined
    const aborted = new Promise<void>((resolveAbortedTurn) => { resolveAborted = resolveAbortedTurn })
    const abort = () => {
      if (!activeTurnId) return
      abortRequest = request('turn/interrupt', { threadId, turnId: activeTurnId })
        .then(() => resolveAborted?.())
        .catch(() => resolveAborted?.())
    }
    signal.addEventListener('abort', abort, { once: true })
    try {
      if (signal.aborted) throw new Error('任务已取消')
      const started = await request<{ turn?: { id?: string } }>('turn/start', {
        threadId,
        input: [{ type: 'text', text: message }]
      })
      activeTurnId = started.turn?.id
      if (!activeTurnId) throw new Error('Codex App Server 未返回有效轮次 ID')
      for (const event of earlyEvents) completedTurns.get(threadId)?.notify(event)
      earlyEvents.length = 0
      if (signal.aborted) abort()
      const result = await Promise.race([
        completed,
        aborted.then(() => { throw new Error('任务已取消') })
      ])
      await abortRequest
      const turn = result.params?.turn as { status?: string; error?: { message?: string } } | undefined
      if (turn?.status === 'failed') throw new Error(turn.error?.message || 'Codex Agent 执行失败')
      if (turn?.status === 'interrupted' || signal.aborted) throw new Error('任务已取消')
    } finally {
      signal.removeEventListener('abort', abort)
      completedTurns.delete(threadId)
    }
  }

  function onNotification(listener: (notification: CodexAppServerNotification) => void): () => void {
    notificationListeners.add(listener)
    return () => notificationListeners.delete(listener)
  }

  function close(): Promise<void> {
    if (closePromise) return closePromise
    closePromise = (async () => {
      if (!processExited && process.platform === 'win32' && child.pid) {
        await killWindowsProcessTree(child.pid)
      }
      if (!child.killed && !processExited) child.kill()
      rejectPending(new Error('Codex App Server 已关闭'))
      await Promise.race([processExit, wait(3000)])
    })()
    return closePromise
  }

  return { initialize, startOrResumeThread, runTurn, onNotification, close }
}

function wait(durationMs: number): Promise<void> {
  return new Promise((resolveWait) => setTimeout(resolveWait, durationMs))
}

function killWindowsProcessTree(processId: number): Promise<void> {
  return new Promise((resolveKill) => {
    try {
      const killer = spawn('taskkill.exe', ['/pid', String(processId), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore'
      })
      const timer = setTimeout(() => {
        killer.kill()
        resolveKill()
      }, 3000)
      const finish = () => {
        clearTimeout(timer)
        resolveKill()
      }
      killer.once('error', finish)
      killer.once('close', finish)
    } catch {
      resolveKill()
    }
  })
}

export interface LocalAgentTurnInput {
  projectId: string
  agentCliId: 'codex' | 'claude' | 'gemini'
  rootPath: string
  threadId?: string
  message: string
  signal: AbortSignal
  developerInstructions: string
  onThreadId: (id: string) => void
  onDelta: (text: string) => void
  onActivity: (name: string) => void
  onFileChanges: (paths: string[]) => void
  readTextFile?: (path: string) => string
  writeTextFile?: (path: string, content: string) => Promise<void>
}

export interface CodexAppServerFactoryOptions {
  executablePath: string
  appVersion: string
  createSession?: typeof createCodexAppServerSession
}

export function createCodexAppServerFactory(options: CodexAppServerFactoryOptions) {
  const createSession = options.createSession ?? createCodexAppServerSession
  const sessions = new Map<string, { session: ReturnType<typeof createCodexAppServerSession>; threadId: string }>()

  async function runTurn(input: LocalAgentTurnInput): Promise<string> {
    let active = sessions.get(input.projectId)
    if (!active) {
      const session = createSession({ executablePath: options.executablePath, cwd: input.rootPath, version: options.appVersion })
      try {
        await session.initialize()
        const threadId = await session.startOrResumeThread(input.threadId, input.developerInstructions)
        input.onThreadId(threadId)
        active = { session, threadId }
        sessions.set(input.projectId, active)
      } catch (error) {
        await session.close()
        throw error
      }
    }
    if (input.threadId && active.threadId !== input.threadId) {
      await active.session.close()
      sessions.delete(input.projectId)
      throw new Error('Codex 项目线程与当前会话不一致，请重试消息')
    }
    try {
      const messages = new Map<string, string>()
      type Item = { id: string; type: string; text?: string }
      function recordText(id: string, text: string): void {
        const previous = messages.get(id) ?? ''
        if (previous === text) return
        const separator = !messages.has(id) && messages.size ? '\n\n' : ''
        messages.set(id, text)
        if (text.startsWith(previous)) input.onDelta(separator + text.slice(previous.length))
      }
      function recordCompletedItem(item?: Item): void {
        if (item?.type === 'agentMessage' && typeof item.text === 'string' && item.text) recordText(item.id, item.text)
      }
      await active.session.runTurn(active.threadId, input.message, input.signal, ({ method, params }) => {
        const item = params.item as Item | undefined
        if (method === 'item/agentMessage/delta' && typeof params.delta === 'string' && typeof params.itemId === 'string') {
          recordText(params.itemId, (messages.get(params.itemId) ?? '') + params.delta)
        } else if (method === 'item/completed') {
          recordCompletedItem(item)
        } else if (method === 'turn/completed') {
          const turn = params.turn as { items?: Item[] }
          turn.items?.forEach(recordCompletedItem)
        } else if (method === 'item/started' && item?.type) {
          input.onActivity(item.type)
        } else if (method === 'turn/diff/updated' && typeof params.diff === 'string') {
          const paths = Array.from(params.diff.matchAll(/^(?:\+\+\+ b\/|--- a\/)(.+)$/gm), (match) => match[1])
          if (paths.length) input.onFileChanges(paths)
        }
      })
      return Array.from(messages.values()).join('\n\n')
    } catch (error) {
      await active.session.close()
      sessions.delete(input.projectId)
      throw error
    }
  }

  async function closeProject(projectId: string): Promise<void> {
    await sessions.get(projectId)?.session.close()
    sessions.delete(projectId)
  }

  async function closeAll(): Promise<void> {
    await Promise.all([...sessions.values()].map(({ session }) => session.close()))
    sessions.clear()
  }

  return { runTurn, closeProject, closeAll }
}

export interface LocalAgentRuntime {
  runTurn(input: LocalAgentTurnInput): Promise<void | string>
  closeProject(projectId: string): Promise<void>
  closeAll(): Promise<void>
}

export function createLocalAgentRuntime(options: {
  discover: () => Promise<LocalAgentCli[]>
  appVersion: string
  createFactory?: typeof createCodexAppServerFactory
  createClaudeAgent?: typeof createClaudeCliAgent
  createGeminiAgent?: typeof createGeminiAcpAgent
}): LocalAgentRuntime {
  const createFactory = options.createFactory ?? createCodexAppServerFactory
  const createClaudeAgent = options.createClaudeAgent ?? createClaudeCliAgent
  const createGeminiAgent = options.createGeminiAgent ?? createGeminiAcpAgent
  let codexRuntime: ReturnType<typeof createCodexAppServerFactory> | null = null
  const claudeAgents = new Map<string, ReturnType<typeof createClaudeCliAgent>>()
  const geminiAgents = new Map<string, ReturnType<typeof createGeminiAcpAgent>>()

  async function getCodexRuntime(): Promise<ReturnType<typeof createCodexAppServerFactory>> {
    if (codexRuntime) return codexRuntime
    const codex = (await options.discover()).find((agent) => agent.id === 'codex')
    if (!codex) throw new Error('没有发现 Codex CLI，请安装后重新扫描')
    codexRuntime = createFactory({ executablePath: codex.executablePath, appVersion: options.appVersion })
    return codexRuntime
  }

  async function runTurn(input: LocalAgentTurnInput): Promise<void | string> {
    if (input.agentCliId === 'codex') {
      return (await getCodexRuntime()).runTurn(input)
    }
    if (input.agentCliId === 'claude') {
      let agent = claudeAgents.get(input.projectId)
      if (!agent) {
        const cli = (await options.discover()).find((candidate) => candidate.id === 'claude' && candidate.integration === 'claude-stream-json')
        if (!cli) throw new Error('没有发现可用的 Claude Code CLI，请安装后重新扫描')
        agent = createClaudeAgent({ executablePath: cli.executablePath, appVersion: options.appVersion })
        claudeAgents.set(input.projectId, agent)
      }
      await agent.runTurn(input)
      return
    }
    if (input.agentCliId === 'gemini') {
      let agent = geminiAgents.get(input.projectId)
      if (!agent) {
        const cli = (await options.discover()).find((candidate) => candidate.id === 'gemini' && candidate.integration === 'gemini-acp')
        if (!cli) throw new Error('没有发现支持 ACP 的 Gemini CLI，请安装后重新扫描')
        agent = createGeminiAgent({ executablePath: cli.executablePath, appVersion: options.appVersion })
        geminiAgents.set(input.projectId, agent)
      }
      await agent.runTurn(input)
      return
    }
    throw new Error('当前工作区还没有接入所选 Agent CLI')
  }

  async function closeProject(projectId: string): Promise<void> {
    const claudeAgent = claudeAgents.get(projectId)
    claudeAgents.delete(projectId)
    const geminiAgent = geminiAgents.get(projectId)
    geminiAgents.delete(projectId)
    await Promise.all([
      claudeAgent?.closeProject(projectId),
      geminiAgent?.closeProject(projectId),
      codexRuntime?.closeProject(projectId)
    ])
  }
  async function closeAll(): Promise<void> {
    await Promise.all([
      codexRuntime?.closeAll(),
      ...[...claudeAgents].map(([projectId, agent]) => agent.closeProject(projectId)),
      ...[...geminiAgents].map(([projectId, agent]) => agent.closeProject(projectId))
    ])
    codexRuntime = null
    claudeAgents.clear()
    geminiAgents.clear()
  }

  return { runTurn, closeProject, closeAll }
}
