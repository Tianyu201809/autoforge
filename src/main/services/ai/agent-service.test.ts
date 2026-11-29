import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { LlmProviderAdapter, LlmRequest } from './provider-contract'
import type { LlmStreamEvent } from '../../../shared/ai-types'
import type { AiProject, AiProjectCreateInput, AiProjectTurn } from '../../../shared/ai-workspace-types'
import { createProjectWorkspace } from './project-workspace'
import { createAgentService } from './agent-service'
import type { AgentServiceOptions } from './agent-service'

function createHarness(
  stream: (request: LlmRequest, call: number) => AsyncIterable<LlmStreamEvent>,
  overrides: Partial<AgentServiceOptions> = {}
) {
  const root = mkdtempSync(join(tmpdir(), 'autoforge-agent-'))
  const projects = new Map<string, AiProject>()
  const turns = new Map<string, AiProjectTurn[]>()
  let nextId = 0
  const repository = {
    createProject(input: AiProjectCreateInput) {
      const now = '2026-11-22T00:00:00.000Z'
      const project: AiProject = { ...input, pinned: false, status: 'ready', createdAt: now, updatedAt: now }
      projects.set(project.id, project)
      turns.set(project.id, [])
      return project
    },
    listProjects: () => [...projects.values()],
    listProjectSummaries: () => [...projects.values()].map(({ id, name, rootPath, language, status, updatedAt, pinned, agentCliId }) => ({ id, name, rootPath, language, status, updatedAt, pinned, agentCliId })),
    getProject: (id: string) => projects.get(id) ?? null,
    updateProject(id: string, patch: Partial<AiProject>) {
      const project = projects.get(id)
      if (!project) return null
      const next = { ...project, ...patch, updatedAt: '2026-11-22T00:01:00.000Z' }
      projects.set(id, next)
      return next
    },
    removeProject: (id: string) => projects.delete(id),
    listTurns: (id: string) => turns.get(id) ?? [],
    appendTurn(id: string, turn: Omit<AiProjectTurn, 'projectId'>) {
      const saved = { ...turn, projectId: id }
      turns.get(id)?.push(saved)
      return saved
    },
    updateTurn(projectId: string, turnId: string, patch: Partial<AiProjectTurn>) {
      const list = turns.get(projectId) ?? []
      const index = list.findIndex((turn) => turn.id === turnId)
      if (index < 0) return null
      list[index] = { ...list[index], ...patch }
      return list[index]
    }
  }
  const calls: LlmRequest[] = []
  const adapter: LlmProviderAdapter = {
    stream: async function* (request) {
      calls.push(request)
      yield* stream(request, calls.length)
    }
  }
  const imported: string[] = []
  const baseOptions: AgentServiceOptions = {
    repository,
    profiles: {
      resolveProvider: () => ({
        profile: {
          id: 'profile-1', name: 'Test', provider: 'openai', baseUrl: 'https://api.example.test/v1', model: 'test',
          timeoutSeconds: 60, extraHeaderNames: [], createdAt: '2026-11-22', updatedAt: '2026-11-22'
        },
        credentials: { apiKey: 'secret', extraHeaders: {} },
        adapter
      })
    },
    workspace: createProjectWorkspace((id) => projects.get(id)?.rootPath ?? null),
    checks: {
      checkScriptPackage: async () => ({ status: 'passed' as const, code: 'package_valid', message: 'ok', diagnostics: [] }),
      checkScriptSyntax: async () => ({ status: 'passed' as const, code: 'syntax_valid', message: 'ok', diagnostics: [] })
    },
    registry: {
      importFromPath: () => {
        imported.push('new-script')
        return { id: 'new-script', name: 'Demo' }
      },
      updateFromProject: () => {
        imported.push('existing-script')
        return { id: 'existing-script', name: 'Demo' }
      },
      getById: () => undefined
    },
    idFactory: () => `id-${++nextId}`,
    now: () => '2026-11-22T00:00:00.000Z'
  }
  const serviceOptions: AgentServiceOptions = { ...baseOptions, ...overrides }
  const service = createAgentService(serviceOptions)
  return { root, service, serviceOptions, projects, turns, calls, imported }
}

function writeTool(changes: Array<{ path: string; content: string }>, expectedHashes: Record<string, string | null>): LlmStreamEvent[] {
  return [
    {
      type: 'tool_call',
      call: { id: 'call-1', name: 'write_project_files', argumentsJson: JSON.stringify({ changes, expectedHashes }) }
    },
    { type: 'complete', finishReason: 'tool_calls' }
  ]
}

for (const language of ['javascript', 'python'] as const) {
  test(`${language} creation and follow-up requests receive default Autoforge development requirements`, async (t) => {
    const { root, service, calls } = createHarness(async function* () {
      yield { type: 'complete', finishReason: 'stop' }
    })
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const project = await service.createProject({ rootPath: root, name: 'Demo', language, profileId: 'profile-1' })
    await service.startTurn(project.id, '创建一个整理文件的项目')
    await service.startTurn(project.id, '再加一个输入参数')

    assert.equal(calls.length, 2)
    for (const request of calls) {
      const prompt = request.messages.find(message => message.role === 'system')?.content ?? ''
      assert.match(prompt, /autoforge\.json/)
      assert.match(prompt, /"autoforge":\s*"1\.0"/)
      assert.match(prompt, new RegExp(`"language":\\s*"${language}"`))
      assert.match(prompt, /README\.md/)
      assert.match(prompt, /ctx\.env/)
      assert.match(prompt, /ctx\.params/)
      assert.match(prompt, /string values/)
      assert.match(prompt, /dependencies/)
      assert.match(prompt, /npm run build/)
      assert.match(prompt, /Do not build, check, or import/)
      if (language === 'javascript') {
        assert.match(prompt, /export async function run\(ctx\)/)
        assert.match(prompt, /ctx\.sdk\.paths\.scriptDir/)
        assert.doesNotMatch(prompt, /async def run/)
      } else {
        assert.match(prompt, /async def run\(ctx\)/)
        assert.match(prompt, /ctx\.sdk\.paths\.script_dir/)
        assert.doesNotMatch(prompt, /export async function/)
      }
    }
  })
}

test('normal chat writes files without checking or importing them', async (t) => {
  const manifest = JSON.stringify({ autoforge: '1.0', name: 'Demo', entry: 'index.mjs', language: 'javascript' }, null, 2)
  const checkCalls: string[] = []
  const { root, service, projects, calls, imported } = createHarness((_request, call) => (async function* () {
    if (call === 1) yield* writeTool([
      { path: 'autoforge.json', content: manifest },
      { path: 'index.mjs', content: 'export function run() {}' }
    ], { 'autoforge.json': null, 'index.mjs': null })
    else {
      yield { type: 'text_delta', text: '脚本已生成。' }
      yield { type: 'complete', finishReason: 'stop' }
    }
  })(), {
    buildProject: async () => { checkCalls.push('build'); return { status: 'passed', code: 'build_passed', message: 'ok', diagnostics: [] } },
    checks: {
      checkScriptPackage: async () => { checkCalls.push('package'); return { status: 'passed' as const, code: 'package_valid', message: 'ok', diagnostics: [] } },
      checkScriptSyntax: async () => { checkCalls.push('syntax'); return { status: 'passed' as const, code: 'syntax_valid', message: 'ok', diagnostics: [] } }
    }
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = await service.createProject({ rootPath: root, name: 'Demo', language: 'javascript', profileId: 'profile-1' })

  const turn = await service.startTurn(project.id, '创建一个脚本')
  assert.equal(calls.length, 2)
  assert.deepEqual(checkCalls, [])
  assert.deepEqual(imported, [])
  assert.equal(projects.get(project.id)?.importedScriptId, undefined)
  assert.equal(turn.status, 'complete')
})

test('routes a Codex project through the local Agent runtime and persists its thread ID', async (t) => {
  const localTurns: Array<{ projectId: string; message: string; threadId?: string }> = []
  const { root, service, serviceOptions, calls, turns } = createHarness(async function* () {
    yield { type: 'complete', finishReason: 'stop' }
  }, {
    localAgents: {
      runTurn: async (input) => {
        localTurns.push({ projectId: input.projectId, message: input.message, threadId: input.threadId })
        input.onThreadId('codex-thread-1')
        input.onDelta('Created the script.')
        input.onFileChanges(['index.mjs'])
      },
      closeProject: () => undefined,
      closeAll: () => undefined
    }
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = await service.createProject({ rootPath: root, name: 'Codex project', language: 'javascript', agentCliId: 'codex' })
  const events: Array<{ type: string; [key: string]: unknown }> = []

  const turn = await service.startTurn(project.id, 'Create a script', (event) => events.push(event))

  assert.deepEqual(localTurns, [{ projectId: project.id, message: 'Create a script', threadId: undefined }])
  assert.deepEqual(calls, [])
  assert.equal(serviceOptions.repository.getProject(project.id)?.agentThreadId, 'codex-thread-1')
  assert.equal(turn.content, 'Created the script.')
  assert.deepEqual(turns.get(project.id)?.map((item) => item.content), ['Create a script', 'Created the script.'])
  assert.deepEqual(turn.changes, ['index.mjs'])
  assert.equal(events.some((event) => event.type === 'file_changes'), true)
})

test('routes a Claude Code project through the local Agent runtime without a model profile', async (t) => {
  const received: Array<{ agentCliId: string; message: string }> = []
  const { root, service, calls } = createHarness(async function* () {
    yield { type: 'complete', finishReason: 'stop' }
  }, {
    localAgents: {
      runTurn: async (input) => {
        received.push({ agentCliId: input.agentCliId, message: input.message })
        input.onThreadId('claude-session-1')
        input.onDelta('Claude updated the script.')
      },
      closeProject: async () => undefined,
      closeAll: async () => undefined
    }
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = await service.createProject({ rootPath: root, name: 'Claude project', language: 'python', agentCliId: 'claude' })

  const turn = await service.startTurn(project.id, 'Add a script')

  assert.deepEqual(received, [{ agentCliId: 'claude', message: 'Add a script' }])
  assert.deepEqual(calls, [])
  assert.equal(turn.content, 'Claude updated the script.')
  assert.equal(service.getProject(project.id)?.agentThreadId, 'claude-session-1')
})

test('manual import builds and imports without resolving a model', async (t) => {
  const manifest = JSON.stringify({ autoforge: '1.0', name: 'Demo', entry: 'index.mjs', language: 'javascript' }, null, 2)
  const order: string[] = []
  const { root, service, serviceOptions, projects, imported, calls } = createHarness(() => { throw new Error('AI must not run') }, {
    buildProject: async () => { order.push('build'); return { status: 'passed', code: 'build_passed', message: 'ok', diagnostics: [] } },
    checks: {
      checkScriptPackage: async () => { order.push('package'); return { status: 'passed' as const, code: 'package_valid', message: 'ok', diagnostics: [] } },
      checkScriptSyntax: async () => { order.push('syntax'); return { status: 'passed' as const, code: 'syntax_valid', message: 'ok', diagnostics: [] } }
    },
    registry: {
      importFromPath: () => { order.push('import'); imported.push('new-script'); return { id: 'new-script', name: 'Demo' } },
      updateFromProject: () => { order.push('update'); return { id: 'existing-script', name: 'Demo' } },
      getById: () => undefined
    }
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = await service.createProject({ rootPath: root, name: 'Demo', language: 'javascript', profileId: 'profile-1' })

  writeFileSync(join(root, 'autoforge.json'), manifest)
  writeFileSync(join(root, 'index.mjs'), 'export function run() {}')
  serviceOptions.profiles.resolveProvider = () => { throw new Error('model unavailable') }
  const turn = await service.importProject(project.id)

  assert.equal(calls.length, 0)
  assert.deepEqual(order, ['build', 'package', 'syntax', 'import'])
  assert.equal(turn.importedScriptId, 'new-script')
  assert.equal(projects.get(project.id)?.importedScriptId, 'new-script')
})

test('a failed build blocks import without asking AI to repair', async (t) => {
  let builds = 0
  const { root, service, imported, calls } = createHarness(async function* () {
    yield { type: 'complete', finishReason: 'stop' }
  }, {
    maxToolRounds: 2,
    buildProject: async () => {
      builds++
      return { status: 'failed', code: 'build_failed', message: '项目构建失败', diagnostics: ['missing dependency in build'] }
    }
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = await service.createProject({ rootPath: root, name: 'Demo', language: 'javascript', profileId: 'profile-1' })
  const result = await service.importProject(project.id)
  assert.equal(builds, 1)
  assert.deepEqual(imported, [])
  assert.equal(calls.length, 0)
  assert.match(JSON.stringify(result.checks), /missing dependency in build/)
})

test('reimports and replaces a stale link when the previously imported script was deleted', async (t) => {
  const { root, service, serviceOptions, imported } = createHarness(async function* () {
    yield { type: 'complete', finishReason: 'stop' }
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'autoforge.json'), JSON.stringify({ autoforge: '1.0', name: 'Demo', entry: 'index.mjs', language: 'javascript' }))
  writeFileSync(join(root, 'index.mjs'), 'export function run() {}')
  const project = await service.createProject({ rootPath: root, name: 'Demo', language: 'javascript', profileId: 'profile-1' })
  serviceOptions.repository.updateProject(project.id, { importedScriptId: 'deleted-script' })

  const turn = await service.importProject(project.id)

  assert.equal(turn.status, 'complete')
  assert.deepEqual(imported, ['new-script'])
  assert.equal(service.getProject(project.id)?.importedScriptId, 'new-script')
})

test('preserves the concrete import error in the saved result and renderer event', async (t) => {
  const { root, service } = createHarness(async function* () { yield { type: 'complete' } }, {
    registry: {
      getById: () => undefined,
      updateFromProject: () => { throw new Error('unexpected update') },
      importFromPath: () => { throw new Error('EACCES: cannot write script directory') }
    }
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'autoforge.json'), JSON.stringify({ entry: 'index.mjs', language: 'javascript' }))
  const project = await service.createProject({ rootPath: root, name: 'Demo', language: 'javascript', profileId: 'profile-1' })
  const events: Array<{ type: string; message?: string }> = []
  const turn = await service.importProject(project.id, event => events.push(event))
  assert.equal(turn.status, 'error')
  assert.match(turn.content, /EACCES: cannot write script directory/)
  assert.match(events.find(event => event.type === 'import_result')?.message ?? '', /EACCES: cannot write script directory/)
})

test('a running build locks the project and can be cancelled without AI or import', async (t) => {
  let entered!: () => void
  const building = new Promise<void>(resolve => { entered = resolve })
  const { root, service, imported, calls } = createHarness(() => { throw new Error('AI must not run') }, {
    buildProject: async (_path, signal) => {
      entered()
      await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }))
      return { status: 'blocked', code: 'build_cancelled', message: 'cancelled', diagnostics: [] }
    }
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = await service.createProject({ rootPath: root, name: 'Demo', language: 'javascript', profileId: 'profile-1' })
  const pending = service.importProject(project.id)
  await building
  await assert.rejects(() => service.importProject(project.id), /已有正在运行的任务/)
  await assert.rejects(() => service.startTurn(project.id, 'edit'), /已有正在运行的任务/)
  assert.equal(service.cancelTurn(project.id), true)
  assert.equal((await pending).status, 'cancelled')
  assert.equal(calls.length, 0)
  assert.deepEqual(imported, [])
})

test('manual import updates the linked script without creating another script', async (t) => {
  const { root, service, serviceOptions, imported, calls } = createHarness(() => { throw new Error('AI must not run') })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'autoforge.json'), JSON.stringify({ entry: 'index.mjs', language: 'javascript' }))
  const project = await service.createProject({ rootPath: root, name: 'Demo', language: 'javascript', profileId: 'profile-1' })
  serviceOptions.repository.updateProject(project.id, { importedScriptId: 'existing-script' })
  serviceOptions.registry.getById = id => ({ id })
  assert.equal((await service.importProject(project.id)).importedScriptId, 'existing-script')
  assert.deepEqual(imported, ['existing-script'])
  assert.equal(calls.length, 0)
})

test('lists saved project turns so a selected project can restore its conversation', async (t) => {
  const { root, service, serviceOptions } = createHarness(async function* () {})
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = await service.createProject({ rootPath: root, name: 'Demo', language: 'javascript', profileId: 'profile-1' })
  serviceOptions.repository.appendTurn(project.id, {
    id: 'turn-1', role: 'user', content: 'saved prompt', status: 'complete', createdAt: '2026-11-22T00:00:00.000Z'
  })

  assert.equal(service.listTurns(project.id)[0]?.content, 'saved prompt')
})

test('creates a project in a writable folder that already contains files', async (t) => {
  const { root, service } = createHarness(async function* () {})
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'README.md'), 'Existing project notes')

  const project = await service.createProject({ rootPath: root, name: 'Existing project', language: 'javascript', profileId: 'profile-1' })

  assert.equal(project.rootPath, realpathSync.native(root))
  assert.equal(project.name, 'Existing project')
})

test('renames a project and changes its pinned state through the project service', async (t) => {
  const { root, service } = createHarness(async function* () {})
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = await service.createProject({ rootPath: root, name: 'Before', language: 'javascript', profileId: 'profile-1' })

  const renamed = service.renameProject(project.id, 'After')
  const pinned = service.setProjectPinned(project.id, true)

  assert.equal(renamed?.name, 'After')
  assert.equal(pinned?.pinned, true)
})

test('failed syntax is reported without AI repair or file changes', async (t) => {
  const { root, service, calls, imported } = createHarness(() => { throw new Error('AI must not run') }, {
    checks: {
      checkScriptPackage: async () => ({ status: 'passed', code: 'package_valid', message: 'ok', diagnostics: [] }),
      checkScriptSyntax: async () => ({ status: 'failed', code: 'javascript_syntax', message: 'bad syntax', diagnostics: ['SyntaxError at line 1'] })
    }
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'autoforge.json'), JSON.stringify({ entry: 'index.mjs', language: 'javascript' }))
  const project = await service.createProject({ rootPath: root, name: 'Demo', language: 'javascript', profileId: 'profile-1' })
  const turn = await service.importProject(project.id)
  assert.equal(calls.length, 0)
  assert.deepEqual(imported, [])
  assert.match(JSON.stringify(turn.checks), /SyntaxError at line 1/)
})

test('allows only one running turn for a project and cancels before import', async (t) => {
  let entered!: () => void
  const providerEntered = new Promise<void>((resolve) => { entered = resolve })
  const { root, service, imported } = createHarness((request) => (async function* () {
    entered()
    await new Promise<void>((resolve) => request.signal?.addEventListener('abort', () => resolve(), { once: true }))
    yield { type: 'complete', finishReason: 'stop' }
  })())
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = await service.createProject({ rootPath: root, name: 'Demo', language: 'javascript', profileId: 'profile-1' })

  const firstTurn = service.startTurn(project.id, '等待')
  await providerEntered
  await assert.rejects(() => service.startTurn(project.id, '第二轮'), /已有正在运行的任务/)
  await assert.rejects(() => service.importProject(project.id), /已有正在运行的任务/)
  assert.equal(service.cancelTurn(project.id), true)
  assert.equal((await firstTurn).status, 'cancelled')
  assert.deepEqual(imported, [])
})

test('cancels after validation and does not begin the import phase', async (t) => {
  const manifest = JSON.stringify({ autoforge: '1.0', name: 'Demo', entry: 'index.mjs', language: 'javascript' }, null, 2)
  let syntaxChecks = 0
  const harness = createHarness((_request, call) => (async function* () {
    if (call === 1) yield* writeTool([
      { path: 'autoforge.json', content: manifest },
      { path: 'index.mjs', content: 'export function run() {}' }
    ], { 'autoforge.json': null, 'index.mjs': null })
    else yield { type: 'complete', finishReason: 'stop' }
  })(), {
    checks: {
      checkScriptPackage: async () => ({ status: 'passed' as const, code: 'package_valid', message: 'ok', diagnostics: [] }),
      checkScriptSyntax: async () => {
        syntaxChecks += 1
        return { status: 'passed' as const, code: 'syntax_valid', message: 'ok', diagnostics: [] }
      }
    }
  })
  const { root, imported, service } = harness
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = await service.createProject({ rootPath: root, name: 'Demo', language: 'javascript', profileId: 'profile-1' })

  writeFileSync(join(root, 'autoforge.json'), manifest)
  writeFileSync(join(root, 'index.mjs'), 'export function run() {}')
  const turn = await service.importProject(project.id, (event) => {
    if (event.type === 'check_result' && (event.check as { code?: string }).code === 'package_valid') {
      service.cancelTurn(project.id)
    }
  })
  assert.equal(turn.status, 'cancelled')
  assert.equal(syntaxChecks, 0)
  assert.deepEqual(imported, [])
})

test('recovers running turns as interrupted after service restart', (t) => {
  const { root, serviceOptions, turns, projects } = createHarness(async function* () { yield { type: 'complete' } })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const now = '2026-11-22T00:00:00.000Z'
  const project: AiProject = {
    id: 'recover', name: 'Recovery', rootPath: root, language: 'javascript', profileId: 'profile-1',
    pinned: false, status: 'generating', createdAt: now, updatedAt: now
  }
  projects.set(project.id, project)
  turns.set(project.id, [{ id: 'turn-running', projectId: project.id, role: 'assistant', content: '', status: 'running', createdAt: now }])

  createAgentService(serviceOptions)
  assert.equal(turns.get(project.id)?.[0].status, 'error')
  assert.equal(projects.get(project.id)?.status, 'interrupted')
})
test('persists image/text turns, sends bytes, retries failures without duplicating the user', async t => {
  const { createProjectAttachmentStore } = await import('./project-attachment-store')
  const { root, serviceOptions, projects, calls } = createHarness(() => (async function* () { yield {type:'text_delta',text:'partial'}; throw new Error('model does not support images') })())
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = createProjectAttachmentStore(join(root, 'private'))
  const service = createAgentService({ ...serviceOptions, attachments: store })
  const project = await service.createProject({ rootPath: root, name:'Assets', language:'javascript', profileId:'profile-1' })
  const file = join(root, 'brief.md')
  writeFileSync(file, '# Important requirements')
  const [attachment] = store.stage(project.id, [file])
  const first = await service.startTurn(project.id, '', undefined, { attachmentIds:[attachment.id] })
  assert.equal(first.status, 'error')
  const saved = service.listTurns(project.id)
  assert.deepEqual(saved[0].attachments, [attachment])
  assert.match(JSON.stringify(calls[0].messages), /Important requirements/)
  const retry = await service.startTurn(project.id, '', undefined, { retryUserTurnId:saved[0].id })
  assert.equal(retry.status, 'error')
  assert.equal(service.listTurns(project.id).filter(turn => turn.role === 'user').length, 1)
  assert.equal(projects.get(project.id)?.status, 'error')
  assert.throws(() => service.removeAttachment(project.id, attachment.id), /已发送/)
})
test('a text-only follow-up can recover after a provider rejects an earlier image request', async t => {
  const { createProjectAttachmentStore } = await import('./project-attachment-store')
  const { root, serviceOptions, calls } = createHarness((request) => (async function* () {
    if (request.messages.some(message => message.parts?.some(part => part.type === 'image'))) throw new Error('unsupported image')
    yield {type:'text_delta',text:'Text response'}
  })())
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const store=createProjectAttachmentStore(join(root,'private'))
  const service=createAgentService({...serviceOptions,attachments:store})
  const project=await service.createProject({rootPath:root,name:'Demo',language:'javascript',profileId:'p'})
  const png=join(root,'shot.png')
  writeFileSync(png,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64'))
  const [asset]=store.stage(project.id,[png])
  assert.equal((await service.startTurn(project.id,'look',undefined,{attachmentIds:[asset.id]})).status,'error')
  assert.equal((await service.startTurn(project.id,'Use a text answer instead')).status,'complete')
  assert.equal(calls.at(-1)?.messages.some(message => message.parts?.some(part => part.type==='image')),false)
})

test('missing historical attachment does not block a new text request', async t => {
  const { createProjectAttachmentStore }=await import('./project-attachment-store')
  const {root,serviceOptions,calls}=createHarness(()=> (async function*(){yield {type:'text_delta',text:'ok'}})())
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const store=createProjectAttachmentStore(join(root,'private'))
  const service=createAgentService({...serviceOptions,attachments:store})
  const project=await service.createProject({rootPath:root,name:'Demo',language:'javascript',profileId:'p'})
  const file=join(root,'brief.md');writeFileSync(file,'brief')
  const [asset]=store.stage(project.id,[file])
  await service.startTurn(project.id,'read',undefined,{attachmentIds:[asset.id]})
  store.remove(project.id,asset.id)
  assert.equal((await service.startTurn(project.id,'continue')).status,'complete')
  assert.match(JSON.stringify(calls.at(-1)?.messages),/附件不可用/)
})
