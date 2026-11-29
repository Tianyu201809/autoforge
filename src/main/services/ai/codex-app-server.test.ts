import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { createCodexAppServerSession } from './codex-app-server'

interface FakeProcess extends EventEmitter {
  stdin: { write: (line: string) => void }
  stdout: PassThrough
  stderr: PassThrough
  killed: boolean
  kill: () => boolean
}

function createFakeProcess(onRequest: (message: Record<string, unknown>, process: FakeProcess) => void): FakeProcess {
  const process = new EventEmitter() as FakeProcess
  process.stdin = { write: (line) => onRequest(JSON.parse(line) as Record<string, unknown>, process) }
  process.stdout = new PassThrough()
  process.stderr = new PassThrough()
  process.killed = false
  process.kill = () => {
    process.killed = true
    process.emit('close', null)
    return true
  }
  return process
}

function response(process: FakeProcess, id: unknown, result: unknown): void {
  process.stdout.write(`${JSON.stringify({ id, result })}\n`)
}

function notification(process: FakeProcess, method: string, params: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ method, params })}\n`)
}

test('initializes, starts a workspace thread, streams a turn, and interrupts by turn ID', async () => {
  const requests: Record<string, unknown>[] = []
  let activeTurnId = ''
  const child = createFakeProcess((message, process) => {
    requests.push(message)
    if (message.method === 'initialize') response(process, message.id, { userAgent: 'Codex App Server/test' })
    if (message.method === 'thread/start') response(process, message.id, { thread: { id: 'thread-1' } })
    if (message.method === 'turn/start') {
      activeTurnId = 'turn-1'
      response(process, message.id, { turn: { id: activeTurnId } })
      notification(process, 'item/agentMessage/delta', { threadId: 'thread-1', turnId: activeTurnId, delta: 'Hello' })
      notification(process, 'turn/completed', { threadId: 'thread-1', turn: { status: 'completed' } })
    }
    if (message.method === 'turn/interrupt') response(process, message.id, {})
  })
  const session = createCodexAppServerSession({
    executablePath: 'C:\\codex.exe',
    cwd: 'C:\\project',
    version: '1.0.0',
    spawnProcess: ((...args: unknown[]) => {
      assert.equal(args[0], 'C:\\codex.exe')
      assert.deepEqual(args[1], ['app-server', '--stdio'])
      assert.equal((args[2] as { shell: boolean }).shell, false)
      return child
    }) as never
  })
  const deltas: string[] = []

  await session.initialize()
  const threadId = await session.startOrResumeThread(undefined, 'Autoforge project instructions')
  session.onNotification(({ method, params }) => {
    if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') deltas.push(params.delta)
  })
  await session.runTurn(threadId, 'Say hello', new AbortController().signal)

  assert.equal(threadId, 'thread-1')
  assert.deepEqual(deltas, ['Hello'])
  assert.equal((requests.find((request) => request.method === 'thread/start')?.params as Record<string, unknown>).sandbox, 'workspace-write')
  assert.equal(requests.some((request) => request.method === 'initialized'), true)
  const turnStart = requests.find((request) => request.method === 'turn/start')
  const input = (turnStart?.params as { input: Array<{ text: string }> }).input
  assert.equal(input[0].text, 'Say hello')
  await session.close()
})

test('requests turn interruption and returns a cancelled error', async () => {
  const requests: Record<string, unknown>[] = []
  const child = createFakeProcess((message, process) => {
    requests.push(message)
    if (message.method === 'initialize') response(process, message.id, {})
    if (message.method === 'thread/start') response(process, message.id, { thread: { id: 'thread-cancel' } })
    if (message.method === 'turn/start') response(process, message.id, { turn: { id: 'turn-cancel' } })
    if (message.method === 'turn/interrupt') response(process, message.id, {})
  })
  const session = createCodexAppServerSession({
    executablePath: 'C:\\codex.exe', cwd: 'C:\\project', version: '1.0.0',
    spawnProcess: (() => child) as never
  })
  const controller = new AbortController()
  await session.initialize()
  const threadId = await session.startOrResumeThread(undefined, '')
  const running = session.runTurn(threadId, 'Long task', controller.signal)
  await new Promise((resolve) => setImmediate(resolve))
  controller.abort()

  await assert.rejects(running, /任务已取消/)
  const interrupt = requests.find((request) => request.method === 'turn/interrupt')
  assert.deepEqual(interrupt?.params, { threadId: 'thread-cancel', turnId: 'turn-cancel' })
  await session.close()
})

test('uses PowerShell to launch a PowerShell shim and declines shell-script launchers', async () => {
  const child = createFakeProcess(() => undefined)
  let invocation: unknown[] = []
  const session = createCodexAppServerSession({
    executablePath: 'C:\\tools\\codex.ps1', cwd: 'C:\\project', version: '1.0.0',
    spawnProcess: ((...args: unknown[]) => { invocation = args; return child }) as never
  })
  assert.equal(invocation[0], 'powershell.exe')
  assert.deepEqual(invocation[1], ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', 'C:\\tools\\codex.ps1', 'app-server', '--stdio'])
  await session.close()
  assert.throws(() => createCodexAppServerSession({ executablePath: 'C:\\tools\\codex.cmd', cwd: 'C:\\project', version: '1.0.0' }), /启动器不支持/)
})
