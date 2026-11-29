import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { AiProject, AiProjectCreateInput, AiProjectTurn } from '../../../shared/ai-workspace-types'
import { createProjectWorkspace } from './project-workspace'
import { createAgentService } from './agent-service'
import type { AgentServiceOptions } from './agent-service'
import type { LocalAgentTurnInput } from './codex-app-server'

function createHarness(overrides: Partial<AgentServiceOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'autoforge-agent-'))
  const projects = new Map<string, AiProject>()
  const turns = new Map<string, AiProjectTurn[]>()
  const localInputs: LocalAgentTurnInput[] = []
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
  const imported: string[] = []
  const baseOptions: AgentServiceOptions = {
    repository,
    workspace: createProjectWorkspace((id) => projects.get(id)?.rootPath ?? null),
    checks: {
      checkScriptPackage: async () => ({ status: 'passed', code: 'package_valid', message: 'ok', diagnostics: [] }),
      checkScriptSyntax: async () => ({ status: 'passed', code: 'syntax_valid', message: 'ok', diagnostics: [] })
    },
    registry: {
      importFromPath: () => { imported.push('new-script'); return { id: 'new-script', name: 'Demo' } },
      updateFromProject: () => { imported.push('existing-script'); return { id: 'existing-script', name: 'Demo' } },
      getById: () => undefined
    },
    localAgents: {
      runTurn: async (input) => {
        localInputs.push(input)
        input.onThreadId('codex-thread-1')
        input.onDelta('Local Agent response')
        return 'Local Agent response'
      },
      closeProject: async () => undefined,
      closeAll: async () => undefined
    },
    idFactory: () => `id-${++nextId}`,
    now: () => '2026-11-22T00:00:00.000Z'
  }
  const serviceOptions: AgentServiceOptions = { ...baseOptions, ...overrides }
  const service = createAgentService(serviceOptions)
  return { root, service, serviceOptions, projects, turns, localInputs, imported }
}

test('creates local Agent projects and persists their conversation threads', async (t) => {
  const { root, service, localInputs, turns, serviceOptions } = createHarness()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = await service.createProject({ rootPath: root, name: 'Demo', language: 'javascript', agentCliId: 'codex' })
  const events: Array<{ type: string; [key: string]: unknown }> = []

  const turn = await service.startTurn(project.id, 'Create a script', (event) => events.push(event), { userTurnId: 'user-turn-stable' })

  assert.equal(localInputs.length, 1)
  assert.equal(localInputs[0].message, 'Create a script')
  assert.equal(localInputs[0].agentCliId, 'codex')
  assert.equal(serviceOptions.repository.getProject(project.id)?.agentThreadId, 'codex-thread-1')
  assert.equal(turn.content, 'Local Agent response')
  assert.deepEqual(turns.get(project.id)?.map((item) => item.content), ['Create a script', 'Local Agent response'])
  assert.equal(turns.get(project.id)?.[0]?.id, 'user-turn-stable')
  assert.equal(events.some((event) => event.type === 'assistant_delta'), true)
})

test('includes the Autoforge contract in every turn for JavaScript and Python projects', async (t) => {
  const { root, service, localInputs } = createHarness()
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const javascriptProject = await service.createProject({ rootPath: root, name: 'JavaScript script', language: 'javascript', agentCliId: 'codex' })
  await service.startTurn(javascriptProject.id, 'Create a script')
  await service.startTurn(javascriptProject.id, 'Modify the script')

  const javascriptInstructions = localInputs[0]?.developerInstructions ?? ''
  assert.match(javascriptInstructions, /Mandatory Autoforge project contract/)
  assert.match(javascriptInstructions, /autoforge\.json/)
  assert.match(javascriptInstructions, /manifest\.env/)
  assert.match(javascriptInstructions, /manifest\.params/)
  assert.match(javascriptInstructions, /export async function run\(ctx\)/)
  assert.match(javascriptInstructions, /Do not build, check, or import during chat/)
  assert.equal(localInputs[1]?.developerInstructions, javascriptInstructions)

  const pythonProject = await service.createProject({ rootPath: root, name: 'Python script', language: 'python', agentCliId: 'codex' })
  await service.startTurn(pythonProject.id, 'Create a Python script')

  assert.match(localInputs[2]?.developerInstructions ?? '', /async def run\(ctx\):/)
  assert.match(localInputs[2]?.developerInstructions ?? '', /ctx\.sdk\.paths\.script_dir/)
})

test('rejects project creation without a supported local Agent', async (t) => {
  const { root, service } = createHarness()
  t.after(() => rmSync(root, { recursive: true, force: true }))

  await assert.rejects(
    service.createProject({ rootPath: root, name: 'Demo', language: 'javascript', agentCliId: 'aider' }),
    /尚未接入/
  )
})

test('requires legacy projects to select a local Agent before sending a message', async (t) => {
  const { root, service, serviceOptions, localInputs } = createHarness()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = await service.createProject({ rootPath: root, name: 'Demo', language: 'javascript', agentCliId: 'codex' })
  serviceOptions.repository.updateProject(project.id, { agentCliId: undefined })

  await assert.rejects(service.startTurn(project.id, 'Continue the old project'), /选择本机 Agent CLI/)
  assert.equal(localInputs.length, 0)
  assert.deepEqual(service.listTurns(project.id), [])
})

test('manual import builds and imports only when requested', async (t) => {
  const order: string[] = []
  const { root, service, localInputs, imported } = createHarness({
    buildProject: async () => { order.push('build'); return { status: 'passed', code: 'build_passed', message: 'ok', diagnostics: [] } },
    checks: {
      checkScriptPackage: async () => { order.push('package'); return { status: 'passed', code: 'package_valid', message: 'ok', diagnostics: [] } },
      checkScriptSyntax: async () => { order.push('syntax'); return { status: 'passed', code: 'syntax_valid', message: 'ok', diagnostics: [] } }
    },
    registry: {
      importFromPath: () => { order.push('import'); return { id: 'new-script', name: 'Demo' } },
      updateFromProject: () => { order.push('update'); return { id: 'existing-script', name: 'Demo' } },
      getById: () => undefined
    }
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'autoforge.json'), JSON.stringify({ autoforge: '1.0', name: 'Demo', entry: 'index.mjs', language: 'javascript' }))
  writeFileSync(join(root, 'index.mjs'), 'export function run() {}')
  const project = await service.createProject({ rootPath: root, name: 'Demo', language: 'javascript', agentCliId: 'codex' })

  const turn = await service.importProject(project.id)

  assert.deepEqual(order, ['build', 'package', 'syntax', 'import'])
  assert.deepEqual(imported, [])
  assert.deepEqual(localInputs, [])
  assert.equal(turn.importedScriptId, 'new-script')
})
