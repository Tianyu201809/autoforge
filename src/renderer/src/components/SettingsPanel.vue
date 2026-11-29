<script setup lang="ts">
import { computed, onUnmounted, ref, toRaw, watch } from 'vue'
import { AppWindow, Boxes, Check, CheckCircle2, ChevronDown, Code2, Copy, Globe2, Plus, ScrollText, Settings, ShieldCheck, Terminal, Trash2, X, XCircle, Bot } from 'lucide-vue-next'
import type { Component } from 'vue'
import type { AppConfig, BrowserStatusInfo, EnvironmentProfile, GlobalDependency, PythonStatusInfo } from '../../../shared/types/script'
import { formatCodexMcpAddCommand, formatCodexMcpToml, formatGenericMcpJson } from '../../../shared/mcp-client-config'
import type { McpClientConfig, McpStatus } from '../../../shared/mcp-types'
import { DEFAULT_GLOBAL_SHORTCUT } from '../../../shared/accelerator'
import SkinPicker from './SkinPicker.vue'
import ShortcutRecorder from './ShortcutRecorder.vue'
import AppFeatureModal from './AppFeatureModal.vue'
import ModelProfilesView from './ModelProfilesView.vue'
import LocalAgentClisView from './LocalAgentClisView.vue'
import { askConfirm } from '../composables/useConfirmDialog'
import { environmentEncryptionNotice, environmentReadable } from '../lib/environment-encryption-status'
import { useToast } from '../composables/useToast'

const { pushToast } = useToast()

const props = defineProps<{ open: boolean; inline?: boolean }>()

type SettingsSectionId = 'overview' | 'models' | 'agents' | 'mcp' | 'window' | 'runtime' | 'tools' | 'logs'
type SaveState = 'idle' | 'saving' | 'saved' | 'error'
type McpConfigTarget = 'codex' | 'generic'

interface SettingsSection {
  id: SettingsSectionId
  label: string
  description: string
  icon: Component
}

const SETTINGS_SECTIONS: SettingsSection[] = [
  { id: 'models', label: '模型', description: 'AI 提供商', icon: Bot },
  { id: 'agents', label: '本机 Agent', description: 'Agent CLI', icon: Terminal },
  { id: 'mcp', label: 'MCP', description: '智能体接入', icon: Code2 },
  { id: 'overview', label: '概览', description: '产品与 Hub', icon: Boxes },
  { id: 'window', label: '窗口与外观', description: '显示与皮肤', icon: AppWindow },
  { id: 'runtime', label: '环境与运行', description: 'Profile 与运行时', icon: Globe2 },
  { id: 'tools', label: '开发工具', description: '编辑器', icon: Code2 },
  { id: 'logs', label: '日志与数据', description: '日志与目录', icon: ScrollText }
]

const activeSection = ref<SettingsSectionId>('overview')

const appVersion = window.api.versions.app

const emit = defineEmits<{
  close: []
  'environments-changed': []
}>()

const browserPath = ref('')
const autoforgeHubUrl = ref('')
const hubSession = ref<Awaited<ReturnType<typeof window.autoforge.hub.session>>>({ authenticated: false, persistent: false, user: null })
const pythonPath = ref('')
const pipIndexUrl = ref('')
const runTimeoutSeconds = ref(0)
const externalEditorPath = ref('')
const logLevel = ref<'INFO' | 'WARN' | 'ERROR'>('INFO')
const trayMode = ref(false)
const floatingMode = ref(false)
const globalShortcutEnabled = ref(true)
const globalShortcut = ref(DEFAULT_GLOBAL_SHORTCUT)
const globalShortcutRegistered = ref(true)
const configSaveState = ref<SaveState>('idle')
const browserStatus = ref<BrowserStatusInfo | null>(null)
const pythonStatus = ref<PythonStatusInfo | null>(null)
const detectingPython = ref(false)
const globalPythonDeps = ref<GlobalDependency[]>([])
const globalDepName = ref('')
const globalDepVersion = ref('')
const installingGlobalDep = ref(false)
const loadingGlobalDeps = ref(false)
const windowModeReady = ref(false)
const initialized = ref(false)
const mcpStatus = ref<McpStatus | null>(null)
const mcpClientConfig = ref<McpClientConfig | null>(null)
const mcpBusy = ref(false)
const mcpCopied = ref(false)
const mcpCommandCopied = ref(false)
const mcpCodexCliCopied = ref(false)
const mcpConfigTarget = ref<McpConfigTarget>('codex')
const mcpRotated = ref(false)

const environments = ref<EnvironmentProfile[]>([])
const encryptionAvailable = ref(true)
const editingEnv = ref<EnvironmentProfile | null>(null)
const envVarKey = ref('')
const envVarValue = ref('')
const envSaveState = ref<SaveState>('idle')

let offModeChange: (() => void) | undefined
let offMcpStatus: (() => void) | undefined
let syncingFromEvent = false
let hydrating = false
let configSaveInFlight = false
let configSaveQueued = false
let savedConfigSnapshot = ''
let envSaveTimer: number | undefined
let envSaveInFlight = false
let envSaveQueued = false
let savedEnvSnapshot = ''

const mcpConfigJson = computed(() => {
  const config = mcpClientConfig.value
  if (!config) return ''
  return formatGenericMcpJson(config)
})

const mcpCodexToml = computed(() => {
  const config = mcpClientConfig.value
  return config ? formatCodexMcpToml(config) : ''
})

const mcpCodexAddCommand = computed(() => {
  const config = mcpClientConfig.value
  return config ? formatCodexMcpAddCommand(config) : ''
})

const mcpConfigPayload = computed(() => mcpConfigTarget.value === 'codex' ? mcpCodexToml.value : mcpConfigJson.value)

const mcpStateLabel = computed(() => {
  if (!mcpStatus.value) return '正在读取状态'
  if (mcpStatus.value.running) return '运行中，可连接'
  if (mcpStatus.value.enabled) return '正在启动'
  return '未启用'
})

const mcpStateHint = computed(() => {
  if (!mcpStatus.value) return '正在检查本地 MCP 服务状态'
  if (mcpStatus.value.running) return 'Agent 现在可以通过标准 MCP 访问 Autoforge'
  if (mcpStatus.value.enabled) return '服务正在准备，通常只需要几秒钟'
  return '打开开关后，Agent 才能读取和运行脚本'
})

const mcpEnvironmentLabel = computed(() => {
  if (mcpStatus.value?.appEnv === 'development') return '开发环境'
  if (mcpStatus.value?.appEnv === 'production') return '生产环境'
  return '未确定'
})

const mcpTransportLabel = computed(() => {
  if (mcpStatus.value?.transport === 'named-pipe') return 'Windows 命名管道'
  if (mcpStatus.value?.transport === 'unix-socket') return 'Unix Socket'
  return '等待服务启动'
})

function syncWindowModeFromState(): void {
  if (!props.open || !windowModeReady.value || syncingFromEvent) return
  void window.api.setMode({
    trayMode: trayMode.value,
    floatingMode: floatingMode.value,
    globalShortcutEnabled: globalShortcutEnabled.value,
    globalShortcut: globalShortcut.value
  }).then((mode) => {
    globalShortcutRegistered.value = mode.globalShortcutRegistered
  })
}

watch([trayMode, floatingMode, globalShortcutEnabled, globalShortcut], () => {
  syncWindowModeFromState()
})

async function initializeSettings(): Promise<void> {
  if (initialized.value) return
  hydrating = true
  try {
    const config = await window.autoforge.config.get()
    mcpStatus.value = await window.autoforge.mcp.getStatus()
    mcpClientConfig.value = await window.autoforge.mcp.getClientConfig()
    autoforgeHubUrl.value = config.hub?.url ?? ''
    hubSession.value = await window.autoforge.hub.session()
    browserPath.value = config.browser?.executablePath ?? ''
    pythonPath.value = config.python?.executablePath ?? ''
    pipIndexUrl.value = config.python?.pipIndexUrl ?? ''
    runTimeoutSeconds.value = config.script?.runTimeoutSeconds ?? 0
    externalEditorPath.value = config.externalEditor?.executablePath ?? ''
    logLevel.value = config.logLevel ?? 'INFO'
    trayMode.value = !!config.window?.trayMode
    floatingMode.value = !!config.window?.floatingMode
    globalShortcutEnabled.value = config.window?.globalShortcutEnabled !== false
    globalShortcut.value = config.window?.globalShortcut?.trim() || DEFAULT_GLOBAL_SHORTCUT
    savedConfigSnapshot = JSON.stringify(buildConfigPatch())
    browserStatus.value = await window.autoforge.system.browserStatus()
    pythonStatus.value = await window.autoforge.system.pythonDetect()
    await loadGlobalPythonDeps()
    environments.value = await window.autoforge.env.list()
    encryptionAvailable.value = await window.autoforge.env.encryptionAvailable()
    editingEnv.value = environments.value.find((e) => e.isDefault) ?? environments.value[0] ?? null
    savedEnvSnapshot = editingEnv.value ? environmentSnapshot(editingEnv.value) : ''

    const mode = await window.api.getMode()
    globalShortcutRegistered.value = mode.globalShortcutRegistered

    windowModeReady.value = true
    initialized.value = true
  } finally {
    hydrating = false
  }
}

watch(
  () => props.open,
  async (open) => {
    if (open) {
      await initializeSettings()
      offModeChange?.()
      offModeChange = window.api.onModeChange((mode) => {
        syncingFromEvent = true
        trayMode.value = !!mode.trayMode
        floatingMode.value = !!mode.floatingMode
        globalShortcutEnabled.value = mode.globalShortcutEnabled !== false
        globalShortcut.value = mode.globalShortcut?.trim() || DEFAULT_GLOBAL_SHORTCUT
        globalShortcutRegistered.value = mode.globalShortcutRegistered
        syncingFromEvent = false
      })
      offMcpStatus?.()
      offMcpStatus = window.autoforge.mcp.onStatus((status) => {
        mcpStatus.value = status
      })
    } else {
      offModeChange?.()
      offModeChange = undefined
      offMcpStatus?.()
      offMcpStatus = undefined
    }
  },
  { immediate: true }
)

const saveState = computed<SaveState>(() => {
  if (configSaveState.value === 'saving' || envSaveState.value === 'saving') return 'saving'
  if (configSaveState.value === 'error' || envSaveState.value === 'error') return 'error'
  if (configSaveState.value === 'saved' || envSaveState.value === 'saved') return 'saved'
  return 'idle'
})

const saveStatusLabel = computed(() => {
  if (saveState.value === 'saving') return '正在保存…'
  if (saveState.value === 'error') return '保存失败'
  if (saveState.value === 'saved') return '已自动保存'
  return ''
})

function buildConfigPatch(): Partial<AppConfig> {
  return {
    hub: { url: autoforgeHubUrl.value.trim() || undefined },
    browser: { executablePath: browserPath.value.trim() || undefined },
    python: {
      executablePath: pythonPath.value.trim() || undefined,
      pipIndexUrl: pipIndexUrl.value.trim() || undefined
    },
    script: {
      runTimeoutSeconds: runTimeoutSeconds.value > 0 ? Math.floor(runTimeoutSeconds.value) : undefined
    },
    externalEditor: { executablePath: externalEditorPath.value.trim() || undefined },
    logLevel: logLevel.value
  }
}

async function beginHubAuthorization(): Promise<void> {
  await window.autoforge.hub.beginAuthorization()
}

async function logoutHub(): Promise<void> {
  await window.autoforge.hub.logout()
  hubSession.value = { authenticated: false, persistent: false, user: null }
}

async function openHubProfile(): Promise<void> {
  const url = autoforgeHubUrl.value.trim()
  if (url) await window.autoforge.system.openExternal(new URL('/workspace/profile', url).toString())
}

async function saveConfigNow(): Promise<void> {
  if (!props.open || !initialized.value || hydrating) return
  if (configSaveInFlight) {
    configSaveQueued = true
    return
  }

  const patch = buildConfigPatch()
  const snapshot = JSON.stringify(patch)
  if (snapshot === savedConfigSnapshot) return

  configSaveInFlight = true
  configSaveState.value = 'saving'
  try {
    await window.autoforge.config.set(patch)
    savedConfigSnapshot = snapshot
    configSaveState.value = 'saved'
  } catch (err) {
    configSaveState.value = 'error'
    pushToast({
      type: 'error',
      title: '保存失败',
      message: err instanceof Error ? err.message : '无法保存设置'
    })
  } finally {
    configSaveInFlight = false
    if (configSaveQueued) {
      configSaveQueued = false
      void saveConfigNow()
    }
  }
}

function handleClose(): void {
  void saveConfigNow()
  flushPendingSaves()
  emit('close')
}

onUnmounted(() => {
  flushPendingSaves()
  offModeChange?.()
  offMcpStatus?.()
})

async function toggleMcp(enabled?: boolean): Promise<void> {
  if (!mcpStatus.value || mcpBusy.value) return
  mcpBusy.value = true
  try {
    mcpStatus.value = await window.autoforge.mcp.setEnabled(enabled ?? !mcpStatus.value.enabled)
  } catch (error) {
    pushToast({ type: 'error', title: 'MCP', message: error instanceof Error ? error.message : 'Unable to update MCP status' })
  } finally {
    mcpBusy.value = false
  }
}

async function rotateMcpToken(): Promise<void> {
  if (mcpBusy.value || !mcpStatus.value?.enabled) return
  mcpBusy.value = true
  try {
    mcpStatus.value = await window.autoforge.mcp.rotateToken()
    mcpRotated.value = true
    window.setTimeout(() => { mcpRotated.value = false }, 1800)
  } catch (error) {
    pushToast({ type: 'error', title: 'MCP', message: error instanceof Error ? error.message : 'Unable to rotate token' })
  } finally {
    mcpBusy.value = false
  }
}

async function copyMcpConfig(): Promise<void> {
  if (!mcpConfigPayload.value) return
  try {
    await navigator.clipboard.writeText(mcpConfigPayload.value)
    mcpCopied.value = true
    window.setTimeout(() => { mcpCopied.value = false }, 1800)
  } catch (error) {
    pushToast({ type: 'error', title: 'MCP', message: error instanceof Error ? error.message : 'Unable to copy configuration' })
  }
}

async function copyMcpCommand(): Promise<void> {
  if (!mcpClientConfig.value) return
  try {
    await navigator.clipboard.writeText(mcpClientConfig.value.command)
    mcpCommandCopied.value = true
    window.setTimeout(() => { mcpCommandCopied.value = false }, 1800)
  } catch (error) {
    pushToast({ type: 'error', title: 'MCP', message: error instanceof Error ? error.message : 'Unable to copy command' })
  }
}

async function copyMcpCodexCli(): Promise<void> {
  if (!mcpCodexAddCommand.value) return
  try {
    await navigator.clipboard.writeText(mcpCodexAddCommand.value)
    mcpCodexCliCopied.value = true
    window.setTimeout(() => { mcpCodexCliCopied.value = false }, 1800)
  } catch (error) {
    pushToast({ type: 'error', title: 'MCP', message: error instanceof Error ? error.message : 'Unable to copy Codex command' })
  }
}

function environmentPayload(env: EnvironmentProfile): Partial<EnvironmentProfile> {
  return {
    name: env.name,
    description: env.description,
    variables: Object.fromEntries(Object.entries(env.variables).map(([key, value]) => [key, value ?? ''])),
    isDefault: env.isDefault
  }
}

function environmentSnapshot(env: EnvironmentProfile): string {
  return JSON.stringify(environmentPayload(env))
}

function syncEditingEnv(id?: string): void {
  const targetId = id ?? editingEnv.value?.id
  const next = targetId
    ? environments.value.find((environment) => environment.id === targetId) ?? null
    : environments.value[0] ?? null
  editingEnv.value = next
  savedEnvSnapshot = next ? environmentSnapshot(next) : ''
}

function selectEnv(id: string): void {
  if (editingEnv.value?.id !== id) {
    flushEnvironmentSave()
    syncEditingEnv(id)
    envSaveState.value = 'idle'
  }
}

async function saveEnvironmentNow(): Promise<void> {
  const current = editingEnv.value
  if (!current || !initialized.value || hydrating || !environmentReadable(current)) return
  if (envSaveInFlight) {
    envSaveQueued = true
    return
  }

  const env = toRaw(current)
  const envId = env.id
  const payload = environmentPayload(env)
  const snapshot = JSON.stringify(payload)
  if (snapshot === savedEnvSnapshot) return

  envSaveInFlight = true
  envSaveState.value = 'saving'
  try {
    const updated = await window.autoforge.env.update(envId, payload)
    if (!updated) throw new Error('无法更新环境配置')
    savedEnvSnapshot = snapshot
    environments.value = await window.autoforge.env.list()
    const latest = editingEnv.value
    if (latest?.id === envId && environmentSnapshot(latest) === snapshot) {
      syncEditingEnv(envId)
    }
    emit('environments-changed')
    envSaveState.value = 'saved'
  } catch (err) {
    envSaveState.value = 'error'
    pushToast({
      type: 'error',
      title: '保存失败',
      message: err instanceof Error ? err.message : '无法保存环境'
    })
  } finally {
    envSaveInFlight = false
    if (envSaveQueued) {
      envSaveQueued = false
      void saveEnvironmentNow()
    }
  }
}

function scheduleEnvironmentSave(): void {
  if (!initialized.value || hydrating || !editingEnv.value) return
  if (envSaveTimer !== undefined) window.clearTimeout(envSaveTimer)
  envSaveTimer = window.setTimeout(() => {
    envSaveTimer = undefined
    void saveEnvironmentNow()
  }, 400)
}

function flushEnvironmentSave(): void {
  if (envSaveTimer !== undefined) {
    window.clearTimeout(envSaveTimer)
    envSaveTimer = undefined
  }
  if (editingEnv.value && environmentSnapshot(editingEnv.value) !== savedEnvSnapshot) {
    void saveEnvironmentNow()
  }
}

function flushPendingSaves(): void {
  flushEnvironmentSave()
}

watch(
  editingEnv,
  () => {
    if (!initialized.value || hydrating || !editingEnv.value) return
    if (environmentSnapshot(editingEnv.value) === savedEnvSnapshot) return
    scheduleEnvironmentSave()
  },
  { deep: true }
)

async function createEnv(): Promise<void> {
  flushEnvironmentSave()
  const env = await window.autoforge.env.create({
    name: `环境 ${environments.value.length + 1}`,
    variables: {},
    isDefault: false
  })
  environments.value = await window.autoforge.env.list()
  syncEditingEnv(env.id)
  emit('environments-changed')
  envSaveState.value = 'saved'
}

async function deleteEnv(id: string): Promise<void> {
  flushEnvironmentSave()
  const env = environments.value.find((e) => e.id === id)
  const confirmed = await askConfirm({
    title: '删除环境',
    message: env
      ? `确定删除环境「${env.name}」？关联的脚本将回退到默认环境配置。`
      : '确定删除此环境？',
    confirmLabel: '删除',
    variant: 'danger'
  })
  if (!confirmed) return
  await window.autoforge.env.delete(id)
  environments.value = await window.autoforge.env.list()
  syncEditingEnv()
  emit('environments-changed')
  envSaveState.value = 'saved'
}

function addEnvVar(): void {
  if (!editingEnv.value || !environmentReadable(editingEnv.value) || !envVarKey.value.trim()) return
  editingEnv.value.variables[envVarKey.value.trim()] = envVarValue.value
  envVarKey.value = ''
  envVarValue.value = ''
}

function removeEnvVar(key: string): void {
  if (!editingEnv.value || !environmentReadable(editingEnv.value)) return
  delete editingEnv.value.variables[key]
}

async function openUserDataDir(): Promise<void> {
  const path = await window.autoforge.system.userDataPath()
  await window.autoforge.system.openPath(path)
}

async function browseExternalEditor(): Promise<void> {
  const path = await window.autoforge.system.pickExternalEditor()
  if (path) externalEditorPath.value = path
}

async function browsePython(): Promise<void> {
  const path = await window.autoforge.system.pickPython()
  if (path) pythonPath.value = path
}

async function detectPython(): Promise<void> {
  detectingPython.value = true
  try {
    if (pythonPath.value.trim()) {
      await saveConfigNow()
    }
    pythonStatus.value = await window.autoforge.system.pythonDetect()
  } finally {
    detectingPython.value = false
  }
}

async function loadGlobalPythonDeps(): Promise<void> {
  loadingGlobalDeps.value = true
  try {
    globalPythonDeps.value = await window.autoforge.deps.listGlobal('python')
  } catch (err) {
    pushToast({
      type: 'error',
      title: '加载失败',
      message: err instanceof Error ? err.message : '无法加载全局 Python 依赖'
    })
  } finally {
    loadingGlobalDeps.value = false
  }
}

async function installGlobalPythonDep(): Promise<void> {
  const name = globalDepName.value.trim()
  if (!name) return
  installingGlobalDep.value = true
  try {
    const result = await window.autoforge.deps.installGlobal(
      name,
      globalDepVersion.value.trim() || undefined,
      'python'
    )
    if (!result.ok) {
      pushToast({
        type: 'error',
        title: '安装失败',
        message: result.stderr || result.stdout || 'pip install 失败'
      })
      return
    }
    globalDepName.value = ''
    globalDepVersion.value = ''
    await loadGlobalPythonDeps()
    pushToast({ type: 'success', title: '已安装', message: name })
  } catch (err) {
    pushToast({
      type: 'error',
      title: '安装失败',
      message: err instanceof Error ? err.message : '无法安装依赖'
    })
  } finally {
    installingGlobalDep.value = false
  }
}

async function removeGlobalPythonDep(name: string): Promise<void> {
  const confirmed = await askConfirm({
    title: '移除全局依赖',
    message: `确定从全局 Python 环境中移除「${name}」？`,
    confirmLabel: '移除',
    variant: 'danger'
  })
  if (!confirmed) return
  installingGlobalDep.value = true
  try {
    const result = await window.autoforge.deps.removeGlobal(name, 'python')
    if (!result.ok) {
      pushToast({
        type: 'error',
        title: '移除失败',
        message: result.stderr || result.stdout || '操作失败'
      })
      return
    }
    await loadGlobalPythonDeps()
    pushToast({ type: 'success', title: '已移除', message: name })
  } catch (err) {
    pushToast({
      type: 'error',
      title: '移除失败',
      message: err instanceof Error ? err.message : '无法移除依赖'
    })
  } finally {
    installingGlobalDep.value = false
  }
}
</script>

<template>
  <AppFeatureModal
    :open="open"
    :inline="inline"
    max-width="5xl"
    aria-labelledby="settings-modal-title"
    @close="handleClose"
  >
    <div class="settings-modal-shell flex flex-col min-h-0 overflow-hidden" :class="inline && 'settings-modal-shell--inline'">
      <div class="relative flex items-center justify-between gap-4 px-6 py-4 border-b sb-border-subtle flex-shrink-0 settings-modal-header overflow-hidden">
        <div
          class="absolute inset-x-0 top-0 h-px pointer-events-none"
          style="background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--sb-accent-solid) 50%, transparent), transparent)"
          aria-hidden="true"
        />
        <div class="flex items-start gap-3 min-w-0">
          <div class="w-9 h-9 rounded-lg sb-bg-inset border sb-border-subtle flex items-center justify-center flex-shrink-0">
            <Settings class="w-4 h-4 text-[var(--sb-accent-solid)]" :stroke-width="1.5" />
          </div>
          <div class="min-w-0">
            <h1 id="settings-modal-title" class="text-[15px] font-semibold sb-text-primary tracking-tight">设置</h1>
            <p class="text-[11px] sb-text-muted mt-0.5">外观、运行环境与环境 Profile</p>
          </div>
        </div>
        <div class="flex items-center gap-3 flex-shrink-0">
          <span v-if="saveStatusLabel" class="settings-save-status" aria-live="polite">
            <span class="settings-save-status__dot" :class="`is-${saveState}`" aria-hidden="true" />
            {{ saveStatusLabel }}
          </span>
          <button
            type="button"
            class="w-8 h-8 flex items-center justify-center rounded-md sb-text-muted hover:sb-text-secondary sb-bg-hover"
            title="关闭"
            @click="handleClose"
          >
            <X class="w-4 h-4" :stroke-width="1.5" />
          </button>
        </div>
      </div>

      <div class="settings-layout flex-1 min-h-0">
        <nav class="settings-nav sb-bg-surface" aria-label="设置分类">
          <button
            v-for="section in SETTINGS_SECTIONS"
            :key="section.id"
            type="button"
            class="settings-nav-item"
            :class="{ 'is-active': activeSection === section.id }"
            :aria-current="activeSection === section.id ? 'page' : undefined"
            @click="activeSection = section.id"
          >
            <component :is="section.icon" class="settings-nav-item__icon" :stroke-width="1.7" aria-hidden="true" />
            <span class="min-w-0">
              <span class="settings-nav-item__label">{{ section.label }}</span>
              <span class="settings-nav-item__description">{{ section.description }}</span>
            </span>
          </button>
        </nav>

        <div class="settings-content overflow-y-auto min-h-0">
          <div class="settings-content-inner">
            <template v-if="activeSection === 'overview'">
              <section class="settings-section space-y-3">
                <div class="settings-section-heading">
                  <div>
                    <p class="settings-eyebrow">概览</p>
                    <h2 class="settings-section-title">了解 Autoforge</h2>
                  </div>
                  <span class="settings-section-index">01</span>
                </div>
                <div class="rounded-lg border sb-border sb-bg-surface px-4 py-3 flex items-center justify-between gap-4">
                  <div class="min-w-0">
                    <p class="text-[13px] sb-text-secondary">Autoforge</p>
                    <p class="text-[11px] sb-text-faint mt-0.5">本机自动化脚本锻造与管理桌面应用</p>
                  </div>
                  <span class="text-[13px] font-mono sb-text-primary shrink-0">v{{ appVersion }}</span>
                </div>
              </section>

              <section class="settings-section space-y-3">
                <div>
                  <p class="settings-eyebrow">连接</p>
                  <h2 class="settings-section-title">AutoforgeHub</h2>
                </div>
                <p class="text-[11px] sb-text-faint">配置后可从侧边栏直接进入 AutoforgeHub。</p>
                <div class="rounded-lg border sb-border sb-bg-surface px-4 py-3 space-y-2">
                  <div v-if="hubSession.authenticated" class="flex items-center justify-between gap-3">
                    <div class="min-w-0"><p class="text-[13px] sb-text-secondary truncate">{{ hubSession.user?.displayName }}</p><p class="text-[11px] sb-text-faint truncate">{{ hubSession.user?.email }} · {{ hubSession.user?.teamCount }} 个团队</p></div>
                    <div class="flex gap-2"><button type="button" class="text-[11px] sb-text-muted hover:sb-text-secondary" @click="openHubProfile">管理账户</button><button type="button" class="text-[11px] text-rose-500" @click="logoutHub">退出</button></div>
                  </div>
                  <button v-else type="button" class="text-[12px] sb-text-primary hover:text-[var(--sb-accent-solid)]" @click="beginHubAuthorization">使用 AutoforgeHub 登录</button>
                  <p class="text-[10px] sb-text-faint">更改地址会退出当前桌面端会话。</p>
                </div>
                <div>
                  <label class="text-[12px] sb-text-muted">AutoforgeHub 地址</label>
                  <input
                    v-model="autoforgeHubUrl"
                    type="url"
                    placeholder="如 https://hub.example.com"
                    class="mt-1 w-full h-9 px-3 rounded-lg sb-input border text-[13px] font-mono outline-none"
                    @blur="saveConfigNow"
                  />
                  <p class="mt-1 text-[11px] sb-text-faint">支持 http:// 和 https:// 地址。</p>
                </div>
              </section>
            </template>

            <template v-else-if="activeSection === 'mcp'">
              <section class="mcp-intro">
                <div class="mcp-intro__copy">
                  <p class="settings-eyebrow">本地智能体接入</p>
                  <h2 class="mcp-intro__title">让 Agent 帮你操作 Autoforge</h2>
                  <p class="mcp-intro__description">通过标准 MCP 协议，让 Codex、Claude、Cursor 等 Agent 安全地读取、编辑和运行你的脚本。</p>
                </div>
                <div class="mcp-intro__badge" aria-hidden="true">
                  <Terminal class="w-5 h-5" :stroke-width="1.6" />
                  <span>STDIO</span>
                </div>
              </section>

              <section class="settings-section mcp-section space-y-3">
                <div class="settings-section-heading">
                  <div>
                    <p class="settings-eyebrow">连接状态</p>
                    <h2 class="settings-section-title">MCP 服务</h2>
                  </div>
                  <span class="settings-section-index">01</span>
                </div>

                <div
                  class="mcp-status-card"
                  :class="{ 'is-ready': mcpStatus?.running, 'is-starting': mcpStatus?.enabled && !mcpStatus?.running }"
                >
                  <div class="mcp-status-card__top">
                    <div class="mcp-status-card__identity">
                      <div class="mcp-status-card__icon" aria-hidden="true">
                        <CheckCircle2 v-if="mcpStatus?.running" class="w-5 h-5" :stroke-width="1.7" />
                        <Code2 v-else class="w-5 h-5" :stroke-width="1.7" />
                      </div>
                      <div>
                        <p class="mcp-status-card__label">服务状态</p>
                        <h3 class="mcp-status-card__title">{{ mcpStateLabel }}</h3>
                        <p class="mcp-status-card__hint">{{ mcpStateHint }}</p>
                      </div>
                    </div>
                    <label class="mcp-toggle" :class="{ 'is-disabled': mcpBusy || !mcpStatus }">
                      <span class="sr-only">启用本地 MCP</span>
                      <input
                        v-if="mcpStatus"
                        :checked="mcpStatus.enabled"
                        type="checkbox"
                        :disabled="mcpBusy"
                        @change="toggleMcp(($event.target as HTMLInputElement).checked)"
                      />
                      <span class="mcp-toggle__track" aria-hidden="true"><span class="mcp-toggle__thumb" /></span>
                    </label>
                  </div>

                  <div v-if="mcpStatus" class="mcp-status-grid">
                    <div class="mcp-status-metric">
                      <span>运行环境</span>
                      <strong>{{ mcpEnvironmentLabel }}</strong>
                    </div>
                    <div class="mcp-status-metric">
                      <span>连接方式</span>
                      <strong>{{ mcpTransportLabel }}</strong>
                    </div>
                    <div class="mcp-status-metric">
                      <span>当前连接</span>
                      <strong>{{ mcpStatus.connectionCount }} 个</strong>
                    </div>
                  </div>

                  <div v-if="mcpStatus?.endpoint" class="mcp-endpoint">
                    <span>本地端点</span>
                    <code>{{ mcpStatus.endpoint }}</code>
                  </div>
                </div>
                <p class="mcp-status-note"><ShieldCheck class="w-3.5 h-3.5" :stroke-width="1.7" />仅允许本机连接；关闭服务会断开现有 Agent 连接。</p>
              </section>

              <section class="settings-section mcp-section space-y-3">
                <div class="settings-section-heading">
                  <div>
                    <p class="settings-eyebrow">快速接入</p>
                    <h2 class="settings-section-title">按 3 步完成配置</h2>
                  </div>
                  <span class="settings-section-index">02</span>
                </div>
                <div class="mcp-guide-grid">
                  <article class="mcp-guide-card">
                    <span class="mcp-guide-card__number">01</span>
                    <div>
                      <h3>开启 MCP</h3>
                      <p>打开上方开关，保持 Autoforge 在后台运行。</p>
                    </div>
                  </article>
                  <article class="mcp-guide-card">
                    <span class="mcp-guide-card__number">02</span>
                    <div>
                      <h3>复制配置</h3>
                      <p>选择客户端，复制对应的 Codex TOML、安装命令或通用 JSON。</p>
                    </div>
                  </article>
                  <article class="mcp-guide-card">
                    <span class="mcp-guide-card__number">03</span>
                    <div>
                      <h3>开始使用</h3>
                      <p>新建 Agent 会话后，即可查询或运行 Autoforge 脚本。</p>
                    </div>
                  </article>
                </div>
              </section>

              <section class="settings-section mcp-section space-y-3">
                <div class="settings-section-heading">
                  <div>
                    <p class="settings-eyebrow">Agent 配置</p>
                    <h2 class="settings-section-title">复制配置到你的客户端</h2>
                  </div>
                  <span class="settings-section-index">03</span>
                </div>
                <div class="mcp-client-tabs" role="tablist" aria-label="MCP 客户端类型">
                  <button
                    type="button"
                    role="tab"
                    :aria-selected="mcpConfigTarget === 'codex'"
                    :class="{ 'is-active': mcpConfigTarget === 'codex' }"
                    @click="mcpConfigTarget = 'codex'"
                  >
                    Codex
                  </button>
                  <button
                    type="button"
                    role="tab"
                    :aria-selected="mcpConfigTarget === 'generic'"
                    :class="{ 'is-active': mcpConfigTarget === 'generic' }"
                    @click="mcpConfigTarget = 'generic'"
                  >
                    Claude / Cursor
                  </button>
                </div>
                <div v-if="mcpClientConfig" class="mcp-config-card">
                  <div class="mcp-config-card__header">
                    <div>
                      <p class="mcp-config-card__eyebrow">{{ mcpConfigTarget === 'codex' ? 'Codex MCP 配置' : '标准 MCP JSON 配置' }}</p>
                      <h3>Autoforge MCP</h3>
                      <p>{{ mcpConfigTarget === 'codex' ? '适用于 Codex App、CLI 和 IDE 扩展。' : '适用于 Claude Desktop、Cursor 等使用 mcpServers JSON 的客户端。' }}</p>
                    </div>
                    <button type="button" class="mcp-copy-button" @click="copyMcpConfig">
                      <Check v-if="mcpCopied" class="w-3.5 h-3.5" :stroke-width="1.8" />
                      <Copy v-else class="w-3.5 h-3.5" :stroke-width="1.6" />
                      {{ mcpCopied ? '已复制配置' : mcpConfigTarget === 'codex' ? '复制 Codex TOML' : '复制 JSON 配置' }}
                    </button>
                  </div>

                  <div v-if="mcpConfigTarget === 'codex'" class="mcp-codex-warning">
                    <strong>命令和参数必须分开填写</strong>
                    <p>“启动命令”只能填写下方的可执行文件；每个启动参数必须单独占一项。不要填写成 <code>npm run mcp</code> 或 <code>--app-env development</code>。</p>
                  </div>

                  <div class="mcp-config-field">
                    <div class="mcp-config-field__heading">
                      <span>启动命令</span>
                      <button type="button" class="mcp-inline-action" @click="copyMcpCommand">
                        {{ mcpCommandCopied ? '已复制' : '复制可执行文件' }}
                      </button>
                    </div>
                    <code class="mcp-code-line">{{ mcpClientConfig.command }}</code>
                  </div>

                  <div class="mcp-config-field">
                    <div class="mcp-config-field__heading"><span>启动参数</span><span class="mcp-config-field__hint">自动生成，无需修改</span></div>
                    <div class="mcp-args-list">
                      <code v-for="(argument, index) in mcpClientConfig.args" :key="`${index}-${argument}`"><span>{{ index + 1 }}</span>{{ argument }}</code>
                    </div>
                  </div>

                  <div v-if="mcpConfigTarget === 'codex'" class="mcp-config-field">
                    <div class="mcp-config-field__heading">
                      <span>Codex CLI 快速安装</span>
                      <button type="button" class="mcp-inline-action" @click="copyMcpCodexCli">
                        {{ mcpCodexCliCopied ? '已复制' : '复制安装命令' }}
                      </button>
                    </div>
                    <code class="mcp-code-line">{{ mcpCodexAddCommand }}</code>
                    <p class="mcp-field-explanation">在终端执行一次即可写入 Codex 配置；已有同名配置时请先移除旧配置。</p>
                  </div>

                  <div class="mcp-config-field mcp-env-field">
                    <div class="mcp-config-field__heading"><span>环境变量</span><span class="mcp-config-field__hint">无需填写</span></div>
                    <p>连接令牌由 Autoforge 在本机运行时自动发现，不会写入配置文件。</p>
                  </div>

                  <details class="mcp-json-details">
                    <summary>
                      <span>{{ mcpConfigTarget === 'codex' ? '查看完整 Codex TOML' : '查看完整 JSON' }}</span>
                      <ChevronDown class="mcp-json-details__icon w-4 h-4" :stroke-width="1.5" />
                    </summary>
                    <pre>{{ mcpConfigPayload }}</pre>
                  </details>

                  <div class="mcp-config-card__footer">
                    <p><ShieldCheck class="w-3.5 h-3.5" :stroke-width="1.7" />安全令牌只存在于本机运行时，不需要手动填写或分享。</p>
                    <button type="button" class="mcp-rotate-button" :disabled="mcpBusy || !mcpStatus?.enabled" @click="rotateMcpToken">
                      {{ mcpRotated ? '令牌已更新' : '轮换安全令牌' }}
                    </button>
                  </div>
                </div>
              </section>

              <section class="mcp-help-card">
                <div class="mcp-help-card__icon" aria-hidden="true"><Code2 class="w-4 h-4" :stroke-width="1.6" /></div>
                <div>
                  <h3>为什么会看到新的 adapter 进程？</h3>
                  <p>Codex 的 stdio 模式会为每个 Codex 会话启动一个轻量 adapter，这是正常行为，但不应打开新的 Autoforge 窗口。若窗口反复出现，请删除旧配置并使用上方 Codex TOML 或 CLI 命令重新接入。</p>
                </div>
              </section>
            </template>

            <template v-else-if="activeSection === 'models'">
              <ModelProfilesView :active="activeSection === 'models'" />
            </template>

            <template v-else-if="activeSection === 'agents'">
              <LocalAgentClisView :active="activeSection === 'agents'" />
            </template>

            <template v-else-if="activeSection === 'window'">
              <section class="settings-section space-y-3">
                <div class="settings-section-heading">
                  <div>
                    <p class="settings-eyebrow">工作台</p>
                    <h2 class="settings-section-title">窗口行为</h2>
                  </div>
                  <span class="settings-section-index">02</span>
                </div>
                <p class="text-[11px] sb-text-faint">托盘模式适合后台常驻；悬浮球可自由拖动并快速唤起主界面；快捷键可在任意应用中打开主窗口。</p>
                <div class="rounded-lg border sb-border sb-bg-surface p-4 space-y-3">
                  <label class="flex items-start gap-2 text-[13px] sb-text-secondary cursor-pointer">
                    <input v-model="trayMode" type="checkbox" class="rounded mt-0.5" />
                    <span>
                      托盘模式
                      <span class="block text-[11px] sb-text-faint mt-0.5">关闭窗口时隐藏到系统托盘，程序继续在后台运行</span>
                    </span>
                  </label>
                  <label class="flex items-start gap-2 text-[13px] sb-text-secondary cursor-pointer">
                    <input v-model="floatingMode" type="checkbox" class="rounded mt-0.5" />
                    <span>
                      悬浮球
                      <span class="block text-[11px] sb-text-faint mt-0.5">在桌面显示圆形悬浮球，可拖动到任意位置，点击打开主界面；标题栏也可快速开关</span>
                    </span>
                  </label>
                  <label class="flex items-start gap-2 text-[13px] sb-text-secondary cursor-pointer">
                    <input v-model="globalShortcutEnabled" type="checkbox" class="rounded mt-0.5" />
                    <span>
                      全局快捷键
                      <span class="block text-[11px] sb-text-faint mt-0.5">在任意应用中按下快捷键，快速显示主界面</span>
                    </span>
                  </label>
                  <div v-if="globalShortcutEnabled" class="pl-6 space-y-2">
                    <label class="block text-[12px] sb-text-muted">快捷键组合</label>
                    <ShortcutRecorder v-model="globalShortcut" />
                    <p class="text-[11px] sb-text-faint">点击输入框后按下新的组合键；按 Esc 取消录制</p>
                    <p v-if="!globalShortcutRegistered" class="text-[11px] text-amber-400">
                      当前快捷键无法注册，可能已被其他程序占用，请尝试其他组合
                    </p>
                  </div>
                </div>
              </section>

              <section class="settings-section space-y-3">
                <div>
                  <p class="settings-eyebrow">氛围</p>
                  <h2 class="settings-section-title">外观皮肤</h2>
                </div>
                <p class="text-[11px] sb-text-faint">选择整体配色风格；标题栏太阳 / 月亮图标可在同系列深浅皮肤间快速切换</p>
                <SkinPicker />
              </section>
            </template>

            <template v-else-if="activeSection === 'runtime'">
              <section class="settings-section space-y-3">
                <div class="settings-section-heading">
                  <div>
                    <p class="settings-eyebrow">运行时</p>
                    <h2 class="settings-section-title">环境 Profile</h2>
                  </div>
                  <div class="flex items-center gap-3">
                    <span class="settings-section-index">03</span>
                    <button type="button" class="flex items-center gap-1 text-[12px] sb-text-muted hover:sb-text-secondary" @click="createEnv">
                      <Plus class="w-3.5 h-3.5" :stroke-width="1.5" />
                      新建
                    </button>
                  </div>
                </div>
                <p class="text-[11px] sb-text-faint">创建开发 / 测试 / 生产等环境，供脚本通过 ctx.env 读取。填写常用片段可使用标题栏「小记」快速填入输入框。</p>

                <div class="flex gap-2 flex-wrap">
                  <button
                    v-for="env in environments"
                    :key="env.id"
                    type="button"
                    class="px-3 py-1.5 rounded-lg text-[12px] border transition-colors"
                    :class="editingEnv?.id === env.id ? 'sb-bg-inset sb-border sb-text-primary' : 'sb-border sb-text-muted hover:border-[var(--sb-text-faint)]'"
                    @click="selectEnv(env.id)"
                  >
                    {{ env.name }}
                    <span v-if="env.isDefault" class="sb-text-faint ml-1">(默认)</span>
                  </button>
                </div>

                <div v-if="editingEnv" class="rounded-lg border sb-border sb-bg-surface p-4 space-y-3">
                  <div>
                    <label class="text-[12px] sb-text-muted">名称</label>
                    <input v-model="editingEnv.name" class="mt-1 w-full h-9 px-3 rounded-lg sb-input border text-[13px] outline-none" :disabled="!environmentReadable(editingEnv)" />
                  </div>
                  <label class="flex items-center gap-2 text-[12px] sb-text-muted">
                    <input v-model="editingEnv.isDefault" type="checkbox" class="rounded" :disabled="!environmentReadable(editingEnv)" />
                    设为默认环境
                  </label>

                  <div>
                    <label class="text-[12px] sb-text-muted">环境变量</label>
                    <p v-if="environmentEncryptionNotice(encryptionAvailable)" class="mt-1 text-[12px] text-amber-600">
                      {{ environmentEncryptionNotice(encryptionAvailable) }}
                    </p>
                    <p v-if="editingEnv && !environmentReadable(editingEnv)" class="mt-2 text-[12px] text-rose-500">此环境的变量无法读取</p>
                    <div v-if="environmentReadable(editingEnv)" class="mt-2 space-y-1.5">
                      <div v-for="(val, key) in editingEnv.variables" :key="key" class="flex items-center gap-2">
                        <span class="text-[12px] font-mono sb-text-muted flex-1 truncate">{{ key }}</span>
                        <span class="text-[12px] sb-text-faint flex-1 truncate">{{ val ? '••••' : '(空)' }}</span>
                        <button type="button" class="sb-text-faint hover:text-red-400" title="移除变量" @click="removeEnvVar(String(key))">
                          <Trash2 class="w-3.5 h-3.5" :stroke-width="1.5" />
                        </button>
                      </div>
                    </div>
                    <div class="mt-2 flex gap-2">
                      <input v-model="envVarKey" placeholder="KEY" class="flex-1 h-8 px-3 rounded-lg sb-input border text-[12px] font-mono outline-none" :disabled="!environmentReadable(editingEnv)" />
                      <input v-model="envVarValue" placeholder="VALUE" class="flex-1 h-8 px-3 rounded-lg sb-input border text-[12px] outline-none" :disabled="!environmentReadable(editingEnv)" />
                      <button type="button" class="h-8 px-3 rounded-lg sb-bg-inset sb-text-secondary text-[12px]" :disabled="!environmentReadable(editingEnv)" @click="addEnvVar">添加</button>
                    </div>
                  </div>

                  <div class="flex items-center justify-end">
                    <button
                      v-if="environments.length > 1"
                      type="button"
                      class="h-8 px-4 rounded-lg text-red-400 text-[12px] border sb-border"
                      @click="deleteEnv(editingEnv.id)"
                    >
                      删除环境
                    </button>
                  </div>
                </div>
              </section>

              <section class="settings-section space-y-3">
                <div>
                  <p class="settings-eyebrow">浏览器</p>
                  <h2 class="settings-section-title">浏览器（SDK 使用）</h2>
                </div>
                <div v-if="browserStatus" class="rounded-lg border sb-border sb-bg-surface p-3 space-y-2">
                  <div class="flex items-center gap-2 text-[12px]">
                    <CheckCircle2 v-if="browserStatus.bundled" class="w-3.5 h-3.5 text-emerald-400" :stroke-width="1.5" />
                    <XCircle v-else class="w-3.5 h-3.5 text-amber-400" :stroke-width="1.5" />
                    <span :class="browserStatus.bundled ? 'text-emerald-400' : 'text-amber-400'">
                      {{ browserStatus.bundled ? '内置 Chromium 已就绪' : '未检测到内置 Chromium' }}
                    </span>
                  </div>
                </div>
                <div>
                  <label class="text-[12px] sb-text-muted">浏览器路径（可选）</label>
                  <input
                    v-model="browserPath"
                    placeholder="留空自动检测"
                    class="mt-1 w-full h-9 px-3 rounded-lg sb-input border text-[13px] font-mono outline-none"
                    @blur="saveConfigNow"
                  />
                  <p class="mt-1 text-[11px] sb-text-faint">无头模式请在各脚本的详情面板或 autoforge.json 中单独配置</p>
                </div>
              </section>

              <section class="settings-section space-y-3">
                <div>
                  <p class="settings-eyebrow">脚本执行</p>
                  <h2 class="settings-section-title">Python</h2>
                </div>
                <div v-if="pythonStatus" class="rounded-lg border sb-border sb-bg-surface p-3 space-y-2">
                  <div class="flex items-center gap-2 text-[12px]">
                    <CheckCircle2 v-if="pythonStatus.found" class="w-3.5 h-3.5 text-emerald-400" :stroke-width="1.5" />
                    <XCircle v-else class="w-3.5 h-3.5 text-amber-400" :stroke-width="1.5" />
                    <span :class="pythonStatus.found ? 'text-emerald-400' : 'text-amber-400'">
                      {{
                        pythonStatus.found
                          ? `Python ${pythonStatus.version} · ${pythonStatus.executable}`
                          : `未检测到 Python ${pythonStatus.minVersion}+`
                      }}
                    </span>
                  </div>
                  <p v-if="pythonStatus.error && !pythonStatus.found" class="text-[11px] text-amber-400/90">
                    {{ pythonStatus.error }}
                  </p>
                </div>
                <div>
                  <label class="text-[12px] sb-text-muted">Python 路径（可选）</label>
                  <div class="mt-1 flex gap-2">
                    <input
                      v-model="pythonPath"
                      placeholder="留空自动检测本机 Python"
                      class="flex-1 min-w-0 h-9 px-3 rounded-lg sb-input border text-[13px] font-mono outline-none"
                      @blur="saveConfigNow"
                    />
                    <button
                      type="button"
                      class="h-9 px-3 rounded-lg text-[12px] sb-text-muted border sb-border hover:sb-text-secondary hover:sb-bg-hover transition-colors flex-shrink-0"
                      @click="browsePython"
                    >
                      浏览…
                    </button>
                    <button
                      type="button"
                      class="h-9 px-3 rounded-lg text-[12px] sb-text-muted border sb-border hover:sb-text-secondary hover:sb-bg-hover transition-colors flex-shrink-0 disabled:opacity-50"
                      :disabled="detectingPython"
                      @click="detectPython"
                    >
                      检测
                    </button>
                  </div>
                  <p class="mt-1 text-[11px] sb-text-faint">Python 脚本在独立子进程中运行，需本机安装 Python 3.9+</p>
                </div>
                <div>
                  <label class="text-[12px] sb-text-muted">pip 镜像源（可选）</label>
                  <input
                    v-model="pipIndexUrl"
                    placeholder="如 https://pypi.tuna.tsinghua.edu.cn/simple"
                    class="mt-1 w-full h-9 px-3 rounded-lg sb-input border text-[13px] font-mono outline-none"
                    @blur="saveConfigNow"
                  />
                  <p class="mt-1 text-[11px] sb-text-faint">用于脚本依赖与全局 Python 依赖安装，留空使用 PyPI 默认源</p>
                </div>
                <div>
                  <label class="text-[12px] sb-text-muted">运行超时（秒）</label>
                  <input
                    v-model.number="runTimeoutSeconds"
                    type="number"
                    min="0"
                    step="1"
                    placeholder="0 表示不限制"
                    class="mt-1 w-full h-9 px-3 rounded-lg sb-input border text-[13px] outline-none"
                    @blur="saveConfigNow"
                  />
                  <p class="mt-1 text-[11px] sb-text-faint">JS 与 Python 脚本共用；超时后自动停止运行</p>
                </div>
                <div class="rounded-lg border sb-border sb-bg-surface p-4 space-y-3">
                  <div class="flex items-center justify-between gap-2">
                    <div>
                      <p class="text-[13px] sb-text-secondary">全局 Python 依赖</p>
                      <p class="text-[11px] sb-text-faint mt-0.5">安装至 userData/runtime-python，所有 Python 脚本共享</p>
                    </div>
                    <button
                      type="button"
                      class="text-[12px] sb-text-muted hover:sb-text-secondary disabled:opacity-50"
                      :disabled="loadingGlobalDeps || installingGlobalDep"
                      @click="loadGlobalPythonDeps"
                    >
                      刷新
                    </button>
                  </div>
                  <div v-if="loadingGlobalDeps" class="text-[12px] sb-text-faint">加载中…</div>
                  <div v-else-if="!globalPythonDeps.length" class="text-[12px] sb-text-faint">尚未安装全局依赖</div>
                  <div v-else class="space-y-1.5">
                    <div v-for="dep in globalPythonDeps" :key="dep.name" class="flex items-center gap-2 text-[12px]">
                      <span class="font-mono sb-text-secondary flex-1 truncate">{{ dep.name }}</span>
                      <span class="sb-text-faint truncate max-w-[40%]">{{ dep.version }}</span>
                      <button
                        type="button"
                        class="sb-text-faint hover:text-red-400 disabled:opacity-50"
                        :disabled="installingGlobalDep"
                        :title="`移除 ${dep.name}`"
                        @click="removeGlobalPythonDep(dep.name)"
                      >
                        <Trash2 class="w-3.5 h-3.5" :stroke-width="1.5" />
                      </button>
                    </div>
                  </div>
                  <div class="flex gap-2">
                    <input
                      v-model="globalDepName"
                      placeholder="包名，如 requests"
                      class="flex-1 h-8 px-3 rounded-lg sb-input border text-[12px] font-mono outline-none"
                    />
                    <input
                      v-model="globalDepVersion"
                      placeholder="版本（可选）"
                      class="flex-1 h-8 px-3 rounded-lg sb-input border text-[12px] font-mono outline-none"
                    />
                    <button
                      type="button"
                      class="h-8 px-3 rounded-lg sb-bg-inset sb-text-secondary text-[12px] disabled:opacity-50"
                      :disabled="installingGlobalDep || !globalDepName.trim()"
                      @click="installGlobalPythonDep"
                    >
                      {{ installingGlobalDep ? '安装中…' : '安装' }}
                    </button>
                  </div>
                </div>
              </section>
            </template>

            <template v-else-if="activeSection === 'tools'">
              <section class="settings-section space-y-3">
                <div class="settings-section-heading">
                  <div>
                    <p class="settings-eyebrow">编辑体验</p>
                    <h2 class="settings-section-title">外部编辑器</h2>
                  </div>
                  <span class="settings-section-index">04</span>
                </div>
                <p class="text-[11px] sb-text-faint">在脚本详情「编辑」页点击「外部编辑器」时，用所选程序打开脚本工作区目录（如 VS Code、Cursor、WebStorm）。</p>
                <div>
                  <label class="text-[12px] sb-text-muted">编辑器路径</label>
                  <div class="mt-1 flex gap-2">
                    <input
                      v-model="externalEditorPath"
                      placeholder="留空则在首次使用时选择"
                      class="flex-1 min-w-0 h-9 px-3 rounded-lg sb-input border text-[13px] font-mono outline-none"
                      @blur="saveConfigNow"
                    />
                    <button
                      type="button"
                      class="h-9 px-3 rounded-lg text-[12px] sb-text-muted border sb-border hover:sb-text-secondary hover:sb-bg-hover transition-colors flex-shrink-0"
                      @click="browseExternalEditor"
                    >
                      浏览…
                    </button>
                  </div>
                </div>
              </section>
            </template>

            <template v-else>
              <section class="settings-section space-y-3">
                <div class="settings-section-heading">
                  <div>
                    <p class="settings-eyebrow">诊断</p>
                    <h2 class="settings-section-title">日志与数据</h2>
                  </div>
                  <span class="settings-section-index">05</span>
                </div>
                <div>
                  <label class="text-[12px] sb-text-muted">日志级别</label>
                  <select v-model="logLevel" class="mt-1 h-9 px-3 rounded-lg sb-input border text-[13px] outline-none" @change="saveConfigNow">
                    <option value="INFO">INFO</option>
                    <option value="WARN">WARN</option>
                    <option value="ERROR">ERROR</option>
                  </select>
                </div>
                <div class="rounded-lg border sb-border sb-bg-surface px-4 py-3 flex items-center justify-between gap-4">
                  <div>
                    <p class="text-[13px] sb-text-secondary">应用数据目录</p>
                    <p class="text-[11px] sb-text-faint mt-0.5">查看脚本、运行时和应用配置所在位置</p>
                  </div>
                  <button type="button" class="text-[12px] sb-text-muted hover:sb-text-secondary underline" @click="openUserDataDir">
                    打开目录
                  </button>
                </div>
              </section>
            </template>
          </div>
        </div>
      </div>
    </div>
  </AppFeatureModal>
</template>

<style scoped>
.settings-modal-shell {
  height: min(92vh, 880px);
  min-height: min(92vh, 880px);
}

.settings-modal-shell--inline {
  height: 100%;
  min-height: 0;
}

.settings-modal-header {
  background: color-mix(in srgb, var(--sb-accent-solid) 8%, var(--sb-bg-panel));
  box-shadow: inset 3px 0 0 var(--sb-accent-solid);
}

.settings-layout {
  display: grid;
  grid-template-columns: 176px minmax(0, 1fr);
}

.settings-nav {
  border-right: 1px solid var(--sb-border-subtle);
  padding: 0.75rem;
  overflow-y: auto;
}

.settings-nav-item {
  position: relative;
  display: flex;
  width: 100%;
  align-items: flex-start;
  gap: 0.625rem;
  border-radius: 0.625rem;
  padding: 0.625rem 0.75rem;
  color: var(--sb-text-muted);
  text-align: left;
  transition: background 0.16s ease, color 0.16s ease;
}

.settings-nav-item:hover,
.settings-nav-item:focus-visible,
.settings-nav-item.is-active {
  color: var(--sb-text-primary);
  background: color-mix(in srgb, var(--sb-accent-solid) 10%, var(--sb-bg-inset));
}

.settings-nav-item.is-active::before {
  content: '';
  position: absolute;
  left: 0;
  top: 0.55rem;
  bottom: 0.55rem;
  width: 2px;
  border-radius: 999px;
  background: var(--sb-accent-solid);
}

.settings-nav-item__icon {
  width: 1rem;
  height: 1rem;
  margin-top: 0.125rem;
  flex-shrink: 0;
}

.settings-nav-item__label,
.settings-nav-item__description {
  display: block;
}

.settings-nav-item__label {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.35;
}

.settings-nav-item__description {
  margin-top: 0.125rem;
  color: var(--sb-text-faint);
  font-size: 10px;
  line-height: 1.35;
}

.settings-content {
  min-width: 0;
}

.settings-content-inner {
  max-width: 52rem;
  padding: 1.5rem 2rem 2rem;
}

.settings-section + .settings-section {
  margin-top: 2.5rem;
  padding-top: 2.25rem;
  border-top: 1px solid var(--sb-border-subtle);
}

.settings-section-heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
}

.settings-eyebrow {
  margin-bottom: 0.25rem;
  color: var(--sb-accent-solid);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.14em;
  text-transform: uppercase;
}

.settings-section-title {
  color: var(--sb-text-secondary);
  font-size: 13px;
  font-weight: 600;
}

.settings-section-index {
  color: var(--sb-text-faint);
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.12em;
}

.settings-save-status {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  color: var(--sb-text-muted);
  font-size: 11px;
  white-space: nowrap;
}

.settings-save-status__dot {
  width: 0.4rem;
  height: 0.4rem;
  border-radius: 999px;
  background: var(--sb-text-faint);
}

.settings-save-status__dot.is-saving {
  background: var(--sb-accent-solid);
  animation: settings-save-pulse 1s ease-in-out infinite;
}

.settings-save-status__dot.is-saved {
  background: #34d399;
}

.settings-save-status__dot.is-error {
  background: #f59e0b;
}

@keyframes settings-save-pulse {
  0%, 100% { opacity: 0.45; transform: scale(0.8); }
  50% { opacity: 1; transform: scale(1); }
}

.mcp-intro {
  position: relative;
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 1.5rem;
  overflow: hidden;
  padding: 1.35rem 1.4rem;
  border: 1px solid color-mix(in srgb, var(--sb-accent-solid) 28%, var(--sb-border));
  border-radius: 1rem;
  background:
    radial-gradient(circle at 84% 14%, color-mix(in srgb, var(--sb-accent-solid) 24%, transparent), transparent 42%),
    linear-gradient(135deg, color-mix(in srgb, var(--sb-accent-solid) 13%, var(--sb-bg-panel)), var(--sb-bg-surface));
}

.mcp-intro::after {
  position: absolute;
  right: -2.5rem;
  bottom: -4rem;
  width: 10rem;
  height: 10rem;
  border: 1px solid color-mix(in srgb, var(--sb-accent-solid) 18%, transparent);
  border-radius: 50%;
  content: '';
  opacity: 0.7;
}

.mcp-intro__copy {
  position: relative;
  z-index: 1;
  max-width: 34rem;
}

.mcp-intro__title {
  color: var(--sb-text-primary);
  font-size: 18px;
  font-weight: 700;
  letter-spacing: -0.025em;
}

.mcp-intro__description {
  max-width: 32rem;
  margin-top: 0.45rem;
  color: var(--sb-text-muted);
  font-size: 11px;
  line-height: 1.7;
}

.mcp-intro__badge {
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  flex-shrink: 0;
  padding: 0.55rem 0.7rem;
  border: 1px solid color-mix(in srgb, var(--sb-accent-solid) 34%, var(--sb-border));
  border-radius: 0.7rem;
  color: var(--sb-accent-solid);
  background: color-mix(in srgb, var(--sb-bg-inset) 74%, transparent);
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.1em;
}

.mcp-section {
  margin-top: 2rem;
  padding-top: 0;
  border-top: 0;
}

.mcp-status-card {
  padding: 1rem;
  border: 1px solid var(--sb-border);
  border-radius: 0.9rem;
  background: linear-gradient(145deg, color-mix(in srgb, var(--sb-bg-surface) 88%, var(--sb-bg-panel)), var(--sb-bg-inset));
  transition: border-color 0.18s ease, box-shadow 0.18s ease;
}

.mcp-status-card.is-ready {
  border-color: color-mix(in srgb, #34d399 42%, var(--sb-border));
  box-shadow: 0 14px 32px color-mix(in srgb, #34d399 8%, transparent);
}

.mcp-status-card.is-starting {
  border-color: color-mix(in srgb, var(--sb-accent-solid) 38%, var(--sb-border));
}

.mcp-status-card__top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
}

.mcp-status-card__identity {
  display: flex;
  align-items: flex-start;
  gap: 0.75rem;
  min-width: 0;
}

.mcp-status-card__icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 2.25rem;
  height: 2.25rem;
  flex-shrink: 0;
  border: 1px solid color-mix(in srgb, var(--sb-accent-solid) 26%, var(--sb-border));
  border-radius: 0.7rem;
  color: var(--sb-accent-solid);
  background: color-mix(in srgb, var(--sb-accent-solid) 10%, var(--sb-bg-panel));
}

.mcp-status-card.is-ready .mcp-status-card__icon {
  border-color: color-mix(in srgb, #34d399 36%, var(--sb-border));
  color: #34d399;
  background: color-mix(in srgb, #34d399 10%, var(--sb-bg-panel));
}

.mcp-status-card__label {
  color: var(--sb-text-faint);
  font-size: 10px;
}

.mcp-status-card__title {
  margin-top: 0.1rem;
  color: var(--sb-text-primary);
  font-size: 14px;
  font-weight: 650;
}

.mcp-status-card__hint {
  margin-top: 0.25rem;
  color: var(--sb-text-muted);
  font-size: 11px;
  line-height: 1.5;
}

.mcp-toggle {
  position: relative;
  display: inline-flex;
  flex-shrink: 0;
  cursor: pointer;
}

.mcp-toggle.is-disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

.mcp-toggle input {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}

.mcp-toggle input:focus-visible + .mcp-toggle__track {
  outline: 2px solid color-mix(in srgb, var(--sb-accent-solid) 62%, transparent);
  outline-offset: 3px;
}

.mcp-toggle__track {
  display: inline-flex;
  align-items: center;
  width: 2.7rem;
  height: 1.55rem;
  padding: 0.18rem;
  border-radius: 999px;
  background: var(--sb-border);
  transition: background 0.18s ease;
}

.mcp-toggle input:checked + .mcp-toggle__track {
  background: var(--sb-accent-solid);
}

.mcp-toggle__thumb {
  width: 1.18rem;
  height: 1.18rem;
  border-radius: 50%;
  background: var(--sb-text-primary);
  box-shadow: 0 2px 5px rgb(0 0 0 / 18%);
  transition: transform 0.18s ease;
}

.mcp-toggle input:checked + .mcp-toggle__track .mcp-toggle__thumb {
  transform: translateX(1.15rem);
}

.mcp-status-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.5rem;
  margin-top: 1rem;
}

.mcp-status-metric {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  min-width: 0;
  padding: 0.65rem 0.7rem;
  border: 1px solid var(--sb-border-subtle);
  border-radius: 0.65rem;
  background: color-mix(in srgb, var(--sb-bg-inset) 70%, transparent);
}

.mcp-status-metric span,
.mcp-status-metric strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mcp-status-metric span {
  color: var(--sb-text-faint);
  font-size: 10px;
}

.mcp-status-metric strong {
  color: var(--sb-text-secondary);
  font-size: 11px;
  font-weight: 600;
}

.mcp-endpoint {
  display: flex;
  align-items: baseline;
  gap: 0.65rem;
  min-width: 0;
  margin-top: 0.65rem;
  padding-top: 0.65rem;
  border-top: 1px solid var(--sb-border-subtle);
  color: var(--sb-text-faint);
  font-size: 10px;
}

.mcp-endpoint code {
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--sb-text-muted);
  font-family: var(--font-mono);
}

.mcp-status-note {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  color: var(--sb-text-faint);
  font-size: 10px;
}

.mcp-status-note svg,
.mcp-config-card__footer svg {
  flex-shrink: 0;
  color: #34d399;
}

.mcp-guide-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.6rem;
}

.mcp-guide-card {
  display: flex;
  align-items: flex-start;
  gap: 0.65rem;
  min-height: 7.2rem;
  padding: 0.85rem;
  border: 1px solid var(--sb-border);
  border-radius: 0.75rem;
  background: var(--sb-bg-surface);
}

.mcp-guide-card__number {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.55rem;
  height: 1.55rem;
  flex-shrink: 0;
  border: 1px solid color-mix(in srgb, var(--sb-accent-solid) 38%, var(--sb-border));
  border-radius: 0.45rem;
  color: var(--sb-accent-solid);
  font-family: var(--font-mono);
  font-size: 9px;
}

.mcp-guide-card h3 {
  color: var(--sb-text-secondary);
  font-size: 12px;
  font-weight: 650;
}

.mcp-guide-card p {
  margin-top: 0.35rem;
  color: var(--sb-text-faint);
  font-size: 10px;
  line-height: 1.6;
}

.mcp-client-tabs {
  display: inline-flex;
  gap: 0.2rem;
  padding: 0.2rem;
  border: 1px solid var(--sb-border-subtle);
  border-radius: 0.65rem;
  background: var(--sb-bg-inset);
}

.mcp-client-tabs button {
  padding: 0.42rem 0.7rem;
  border-radius: 0.48rem;
  color: var(--sb-text-faint);
  font-size: 10px;
  font-weight: 600;
  transition: color 0.16s ease, background 0.16s ease, box-shadow 0.16s ease;
}

.mcp-client-tabs button:hover {
  color: var(--sb-text-secondary);
}

.mcp-client-tabs button.is-active {
  color: var(--sb-text-primary);
  background: var(--sb-bg-panel);
  box-shadow: 0 3px 10px rgb(0 0 0 / 8%);
}

.mcp-config-card {
  padding: 1rem;
  border: 1px solid var(--sb-border);
  border-radius: 0.9rem;
  background: linear-gradient(160deg, var(--sb-bg-surface), color-mix(in srgb, var(--sb-bg-inset) 75%, var(--sb-bg-panel)));
}

.mcp-config-card__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding-bottom: 0.9rem;
  border-bottom: 1px solid var(--sb-border-subtle);
}

.mcp-config-card__eyebrow {
  color: var(--sb-accent-solid);
  font-size: 10px;
  font-weight: 650;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.mcp-config-card__header h3 {
  margin-top: 0.3rem;
  color: var(--sb-text-primary);
  font-size: 14px;
  font-weight: 650;
}

.mcp-config-card__header p:last-child {
  margin-top: 0.25rem;
  color: var(--sb-text-faint);
  font-size: 10px;
}

.mcp-codex-warning {
  margin-top: 0.85rem;
  padding: 0.7rem 0.75rem;
  border: 1px solid color-mix(in srgb, #f59e0b 32%, var(--sb-border));
  border-radius: 0.6rem;
  background: color-mix(in srgb, #f59e0b 7%, var(--sb-bg-panel));
}

.mcp-codex-warning strong {
  color: color-mix(in srgb, #f59e0b 70%, var(--sb-text-primary));
  font-size: 11px;
  font-weight: 650;
}

.mcp-codex-warning p {
  margin-top: 0.3rem;
  color: var(--sb-text-muted);
  font-size: 10px;
  line-height: 1.6;
}

.mcp-codex-warning code {
  padding: 0.1rem 0.25rem;
  border-radius: 0.25rem;
  color: var(--sb-text-secondary);
  background: var(--sb-bg-inset);
  font-family: var(--font-mono);
}

.mcp-copy-button,
.mcp-inline-action {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  color: var(--sb-accent-solid);
  font-size: 11px;
  transition: opacity 0.16s ease, color 0.16s ease;
}

.mcp-copy-button {
  flex-shrink: 0;
  padding: 0.5rem 0.65rem;
  border: 1px solid color-mix(in srgb, var(--sb-accent-solid) 32%, var(--sb-border));
  border-radius: 0.55rem;
  background: color-mix(in srgb, var(--sb-accent-solid) 8%, transparent);
}

.mcp-copy-button:hover,
.mcp-inline-action:hover {
  color: var(--sb-text-primary);
}

.mcp-config-field {
  margin-top: 0.85rem;
}

.mcp-config-field__heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  color: var(--sb-text-muted);
  font-size: 11px;
}

.mcp-config-field__hint {
  color: var(--sb-text-faint);
  font-size: 10px;
}

.mcp-code-line,
.mcp-args-list {
  display: block;
  margin-top: 0.4rem;
  padding: 0.65rem 0.75rem;
  border: 1px solid var(--sb-border-subtle);
  border-radius: 0.55rem;
  color: var(--sb-text-secondary);
  background: color-mix(in srgb, var(--sb-bg-panel) 76%, var(--sb-bg-inset));
  font-family: var(--font-mono);
  font-size: 10px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.mcp-args-list {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
}

.mcp-args-list code {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.25rem 0.4rem;
  border: 1px solid var(--sb-border-subtle);
  border-radius: 0.35rem;
  color: var(--sb-text-muted);
  background: var(--sb-bg-inset);
}

.mcp-args-list code span {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1rem;
  height: 1rem;
  border-radius: 0.25rem;
  color: var(--sb-accent-solid);
  background: color-mix(in srgb, var(--sb-accent-solid) 12%, transparent);
  font-size: 8px;
}

.mcp-field-explanation {
  margin-top: 0.35rem;
  color: var(--sb-text-faint);
  font-size: 10px;
  line-height: 1.55;
}

.mcp-env-field {
  padding: 0.7rem 0.75rem;
  border: 1px dashed var(--sb-border);
  border-radius: 0.55rem;
}

.mcp-env-field p {
  margin-top: 0.35rem;
  color: var(--sb-text-faint);
  font-size: 10px;
  line-height: 1.55;
}

.mcp-json-details {
  margin-top: 0.9rem;
  border-top: 1px solid var(--sb-border-subtle);
}

.mcp-json-details summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.7rem 0 0.15rem;
  color: var(--sb-text-muted);
  cursor: pointer;
  font-size: 11px;
  list-style: none;
}

.mcp-json-details summary::-webkit-details-marker {
  display: none;
}

.mcp-json-details__icon {
  transition: transform 0.18s ease;
}

.mcp-json-details[open] .mcp-json-details__icon {
  transform: rotate(180deg);
}

.mcp-json-details pre {
  max-height: 13rem;
  margin-top: 0.45rem;
  overflow: auto;
  padding: 0.75rem;
  border: 1px solid var(--sb-border-subtle);
  border-radius: 0.55rem;
  color: var(--sb-text-muted);
  background: var(--sb-bg-panel);
  font-family: var(--font-mono);
  font-size: 10px;
  line-height: 1.65;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.mcp-config-card__footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  margin-top: 0.9rem;
  padding-top: 0.8rem;
  border-top: 1px solid var(--sb-border-subtle);
}

.mcp-config-card__footer p {
  display: flex;
  align-items: flex-start;
  gap: 0.4rem;
  color: var(--sb-text-faint);
  font-size: 10px;
  line-height: 1.5;
}

.mcp-rotate-button {
  flex-shrink: 0;
  padding: 0.45rem 0.65rem;
  border: 1px solid var(--sb-border);
  border-radius: 0.5rem;
  color: var(--sb-text-muted);
  font-size: 10px;
  transition: color 0.16s ease, border-color 0.16s ease;
}

.mcp-rotate-button:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--sb-accent-solid) 42%, var(--sb-border));
  color: var(--sb-text-secondary);
}

.mcp-rotate-button:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

.mcp-help-card {
  display: flex;
  align-items: flex-start;
  gap: 0.7rem;
  margin-top: 1.75rem;
  padding: 0.8rem 0.9rem;
  border: 1px solid var(--sb-border-subtle);
  border-radius: 0.75rem;
  background: color-mix(in srgb, var(--sb-accent-solid) 5%, var(--sb-bg-surface));
}

.mcp-help-card__icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 1.75rem;
  height: 1.75rem;
  flex-shrink: 0;
  border-radius: 0.5rem;
  color: var(--sb-accent-solid);
  background: color-mix(in srgb, var(--sb-accent-solid) 12%, var(--sb-bg-panel));
}

.mcp-help-card h3 {
  color: var(--sb-text-secondary);
  font-size: 11px;
  font-weight: 650;
}

.mcp-help-card p {
  margin-top: 0.25rem;
  color: var(--sb-text-faint);
  font-size: 10px;
  line-height: 1.6;
}

@media (max-width: 760px) {
  .settings-layout {
    display: flex;
    flex-direction: column;
  }

  .settings-nav {
    display: flex;
    gap: 0.375rem;
    border-right: 0;
    border-bottom: 1px solid var(--sb-border-subtle);
    overflow-x: auto;
    overflow-y: hidden;
  }

  .settings-nav-item {
    width: auto;
    min-width: max-content;
  }

  .settings-nav-item__description {
    display: none;
  }

  .settings-content-inner {
    padding: 1.25rem 1rem 1.5rem;
  }

  .mcp-intro {
    align-items: flex-start;
    flex-direction: column;
  }

  .mcp-status-grid,
  .mcp-guide-grid {
    grid-template-columns: 1fr;
  }

  .mcp-guide-card {
    min-height: 0;
  }

  .mcp-config-card__header,
  .mcp-config-card__footer {
    align-items: flex-start;
    flex-direction: column;
  }
}
</style>
