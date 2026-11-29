export type LocalAgentCliId = 'codex' | 'claude' | 'gemini' | 'opencode' | 'aider' | 'amp' | 'pi'

export interface LocalAgentCli {
  id: LocalAgentCliId
  name: string
  command: string
  executablePath: string
  version: string | null
  integration: 'discovery-only' | 'codex-app-server' | 'claude-stream-json' | 'gemini-acp'
}
