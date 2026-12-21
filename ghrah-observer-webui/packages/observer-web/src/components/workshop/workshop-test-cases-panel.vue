<!--
SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>

SPDX-License-Identifier: Apache-2.0
-->

<script setup lang="ts">
import { ref } from "vue";
import { useI18n } from "vue-i18n";

import UiButton from "@/components/ui/button.vue";
import type { WorkshopTestCase } from "./workshop-state";
import type { WorkshopEnvMount } from "./workshop-storage";
import {
  evolutionPhase,
  isTerminalEvolutionStatus,
  type EvolutionVersionRow,
  type WorkshopEvolutionTaskSummary,
} from "./workshop-evolution";

defineOptions({ name: "WorkshopTestCasesPanel" });

const props = defineProps<{
  collapsed: boolean;
  /** 展开高度（rem）。 */
  heightRem: number;
  cases: readonly WorkshopTestCase[];
  selectedCaseId: string;
  testingBusy: boolean;
  testingError: string;
  testTargetAvailable: boolean;
  /** 任务实际进展是否已在 testing（运行与环境准备只在此时可用）。 */
  testingActive: boolean;
  testAgentCreating: boolean;
  showEnvPrepareHint: boolean;
  envReady: boolean;
  envMounts: readonly WorkshopEnvMount[];
  prepareEnvBusy: boolean;
  /** 本任务是否可能有进化区（Skill/Operation 产物才有目标能力）。 */
  evolutionEnabled: boolean;
  /** 已关联任务的摘要行（新→旧）。 */
  evolutionTasks: readonly WorkshopEvolutionTaskSummary[];
  /** 同能力但尚未关联的任务：显式关联入口，绝不自动误认。 */
  unlinkedEvolutionTasks: readonly WorkshopEvolutionTaskSummary[];
  evolutionVersions: readonly EvolutionVersionRow[];
  selectedEvolutionVersion: string;
  /** 权威能力树读出的实际挂载版本；空串表示未知/未挂。 */
  mountedEvolutionVersion: string;
  /** 已有有效复测记录的版本集合。 */
  retestedVersions: readonly string[];
  evolutionRunning: boolean;
  evolutionRerunBusy: boolean;
  evolutionNotice: {
    taskId: string;
    status: string;
    decision: string;
    version: string;
    selectable: boolean;
    retested: boolean;
  } | null;
  evolutionError: string;
}>();

const emit = defineEmits<{
  "toggle-collapse": [];
  "update-height": [heightRem: number];
  "update-case": [id: string, content: string];
  "select-case": [id: string];
  "add-case": [];
  "remove-case": [id: string];
  "upload-cases": [event: Event];
  "run-tests": [];
  "prepare-env": [];
  "select-evolution-version": [version: string];
  "open-evolution-task": [taskId: string];
  "mount-rerun": [version?: string];
  "open-retest-round": [version: string];
  "link-evolution-task": [taskId: string];
  "unlink-evolution-task": [taskId: string];
  "dismiss-evolution-notice": [];
}>();

const { t } = useI18n();

const MIN_HEIGHT_REM = 8;
const MAX_HEIGHT_REM = 36;
const KEYBOARD_STEP_REM = 2;

function clampHeight(value: number): number {
  return Math.min(MAX_HEIGHT_REM, Math.max(MIN_HEIGHT_REM, value));
}

// ---- 拖拽/键盘调整高度：交互模式与 chat/conversation-resizer 相同，方向换成垂直。----
const dragging = ref(false);

let startY = 0;
let startHeight = 0;
let pendingHeight = 0;

/** 1px 折合多少 rem：以根字号为准，字号缩放后拖拽手感保持一致。 */
function pxToRem(): number {
  const root = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  return Number.isFinite(root) && root > 0 ? 1 / root : 1 / 16;
}

function onPointerDown(event: PointerEvent) {
  if (event.button !== 0) return;
  dragging.value = true;
  startY = event.clientY;
  startHeight = props.heightRem;
  pendingHeight = props.heightRem;
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  // 拖拽时不要选中文本，也不要触发浏览器的原生拖拽。
  event.preventDefault();
}

function onPointerMove(event: PointerEvent) {
  if (!dragging.value) return;
  // 手柄在面板顶缘：指针向上移动 = 调高面板。
  pendingHeight = clampHeight(startHeight - (event.clientY - startY) * pxToRem());
  emit("update-height", pendingHeight);
}

function onPointerUp(event: PointerEvent) {
  if (!dragging.value) return;
  dragging.value = false;
  const target = event.currentTarget as HTMLElement;
  if (target.hasPointerCapture(event.pointerId)) target.releasePointerCapture(event.pointerId);
  emit("update-height", clampHeight(pendingHeight));
}

function onPointerCancel() {
  if (!dragging.value) return;
  dragging.value = false;
  // 取消时回落到当前已提交值，避免停在半途的高度上。
  emit("update-height", props.heightRem);
}

function onKeydown(event: KeyboardEvent) {
  // 手柄在顶缘：ArrowUp 调高、ArrowDown 调低。
  if (event.key === "ArrowUp") {
    event.preventDefault();
    emit("update-height", clampHeight(props.heightRem + KEYBOARD_STEP_REM));
    return;
  }
  if (event.key === "ArrowDown") {
    event.preventDefault();
    emit("update-height", clampHeight(props.heightRem - KEYBOARD_STEP_REM));
    return;
  }
  if (event.key === "Home") {
    event.preventDefault();
    emit("update-height", MIN_HEIGHT_REM);
    return;
  }
  if (event.key === "End") {
    event.preventDefault();
    emit("update-height", MAX_HEIGHT_REM);
  }
}

function shortMemberName(member: string): string {
  const dot = member.lastIndexOf(".");
  return dot >= 0 ? member.slice(dot + 1) : member;
}

/** 任务状态显示：进行中映射到五相位，终态沿用 Evolution 页同一套文案。 */
function evolutionStatusLabel(status: string): string {
  if (!isTerminalEvolutionStatus(status)) {
    const phase = evolutionPhase(status);
    if (phase !== "unknown" && phase !== "terminal") {
      return t(`workshop.testing.evolution.phase.${phase}`);
    }
  }
  return EVOLUTION_STATUSES.has(status) ? t(`evolution.status.${status}`) : status;
}

function evolutionDecisionLabel(decision: string): string {
  return EVOLUTION_DECISIONS.has(decision) ? t(`evolution.detail.decisions.${decision}`) : decision;
}

/** 任务 id 的紧凑显示：保留可辨认的尾段，完整 id 在 title 悬浮里。 */
function shortTaskId(taskId: string): string {
  if (taskId.length <= 18) return taskId;
  const tail = taskId.split("-").at(-1) ?? "";
  return tail && tail.length < taskId.length ? `…${tail}` : `…${taskId.slice(-10)}`;
}

function formatTaskTime(iso: string): string {
  if (!iso) return "";
  const time = new Date(iso);
  return Number.isNaN(time.getTime()) ? iso : time.toLocaleString();
}

function candidateVersionOf(item: WorkshopEvolutionTaskSummary): string {
  return item.adopted_version || item.candidate_version || item.result_version || "";
}

/** 评测摘要的一句话：数据缺多少就少说多少，不编造指标。 */
function evalSummaryText(item: WorkshopEvolutionTaskSummary): string {
  const summary = item.evaluation_summary;
  if (!summary || typeof summary !== "object") return "";
  const cases = typeof item.eval_cases === "number" ? item.eval_cases : 0;
  const regressions =
    typeof summary.regression_count === "number" ? (summary.regression_count as number) : 0;
  const fixed = Array.isArray(summary.fixed_clusters)
    ? (summary.fixed_clusters as unknown[]).length
    : 0;
  const unfixed = Array.isArray(summary.unfixed_clusters)
    ? (summary.unfixed_clusters as unknown[]).length
    : 0;
  return t("workshop.testing.evolution.evalSummary", { cases, regressions, fixed, unfixed });
}

function isRetested(version: string): boolean {
  return props.retestedVersions.includes(version);
}

function noRunnableCases(): boolean {
  return !props.cases.some((item) => item.content.trim());
}

const EVOLUTION_STATUSES = new Set([
  "created",
  "queued",
  "ingesting",
  "analyzing",
  "running",
  "aggregating",
  "evaluating",
  "rejected",
  "failed",
  "done",
]);
const EVOLUTION_DECISIONS = new Set([
  "pending",
  "adopt",
  "adopted",
  "reject",
  "rejected",
  "manual_review",
  "no_patch",
]);
</script>

<template>
  <section
    class="workshop-test-cases-panel"
    :class="{ 'workshop-test-cases-panel--collapsed': collapsed }"
    :style="collapsed ? undefined : { '--test-panel-height': `${heightRem}rem` }"
    :aria-label="t('workshop.testing.cases')"
  >
    <button
      v-if="!collapsed"
      type="button"
      class="workshop-test-panel-resize-handle"
      :class="{ 'is-active': dragging }"
      :disabled="collapsed"
      role="separator"
      aria-orientation="horizontal"
      :aria-label="t('workshop.ide.testPanel.resize')"
      :aria-valuenow="Math.round(heightRem)"
      :aria-valuemin="MIN_HEIGHT_REM"
      :aria-valuemax="MAX_HEIGHT_REM"
      tabindex="0"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerCancel"
      @keydown="onKeydown"
    >
      <span class="workshop-test-panel-grip" aria-hidden="true" />
    </button>

    <header
      class="workshop-test-panel-head"
      :class="{ 'workshop-test-panel-head--open': !collapsed }"
    >
      <button
        type="button"
        class="workshop-test-panel-toggle"
        :aria-expanded="!collapsed"
        :aria-label="
          collapsed ? t('workshop.ide.testPanel.expand') : t('workshop.ide.testPanel.collapse')
        "
        @click="emit('toggle-collapse')"
      >
        <span aria-hidden="true">{{ collapsed ? "▴" : "▾" }}</span>
        <h3>{{ t("workshop.testing.cases") }}</h3>
        <span class="workshop-test-panel-count">{{ cases.length }}</span>
      </button>
      <p v-if="!testingActive && !collapsed" class="workshop-muted workshop-test-panel-hint">
        {{ t("workshop.ide.testPanel.notActive") }}
      </p>
    </header>

    <div v-if="!collapsed" class="workshop-test-panel-body">
      <div v-if="showEnvPrepareHint" class="workshop-env-warning" role="note">
        <div class="workshop-env-status">
          <p v-if="envReady" class="workshop-env-ready">{{ t("workshop.testing.envReady") }}</p>
          <p v-else>{{ t("workshop.testing.envWarning") }}</p>
          <ul v-if="envMounts.length > 0" class="workshop-env-mounts">
            <li
              v-for="mount in envMounts"
              :key="mount.member"
              :class="{ 'workshop-env-mount-error': mount.error !== '' }"
            >
              <code>{{ shortMemberName(mount.member) }}@{{ mount.version }}</code>
              <span v-if="mount.error">{{ mount.error }}</span>
              <span v-else>{{ mount.status }}</span>
            </li>
          </ul>
        </div>
        <UiButton
          size="xs"
          variant="secondary"
          :disabled="prepareEnvBusy || !testingActive"
          @click="emit('prepare-env')"
        >
          {{
            prepareEnvBusy ? t("workshop.testing.preparingEnv") : t("workshop.testing.prepareEnv")
          }}
        </UiButton>
      </div>

      <div class="workshop-case-actions">
        <UiButton size="xs" variant="secondary" @click="emit('add-case')">
          {{ t("workshop.testing.addCase") }}
        </UiButton>
        <label class="workshop-upload">
          {{ t("workshop.testing.upload") }}
          <input
            type="file"
            accept=".md,.txt,.json,text/plain,application/json"
            @change="emit('upload-cases', $event)"
          />
        </label>
        <p class="workshop-format-hint">{{ t("workshop.testing.formatHint") }}</p>
      </div>

      <div
        v-if="evolutionEnabled"
        class="workshop-evolution-panel"
        role="region"
        :aria-label="t('workshop.testing.evolution.title')"
      >
        <header class="workshop-evolution-head">
          <h4>{{ t("workshop.testing.evolution.title") }}</h4>
          <p v-if="evolutionRunning" class="workshop-evolution-running">
            {{ t("workshop.testing.evolution.running") }}
          </p>
        </header>
        <p v-if="evolutionError" class="workshop-error" role="alert">{{ evolutionError }}</p>

        <div
          v-if="evolutionNotice"
          class="workshop-evolution-notice"
          data-evolution-notice
          role="status"
        >
          <span class="workshop-evolution-notice-text">
            {{
              t("workshop.testing.evolution.noticeTerminal", {
                id: shortTaskId(evolutionNotice.taskId),
                status: evolutionStatusLabel(evolutionNotice.status),
              })
            }}
          </span>
          <button
            type="button"
            class="workshop-evolution-report"
            data-evolution-notice-report
            @click="emit('open-evolution-task', evolutionNotice.taskId)"
          >
            {{ t("workshop.testing.evolution.viewReport") }}
          </button>
          <UiButton
            v-if="evolutionNotice.selectable && !evolutionNotice.retested"
            size="xs"
            variant="primary"
            data-evolution-notice-rerun
            :disabled="evolutionRerunBusy || testingBusy || !testingActive"
            @click="emit('mount-rerun', evolutionNotice.version)"
          >
            {{ t("workshop.testing.evolution.mountAndRerun") }}
          </UiButton>
          <button
            type="button"
            class="workshop-evolution-notice-dismiss"
            :aria-label="t('workshop.testing.evolution.dismissNotice')"
            @click="emit('dismiss-evolution-notice')"
          >
            ×
          </button>
        </div>

        <section class="workshop-evolution-tasks" aria-live="polite">
          <h5>{{ t("workshop.testing.evolution.tasksTitle") }}</h5>
          <ul v-if="evolutionTasks.length > 0">
            <li
              v-for="item in evolutionTasks"
              :key="item.task_id"
              :data-evolution-task-id="item.task_id"
            >
              <div class="workshop-evolution-task-main">
                <code class="workshop-evolution-task-id" :title="item.task_id">{{
                  shortTaskId(item.task_id)
                }}</code>
                <span class="workshop-evolution-status" :data-status="item.status">
                  {{ evolutionStatusLabel(item.status) }}
                </span>
                <span v-if="item.decision">{{ evolutionDecisionLabel(item.decision) }}</span>
              </div>
              <div class="workshop-evolution-task-detail">
                <span v-if="candidateVersionOf(item)">
                  {{ t("workshop.testing.evolution.candidate") }}
                  <code>{{ candidateVersionOf(item) }}</code>
                </span>
                <span v-if="typeof item.patch_count === 'number'">
                  {{ t("workshop.testing.evolution.patches", { n: item.patch_count }) }}
                </span>
                <span v-if="item.finished_at">{{ formatTaskTime(item.finished_at) }}</span>
                <span v-if="evalSummaryText(item)">{{ evalSummaryText(item) }}</span>
              </div>
              <div class="workshop-evolution-task-actions">
                <button
                  type="button"
                  class="workshop-evolution-report"
                  @click="emit('open-evolution-task', item.task_id)"
                >
                  {{ t("workshop.testing.evolution.viewReport") }}
                </button>
                <button
                  type="button"
                  class="workshop-evolution-unlink"
                  :title="t('workshop.testing.evolution.unlink')"
                  @click="emit('unlink-evolution-task', item.task_id)"
                >
                  ×
                </button>
              </div>
            </li>
          </ul>
          <p v-else class="workshop-muted">{{ t("workshop.testing.evolution.noTasks") }}</p>
        </section>

        <section v-if="unlinkedEvolutionTasks.length > 0" class="workshop-evolution-tasks">
          <h5>{{ t("workshop.testing.evolution.unlinkedTitle") }}</h5>
          <ul>
            <li
              v-for="item in unlinkedEvolutionTasks"
              :key="item.task_id"
              :data-evolution-unlinked-id="item.task_id"
            >
              <div class="workshop-evolution-task-main">
                <code class="workshop-evolution-task-id" :title="item.task_id">{{
                  shortTaskId(item.task_id)
                }}</code>
                <span class="workshop-evolution-status" :data-status="item.status">
                  {{ evolutionStatusLabel(item.status) }}
                </span>
                <code v-if="candidateVersionOf(item)">{{ candidateVersionOf(item) }}</code>
              </div>
              <div class="workshop-evolution-task-actions">
                <button
                  type="button"
                  class="workshop-evolution-report"
                  @click="emit('open-evolution-task', item.task_id)"
                >
                  {{ t("workshop.testing.evolution.viewReport") }}
                </button>
                <button
                  type="button"
                  class="workshop-evolution-link"
                  @click="emit('link-evolution-task', item.task_id)"
                >
                  {{ t("workshop.testing.evolution.link") }}
                </button>
              </div>
            </li>
          </ul>
        </section>

        <section class="workshop-evolution-version-picker">
          <h5>{{ t("workshop.testing.evolution.versionsTitle") }}</h5>
          <ul v-if="evolutionVersions.length > 0" class="workshop-evolution-versions">
            <li
              v-for="item in evolutionVersions"
              :key="item.version"
              :data-version="item.version"
              :class="{
                'workshop-evolution-version-row--mounted': mountedEvolutionVersion === item.version,
              }"
            >
              <label class="workshop-evolution-version">
                <input
                  type="radio"
                  name="workshop-evolution-version"
                  :value="item.version"
                  :checked="selectedEvolutionVersion === item.version"
                  :disabled="!item.selectable || evolutionRerunBusy || testingBusy"
                  @change="emit('select-evolution-version', item.version)"
                />
                <span class="workshop-evolution-version-main">
                  <code>{{ item.version }}</code>
                  <span v-if="item.isOriginal">
                    {{ t("workshop.testing.evolution.original") }}
                  </span>
                  <template v-else>
                    <span
                      v-if="isRetested(item.version)"
                      class="workshop-evolution-badge"
                      data-badge="retested"
                    >
                      {{ t("workshop.testing.evolution.installedRetested") }}
                    </span>
                    <span v-else class="workshop-evolution-badge" data-badge="unverified">
                      {{ t("workshop.testing.evolution.installedUnverified") }}
                    </span>
                  </template>
                  <span
                    v-if="mountedEvolutionVersion === item.version"
                    class="workshop-evolution-mounted"
                    data-mounted-chip
                  >
                    {{ t("workshop.testing.evolution.mountedChip") }}
                  </span>
                </span>
              </label>
              <div class="workshop-evolution-task-actions">
                <button
                  v-if="!item.isOriginal && isRetested(item.version)"
                  type="button"
                  class="workshop-evolution-report"
                  data-open-retest-round
                  @click="emit('open-retest-round', item.version)"
                >
                  {{ t("workshop.testing.evolution.openRetestRound") }}
                </button>
                <button
                  v-if="item.evolutionTaskId"
                  type="button"
                  class="workshop-evolution-report"
                  @click="emit('open-evolution-task', item.evolutionTaskId)"
                >
                  {{ t("workshop.testing.evolution.viewReport") }}
                </button>
              </div>
            </li>
          </ul>
          <p v-else class="workshop-muted">{{ t("workshop.testing.evolution.empty") }}</p>
        </section>
        <div class="workshop-evolution-actions">
          <UiButton
            size="xs"
            variant="secondary"
            data-mount-rerun
            :disabled="
              evolutionRerunBusy ||
              testingBusy ||
              prepareEnvBusy ||
              !testingActive ||
              selectedEvolutionVersion === ''
            "
            @click="emit('mount-rerun')"
          >
            {{
              evolutionRerunBusy
                ? t("workshop.testing.evolution.mountingAndRunning")
                : t("workshop.testing.evolution.mountAndRerun")
            }}
          </UiButton>
          <p v-if="noRunnableCases()" class="workshop-warning">
            {{ t("workshop.testing.evolution.emptyCases") }}
          </p>
          <p v-else>{{ t("workshop.testing.evolution.singleVersionNote") }}</p>
        </div>
      </div>

      <p v-if="testingError" class="workshop-error" role="alert">{{ testingError }}</p>

      <div class="workshop-case-list">
        <article
          v-for="(item, index) in cases"
          :key="item.id"
          class="workshop-case"
          :class="{
            selected: selectedCaseId === item.id,
            'workshop-case-ran': Boolean(item.turnId),
          }"
          @click="item.turnId && emit('select-case', item.id)"
        >
          <div class="workshop-case-head">
            <strong>{{ t("workshop.testing.caseLabel", { n: index + 1 }) }}</strong>
            <span v-if="item.turnId" class="workshop-case-view-run">
              {{ t("workshop.testing.viewRun") }}
            </span>
            <UiButton size="xs" variant="ghost" @click.stop="emit('remove-case', item.id)"
              >×</UiButton
            >
          </div>
          <textarea
            :value="item.content"
            rows="2"
            :placeholder="t('workshop.testing.input')"
            @click.stop
            @input="emit('update-case', item.id, ($event.target as HTMLTextAreaElement).value)"
          />
        </article>
        <p v-if="cases.length === 0" class="workshop-muted">{{ t("workshop.testing.empty") }}</p>
      </div>

      <footer class="workshop-testing-actions">
        <UiButton
          variant="primary"
          size="sm"
          :disabled="testingBusy || !testTargetAvailable || cases.length === 0 || !testingActive"
          @click="emit('run-tests')"
        >
          {{ testingBusy ? t("workshop.testing.running") : t("workshop.testing.run") }}
        </UiButton>
        <p class="workshop-muted">{{ t("workshop.testing.noJudgeHint") }}</p>
        <p v-if="testAgentCreating" class="workshop-muted">
          {{ t("workshop.testing.creatingAgent") }}
        </p>
        <p v-if="!testTargetAvailable && !testAgentCreating" class="workshop-warning">
          {{ t("workshop.testing.noTarget") }}
        </p>
      </footer>
    </div>
  </section>
</template>

<style scoped>
.workshop-test-cases-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex-shrink: 0;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
  overflow: hidden;
}

.workshop-test-cases-panel:not(.workshop-test-cases-panel--collapsed) {
  height: var(--test-panel-height);
}

.workshop-test-cases-panel--collapsed {
  flex: none;
}

.workshop-test-panel-resize-handle {
  appearance: none;
  display: flex;
  height: 0.5rem;
  align-items: center;
  justify-content: center;
  cursor: row-resize;
  touch-action: none;
  user-select: none;
  background: var(--color-surface-2);
  border: 0;
  border-block-end: 1px solid var(--color-border);
  padding: 0;
  width: 100%;
  flex-shrink: 0;
}

.workshop-test-panel-grip {
  width: 2.5rem;
  height: 0.1875rem;
  border-radius: 999px;
  background: var(--color-border-strong);
  transition: background-color 0.15s ease;
}

.workshop-test-panel-resize-handle:hover .workshop-test-panel-grip,
.workshop-test-panel-resize-handle.is-active .workshop-test-panel-grip,
.workshop-test-panel-resize-handle:focus-visible .workshop-test-panel-grip {
  background: var(--color-text-muted);
}

.workshop-test-panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-2);
  min-height: 2.25rem;
  padding: 0.375rem var(--spacing-3);
  background: var(--color-surface-2);
  flex-shrink: 0;
}

.workshop-test-panel-head--open {
  border-block-end: 1px solid var(--color-border);
}

.workshop-test-panel-toggle {
  appearance: none;
  border: 0;
  background: transparent;
  padding: 0;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: var(--spacing-2);
  color: var(--color-text);
  font-size: var(--font-ui-note);
  font-weight: 600;
  line-height: var(--leading-tight);
}

.workshop-test-panel-toggle:hover {
  color: var(--color-action);
}

.workshop-test-panel-toggle h3 {
  margin: 0;
  font-size: inherit;
  font-weight: inherit;
}

.workshop-test-panel-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 1.25rem;
  height: 1.125rem;
  border-radius: 999px;
  padding-inline: 0.375rem;
  background: var(--color-surface-3);
  color: var(--color-text-muted);
  font-size: var(--font-ui-eyebrow);
  font-weight: 500;
  line-height: 1;
}

.workshop-test-panel-hint {
  margin: 0;
}

.workshop-test-panel-body {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-2);
  min-height: 0;
  overflow-y: auto;
  padding: var(--spacing-2) var(--spacing-3) var(--spacing-3);
}

.workshop-muted,
.workshop-format-hint {
  margin: 0;
  color: var(--color-text-muted);
  font-size: var(--font-ui-note);
}

.workshop-error {
  margin: 0;
  color: var(--color-danger);
  font-size: var(--font-ui-note);
}

.workshop-warning {
  margin: 0;
  color: var(--color-warn);
  font-size: var(--font-ui-note);
}

.workshop-env-warning {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-2);
  padding: var(--spacing-2) var(--spacing-3);
  border: 1px solid var(--color-warn);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--color-warn) 8%, var(--color-surface));
  color: var(--color-warn);
  flex-wrap: wrap;
}

.workshop-env-status {
  display: grid;
  gap: 0.25rem;
  min-width: 0;
  flex: 1;
}

.workshop-env-status p {
  margin: 0;
  font-size: var(--font-ui-note);
}

.workshop-env-ready {
  color: var(--color-success);
}

.workshop-env-mounts {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem var(--spacing-3);
  font-size: var(--font-ui-eyebrow);
}

.workshop-env-mounts li {
  display: inline-flex;
  gap: 0.25rem;
  align-items: baseline;
}

.workshop-env-mount-error {
  color: var(--color-danger);
}

.workshop-case-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--spacing-2);
}

.workshop-upload {
  display: inline-flex;
  align-items: center;
  height: 1.375rem;
  padding-inline: var(--spacing-2);
  border-radius: var(--radius-md);
  border: 1px solid var(--color-border-strong);
  background: var(--color-surface-2);
  color: var(--color-text);
  cursor: pointer;
  font-size: var(--font-ui-eyebrow);
  font-weight: 500;
  transition: background-color 0.15s ease;
}

.workshop-upload:hover {
  background: var(--color-surface-3);
}

.workshop-upload input[type="file"] {
  display: none;
}

.workshop-format-hint {
  flex-basis: 100%;
  font-size: var(--font-ui-eyebrow);
  color: var(--color-text-subtle);
}

.workshop-evolution-panel {
  display: grid;
  gap: var(--spacing-2);
  padding: var(--spacing-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface-2);
}

.workshop-evolution-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-2);
}

.workshop-evolution-head h4 {
  margin: 0;
  font-size: 0.875rem;
  font-weight: 600;
}

.workshop-evolution-running {
  margin: 0;
  color: var(--color-text-muted);
  font-size: 0.75rem;
}

.workshop-evolution-tasks,
.workshop-evolution-version-picker {
  display: grid;
  gap: var(--spacing-2);
}

.workshop-evolution-tasks h5,
.workshop-evolution-version-picker h5 {
  margin: 0;
  color: var(--color-text-muted);
  font-size: 0.75rem;
  font-weight: 600;
}

.workshop-evolution-tasks ul,
.workshop-evolution-versions {
  display: grid;
  gap: var(--spacing-2);
  margin: 0;
  padding: 0;
  list-style: none;
}

.workshop-evolution-tasks li,
.workshop-evolution-versions li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-2);
  padding: var(--spacing-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface);
}

/* 任务行是多行信息（主行 + 细节行 + 操作行），纵向排；版本行保持横向。 */
.workshop-evolution-tasks li {
  flex-direction: column;
  align-items: stretch;
}

.workshop-evolution-task-id {
  font-size: 0.75rem;
}

.workshop-evolution-task-detail {
  display: flex;
  flex-wrap: wrap;
  gap: var(--spacing-2);
  color: var(--color-text-muted);
  font-size: 0.75rem;
}

.workshop-evolution-task-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--spacing-2);
}

.workshop-evolution-link,
.workshop-evolution-unlink,
.workshop-evolution-notice-dismiss {
  appearance: none;
  border: 0;
  padding: 0;
  color: var(--color-primary);
  background: transparent;
  cursor: pointer;
  font-size: 0.75rem;
}

.workshop-evolution-unlink,
.workshop-evolution-notice-dismiss {
  color: var(--color-text-muted);
}

.workshop-evolution-notice {
  display: flex;
  align-items: center;
  gap: var(--spacing-2);
  padding: var(--spacing-2);
  border: 1px solid var(--color-primary);
  border-radius: var(--radius-md);
  background: var(--color-surface);
}

.workshop-evolution-notice-text {
  flex: 1;
  min-width: 0;
  font-size: 0.75rem;
}

.workshop-evolution-badge,
.workshop-evolution-mounted {
  padding: 0 var(--spacing-2);
  border-radius: var(--radius-md);
  border: 1px solid var(--color-border);
  font-size: 0.75rem;
  white-space: nowrap;
}

.workshop-evolution-badge[data-badge="retested"] {
  color: var(--color-success);
  border-color: var(--color-success);
}

.workshop-evolution-badge[data-badge="unverified"] {
  color: var(--color-text-muted);
}

/* 实际挂载的版本：与单选意图区分开的高亮。 */
.workshop-evolution-mounted {
  color: var(--color-primary);
  border-color: var(--color-primary);
}

.workshop-evolution-version-row--mounted {
  border-color: var(--color-primary);
}

.workshop-evolution-task-main {
  display: flex;
  align-items: center;
  gap: var(--spacing-2);
  min-width: 0;
  color: var(--color-text-muted);
  font-size: 0.75rem;
}

.workshop-evolution-status {
  color: var(--color-text);
  font-weight: 600;
}

.workshop-evolution-version {
  display: flex;
  align-items: center;
  gap: var(--spacing-2);
  min-width: 0;
}

.workshop-evolution-version-main {
  display: flex;
  align-items: center;
  gap: var(--spacing-2);
  min-width: 0;
  font-size: 0.75rem;
  color: var(--color-text-muted);
}

.workshop-evolution-report {
  appearance: none;
  border: 0;
  padding: 0;
  color: var(--color-primary);
  background: transparent;
  cursor: pointer;
  font-size: 0.75rem;
}

.workshop-evolution-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-2);
}

.workshop-evolution-actions p {
  margin: 0;
  color: var(--color-text-muted);
  font-size: 0.75rem;
}

.workshop-case-list {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-2);
  min-height: 9rem;
  overflow-y: auto;
  padding-block-end: 0.25rem;
}

.workshop-case {
  display: grid;
  gap: 0.375rem;
  padding: var(--spacing-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface);
  transition:
    border-color 0.12s ease,
    background-color 0.12s ease;
}

.workshop-case.selected {
  border-color: var(--color-selected-line);
  background: var(--color-selected);
  box-shadow: inset 0.1875rem 0 0 var(--color-selected-line);
}

.workshop-case-ran {
  cursor: pointer;
  border-color: var(--color-border-strong);
}

.workshop-case-ran:hover {
  border-color: var(--color-selected-line);
  background: var(--row-tint-hover);
}

.workshop-case-head {
  display: flex;
  align-items: center;
  gap: var(--spacing-2);
  font-size: var(--font-ui-note);
}

.workshop-case-head strong {
  flex: 1;
  font-weight: 600;
  color: var(--color-text);
}

.workshop-case-view-run {
  color: var(--color-text-muted);
  font-size: var(--font-ui-eyebrow);
  white-space: nowrap;
}

.workshop-case textarea {
  width: 100%;
  box-sizing: border-box;
  padding: var(--spacing-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-2);
  color: var(--color-text);
  font-family: inherit;
  font-size: var(--font-ui-note);
  line-height: var(--leading-note);
  resize: vertical;
  field-sizing: content;
  min-height: 3.25rem;
  max-height: 12rem;
}

.workshop-case textarea:focus-visible {
  outline: 0.125rem solid var(--color-selected-line);
  outline-offset: 0.0625rem;
}

.workshop-testing-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--spacing-2);
  padding-top: 0.25rem;
  border-top: 1px solid var(--color-border);
  flex-shrink: 0;
}
</style>
