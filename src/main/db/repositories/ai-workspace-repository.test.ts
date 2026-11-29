import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { MIGRATION_001 } from '../migrations/001-initial'
import { MIGRATION_007 } from '../migrations/007-ai-workspace'
import { MIGRATION_008 } from '../migrations/008-ai-project-pinned'
import { MIGRATION_009 } from '../migrations/009-ai-turn-attachments'
import { MIGRATION_010 } from '../migrations/010-ai-project-local-agent'
import { MIGRATION_011 } from '../migrations/011-ai-local-agent-only'
import { openSqliteDatabase } from '../sqlite-adapter'
import { AiWorkspaceRepository } from './ai-workspace-repository'
import { createAgentService } from '../../services/ai/agent-service'
import { createProjectWorkspace } from '../../services/ai/project-workspace'

async function setup(t: { after(callback: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), 'autoforge-ai-workspace-'))
  const data = join(root, 'data')
  const projectRoot = join(root, 'project')
  mkdirSync(projectRoot)
  const db = await openSqliteDatabase(join(data, 'test.db'))
  db.exec(MIGRATION_001)
  db.exec(MIGRATION_007)
  db.exec(MIGRATION_008)
  db.exec(MIGRATION_009)
  db.exec(MIGRATION_010)
  db.exec(MIGRATION_011)
  const repository = new AiWorkspaceRepository(db)
  t.after(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { repository, projectRoot, db }
}

test('persists project metadata and conversation turns', async (t) => {
  const { repository, projectRoot } = await setup(t)
  const project = repository.createProject({
    id: 'project-1', name: 'Demo', rootPath: projectRoot, language: 'javascript', agentCliId: 'codex'
  })
  repository.appendTurn(project.id, {
    id: 'turn-1', role: 'user', content: 'Create a scraper', status: 'complete', createdAt: '2026-11-22T01:00:00Z'
  })

  assert.deepEqual(repository.getProject('project-1'), project)
  assert.equal(repository.listTurns('project-1')[0].content, 'Create a scraper')
})

test('removes the old model association column from AI projects', async (t) => {
  const { db } = await setup(t)
  const columns = db.prepare('PRAGMA table_info(ai_projects)').all() as Array<{ name: string }>
  assert.equal(columns.some(({ name }) => name === 'profile_id'), false)
})

test('persists local Agent selection and its resumable thread ID', async (t) => {
  const { repository, projectRoot } = await setup(t)
  const project = repository.createProject({
    id: 'codex-project', name: 'Codex', rootPath: projectRoot, language: 'javascript', agentCliId: 'codex'
  })
  assert.equal(project.agentCliId, 'codex')

  const updated = repository.updateProject(project.id, { agentThreadId: 'thread-123' })
  assert.equal(updated?.agentThreadId, 'thread-123')
  assert.equal(repository.listProjectSummaries()[0]?.agentCliId, 'codex')
})

test('persists pin state and sorts pinned projects before recent projects', async (t) => {
  const { repository, projectRoot } = await setup(t)
  repository.createProject({ id: 'project-old', name: 'Older', rootPath: projectRoot, language: 'javascript', agentCliId: 'codex' })
  const newerRoot = join(projectRoot, 'newer')
  mkdirSync(newerRoot)
  repository.createProject({ id: 'project-new', name: 'Newer', rootPath: newerRoot, language: 'javascript', agentCliId: 'codex' })

  assert.equal(repository.getProject('project-old')?.pinned, false)
  assert.equal(repository.setProjectPinned('project-old', true)?.pinned, true)
  assert.deepEqual(repository.listProjectSummaries().map((project) => project.id), ['project-old', 'project-new'])
  assert.equal(repository.setProjectPinned('project-old', false)?.pinned, false)
})

test('rejects duplicate canonical project roots', async (t) => {
  const { repository, projectRoot } = await setup(t)
  repository.createProject({ id: 'project-1', name: 'One', rootPath: projectRoot, language: 'javascript', agentCliId: 'codex' })

  assert.throws(() => repository.createProject({
    id: 'project-2', name: 'Two', rootPath: join(projectRoot, '..', basename(projectRoot)), language: 'python', agentCliId: 'codex'
  }), /项目目录已存在/)
})

test('orders turns by creation time', async (t) => {
  const { repository, projectRoot } = await setup(t)
  repository.createProject({ id: 'project-1', name: 'Demo', rootPath: projectRoot, language: 'python', agentCliId: 'codex' })
  repository.appendTurn('project-1', { id: 'turn-later', role: 'assistant', content: 'second', status: 'complete', createdAt: '2026-11-22T02:00:00Z' })
  repository.appendTurn('project-1', { id: 'turn-earlier', role: 'user', content: 'first', status: 'complete', createdAt: '2026-11-22T01:00:00Z' })

  assert.deepEqual(repository.listTurns('project-1').map((turn) => turn.id), ['turn-earlier', 'turn-later'])
})

test('validates project status transitions', async (t) => {
  const { repository, projectRoot } = await setup(t)
  repository.createProject({ id: 'project-1', name: 'Demo', rootPath: projectRoot, language: 'javascript', agentCliId: 'codex' })

  assert.throws(() => repository.updateProject('project-1', { status: 'importing' }), /项目状态转换无效/)
  assert.equal(repository.updateProject('project-1', { status: 'generating' })?.status, 'generating')
})

test('manual imports and retries use valid transitions in the persistent repository', async (t) => {
  const { repository, projectRoot } = await setup(t)
  const project = repository.createProject({ id: 'import-project', name: 'Demo', rootPath: projectRoot, language: 'javascript', agentCliId: 'codex' })
  writeFileSync(join(projectRoot, 'autoforge.json'), JSON.stringify({ entry: 'index.mjs', language: 'javascript' }))
  let buildFails = false
  let importFails = false
  let imports = 0
  let updates = 0
  const service = createAgentService({
    repository,
    workspace: createProjectWorkspace(id => repository.getProject(id)?.rootPath ?? null),
    buildProject: async () => ({ status: buildFails ? 'failed' : 'passed', code: 'build_result', message: 'build', diagnostics: [] }),
    checks: {
      checkScriptPackage: async () => ({ status: 'passed', code: 'package_valid', message: 'ok', diagnostics: [] }),
      checkScriptSyntax: async () => ({ status: 'passed', code: 'syntax_valid', message: 'ok', diagnostics: [] })
    },
    registry: {
      importFromPath: () => { imports++; return { id: 'script', name: 'Demo' } },
      updateFromProject: () => {
        if (importFails) throw new Error('Import failed')
        updates++
        return { id: 'script', name: 'Demo' }
      },
      getById: () => ({ id: 'script' })
    }
  })
  assert.equal((await service.importProject(project.id)).status, 'complete')
  assert.equal((await service.importProject(project.id)).status, 'complete')
  assert.equal(imports, 1)
  assert.equal(updates, 1)
  buildFails = true
  assert.equal((await service.importProject(project.id)).status, 'error')
  assert.equal(repository.getProject(project.id)?.status, 'blocked')
  buildFails = false
  assert.equal((await service.importProject(project.id)).status, 'complete')
  const cancelled = await service.importProject(project.id, event => {
    if (event.type === 'check_result') service.cancelTurn(project.id)
  })
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(repository.getProject(project.id)?.status, 'interrupted')
  assert.equal((await service.importProject(project.id)).status, 'complete')
  importFails = true
  assert.equal((await service.importProject(project.id)).status, 'error')
  assert.equal(repository.getProject(project.id)?.status, 'error')
  importFails = false
  assert.equal((await service.importProject(project.id)).status, 'complete')
  assert.equal(repository.getProject(project.id)?.status, 'ready')
  assert.equal(repository.listTurns(project.id).some(turn => turn.status === 'running'), false)
})

test('resumes generation after a check phase so the agent can repair files', async (t) => {
  const { repository, projectRoot } = await setup(t)
  repository.createProject({ id: 'project-1', name: 'Demo', rootPath: projectRoot, language: 'javascript', agentCliId: 'codex' })
  repository.updateProject('project-1', { status: 'generating' })
  repository.updateProject('project-1', { status: 'applying' })
  repository.updateProject('project-1', { status: 'checking' })

  assert.equal(repository.updateProject('project-1', { status: 'generating' })?.status, 'generating')
})

test('allows a generated project to enter its validation phase', async (t) => {
  const { repository, projectRoot } = await setup(t)
  repository.createProject({ id: 'project-1', name: 'Demo', rootPath: projectRoot, language: 'javascript', agentCliId: 'codex' })
  repository.updateProject('project-1', { status: 'generating' })

  assert.equal(repository.updateProject('project-1', { status: 'checking' })?.status, 'checking')
})

test('removes project rows without deleting the selected folder', async (t) => {
  const { repository, projectRoot } = await setup(t)
  writeFileSync(join(projectRoot, 'keep.txt'), 'user data')
  repository.createProject({ id: 'project-1', name: 'Demo', rootPath: projectRoot, language: 'javascript', agentCliId: 'codex' })
  repository.appendTurn('project-1', { id: 'turn-1', role: 'user', content: 'hi', status: 'complete', createdAt: '2026-11-22T01:00:00Z' })

  assert.equal(repository.removeProject('project-1'), true)
  assert.equal(repository.getProject('project-1'), null)
  assert.deepEqual(repository.listTurns('project-1'), [])
  assert.equal(readFileSync(join(projectRoot, 'keep.txt'), 'utf8'), 'user data')
})
test('persists attachment metadata while old turns remain readable', async t => {
  const { repository, projectRoot } = await setup(t)
  repository.createProject({ id: 'with-assets', name: 'Assets', rootPath: projectRoot, language: 'javascript', agentCliId: 'codex' })
  const attachments = [{ id: 'asset-1', name: 'notes.md', kind: 'text' as const, mimeType: 'text/plain', size: 10 }]
  repository.appendTurn('with-assets', { id: 'attached', role: 'user', content: '', attachments, status: 'complete', createdAt: 'now' })
  assert.deepEqual(repository.listTurns('with-assets')[0].attachments, attachments)
  repository.removeProject('with-assets')
  assert.deepEqual(repository.listTurns('with-assets'), [])
})
test('preserves insertion order for user and assistant turns sharing a timestamp', async t => {
  const { repository, projectRoot } = await setup(t)
  repository.createProject({ id:'ordered', name:'Order', rootPath:projectRoot, language:'javascript', agentCliId:'codex' })
  repository.appendTurn('ordered', {id:'z-user',role:'user',content:'look',status:'complete',createdAt:'same'})
  repository.appendTurn('ordered', {id:'a-assistant',role:'assistant',content:'failed',status:'error',createdAt:'same'})
  assert.deepEqual(repository.listTurns('ordered').map(turn => turn.id), ['z-user','a-assistant'])
})
