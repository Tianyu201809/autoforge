import test from 'node:test'
import assert from 'node:assert/strict'
import { createLocalAgentCliDiscovery } from './local-agent-cli-discovery'

test('discovers known local agent commands from PATH and reads their versions', async () => {
  const paths = new Set(['C:\\tools\\codex.exe', 'C:\\Users\\test\\AppData\\Roaming\\npm\\claude.cmd'])
  const discovery = createLocalAgentCliDiscovery({
    platform: 'win32',
    env: { PATH: 'C:\\tools', APPDATA: 'C:\\Users\\test\\AppData\\Roaming', PATHEXT: '.EXE;.CMD' },
    homeDirectory: 'C:\\Users\\test',
    exists: (path) => paths.has(path),
    isExecutable: (path) => paths.has(path),
    readVersion: async (path) => path.endsWith('codex.exe') ? 'codex-cli 0.1.0' : 'claude 1.2.3'
  })

  assert.deepEqual(await discovery.discover(), [
    { id: 'codex', name: 'Codex', command: 'codex', executablePath: 'C:\\tools\\codex.exe', version: 'codex-cli 0.1.0', integration: 'codex-app-server' },
    { id: 'claude', name: 'Claude Code', command: 'claude', executablePath: 'C:\\Users\\test\\AppData\\Roaming\\npm\\claude.cmd', version: 'claude 1.2.3', integration: 'discovery-only' }
  ])
})

test('deduplicates paths and tolerates CLIs that fail their version command', async () => {
  const discovery = createLocalAgentCliDiscovery({
    platform: 'linux',
    env: { PATH: '/custom/bin:/custom/bin' },
    homeDirectory: '/home/test',
    exists: (path) => path === '/custom/bin/opencode',
    isExecutable: () => true,
    readVersion: async () => null
  })

  const result = await discovery.discover()
  assert.equal(result.length, 1)
  assert.equal(result[0].id, 'opencode')
  assert.equal(result[0].version, null)
})

test('ignores matching paths that are not executable files', async () => {
  const discovery = createLocalAgentCliDiscovery({
    platform: 'linux',
    env: { PATH: '/bin' },
    homeDirectory: '/home/test',
    exists: (path) => path === '/bin/codex',
    isExecutable: () => false
  })

  assert.deepEqual(await discovery.discover(), [])
})

test('prefers the native Codex executable over a PowerShell shim on Windows', async () => {
  const nativePath = 'C:\\Users\\test\\AppData\\Local\\OpenAI\\Codex\\bin\\current\\codex.exe'
  const shimPath = 'C:\\tools\\codex.ps1'
  const available = new Set([nativePath, shimPath])
  const discovery = createLocalAgentCliDiscovery({
    platform: 'win32',
    env: { PATH: 'C:\\tools', LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local' },
    homeDirectory: 'C:\\Users\\test',
    exists: (path) => available.has(path),
    isExecutable: (path) => available.has(path),
    listDirectories: () => ['current'],
    readVersion: async (path) => path === nativePath ? 'codex-cli 0.171.0' : 'codex-cli 0.172.0'
  })

  const [codex] = await discovery.discover()
  assert.equal(codex?.executablePath, nativePath)
  assert.equal(codex?.integration, 'codex-app-server')
})

test('marks a native Claude Code executable as compatible with stream-json sessions', async () => {
  const claudePath = 'C:\\Users\\test\\AppData\\Roaming\\npm\\claude.exe'
  const discovery = createLocalAgentCliDiscovery({
    platform: 'win32',
    env: { PATH: 'C:\\Users\\test\\AppData\\Roaming\\npm', LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local' },
    homeDirectory: 'C:\\Users\\test',
    exists: (path) => path === claudePath,
    isExecutable: (path) => path === claudePath,
    readVersion: async () => '2.1.332'
  })

  const clis = await discovery.discover()
  assert.equal(clis[0]?.id, 'claude')
  assert.equal(clis[0]?.integration, 'claude-stream-json')
})

test('marks the Gemini ACP launcher as compatible with ACP sessions', async () => {
  const geminiPath = 'C:\\Users\\test\\AppData\\Roaming\\npm\\gemini.cmd'
  const discovery = createLocalAgentCliDiscovery({
    platform: 'win32',
    env: { PATH: 'C:\\Users\\test\\AppData\\Roaming\\npm', LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local' },
    homeDirectory: 'C:\\Users\\test',
    exists: (path) => path === geminiPath,
    isExecutable: (path) => path === geminiPath,
    readVersion: async () => null
  })

  const clis = await discovery.discover()
  assert.equal(clis[0]?.id, 'gemini')
  assert.equal(clis[0]?.integration, 'gemini-acp')
})
