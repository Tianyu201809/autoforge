import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createClaudeCliSession } from './claude-cli-agent'

interface FakeChild extends EventEmitter {
  stdin: PassThrough
  stdout: PassThrough
  stderr: PassThrough
  pid: number
  killed: boolean
  kill: (signal?: NodeJS.Signals) => boolean
}

function createFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.pid = 451
  child.killed = false
  child.kill = () => {
    child.killed = true
    child.emit('close', null)
    return true
  }
  return child
}

function writeMessage(child: FakeChild, message: Record<string, unknown>): void {
  child.stdout.write(`${JSON.stringify(message)}\n`)
}

test('starts a restricted Claude Code stream-json turn and maps text, tool activity, and file changes', async () => {
  const child = createFakeChild()
  let command = ''
  let args: string[] = []
  const session = createClaudeCliSession({
    executablePath: 'C:\\tools\\claude.exe',
    appVersion: '2.1.332',
    cwd: 'C:\\workspace\\project',
    developerInstructions: 'Keep all changes in this project.',
    onDelta: (text) => deltas.push(text),
    onActivity: (name) => activities.push(name),
    onFileChanges: (paths) => changedFiles.push(...paths),
    onSessionId: () => undefined,
    spawnProcess: ((executable: string, inputArgs: string[]) => {
      command = executable
      args = inputArgs
      return child
    }) as never
  })
  const deltas: string[] = []
  const activities: string[] = []
  const changedFiles: string[] = []
  const running = session.run('Create a script', new AbortController().signal)
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(command, 'C:\\tools\\claude.exe')
  assert.ok(args.includes('--input-format') && args.includes('stream-json'))
  assert.ok(args.includes('--output-format') && args.includes('stream-json'))
  assert.ok(args.includes('--tools') && args.includes('Read,Write,Edit,Glob,Grep'))
  assert.ok(args.includes('--strict-mcp-config'))
  assert.ok(args.includes('acceptEdits'))

  writeMessage(child, { type: 'system', subtype: 'init', session_id: 'claude-session-1' })
  writeMessage(child, {
    type: 'assistant',
    message: { content: [
      { type: 'text', text: 'I will create it.' },
      { type: 'tool_use', name: 'Write', input: { file_path: 'C:/workspace/project/index.mjs' } }
    ] }
  })
  writeMessage(child, {
    type: 'system', subtype: 'files_persisted',
    files: [{ filename: 'C:/workspace/project/index.mjs' }, { filename: 'C:/outside/secret.txt' }]
  })
  writeMessage(child, { type: 'result', subtype: 'success', is_error: false, result: 'Done.' })
  child.emit('close', 0)
  child.stdout.end()

  assert.equal(await running, 'claude-session-1')
  assert.deepEqual(deltas, ['I will create it.'])
  assert.deepEqual(activities, ['Write'])
  assert.deepEqual(changedFiles, ['index.mjs', 'index.mjs'])

})

test('resumes a Claude session and serializes one user message to stdin', async () => {
  const child = createFakeChild()
  let args: string[] = []
  const session = createClaudeCliSession({
    executablePath: '/usr/local/bin/claude',
    appVersion: '2.1.332',
    cwd: '/workspace/project',
    threadId: 'resume-session',
    developerInstructions: 'Use the project files.',
    spawnProcess: ((_executable: string, inputArgs: string[]) => { args = inputArgs; return child }) as never
  })
  const inputLines: string[] = []
  child.stdin.on('data', (chunk: Buffer) => inputLines.push(chunk.toString('utf8')))
  const running = session.run('Continue', new AbortController().signal)
  await new Promise((resolve) => setImmediate(resolve))

  assert.deepEqual(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 2), ['--resume', 'resume-session'])
  assert.deepEqual(JSON.parse(inputLines.join('').trim()), {
    type: 'user',
    message: { role: 'user', content: 'Continue' },
    parent_tool_use_id: null
  })
  writeMessage(child, { type: 'system', subtype: 'init', session_id: 'resume-session' })
  writeMessage(child, { type: 'result', subtype: 'success', is_error: false, result: 'Continued.' })
  child.emit('close', 0)

  assert.equal(await running, 'resume-session')
})

test('interrupts a Claude CLI process tree when its project turn is cancelled', async () => {
  const child = createFakeChild()
  let terminatedPid = 0
  const controller = new AbortController()
  const session = createClaudeCliSession({
    executablePath: 'C:\\tools\\claude.exe',
    appVersion: '2.1.332',
    cwd: 'C:\\workspace\\project',
    developerInstructions: 'Edit project files only.',
    platform: 'win32',
    terminateProcessTree: async (pid) => { terminatedPid = pid },
    spawnProcess: (() => child) as never
  })
  const running = session.run('Long task', controller.signal)
  await new Promise((resolve) => setImmediate(resolve))
  controller.abort()

  await assert.rejects(running, /任务已取消/)
  assert.equal(terminatedPid, 451)
  assert.equal(child.killed, true)
})

