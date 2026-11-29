import { spawn } from 'node:child_process'
import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs'
import { extname, posix, win32 } from 'node:path'
import { homedir } from 'node:os'
import type { LocalAgentCli, LocalAgentCliId } from '../../../shared/local-agent-cli-types'

interface AgentDefinition {
  id: LocalAgentCliId
  name: string
  command: string
}

const AGENTS: AgentDefinition[] = [
  { id: 'codex', name: 'Codex', command: 'codex' },
  { id: 'claude', name: 'Claude Code', command: 'claude' },
  { id: 'gemini', name: 'Gemini CLI', command: 'gemini' },
  { id: 'opencode', name: 'OpenCode', command: 'opencode' },
  { id: 'aider', name: 'Aider', command: 'aider' },
  { id: 'amp', name: 'Amp', command: 'amp' },
  { id: 'pi', name: 'Pi', command: 'pi' }
]

export interface LocalAgentCliDiscoveryOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  homeDirectory?: string
  exists?: (path: string) => boolean
  isExecutable?: (path: string) => boolean
  listDirectories?: (path: string) => string[]
  readVersion?: (path: string, platform: NodeJS.Platform) => Promise<string | null>
}

function defaultIsExecutable(path: string, platform: NodeJS.Platform): boolean {
  try {
    const stats = statSync(path)
    if (!stats.isFile()) return false
    if (platform === 'win32') return true
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function searchDirectories(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string[] {
  const pathApi = platform === 'win32' ? win32 : posix
  const pathDelimiter = platform === 'win32' ? ';' : ':'
  const pathEntries = (env.PATH ?? '').split(pathDelimiter).filter(Boolean)
  const commonDirectories = platform === 'win32'
    ? [pathApi.join(env.APPDATA ?? pathApi.join(home, 'AppData', 'Roaming'), 'npm'), pathApi.join(env.LOCALAPPDATA ?? pathApi.join(home, 'AppData', 'Local'), 'Programs'), pathApi.join(home, '.local', 'bin'), pathApi.join(home, '.bun', 'bin')]
    : [pathApi.join(home, '.local', 'bin'), pathApi.join(home, '.npm-global', 'bin'), pathApi.join(home, '.bun', 'bin'), '/usr/local/bin', '/opt/homebrew/bin']
  return Array.from(new Set([...pathEntries, ...commonDirectories].map((path) => pathApi.resolve(path))))
}

function findExecutable(
  command: string,
  directories: string[],
  preferredDirectories: string[],
  platform: NodeJS.Platform,
  exists: (path: string) => boolean,
  isExecutable: (path: string) => boolean
): string | null {
  const pathApi = platform === 'win32' ? win32 : posix
  const extensions = platform === 'win32'
    ? ['.exe', '.com', '.ps1', '.cmd', '.bat', '']
    : ['']

  for (const directory of [...preferredDirectories, ...directories]) {
    for (const extension of extensions) {
      const candidate = pathApi.join(directory, `${command}${extension}`)
      if (exists(candidate) && isExecutable(candidate)) return candidate
    }
  }
  return null
}

function collectOutput(path: string, platform: NodeJS.Platform): Promise<string | null> {
  return new Promise((resolveOutput) => {
    const extension = extname(path).toLowerCase()
    let executable = path
    let args = ['--version']

    if (platform === 'win32' && extension === '.ps1') {
      executable = 'powershell.exe'
      args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', path, '--version']
    } else if (platform === 'win32' && (extension === '.cmd' || extension === '.bat')) {
      resolveOutput(null)
      return
    }

    let output = ''
    let settled = false
    const finish = (value: string | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveOutput(value)
    }
    const child = spawn(executable, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const timer = setTimeout(() => {
      child.kill()
      finish(null)
    }, 3000)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => { output = `${output}${chunk}`.slice(0, 2048) })
    child.stderr.on('data', (chunk: string) => { output = `${output}${chunk}`.slice(0, 2048) })
    child.once('error', () => finish(null))
    child.once('close', (code) => finish(code === 0 ? output.trim().split(/\r?\n/, 1)[0] || null : null))
  })
}

export function createLocalAgentCliDiscovery(options: LocalAgentCliDiscoveryOptions = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const home = options.homeDirectory ?? homedir()
  const exists = options.exists ?? existsSync
  const isExecutable = options.isExecutable ?? ((path: string) => defaultIsExecutable(path, platform))
  const listDirectories = options.listDirectories ?? safeDirectoryNames
  const readVersion = options.readVersion ?? collectOutput
  const directories = searchDirectories(platform, env, home)
  const localAppData = env.LOCALAPPDATA ?? win32.join(home, 'AppData', 'Local')
  const codexInstallRoot = win32.join(localAppData, 'OpenAI', 'Codex', 'bin')
  const preferredCodexDirectories = platform === 'win32'
    ? [codexInstallRoot, ...listDirectories(codexInstallRoot).map((name) => win32.join(codexInstallRoot, name))]
    : []

  async function discover(): Promise<LocalAgentCli[]> {
    const discovered = await Promise.all(AGENTS.map(async (agent) => {
      const executablePath = findExecutable(
        agent.command,
        directories,
        agent.id === 'codex' ? preferredCodexDirectories : [],
        platform,
        exists,
        isExecutable
      )
      if (!executablePath) return null
      return {
        ...agent,
        executablePath,
        version: await readVersion(executablePath, platform),
        integration: getIntegration(agent.id, executablePath, platform)
      }
    }))
    return discovered.filter((agent): agent is LocalAgentCli => agent !== null)
  }

  return { discover }
}

function getIntegration(id: LocalAgentCliId, executablePath: string, platform: NodeJS.Platform): LocalAgentCli['integration'] {
  const extension = extname(executablePath).toLowerCase()
  if (id === 'gemini') {
    const supportedLauncher = platform !== 'win32' || ['.exe', '.cmd', '.bat', '.ps1', ''].includes(extension)
    return supportedLauncher ? 'gemini-acp' : 'discovery-only'
  }
  const nativeExecutable = platform !== 'win32' || extension === '.exe' || extension === ''
  if (!nativeExecutable) return 'discovery-only'
  if (id === 'codex') return 'codex-app-server'
  if (id === 'claude') return 'claude-stream-json'
  return 'discovery-only'
}

function safeDirectoryNames(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return []
  }
}
