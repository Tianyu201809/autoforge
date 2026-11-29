import { ClientApp, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import { extname } from 'node:path'
import type { LocalAgentTurnInput } from './codex-app-server'

const MAX_ACP_MESSAGE_BYTES = 1024 * 1024

interface GeminiAcpHost {
  child: ChildProcessWithoutNullStreams
  connection: ReturnType<InstanceType<typeof ClientApp>['connect']>
  sessionId: string
  systemPromptSupported: boolean
  input: LocalAgentTurnInput | null
  closing?: Promise<void>
}

export interface GeminiAcpAgentOptions {
  executablePath: string
  appVersion: string
  spawnProcess?: typeof spawn
}

function executableCommand(path: string): { executable: string; args: string[] } {
  const extension = extname(path).toLowerCase()
  if (extension === '.cmd' || extension === '.bat') {
    const command = `"${path.replace(/"/g, '""')}" --acp`
    return { executable: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`] }
  }
  if (extension === '.ps1') {
    return { executable: 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', path, '--acp'] }
  }
  return { executable: path, args: ['--acp'] }
}

function killProcessTree(processId: number): Promise<void> {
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

export function createGeminiAcpAgent(options: GeminiAcpAgentOptions) {
  const spawnProcess = options.spawnProcess ?? spawn
  const hosts = new Map<string, GeminiAcpHost>()

  async function openHost(input: LocalAgentTurnInput): Promise<GeminiAcpHost> {
    const command = executableCommand(options.executablePath)
    const child = spawnProcess(command.executable, command.args, {
      cwd: input.rootPath,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    }) as ChildProcessWithoutNullStreams
    const app = new ClientApp({ name: 'Autoforge' })
    let host: GeminiAcpHost | undefined

    app.onNotification(methods.client.session.update, ({ params }) => {
      if (!host || !host.input || params.sessionId !== host.sessionId) return
      const update = params.update
      if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
        try { host.input.onDelta(update.content.text) } catch { /* UI event consumers cannot interrupt the CLI turn */ }
      } else if (update.sessionUpdate === 'tool_call') {
        try { host.input.onActivity(update.title || update.kind) } catch { /* UI event consumers cannot interrupt the CLI turn */ }
      } else if (update.sessionUpdate === 'tool_call_update') {
        if (update.status === 'in_progress' && update.title) {
          try { host.input.onActivity(update.title) } catch { /* UI event consumers cannot interrupt the CLI turn */ }
        }
      }
    })
    app.onRequest(methods.client.fs.readTextFile, ({ params }) => {
      if (!host?.input?.readTextFile || params.sessionId !== host.sessionId) throw new Error('Gemini ACP 文件读取请求不在活动项目会话中')
      return { content: host.input.readTextFile(params.path) }
    })
    app.onRequest(methods.client.fs.writeTextFile, async ({ params }) => {
      if (!host?.input?.writeTextFile || params.sessionId !== host.sessionId) throw new Error('Gemini ACP 文件写入请求不在活动项目会话中')
      await host.input.writeTextFile(params.path, params.content)
      return {}
    })

    const connection = app.connect(ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      { maxMessageBytes: MAX_ACP_MESSAGE_BYTES }
    ))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', () => undefined)
    child.once('error', () => undefined)

    try {
      const initialized = await connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: 'Autoforge', version: options.appVersion },
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
          terminal: false
        }
      })
      const sessionId = input.threadId
        ? await resumeSession(connection, input.threadId, input.rootPath, initialized.agentCapabilities?.loadSession === true)
        : await createSession(connection, input.rootPath, input.developerInstructions, initialized.agentCapabilities?.sessionCapabilities?.systemPrompt === true)
      host = {
        child,
        connection,
        sessionId,
        systemPromptSupported: initialized.agentCapabilities?.sessionCapabilities?.systemPrompt === true,
        input
      }
      return host
    } catch (error) {
      connection.close(error)
      if (process.platform === 'win32' && child.pid) await killProcessTree(child.pid)
      else child.kill()
      throw error
    }
  }

  async function createSession(
    connection: GeminiAcpHost['connection'],
    cwd: string,
    developerInstructions: string,
    systemPromptSupported: boolean
  ): Promise<string> {
    const result = await connection.agent.request(methods.agent.session.new, {
      cwd,
      mcpServers: [],
      ...(systemPromptSupported ? { systemPrompt: { mode: 'append', content: [{ type: 'text', text: developerInstructions }] } } : {})
    })
    return result.sessionId
  }

  async function resumeSession(
    connection: GeminiAcpHost['connection'],
    sessionId: string,
    cwd: string,
    loadSessionSupported: boolean
  ): Promise<string> {
    if (!loadSessionSupported) throw new Error('此 Gemini CLI 版本无法恢复已有 ACP 会话')
    await connection.agent.request(methods.agent.session.load, { sessionId, cwd, mcpServers: [] })
    return sessionId
  }

  async function runTurn(input: LocalAgentTurnInput): Promise<void> {
    let host = hosts.get(input.projectId)
    if (host && host.sessionId !== input.threadId && input.threadId) {
      await closeProject(input.projectId)
      host = undefined
    }
    if (!host) {
      host = await openHost(input)
      hosts.set(input.projectId, host)
      input.onThreadId(host.sessionId)
    }
    host.input = input
    let rejectCancelled: ((error: Error) => void) | undefined
    const cancelled = new Promise<never>((_, reject) => { rejectCancelled = reject })
    const signalAborted = () => {
      void host!.connection.agent.notify(methods.agent.session.cancel, { sessionId: host!.sessionId })
        .catch(() => undefined)
      rejectCancelled?.(new Error('任务已取消'))
    }
    const abort = () => {
      signalAborted()
    }
    input.signal.addEventListener('abort', abort, { once: true })
    try {
      if (input.signal.aborted) throw new Error('任务已取消')
      const prompt = host.systemPromptSupported
        ? input.message
        : `${input.developerInstructions}\n\n${input.message}`
      const response = await Promise.race([
        host.connection.agent.request(methods.agent.session.prompt, {
          sessionId: host.sessionId,
          prompt: [{ type: 'text', text: prompt }]
        }),
        cancelled
      ])
      if (response.stopReason === 'cancelled' || input.signal.aborted) throw new Error('任务已取消')
    } catch (error) {
      if (input.signal.aborted) await closeProject(input.projectId)
      else throw error
      throw new Error('任务已取消', { cause: error })
    } finally {
      input.signal.removeEventListener('abort', abort)
      if (host.input === input) host.input = null
    }
  }

  async function closeProject(projectId: string): Promise<void> {
    const host = hosts.get(projectId)
    if (!host) return
    hosts.delete(projectId)
    host.closing ??= (async () => {
      try {
        await host.connection.agent.request(methods.agent.session.close, { sessionId: host.sessionId })
      } catch { /* a session may already be cancelled or the CLI may have exited */ }
      host.connection.close()
      if (process.platform === 'win32' && host.child.pid) await killProcessTree(host.child.pid)
      else if (!host.child.killed) host.child.kill()
    })()
    await host.closing
  }

  async function closeAll(): Promise<void> {
    await Promise.all([...hosts.keys()].map((projectId) => closeProject(projectId)))
  }

  return { runTurn, closeProject, closeAll }
}

