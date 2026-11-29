import assert from 'node:assert/strict'
import test from 'node:test'
import { effectScope } from 'vue'
import type { AiAgentEvent, AiProjectCreateInput, AiProject, AiProjectSummary, AiProjectTurn } from '../../../shared/ai-workspace-types'
import { useAiProjectWorkspace } from './useAiProjectWorkspace'

function createHarness() {
  const root = 'C:/local/work'
  const project: AiProject = {
    id: 'project-a', name: 'Work project', rootPath: root, language: 'javascript', agentCliId: 'codex', status: 'ready',
    pinned: false, createdAt: 'now', updatedAt: 'now'
  }
  const secondProject: AiProject = { ...project, id: 'project-b', name: 'Other project', importedScriptId: undefined }
  let currentProject = project
  const calls: Array<{ method: string; value?: unknown }> = []
  const listeners = new Set<(event: AiAgentEvent) => void>()
  let folder: string | null = root
  let projects: AiProjectSummary[] = []
  let removeResult = true
  let importError = false
  let importDeferred = false
  let resolveImport: ((turn: AiProjectTurn) => void) | null = null
  let startDeferred = false
  let resolveStart: ((turn: AiProjectTurn) => void) | null = null
  const turn: AiProjectTurn = { id: 'turn-a', projectId: project.id, role: 'assistant', content: 'Done.', status: 'complete', checks: [], createdAt: 'now' }
  const api = {
    pickAttachments: async () => null,
    previewAttachment: async () => { throw new Error('not found') },
    removeAttachment: async () => true,
    pickProjectFolder: async () => folder,
    listProjects: async () => projects,
    getProject: async (id: string) => id === project.id ? project : id === secondProject.id ? secondProject : null,
    listProjectTurns: async () => [],
    discoverLocalAgentClis: async () => [{ id: 'codex' as const, name: 'Codex', command: 'codex', executablePath: 'C:/tools/codex.exe', version: 'codex-cli 0.1.0', integration: 'codex-app-server' as const }],
    createProject: async (input: Omit<AiProjectCreateInput, 'id'>) => {
      calls.push({ method: 'createProject', value: input })
      projects = [{ id: project.id, name: input.name, rootPath: input.rootPath, language: input.language, status: 'ready', updatedAt: 'now', pinned: false }]
      return project
    },
    removeProject: async (id: string) => {
      calls.push({ method: 'removeProject', value: id })
      if (removeResult) projects = []
      return removeResult
    },
    renameProject: async (id: string, name: string) => {
      calls.push({ method: 'renameProject', value: { id, name } })
      projects = projects.map((item) => item.id === id ? { ...item, name } : item)
      currentProject = { ...currentProject, name }
      return currentProject
    },
    setProjectAgent: async (id: string, agentCliId: AiProjectCreateInput['agentCliId']) => { calls.push({ method: 'setProjectAgent', value: { id, agentCliId } }); return { ...project, agentCliId } },
    setProjectPinned: async (id: string, pinned: boolean) => {
      calls.push({ method: 'setProjectPinned', value: { id, pinned } })
      projects = projects.map((item) => item.id === id ? { ...item, pinned } : item)
      currentProject = { ...currentProject, pinned }
      return currentProject
    },
    exportProjectTurns: async (id: string) => {
      calls.push({ method: 'exportProjectTurns', value: id })
      return 'C:/exports/project.json'
    },
    startTurn: async (id: string, message: string) => {
      calls.push({ method: 'startTurn', value: message })
      if (startDeferred) return new Promise<AiProjectTurn>((resolve) => { resolveStart = resolve })
      return turn
    },
    importProject: async (id: string) => {
      calls.push({ method: 'importProject', value: id })
      if (importError) throw new Error('import failed')
      if (importDeferred) return new Promise<AiProjectTurn>((resolve) => { resolveImport = resolve })
      listeners.forEach((listener) => {
        listener({ type: 'check_result', projectId: id, turnId: turn.id, check: { code: 'package_valid', status: 'passed' } })
        listener({ type: 'import_result', projectId: id, turnId: turn.id, ok: true, scriptId: 'script-a', message: '已导入' })
      })
      return { ...turn, importedScriptId: 'script-a' }
    },
    cancelTurn: async (id: string) => { calls.push({ method: 'cancelTurn', value: id }); return true },
    onAgentEvent: (callback: (event: AiAgentEvent) => void) => { listeners.add(callback); return () => listeners.delete(callback) },
    emit: (event: AiAgentEvent) => listeners.forEach((listener) => listener(event)),
    setFolder: (value: string | null) => { folder = value },
    setRemoveResult: (value: boolean) => { removeResult = value },
    setImportError: (value: boolean) => { importError = value },
    setImportDeferred: (value: boolean) => { importDeferred = value },
    resolveImport: (value: AiProjectTurn) => resolveImport?.(value),
    setStartDeferred: (value: boolean) => { startDeferred = value },
    resolveStart: (value: AiProjectTurn) => resolveStart?.(value)
  }
  return { api, calls, listeners, project, secondProject, turn, setRemoveResult: api.setRemoveResult, setImportError: api.setImportError, setImportDeferred: api.setImportDeferred, resolveImport: api.resolveImport, setStartDeferred: api.setStartDeferred, resolveStart: api.resolveStart }
}

test('creates a project from the selected folder and restores the saved project', async () => {
  const harness = createHarness()
  const scope = effectScope()
  const state = scope.run(() => useAiProjectWorkspace(harness.api, () => 'project-new'))!
  await state.load()
  await state.createProject({ name: 'Work project', language: 'javascript', agentCliId: 'codex' })

  assert.equal(harness.calls[0]?.method, 'createProject')
  assert.equal(state.activeProject.value?.id, 'project-a')
  assert.equal(state.projects.value.length, 1)
  scope.stop()
})

test('creates a project with a selected local Agent CLI', async () => {
  const harness = createHarness()
  const scope = effectScope()
  const state = scope.run(() => useAiProjectWorkspace(harness.api, () => 'project-new'))!
  await state.load()
  await state.createProject({ name: 'Codex project', language: 'javascript', agentCliId: 'codex' })

  const createCall = harness.calls.find((call) => call.method === 'createProject')
  assert.deepEqual(createCall?.value, {
    name: 'Codex project', language: 'javascript', rootPath: 'C:/local/work', agentCliId: 'codex'
  })
  scope.stop()
})

test('creates a Claude Code project when its CLI protocol is discovered', async () => {
  const harness = createHarness()
  harness.api.discoverLocalAgentClis = async () => [{
    id: 'claude', name: 'Claude Code', command: 'claude', executablePath: 'C:/tools/claude.exe',
    version: '2.1.332', integration: 'claude-stream-json'
  }]
  const scope = effectScope()
  const state = scope.run(() => useAiProjectWorkspace(harness.api, () => 'project-new'))!
  await state.load()
  await state.createProject({ name: 'Claude project', language: 'python', agentCliId: 'claude' })

  const createCall = harness.calls.find((call) => call.method === 'createProject')
  assert.deepEqual(createCall?.value, {
    name: 'Claude project', language: 'python', rootPath: 'C:/local/work', agentCliId: 'claude'
  })
  scope.stop()
})

test('lets an existing project without a local Agent select an installed CLI', async () => {
  const harness = createHarness()
  const legacyProject = { ...harness.project, agentCliId: undefined }
  const calls: Array<{ id: string; agentCliId: string }> = []
  const api = {
    ...harness.api,
    getProject: async () => legacyProject,
    setProjectAgent: async (id: string, agentCliId: 'codex' | 'claude' | 'gemini') => {
      calls.push({ id, agentCliId })
      return { ...legacyProject, agentCliId }
    }
  }
  const scope = effectScope()
  const state = scope.run(() => useAiProjectWorkspace(api))!
  await state.load()
  await state.openProject('project-a')
  await state.setProjectAgent('codex')

  assert.deepEqual(calls, [{ id: 'project-a', agentCliId: 'codex' }])
  assert.equal(state.activeProject.value?.agentCliId, 'codex')
  scope.stop()
})

test('restores Codex file changes from the saved turn', async () => {
  const harness = createHarness()
  harness.api.listProjectTurns = async () => [{
    id: 'turn-changes', projectId: harness.project.id, role: 'assistant', content: 'Updated the script.', status: 'complete',
    changes: ['index.mjs'], createdAt: 'now'
  }]
  const scope = effectScope()
  const state = scope.run(() => useAiProjectWorkspace(harness.api))!
  await state.load()
  await state.openProject(harness.project.id)

  assert.deepEqual(state.fileChanges.value, ['index.mjs'])
  scope.stop()
})

test('updates an active turn from events and cancels it from the workspace', async () => {
  const harness = createHarness()
  const scope = effectScope()
  const state = scope.run(() => useAiProjectWorkspace(harness.api))!
  await state.load()
  await state.openProject('project-a')
  const sending = state.sendMessage('Build a script')
  harness.api.emit({ type: 'assistant_delta', projectId: 'project-a', turnId: 'turn-a', text: 'Working' })
  harness.api.emit({ type: 'assistant_delta', projectId: 'project-a', turnId: 'stale-turn', text: ' stale' })
  assert.equal(state.streamingText.value, 'Working')
  await state.cancelTurn()
  await sending
  assert.equal(harness.calls.some((call) => call.method === 'cancelTurn'), true)
  assert.equal(state.importResult.value, null)
  scope.stop()
})

test('uses the completed Agent reply when history still contains its running placeholder', async () => {
  const harness = createHarness()
  const earlierTurns: AiProjectTurn[] = [
    { id: 'old-user', projectId: 'project-a', role: 'user', content: 'Earlier question', status: 'complete', createdAt: '1' },
    { id: 'old-answer', projectId: 'project-a', role: 'assistant', content: 'Earlier reply', status: 'complete', createdAt: '2' }
  ]
  harness.api.listProjectTurns = (() => {
    let reads = 0
    return async () => {
      reads += 1
      return reads === 1 ? [...earlierTurns] : [
        ...earlierTurns,
        { id: 'new-user', projectId: 'project-a', role: 'user', content: 'New question', status: 'complete', createdAt: '3' },
        { id: 'new-answer', projectId: 'project-a', role: 'assistant', content: '', status: 'running', createdAt: '4' }
      ]
    }
  })()
  harness.api.startTurn = async () => ({
    id: 'new-answer', projectId: 'project-a', role: 'assistant', content: 'The Agent reply is here.', status: 'complete', createdAt: '4'
  })
  const scope = effectScope()
  const state = scope.run(() => useAiProjectWorkspace(harness.api, () => 'optimistic-user'))!
  await state.openProject('project-a')
  assert.equal(state.turns.value.length, 2)
  await state.sendMessage('New question')

  assert.equal(state.turns.value.at(-1)?.content, 'The Agent reply is here.')
  assert.equal(state.turns.value.at(-1)?.status, 'complete')
  assert.equal(state.turns.value.filter((turn) => turn.role === 'user').length, 2)
  assert.equal(state.turns.value.at(-2)?.role, 'user')
  scope.stop()
})

test('keeps streamed Agent text when the completed turn is returned empty', async () => {
  const harness = createHarness()
  harness.api.startTurn = async (projectId) => {
    harness.api.emit({ type: 'assistant_delta', projectId, turnId: 'streamed-answer', text: 'Visible streamed answer.' })
    return { id: 'streamed-answer', projectId, role: 'assistant', content: '', status: 'complete', createdAt: 'now' }
  }
  const scope = effectScope()
  const state = scope.run(() => useAiProjectWorkspace(harness.api))!
  await state.openProject('project-a')
  await state.sendMessage('Ask a question')

  assert.equal(state.turns.value.at(-1)?.content, 'Visible streamed answer.')
  assert.equal(state.turns.value.at(-1)?.role, 'assistant')
  scope.stop()
})

test('keeps the Agent reply when refreshing conversation history fails', async () => {
  const harness = createHarness()
  let historyReads = 0
  harness.api.listProjectTurns = async () => {
    historyReads += 1
    if (historyReads > 1) throw new Error('history refresh failed')
    return []
  }
  harness.api.startTurn = async () => ({
    id: 'answer-after-refresh-error', projectId: 'project-a', role: 'assistant',
    content: 'The reply remains visible.', status: 'complete', createdAt: 'now'
  })
  const scope = effectScope()
  const state = scope.run(() => useAiProjectWorkspace(harness.api))!
  await state.openProject('project-a')
  await state.sendMessage('Ask a question')

  assert.equal(state.turns.value.at(-1)?.content, 'The reply remains visible.')
  assert.equal(state.turns.value.at(-1)?.role, 'assistant')
  assert.equal(state.error.value, '')
  scope.stop()
})

test('keeps every completed exchange in order when saved-history reads are stale', async () => {
  const harness = createHarness()
  let turnNumber = 0
  harness.api.startTurn = async (projectId, _message) => {
    turnNumber += 1
    const id = `answer-${turnNumber}`
    harness.api.emit({ type: 'assistant_delta', projectId, turnId: id, text: `Reply ${turnNumber}` })
    return { id, projectId, role: 'assistant', content: `Reply ${turnNumber}`, status: 'complete', createdAt: new Date(Date.now() + turnNumber).toISOString() }
  }
  const scope = effectScope()
  const state = scope.run(() => useAiProjectWorkspace(harness.api, () => `user-${turnNumber + 1}`))!
  await state.openProject('project-a')
  await state.sendMessage('Question one')
  await state.sendMessage('Question two')

  assert.deepEqual(state.turns.value.map((turn) => [turn.role, turn.content]), [
    ['user', 'Question one'],
    ['assistant', 'Reply 1'],
    ['user', 'Question two'],
    ['assistant', 'Reply 2']
  ])
  scope.stop()
})

test('runs import only on explicit request and collects its check and import result', async () => {
  const harness = createHarness()
  const scope = effectScope()
  const state = scope.run(() => useAiProjectWorkspace(harness.api))!
  await state.load()
  await state.openProject('project-a')

  await state.importProject()

  assert.deepEqual(harness.calls.map((call) => call.method), ['importProject'])
  assert.equal(state.checkResults.value[0]?.code, 'package_valid')
  assert.equal(state.importResult.value?.scriptId, 'script-a')
  assert.equal(state.busy.value, false)
  scope.stop()
})

test('clears import busy state and exposes errors when the explicit import fails', async () => {
  const harness = createHarness()
  harness.setImportError(true)
  const scope = effectScope()
  const state = scope.run(() => useAiProjectWorkspace(harness.api))!
  await state.load()
  await state.openProject('project-a')

  await state.importProject()

  assert.equal(state.error.value, 'import failed')
  assert.equal(state.busy.value, false)
  scope.stop()
})

test('does not offer AI message retry after a failed manual import', async () => {
  const harness = createHarness()
  const scope = effectScope()
  const state = scope.run(() => useAiProjectWorkspace(harness.api))!
  await state.openProject('project-a')
  state.turns.value = [
    { ...harness.turn, id: 'user-before-import', role: 'user', status: 'complete' },
    { ...harness.turn, status: 'error', checks: [{ code: 'build_failed', status: 'failed' }] }
  ]
  assert.equal(state.canRetry.value, false)
  await state.retryMessage()
  assert.deepEqual(harness.calls, [])
  scope.stop()
})

test('keeps an import result attached to its project when the user switches projects', async () => {
  const harness = createHarness()
  harness.setImportDeferred(true)
  const scope = effectScope()
  const state = scope.run(() => useAiProjectWorkspace(harness.api))!
  await state.openProject('project-a')
  const importing = state.importProject()
  await state.openProject('project-b')
  harness.resolveImport({ ...harness.turn, projectId: 'project-a', importedScriptId: 'script-a' })
  await importing

  assert.equal(state.activeProject.value?.id, 'project-b')
  assert.equal(state.turns.value.some((turn) => turn.projectId === 'project-a'), false)
  assert.equal(state.importResult.value, null)
  scope.stop()
})

test('restores the in-progress stream when returning to its project', async () => {
  const harness = createHarness()
  harness.setStartDeferred(true)
  const scope = effectScope()
  const state = scope.run(() => useAiProjectWorkspace(harness.api))!
  await state.openProject('project-a')
  const sending = state.sendMessage('Continue the work')
  harness.api.emit({ type: 'assistant_delta', projectId: 'project-a', turnId: 'turn-live', text: 'First part' })

  await state.openProject('project-b')
  assert.equal(state.streamingText.value, '')
  harness.api.emit({ type: 'assistant_delta', projectId: 'project-a', turnId: 'turn-live', text: ' and second part' })
  await state.openProject('project-a')

  assert.equal(state.streamingText.value, 'First part and second part')
  assert.equal(state.activeProjectBusy.value, true)
  harness.resolveStart({ ...harness.turn, id: 'turn-live', projectId: 'project-a', content: '' })
  await sending
  assert.equal(state.streamingText.value, '')
  assert.deepEqual(state.turns.value.map((turn) => [turn.role, turn.content]), [
    ['user', 'Continue the work'],
    ['assistant', 'First part and second part']
  ])
  scope.stop()
})

test('explains when a running agent prevents project removal', async () => {
  const harness = createHarness()
  const scope = effectScope()
  const state = scope.run(() => useAiProjectWorkspace(harness.api))!
  await state.load()
  await state.createProject({ name: 'Work project', language: 'javascript', agentCliId: 'codex' })
  harness.setRemoveResult(false)

  await state.removeProject('project-a')

  assert.equal(state.activeProject.value?.id, 'project-a')
  assert.equal(state.error.value, '项目当前无法移除。请等待运行中的任务完成或取消任务后重试。')
  scope.stop()
})

test('renames, pins, and exports a project through workspace operations', async () => {
  const harness = createHarness()
  const scope = effectScope()
  const state = scope.run(() => useAiProjectWorkspace(harness.api))!
  await state.load()
  await state.createProject({ name: 'Work project', language: 'javascript', agentCliId: 'codex' })

  await state.renameProject('project-a', 'Renamed project')
  await state.setProjectPinned('project-a', true)
  const exportPath = await state.exportProjectTurns('project-a')

  assert.equal(state.activeProject.value?.name, 'Renamed project')
  assert.equal(state.projects.value[0]?.pinned, true)
  assert.equal(exportPath, 'C:/exports/project.json')
  assert.deepEqual(harness.calls.slice(-3).map((call) => call.method), ['renameProject', 'setProjectPinned', 'exportProjectTurns'])
  scope.stop()
})

test('collects file, check, and automatic import results for the inspector', async () => {
  const harness = createHarness()
  const scope = effectScope()
  const state = scope.run(() => useAiProjectWorkspace(harness.api))!
  await state.load()
  await state.openProject('project-a')
  harness.api.emit({ type: 'file_changes', projectId: 'project-a', turnId: 'turn-a', changes: { applied: ['index.mjs'], conflicts: [], rollbackFailed: [] } })
  harness.api.emit({ type: 'check_result', projectId: 'project-a', turnId: 'turn-a', check: { code: 'syntax_valid', status: 'passed' } })
  harness.api.emit({ type: 'import_result', projectId: 'project-a', turnId: 'turn-a', ok: true, scriptId: 'script-a', message: '已导入' })

  assert.deepEqual(state.fileChanges.value, ['index.mjs'])
  assert.equal(state.checkResults.value.length, 1)
  assert.equal(state.importResult.value?.scriptId, 'script-a')
  scope.stop()
})

test('unsubscribes the project event listener when its scope is disposed', () => {
  const harness = createHarness()
  const scope = effectScope()
  scope.run(() => useAiProjectWorkspace(harness.api))
  assert.equal(harness.listeners.size, 1)
  scope.stop()
  assert.equal(harness.listeners.size, 0)
})
test('keeps a failed local Agent turn terminal and retries the saved user', async () => {
  const harness = createHarness()
  const savedUser = { id:'saved-user', projectId:'project-a', role:'user' as const, content:'Create a script', status:'complete' as const, createdAt:'now' }
  const failed = { ...harness.turn, status:'error' as const, content:'CLI unavailable' }
  const requests: unknown[] = []
  const api = { ...harness.api,
    listProjectTurns: async () => requests.length ? [savedUser, failed] : [],
    startTurn: async (_id: string, _message: string, options: unknown) => { requests.push(options); harness.api.emit({type:'assistant_delta',projectId:'project-a',turnId:failed.id,text:'partial'}); return failed }
  }
  const scope = effectScope()
  const state = scope.run(() => useAiProjectWorkspace(api, () => 'saved-user'))!
  await state.openProject('project-a')
  state.prompt.value = 'Create a script'
  await state.sendMessage()
  assert.deepEqual(requests[0], { userTurnId: 'saved-user' })
  assert.equal(state.turns.value.at(-1)?.status, 'error')
  assert.equal(state.turns.value.at(-1)?.content, 'CLI unavailable')
  await state.retryMessage()
  assert.deepEqual(requests[1], { retryUserTurnId:'saved-user' })
  assert.equal(state.turns.value.filter(turn => turn.role === 'user').length, 1)
  scope.stop()
})
test('bounds automatic history previews when opening a long conversation', async () => {
  const harness=createHarness()
  const previews: string[]=[]
  const attachments=Array.from({length:100},(_,i)=>({id:`a-${i}`,name:`${i}.png`,kind:'image' as const,mimeType:'image/png',size:100}))
  const api={...harness.api,listProjectTurns:async()=>[{...harness.turn,attachments}],
    previewAttachment:async(_project:string,id:string)=>{previews.push(id);return {metadata:attachments.find(a=>a.id===id)!,dataUrl:'data:image/png;base64,YQ=='}},
    pickAttachments:async()=>null,removeAttachment:async()=>true}
  const scope=effectScope();const state=scope.run(()=>useAiProjectWorkspace(api))!
  await state.openProject('project-a')
  await new Promise(resolve=>setTimeout(resolve,0))
  assert.ok(previews.length<=8)
  assert.ok(Object.keys(state.attachmentPreviews.value).length<=8)
  scope.stop()
})
