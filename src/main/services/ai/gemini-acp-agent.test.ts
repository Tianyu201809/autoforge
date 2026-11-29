import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import type { LocalAgentTurnInput } from './codex-app-server'
import { createGeminiAcpAgent } from './gemini-acp-agent'

interface FakeGeminiProcess extends EventEmitter {
  stdin: PassThrough
  stdout: PassThrough
  stderr: PassThrough
  killed: boolean
  kill: () => boolean
}

function createFakeProcess(onMessage: (message: Record<string, unknown>, child: FakeGeminiProcess) => void): FakeGeminiProcess {
  const child = new EventEmitter() as FakeGeminiProcess
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.killed = false
  child.kill = () => {
    child.killed = true
    child.emit('close', null)
    child.stdout.end()
    return true
  }
  let buffer = ''
  child.stdin.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (line.trim()) onMessage(JSON.parse(line) as Record<string, unknown>, child)
    }
  })
  return child
}

function send(child: FakeGeminiProcess, message: Record<string, unknown>): void {
  child.stdout.write(`${JSON.stringify(message)}\n`)
}

interface FakeAcpServer {
  child: FakeGeminiProcess
  methods: string[]
  messages: Array<{ method?: unknown; id?: unknown; result?: unknown }>
}

function createFakeAcpServer(options: { respondToPrompt?: boolean } = {}): FakeAcpServer {
  const methodsSeen: string[] = []
  const messagesSeen: Array<{ method?: unknown; id?: unknown; result?: unknown }> = []
  const requestWaiters = new Map<string, (message: Record<string, unknown>) => void>()
  const child = createFakeProcess((message, process) => {
    if (typeof message.method === 'string') {
      messagesSeen.push({ method: message.method, id: message.id })
      methodsSeen.push(message.method)
      if (message.method === 'initialize') {
        send(process, {
          jsonrpc: '2.0', id: message.id,
          result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { systemPrompt: {} } } }
        })
      } else if (message.method === 'session/new') {
        send(process, { jsonrpc: '2.0', id: message.id, result: { sessionId: 'gemini-session-1' } })
      } else if (message.method === 'session/load') {
        send(process, { jsonrpc: '2.0', id: message.id, result: {} })
      } else if (message.method === 'session/prompt') {
        if (options.respondToPrompt === false) return
        void (async () => {
          send(process, { jsonrpc: '2.0', id: 'read-file', method: 'fs/read_text_file', params: { sessionId: 'gemini-session-1', path: 'C:/project/input.txt' } })
          await responseFor('read-file')
          send(process, { jsonrpc: '2.0', id: 'write-file', method: 'fs/write_text_file', params: { sessionId: 'gemini-session-1', path: 'C:/project/output.txt', content: 'written by Gemini' } })
          await responseFor('write-file')
          send(process, {
            jsonrpc: '2.0', method: 'session/update', params: {
              sessionId: 'gemini-session-1',
              update: { sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Write project file', name: 'write_text_file', kind: 'edit', status: 'in_progress' }
            }
          })
          send(process, {
            jsonrpc: '2.0', method: 'session/update', params: {
              sessionId: 'gemini-session-1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Gemini reply' } }
            }
          })
          send(process, { jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } })
        })()
      } else if (message.method === 'session/close') {
        send(process, { jsonrpc: '2.0', id: message.id, result: {} })
      }
      return
    }
    if (message.id !== undefined && !('method' in message)) {
      messagesSeen.push({ id: message.id, result: message.result })
      const resolver = requestWaiters.get(String(message.id))
      resolver?.(message)
    }
  })

  const responseFor = (id: unknown) => new Promise<Record<string, unknown>>((resolveResponse) => {
    requestWaiters.set(String(id), resolveResponse)
  })
  return { child, methods: methodsSeen, messages: messagesSeen }
}

function input(overrides: Partial<LocalAgentTurnInput> = {}): LocalAgentTurnInput {
  return {
    projectId: 'project-gemini', agentCliId: 'gemini', rootPath: 'C:/project', message: 'Create a script',
    signal: new AbortController().signal, developerInstructions: 'Only edit the selected project.',
    onThreadId: () => undefined, onDelta: () => undefined, onActivity: () => undefined, onFileChanges: () => undefined,
    ...overrides
  }
}

test('connects to Gemini ACP, limits filesystem access to project callbacks, and maps streaming updates', async () => {
  const server = createFakeAcpServer()
  const replies: string[] = []
  const activities: string[] = []
  const writes: Array<{ path: string; content: string }> = []
  const changedFiles: string[] = []
  const agent = createGeminiAcpAgent({
    executablePath: 'C:\\tools\\gemini.cmd',
    appVersion: '2.1.0',
    spawnProcess: (() => server.child) as never
  })
  const testAgentInput = input({
    onThreadId: (id) => assert.equal(id, 'gemini-session-1'),
    onDelta: (text) => replies.push(text),
    onActivity: (name) => activities.push(name),
    onFileChanges: (paths) => changedFiles.push(...paths),
    readTextFile: (path) => { assert.equal(path, 'C:/project/input.txt'); return 'source content' },
    writeTextFile: async (path, content) => { writes.push({ path, content }); changedFiles.push('output.txt') }
  })
  await agent.runTurn(testAgentInput)

  assert.ok(server.methods.includes('initialize'))
  assert.ok(server.methods.includes('session/new'))
  assert.ok(server.methods.includes('session/prompt'))
  assert.deepEqual(replies, ['Gemini reply'])
  assert.deepEqual(server.messages.filter(({ id }) => id === 'read-file'), [{ id: 'read-file', result: { content: 'source content' } }])
  assert.deepEqual(server.messages.filter(({ id }) => id === 'write-file'), [{ id: 'write-file', result: {} }])
  assert.deepEqual(writes, [{ path: 'C:/project/output.txt', content: 'written by Gemini' }])
  assert.deepEqual(activities, ['Write project file'])
  assert.deepEqual(changedFiles, ['output.txt'])
  await agent.closeProject('project-gemini')
})

test('cancels an in-flight Gemini prompt and closes the project session', async () => {
  const server = createFakeAcpServer({ respondToPrompt: false })
  const controller = new AbortController()
  const agent = createGeminiAcpAgent({
    executablePath: 'C:\\tools\\gemini.cmd',
    appVersion: '2.1.0',
    spawnProcess: (() => server.child) as never
  })
  const turn = agent.runTurn(input({ signal: controller.signal }))
  await new Promise((resolveTurn) => setImmediate(resolveTurn))
  controller.abort()

  await assert.rejects(turn, /任务已取消/)
  assert.ok(server.methods.includes('session/cancel'))
  assert.ok(server.methods.includes('session/close'))
})

test('restores an existing Gemini ACP session', async () => {
  const server = createFakeAcpServer()
  const agent = createGeminiAcpAgent({
    executablePath: 'C:\\tools\\gemini.cmd',
    appVersion: '2.1.0',
    spawnProcess: (() => server.child) as never
  })

  await agent.runTurn(input({ threadId: 'saved-gemini-session' }))

  assert.ok(server.methods.includes('session/load'))
  assert.ok(!server.methods.includes('session/new'))
  await agent.closeProject('project-gemini')
})

