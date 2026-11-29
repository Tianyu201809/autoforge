<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import { RefreshCw, Terminal } from 'lucide-vue-next'
import type { LocalAgentCli } from '../../../shared/local-agent-cli-types'

const props = defineProps<{ active: boolean }>()
const agents = ref<LocalAgentCli[]>([])
const loading = ref(false)
const error = ref('')

async function discover(): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    agents.value = await window.autoforge.ai.discoverLocalAgentClis()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '扫描本机 Agent CLI 失败'
  } finally {
    loading.value = false
  }
}

function integrationDescription(integration: LocalAgentCli['integration']): string {
  if (integration === 'codex-app-server') return '已接入 Codex App Server 会话协议。'
  if (integration === 'claude-stream-json') return '已接入 Claude Code stream-json 会话协议。'
  if (integration === 'gemini-acp') return '已接入 Gemini CLI ACP 会话协议。'
  return '已发现 CLI。会话协议适配尚未接入。'
}

onMounted(() => { if (props.active) void discover() })
watch(() => props.active, (active) => { if (active && !agents.value.length) void discover() })
</script>

<template>
  <section class="space-y-4">
    <header class="flex items-start justify-between gap-4">
      <div>
        <h2 class="text-lg font-semibold sb-text-primary">本机 Agent</h2>
        <p class="mt-1 text-xs sb-text-faint">扫描 PATH 和常见安装目录中的 Agent CLI。</p>
      </div>
      <button
        type="button"
        class="inline-flex items-center gap-2 rounded-md border sb-border px-3 py-2 text-xs sb-text-secondary hover:sb-bg-hover disabled:opacity-50"
        :disabled="loading"
        @click="discover"
      >
        <RefreshCw :size="14" :class="loading ? 'animate-spin' : ''" />
        {{ loading ? '正在扫描' : '重新扫描' }}
      </button>
    </header>

    <p v-if="error" class="rounded-md border border-red-500/30 bg-red-500/5 p-3 text-xs text-red-600" role="alert">
      {{ error }}
    </p>

    <div v-if="loading && !agents.length" class="py-8 text-center text-sm sb-text-faint">正在扫描本机命令…</div>
    <div v-else-if="!agents.length" class="rounded-lg border sb-border sb-bg-surface p-6 text-center">
      <Terminal class="mx-auto mb-3 sb-text-faint" :size="22" :stroke-width="1.5" />
      <h3 class="text-sm font-medium sb-text-primary">没有发现 Agent CLI</h3>
      <p class="mt-1 text-xs sb-text-faint">安装 Codex、Claude Code、Gemini CLI、OpenCode、Aider、Amp 或 Pi 后重新扫描。</p>
    </div>
    <div v-else class="overflow-hidden rounded-lg border sb-border">
      <div v-for="agent in agents" :key="agent.id" class="flex items-start gap-3 border-b sb-border p-4 last:border-b-0">
        <div class="rounded-md border sb-border p-2 sb-bg-surface"><Terminal :size="16" class="sb-text-secondary" /></div>
        <div class="min-w-0 flex-1">
          <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 class="text-sm font-medium sb-text-primary">{{ agent.name }}</h3>
            <span v-if="agent.version" class="text-[11px] sb-text-faint">{{ agent.version }}</span>
            <span v-else class="text-[11px] sb-text-faint">已发现，版本读取失败</span>
          </div>
          <code class="mt-1 block break-all text-[11px] sb-text-faint">{{ agent.executablePath }}</code>
          <p class="mt-2 text-[11px] sb-text-faint">{{ integrationDescription(agent.integration) }}</p>
        </div>
      </div>
    </div>
  </section>
</template>
