<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { Bot, Check, ChevronDown, Copy, LoaderCircle, Paperclip } from 'lucide-vue-next'
import type { AiAttachmentPreview, AiProjectAttachment, AiProjectTurn } from '../../../shared/ai-workspace-types'
import { renderAiMarkdown } from '../lib/ai-markdown'

const props = defineProps<{
  projectId: string
  projectName: string
  turns: AiProjectTurn[]
  busy: boolean
  activeTurnId: string | null
  attachmentPreviews: Record<string, AiAttachmentPreview>
}>()
const emit = defineEmits<{
  previewAttachment: [attachment: AiProjectAttachment]
  copyError: []
}>()

const pageSize = 50
const visibleTurnCount = ref(pageSize)
const messageList = ref<HTMLElement | null>(null)
const followLatest = ref(true)
const loadingOlderTurns = ref(false)
const copiedMessageId = ref<string | null>(null)
let copiedMessageTimer: ReturnType<typeof setTimeout> | null = null
const markdownCache = new Map<string, { content: string; html: string }>()


const totalTurnCount = computed(() => props.turns.length + (props.busy && !props.activeTurnId ? 1 : 0))
const olderTurnCount = computed(() => Math.max(0, totalTurnCount.value - visibleTurnCount.value))
const visibleTurns = computed(() => {
  const turns = props.turns.slice(-visibleTurnCount.value)
  if (props.busy && props.activeTurnId) {
    const activeIndex = turns.findIndex((turn) => turn.id === props.activeTurnId)
    if (activeIndex >= 0) turns[activeIndex] = { ...turns[activeIndex]!, status: 'running' }
  } else if (props.busy) {
    turns.push({
      id: `live-${props.projectId}`,
      projectId: props.projectId,
      role: 'assistant',
      content: '',
      status: 'running',
      createdAt: new Date().toISOString()
    })
  }
  return turns.map((turn) => {
    if (turn.role !== 'assistant') return { ...turn, html: '' }
    const cacheId = `${props.projectId}:${turn.id}`
    const cached = markdownCache.get(cacheId)
    if (cached?.content === turn.content) {
      markdownCache.delete(cacheId)
      markdownCache.set(cacheId, cached)
      return { ...turn, html: cached.html }
    }
    const html = renderAiMarkdown(turn.content)
    markdownCache.set(cacheId, { content: turn.content, html })
    if (markdownCache.size > 200) markdownCache.delete(markdownCache.keys().next().value!)
    return { ...turn, html }
  })
})

watch(() => [props.busy, props.turns.length, props.turns.at(-1)?.id, props.turns.at(-1)?.content], async () => {
  if (!followLatest.value) return
  await nextTick()
  const list = messageList.value
  if (list) list.scrollTop = list.scrollHeight
}, { immediate: true })

watch(() => props.projectId, () => {
  visibleTurnCount.value = pageSize
  followLatest.value = true
})

onBeforeUnmount(() => {
  if (copiedMessageTimer) clearTimeout(copiedMessageTimer)
})

function trackScroll(): void {
  const list = messageList.value
  if (!list) return
  followLatest.value = list.scrollHeight - list.scrollTop - list.clientHeight < 100
  if (list.scrollTop < 60 && olderTurnCount.value && !loadingOlderTurns.value) void showOlderTurns()
}

async function showOlderTurns(): Promise<void> {
  if (loadingOlderTurns.value || !olderTurnCount.value) return
  loadingOlderTurns.value = true
  const list = messageList.value
  const oldHeight = list?.scrollHeight ?? 0
  visibleTurnCount.value = Math.min(totalTurnCount.value, visibleTurnCount.value + pageSize)
  await nextTick()
  if (list) list.scrollTop += list.scrollHeight - oldHeight
  loadingOlderTurns.value = false
}

async function scrollToLatest(): Promise<void> {
  followLatest.value = true
  await nextTick()
  messageList.value?.scrollTo({ top: messageList.value.scrollHeight, behavior: 'smooth' })
}

async function copyMessage(content: string, messageId: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(content)
    copiedMessageId.value = messageId
    if (copiedMessageTimer) clearTimeout(copiedMessageTimer)
    copiedMessageTimer = setTimeout(() => { copiedMessageId.value = null }, 1500)
  } catch {
    emit('copyError')
  }
}

function openMarkdownLink(event: MouseEvent): void {
  const anchor = (event.target as Element)?.closest('a')
  if (!anchor) return
  event.preventDefault()
  const href = anchor.getAttribute('href') ?? ''
  if (/^https?:\/\//i.test(href)) void window.autoforge.system.openExternal(href)
}
</script>

<template>
  <div ref="messageList" class="ai-conversation" @scroll="trackScroll">
    <button v-if="olderTurnCount" type="button" class="ai-history-more" @click="showOlderTurns">
      查看更早的 {{ Math.min(olderTurnCount, pageSize) }} 条消息
    </button>
    <div v-if="!totalTurnCount && !busy" class="ai-conversation-empty">
      <div class="ai-empty-icon"><Bot :size="20" /></div>
      <h1>{{ projectName }}</h1>
      <p>描述要创建或修改的 Autoforge 脚本。</p>
    </div>
    <article v-for="turn in visibleTurns" :key="turn.id" class="ai-turn" :class="[`ai-turn--${turn.role}`, turn.status === 'running' && 'ai-turn--running']">
      <div class="ai-turn-avatar"><span v-if="turn.role === 'user'">你</span><Bot v-else :size="15" /></div>
      <div class="ai-turn-content">
        <div class="ai-turn-heading">
          <div class="ai-turn-role">{{ turn.role === 'user' ? '你' : turn.checks?.length ? '项目构建与导入' : 'Autoforge Agent' }}</div>
          <button
            type="button"
            class="ai-copy-message"
            :aria-label="copiedMessageId === turn.id ? '已复制消息' : '复制消息'"
            :title="copiedMessageId === turn.id ? '已复制' : '复制消息'"
            :disabled="!turn.content"
            @click="copyMessage(turn.content, turn.id)"
          >
            <Check v-if="copiedMessageId === turn.id" :size="13" />
            <Copy v-else :size="13" />
          </button>
        </div>
        <div v-if="turn.role === 'assistant' && turn.content" class="ai-markdown" @click="openMarkdownLink" v-html="turn.html" />
        <pre v-else-if="turn.role === 'user'">{{ turn.content }}</pre>
        <span v-else-if="turn.status === 'running'" class="ai-working" role="status"><LoaderCircle class="ai-spin" :size="14" /> 正在处理项目</span>
        <span v-else-if="turn.role === 'assistant' && turn.status === 'complete'" class="ai-turn-status">Agent 未返回可显示的文字</span>
        <div v-if="turn.attachments?.length" class="ai-attachments">
          <button v-for="attachment in turn.attachments" :key="attachment.id" type="button" class="ai-attachment" :title="attachment.name" @click="emit('previewAttachment', attachment)">
            <img v-if="attachmentPreviews[attachment.id]?.dataUrl" :src="attachmentPreviews[attachment.id].dataUrl" :alt="attachment.name">
            <Paperclip v-else :size="18" />
            <span>{{ attachment.name }}<small>{{ attachmentPreviews[attachment.id]?.error ?? (attachment.size / 1024).toFixed(1) + ' KB' }}</small></span>
          </button>
        </div>
        <details v-for="attachment in (turn.attachments ?? []).filter((item) => item.kind === 'text')" :key="attachment.id" class="ai-text-preview" @toggle="emit('previewAttachment', attachment)">
          <summary>{{ attachment.name }}</summary><pre>{{ attachmentPreviews[attachment.id]?.text ?? '预览不可用' }}</pre>
        </details>
        <span v-if="turn.status === 'error' || turn.status === 'cancelled'" class="ai-turn-status">{{ turn.status === 'error' ? '任务失败' : '已停止' }}</span>
        <span v-if="turn.status === 'running' && turn.content" class="ai-stream-caret" />
      </div>
    </article>
  </div>
  <button v-if="!followLatest && totalTurnCount" type="button" class="ai-scroll-latest" @click="scrollToLatest"><ChevronDown :size="14" />回到最新消息</button>
</template>

<style scoped>
.ai-conversation { display: flex; flex: 1; min-height: 0; flex-direction: column; gap: 22px; overflow: auto; overscroll-behavior: contain; scrollbar-gutter: stable; padding: 28px max(24px, calc((100% - 860px) / 2)); }
.ai-history-more { align-self: center; padding: 7px 12px; border: 1px solid var(--sb-border-subtle); border-radius: 999px; background: var(--sb-bg-panel); color: var(--sb-text-muted); font: inherit; font-size: 11px; cursor: pointer; }
.ai-history-more:hover { border-color: var(--sb-accent-solid); color: var(--sb-text-primary); }
.ai-conversation-empty { display: flex; flex: 1; min-height: 0; flex-direction: column; align-items: center; justify-content: center; text-align: center; }
.ai-empty-icon { display: grid; width: 38px; height: 38px; place-items: center; border: 1px solid var(--sb-border-subtle); border-radius: 8px; background: var(--sb-bg-panel); color: var(--sb-accent-solid); }
.ai-conversation-empty h1 { margin: 14px 0 5px; font-size: 17px; font-weight: 600; }
.ai-conversation-empty p { margin: 0 0 14px; color: var(--sb-text-muted); font-size: 12px; }
.ai-turn { display: flex; gap: 12px; max-width: 860px; width: 100%; align-self: center; }
.ai-turn-avatar { display: grid; width: 25px; height: 25px; flex: 0 0 25px; place-items: center; border: 1px solid var(--sb-border-subtle); border-radius: 6px; background: var(--sb-bg-panel); color: var(--sb-text-muted); font-size: 10px; }
.ai-turn--user .ai-turn-avatar { order: 2; background: var(--sb-bg-inset); }
.ai-turn-content { min-width: 0; flex: 1; }
.ai-turn-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.ai-copy-message { display: grid; width: 24px; height: 24px; flex: 0 0 24px; place-items: center; border: 0; border-radius: 5px; background: transparent; color: var(--sb-text-faint); cursor: pointer; }
.ai-copy-message:hover, .ai-copy-message:focus-visible { background: var(--sb-bg-hover); color: var(--sb-text-primary); }
.ai-copy-message:disabled { cursor: default; opacity: .4; }
.ai-turn--user { justify-content: flex-end; }
.ai-turn--user .ai-turn-content { flex: 0 1 auto; max-width: min(84%, 720px); padding: 12px 15px; border: 1px solid var(--sb-border-subtle); border-radius: 11px 3px 11px 11px; background: var(--sb-bg-panel); }
.ai-turn--user .ai-turn-role { color: var(--sb-accent-solid); text-align: right; }
.ai-turn-role { margin: 3px 0 7px; color: var(--sb-text-muted); font-size: 11px; font-weight: 600; }
.ai-turn-heading .ai-turn-role { margin-block: 3px 7px; }
.ai-turn pre { margin: 0; color: var(--sb-text-primary); font: inherit; font-size: 13px; line-height: 1.65; white-space: pre-wrap; overflow-wrap: anywhere; }
.ai-stream-caret { display: inline-block; width: 2px; height: 14px; margin-left: 2px; vertical-align: -2px; background: var(--sb-accent-solid); animation: ai-caret 1s steps(2, start) infinite; }
.ai-working { display: inline-flex; align-items: center; gap: 6px; margin-top: 3px; color: var(--sb-text-muted); font-size: 12px; }
.ai-markdown { font-size: 13px; line-height: 1.75; overflow-wrap: anywhere; }
.ai-markdown :deep(> :first-child) { margin-top: 0; }
.ai-markdown :deep(> :last-child) { margin-bottom: 0; }
.ai-markdown :deep(h1) { font-size: 22px; }
.ai-markdown :deep(h2) { font-size: 18px; }
.ai-markdown :deep(h3) { font-size: 15px; }
.ai-markdown :deep(h1), .ai-markdown :deep(h2), .ai-markdown :deep(h3) { margin: 20px 0 10px; line-height: 1.4; }
.ai-markdown :deep(p), .ai-markdown :deep(ul), .ai-markdown :deep(ol) { margin: 10px 0; }
.ai-markdown :deep(ul), .ai-markdown :deep(ol) { padding-left: 24px; }
.ai-markdown :deep(code) { padding: 2px 5px; border-radius: 4px; background: var(--sb-bg-inset); font-family: ui-monospace, Consolas, monospace; font-size: 12px; }
.ai-markdown :deep(pre) { margin: 12px 0; padding: 14px; overflow: auto; border: 1px solid var(--sb-border-subtle); border-radius: 7px; background: var(--sb-bg-inset); white-space: pre; }
.ai-markdown :deep(pre code) { padding: 0; background: transparent; }
.ai-markdown :deep(table) { display: block; max-width: 100%; overflow-x: auto; border-collapse: collapse; margin: 12px 0; }
.ai-markdown :deep(th), .ai-markdown :deep(td) { padding: 7px 12px; border: 1px solid var(--sb-border-subtle); text-align: left; }
.ai-markdown :deep(th) { background: var(--sb-bg-inset); }
.ai-markdown :deep(blockquote) { margin: 12px 0; padding-left: 14px; border-left: 3px solid var(--sb-border-subtle); color: var(--sb-text-muted); }
.ai-markdown :deep(a) { color: var(--sb-accent-solid); text-decoration: underline; }
.ai-attachments { display: flex; gap: 8px; flex-wrap: wrap; padding: 6px 0 12px; }
.ai-attachment { display: flex; align-items: center; gap: 8px; max-width: 240px; min-width: 0; padding: 7px; border: 1px solid var(--sb-border-subtle); border-radius: 7px; background: var(--sb-bg-inset); color: var(--sb-text-primary); font: inherit; text-align: left; cursor: pointer; }
.ai-attachment img { width: 44px; height: 44px; flex: 0 0 44px; object-fit: contain; border-radius: 4px; }
.ai-attachment > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; }
.ai-attachment small { display: block; margin-top: 3px; color: var(--sb-text-muted); font-size: 10px; }
.ai-text-preview { padding: 6px 0; color: var(--sb-text-muted); font-size: 11px; }
.ai-text-preview pre { max-height: 200px; overflow: auto; }
.ai-turn-status { display: block; margin-top: 8px; color: var(--sb-text-muted); font-size: 11px; }
.ai-scroll-latest { position: absolute; z-index: 1; right: 50%; bottom: 112px; display: inline-flex; align-items: center; gap: 5px; padding: 7px 11px; transform: translateX(50%); border: 1px solid var(--sb-border-subtle); border-radius: 999px; background: var(--sb-bg-elevated); color: var(--sb-text-primary); box-shadow: 0 4px 14px rgba(0,0,0,.12); font: inherit; font-size: 11px; cursor: pointer; }
.ai-spin { animation: ai-spin .9s linear infinite; }
@keyframes ai-spin { to { transform: rotate(360deg); } }
@keyframes ai-caret { to { visibility: hidden; } }
@media (max-width: 760px) { .ai-conversation { padding-inline: 12px; } }
@media (prefers-reduced-motion: reduce) { .ai-spin, .ai-stream-caret { animation-duration: 2s; } }
</style>
