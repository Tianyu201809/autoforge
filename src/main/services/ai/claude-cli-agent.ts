import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { extname, isAbsolute, relative, resolve } from 'node:path'
import type { LocalAgentTurnInput } from './codex-app-server'

const MAX_PROTOCOL_LINE_BYTES = 1024 * 1024
const MAX_STDERR_BYTES = 16 * 1024

interface ClaudeMessage {
  type?: string
  subtype?: string
  session_id?: string
  result?: string
  is_error?: boolean
  errors?: string[]
  message?: { content?: unknown }
}

export interface ClaudeCliSessionOptions {
  executablePath: string
  appVersion: string
  cwd: string
  threadId?: string
  developerInstructions: string
  spawnProcess?: typeof spawn
  platform?: NodeJS.Platform
  terminateProcessTree?: (processId: number) => Promise<void>
  onDelta?: (text: string) => void
  onActivity?: (name: string) => void
  onFileChanges?: (paths: string[]) => void
  onSessionId?: (id: string) => void
}

function executableArguments(executablePath: string, appVersion: string, threadId: string | undefined, developerInstructions: string): { executable: string; args: string[] } {
  const extension = extname(executablePath).toLowerCase()
  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--permission-mode', 'acceptEdits',
    '--tools', 'Read,Write,Edit,Glob,Grep',
    '--strict-mcp-config',
    '--setting-sources', 'user',
    '--append-system-prompt', `Autoforge ${appVersion}. ${developerInstructions}`
  ]
  if (threadId) args.push('--resume', threadId)
  if (extension === '.exe' || !extension) return { executable: executablePath, args }
  if (extension === '.cmd' || extension === '.bat') {
    const command = `"${executablePath.replace(/"/g, '""')}" ${args.map((argument) => `"${argument.replace(/"/g, '""')}"`).join(' ')}`
    return { executable: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`] }
  }
  if (extension === '.ps1') {
    return {
      executable: 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', executablePath, ...args]
    }
  }
  return { executable: executablePath, args }
}

function projectRelativePath(rootPath: string, input: string): string | null {
  if (!input || input.includes('\0')) return null
  const absolutePath = isAbsolute(input) ? resolve(input) : resolve(rootPath, input)
  const projectRelative = relative(resolve(rootPath), absolutePath)
  if (!projectRelative || projectRelative === '.' || projectRelative.startsWith('..') || isAbsolute(projectRelative)) return null
  return projectRelative.replace(/\\/g, '/')
}

function toolFilePath(toolName: string, input: unknown, rootPath: string): string | null {
  if (!['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(toolName)) return null
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const value = input as Record<string, unknown>
  const path = typeof value.file_path === 'string' ? value.file_path : typeof value.notebook_path === 'string' ? value.notebook_path : null
  return path ? projectRelativePath(rootPath, path) : null
}

export function createClaudeCliSession(options: ClaudeCliSessionOptions) {
  const command = executableArguments(options.executablePath, options.appVersion, options.threadId, options.developerInstructions)
  const spawnProcess = options.spawnProcess ?? spawn
  const child = spawnProcess(command.executable, command.args, {
    cwd: options.cwd,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  }) as ChildProcessWithoutNullStreams

  let lineBuffer = ''
  let stderr = ''
  let latestSessionId: string | undefined
  let finalResult: string | undefined
  let lastAssistantText = ''
  let resultError: Error | undefined
  let closed = false
  let resultReceived = false
  let resolveCompletion: (() => void) | undefined
  const completion = new Promise<void>((resolveCompletionPromise) => { resolveCompletion = resolveCompletionPromise })
  let resolveClosed: (() => void) | undefined
  const processClosed = new Promise<void>((resolveClosedPromise) => { resolveClosed = resolveClosedPromise })

  function fail(message: string): void {
    if (resultError) return
    resultError = new Error(message)
    resolveCompletion?.()
  }

  function handleMessage(message: ClaudeMessage): void {
    if (message.type === 'system' && message.subtype === 'init' && typeof message.session_id === 'string') {
      latestSessionId = message.session_id
      options.onSessionId?.(latestSessionId)
      return
    }
    if (message.type === 'assistant') {
      const blocks = Array.isArray(message.message?.content) ? message.message.content as Array<Record<string, unknown>> : []
      const text = blocks.flatMap(block => block.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n\n')
      if (text) {
        options.onDelta?.((lastAssistantText ? '\n\n' : '') + text)
        lastAssistantText = text
      }
      for (const block of blocks) {
        if (block.type === 'tool_use' && typeof block.name === 'string') {
          options.onActivity?.(block.name)
          const changedPath = toolFilePath(block.name, block.input, options.cwd)
          if (changedPath) options.onFileChanges?.([changedPath])
        }
      }
      return
    }
    if (message.type === 'system' && message.subtype === 'files_persisted' && Array.isArray((message as { files?: unknown }).files)) {
      const files = (message as { files: Array<{ filename?: unknown }> }).files
      const paths = files.flatMap((file) => typeof file.filename === 'string' ? [projectRelativePath(options.cwd, file.filename)] : []).filter((path): path is string => path !== null)
      if (paths.length) options.onFileChanges?.(paths)
      return
    }
    if (message.type !== 'result') return
    resultReceived = true
    if (message.subtype === 'success' && message.is_error !== true) {
      finalResult = typeof message.result === 'string' ? message.result : ''
    } else {
      const details = Array.isArray(message.errors) ? message.errors.filter((item): item is string => typeof item === 'string').join('\n') : ''
      resultError = new Error(details || (typeof message.result === 'string' ? message.result : 'Claude Code 执行失败'))
    }
    resolveCompletion?.()
  }

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    lineBuffer += chunk
    if (Buffer.byteLength(lineBuffer) > MAX_PROTOCOL_LINE_BYTES && !lineBuffer.includes('\n')) {
      fail('Claude Code 输出超过协议限制')
      child.kill()
      return
    }
    const lines = lineBuffer.split(/\r?\n/)
    lineBuffer = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      if (Buffer.byteLength(line) > MAX_PROTOCOL_LINE_BYTES) {
        fail('Claude Code 消息超过协议限制')
        child.kill()
        return
      }
      try { handleMessage(JSON.parse(line) as ClaudeMessage) }
      catch { fail('Claude Code 返回了无效的 stream-json 消息'); child.kill(); return }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => { stderr = `${stderr}${chunk}`.slice(-MAX_STDERR_BYTES) })
  child.once('error', (error) => fail(`无法启动 Claude Code：${error.message}`))
  child.once('close', (code) => {
    closed = true
    if (code !== 0 && !resultError) {
      fail(`Claude Code 已退出（${code ?? '无退出码'}）`)
    } else if (!resultError && !resultReceived) {
      const detail = stderr.trim()
      fail(detail || `Claude Code 已退出（${code ?? '无退出码'}），没有返回完成事件`)
    }
    resolveClosed?.()
    resolveCompletion?.()
  })

  function submit(message: string): void {
    child.stdin.write(`${JSON.stringify({
      type: 'user',
      message: { role: 'user', content: message },
      parent_tool_use_id: null
    })}\n`)
    child.stdin.end()
  }

  async function run(message: string, signal: AbortSignal): Promise<string> {
    let termination: Promise<void> | undefined
    const abort = () => {
      if ((options.platform ?? process.platform) === 'win32' && child.pid) {
        termination = options.terminateProcessTree?.(child.pid) ?? terminateWindowsProcessTree(child.pid)
      } else {
        child.kill('SIGTERM')
      }
      fail('任务已取消')
    }
    signal.addEventListener('abort', abort, { once: true })
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      if (signal.aborted) abort()
      else submit(message)
      await Promise.race([
        completion,
        new Promise<void>((resolveTimeout) => {
          timeout = setTimeout(() => {
            fail('Claude Code 请求超时')
            resolveTimeout()
          }, 600_000)
        })
      ])
      await termination
      if (signal.aborted) throw new Error('任务已取消')
      if (resultError) throw resultError
      if (!resultReceived) throw new Error('Claude Code 进程尚未完成本轮消息')
      if (!closed) {
        let closeTimer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          processClosed,
          new Promise<void>((resolveTimeout) => { closeTimer = setTimeout(resolveTimeout, 5000) })
        ])
        if (closeTimer) clearTimeout(closeTimer)
      }
      return latestSessionId ?? ''
    } finally {
      if (timeout) clearTimeout(timeout)
      signal.removeEventListener('abort', abort)
      if (!closed) {
        await termination
        child.kill()
      }
    }
  }

  return { run, get finalResult() { return finalResult } }
}

function terminateWindowsProcessTree(processId: number): Promise<void> {
  return new Promise((resolveTermination) => {
    try {
      const killer = spawn('taskkill.exe', ['/pid', String(processId), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore'
      })
      const timer = setTimeout(() => {
        killer.kill()
        resolveTermination()
      }, 3000)
      const finish = () => {
        clearTimeout(timer)
        resolveTermination()
      }
      killer.once('error', finish)
      killer.once('close', finish)
    } catch {
      resolveTermination()
    }
  })
}

export interface ClaudeCliAgentOptions {
  executablePath: string
  appVersion: string
  spawnProcess?: typeof spawn
}

export function createClaudeCliAgent(options: ClaudeCliAgentOptions) {
  const activeTurns = new Map<string, { controller: AbortController; completion: Promise<void> }>()

  async function runTurn(input: LocalAgentTurnInput): Promise<void | string> {
    const controller = new AbortController()
    const forwardAbort = () => controller.abort()
    input.signal.addEventListener('abort', forwardAbort, { once: true })
    if (input.signal.aborted) forwardAbort()
    let completeTurn: () => void = () => undefined
    const completion = new Promise<void>((resolveCompletion) => { completeTurn = resolveCompletion })
    activeTurns.set(input.projectId, { controller, completion })
    try {
      const session = createClaudeCliSession({
        executablePath: options.executablePath,
        appVersion: options.appVersion,
        cwd: input.rootPath,
        threadId: input.threadId,
        developerInstructions: input.developerInstructions,
        spawnProcess: options.spawnProcess,
        onDelta: input.onDelta,
        onActivity: input.onActivity,
        onFileChanges: input.onFileChanges,
        onSessionId: input.onThreadId
      })
      const sessionId = await session.run(input.message, controller.signal)
      if (sessionId) input.onThreadId(sessionId)
      return session.finalResult || undefined
    } finally {
      input.signal.removeEventListener('abort', forwardAbort)
      activeTurns.delete(input.projectId)
      completeTurn()
    }
  }

  async function closeProject(projectId: string): Promise<void> {
    const active = activeTurns.get(projectId)
    if (!active) return
    active.controller.abort()
    await active.completion
  }

  async function closeAll(): Promise<void> {
    await Promise.all([...activeTurns.keys()].map((projectId) => closeProject(projectId)))
  }

  return { runTurn, closeProject, closeAll }
}
