<!--
SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>

SPDX-License-Identifier: Apache-2.0
-->

<script setup lang="ts">
/**
 * 记录页过程回放（只读）：当时的对话 + 逐步执行轨迹。
 *
 * 数据全部实时从服务端拉取（Room 消息与轮次是后端权威数据，不落地到本地
 * 快照），按任务绑定的 session 精确归属：
 * - Agent 消息：entry.sender_session_id 命中；
 * - 人类消息：delivery.target_session_id 命中（人类发言没有 sender session）。
 * 12-11 会话隔离之前的任务没有 sessionId，显示「无法精确回放」而不强行
 * 拼错数据。组件只发 GET，不触发任何写副作用（不激活会话、不确保 Agent）。
 */
import type { TranscriptEntryView, TurnDetailView } from "@ghrah/protocol";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import TurnCard from "@/components/room/turn-card.vue";
import { listAgentTurns, readAgentTurnDetail, workshopHttpClient } from "./workshop-api";

const props = defineProps<{
  projectId: string;
  roomId: string;
  agentId: string;
  agentDisplayName?: string;
  sessionId: string | null;
}>();

const { t } = useI18n();

type ReplayState = "idle" | "loading" | "ready" | "error";
const state = ref<ReplayState>("idle");
const errorDetail = ref("");
// 轮次以 detail 为准（TurnDetailView.turn 才是完整 TurnCardView；
// listTurns 的列表项是瘦身形状，缺 stats 等字段，不能直接喂 TurnCard）。
const turnDetails = ref<TurnDetailView[]>([]);
const failedTurnCount = ref(0);
const messages = ref<TranscriptEntryView[]>([]);
/** transcript 分页有上限（防止长 Room 拉穿），超限时提示回放可能不全。 */
const truncated = ref(false);

let loadGeneration = 0;

/** 条目是否属于该 session：发送方 session 命中，或任一投递的目标 session 命中。 */
function belongsToSession(entry: TranscriptEntryView, sessionId: string): boolean {
  if (entry.sender_session_id === sessionId) return true;
  return entry.deliveries.some((delivery) => delivery.target_session_id === sessionId);
}

interface TranscriptPage {
  entries: TranscriptEntryView[];
  has_more: boolean;
  next_before_seq: number | null;
}

async function loadTranscriptEntries(sessionId: string, generation: number): Promise<void> {
  const collected: TranscriptEntryView[] = [];
  let beforeSeq: number | undefined;
  let hitCap = false;
  // 回放是一次性历史读取：向过去翻页，上限 10 页（2000 条）防止长 Room 拉穿。
  for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
    const params = new URLSearchParams({ limit: "200" });
    if (beforeSeq !== undefined) params.set("before_seq", String(beforeSeq));
    const page = await workshopHttpClient().get<TranscriptPage>(
      `/api/v1/projects/${encodeURIComponent(props.projectId)}/rooms/${encodeURIComponent(props.roomId)}/transcript?${params}`,
    );
    if (generation !== loadGeneration) return;
    collected.unshift(...page.entries.filter((entry) => belongsToSession(entry, sessionId)));
    if (!page.has_more || page.next_before_seq === null) break;
    beforeSeq = page.next_before_seq;
    if (pageIndex === 9) hitCap = true;
  }
  if (generation !== loadGeneration) return;
  truncated.value = hitCap;
  messages.value = collected;
}

async function load() {
  const sessionId = props.sessionId;
  if (!sessionId || !props.roomId || !props.agentId) return;
  const generation = ++loadGeneration;
  state.value = "loading";
  errorDetail.value = "";
  turnDetails.value = [];
  failedTurnCount.value = 0;
  messages.value = [];
  truncated.value = false;
  try {
    const page = await listAgentTurns(props.projectId, props.agentId, 50, sessionId);
    if (generation !== loadGeneration) return;
    // listTurns 新的在前；回放按时间正序。
    const ordered = [...page.items].reverse();
    const fetched = await Promise.all(
      ordered.map(async (turn) => {
        try {
          return await readAgentTurnDetail(props.projectId, props.agentId, turn.turn_id);
        } catch {
          return null;
        }
      }),
    );
    if (generation !== loadGeneration) return;
    turnDetails.value = fetched.filter((detail): detail is TurnDetailView => detail !== null);
    failedTurnCount.value = fetched.length - turnDetails.value.length;
    await loadTranscriptEntries(sessionId, generation);
    if (generation !== loadGeneration) return;
    state.value = "ready";
  } catch (error) {
    if (generation !== loadGeneration) return;
    state.value = "error";
    errorDetail.value = error instanceof Error ? error.message : String(error);
  }
}

watch(
  () => [props.sessionId, props.agentId, props.roomId] as const,
  () => void load(),
  { immediate: true },
);
onBeforeUnmount(() => {
  loadGeneration += 1;
});

function entryTime(entry: TranscriptEntryView): string {
  return new Date(entry.timestamp * 1000).toLocaleTimeString();
}

const hasContent = computed(() => turnDetails.value.length > 0 || messages.value.length > 0);
</script>

<template>
  <div class="workshop-replay">
    <p v-if="!sessionId" class="workshop-muted">
      {{ t("workshop.records.replayNoSession") }}
    </p>
    <p v-else-if="state === 'loading'" class="workshop-muted">
      {{ t("workshop.records.replayLoading") }}
    </p>
    <p v-else-if="state === 'error'" class="workshop-error" role="alert">
      {{ t("workshop.records.replayError", { detail: errorDetail }) }}
    </p>
    <template v-else-if="state === 'ready'">
      <p v-if="!hasContent" class="workshop-muted">{{ t("workshop.records.replayEmpty") }}</p>
      <template v-else>
        <section v-if="messages.length > 0" class="workshop-replay-section">
          <h5>{{ t("workshop.records.replayConversation") }}</h5>
          <p v-if="truncated" class="workshop-muted">{{ t("workshop.records.replayTruncated") }}</p>
          <ol class="workshop-replay-messages">
            <li
              v-for="entry in messages"
              :key="entry.entry_id"
              class="workshop-replay-message"
              :data-author-type="entry.author_type"
            >
              <span class="workshop-replay-message-meta">
                <strong>{{
                  entry.author_type === "human" ? entry.author : (agentDisplayName ?? entry.author)
                }}</strong>
                <time>{{ entryTime(entry) }}</time>
              </span>
              <span class="workshop-replay-message-body">{{ entry.content }}</span>
            </li>
          </ol>
        </section>
        <section v-if="turnDetails.length > 0" class="workshop-replay-section">
          <h5>{{ t("workshop.records.replayTurns", { count: turnDetails.length }) }}</h5>
          <div class="workshop-replay-turns">
            <TurnCard
              v-for="detail in turnDetails"
              :key="detail.turn.turn_id"
              :room-id="roomId"
              :project-id="projectId"
              :turn="detail.turn"
              :detail="detail"
              :agent-display-name="agentDisplayName"
            />
          </div>
        </section>
      </template>
    </template>
  </div>
</template>

<style scoped>
.workshop-replay {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: var(--spacing-2);
}

.workshop-replay-section {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: var(--spacing-2);
}

.workshop-replay-section h5 {
  margin: 0;
  color: var(--color-text);
  font-size: var(--font-ui-note);
  font-weight: 600;
}

.workshop-replay-messages {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-2);
  margin: 0;
  padding: 0;
  list-style: none;
}

.workshop-replay-message {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 0.125rem;
  padding: var(--spacing-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-2);
}

.workshop-replay-message[data-author-type="human"] {
  background: var(--color-surface);
}

.workshop-replay-message-meta {
  display: flex;
  align-items: baseline;
  gap: var(--spacing-2);
  color: var(--color-text-subtle);
  font-size: var(--font-ui-eyebrow);
}

.workshop-replay-message-meta strong {
  color: var(--color-text);
}

.workshop-replay-message-body {
  color: var(--color-text);
  font-size: var(--font-ui-note);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.workshop-replay-turns {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: var(--spacing-2);
}
</style>
