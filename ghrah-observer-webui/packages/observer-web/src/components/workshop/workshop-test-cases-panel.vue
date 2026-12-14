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
</script>

<template>
  <section
    class="workshop-testing-cases workshop-test-cases-panel"
    :class="{ 'workshop-test-cases-panel--collapsed': collapsed }"
    :style="collapsed ? undefined : { '--test-panel-height': `${heightRem}rem` }"
    :aria-label="t('workshop.testing.cases')"
  >
    <button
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

    <header class="workshop-test-panel-head">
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
  border-block-start: 1px solid var(--color-border);
  background: var(--color-surface);
}

/* 展开时高度由父级给的 rem 变量控制；内部自己滚动，不把中间列挤没。 */
.workshop-test-cases-panel:not(.workshop-test-cases-panel--collapsed) {
  height: var(--test-panel-height);
}

.workshop-test-cases-panel--collapsed {
  flex: none;
}

.workshop-test-panel-resize-handle {
  display: flex;
  height: 0.5rem;
  align-items: center;
  justify-content: center;
  cursor: row-resize;
  touch-action: none;
  user-select: none;
  background: transparent;
  border: 0;
  padding: 0;
  width: 100%;
}

.workshop-test-panel-resize-handle:disabled {
  cursor: default;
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
  background: var(--color-text-subtle);
}

.workshop-test-panel-resize-handle:focus-visible {
  outline: 0.125rem solid var(--color-selected-line);
  outline-offset: -0.125rem;
}

.workshop-test-panel-head {
  display: flex;
  align-items: center;
  gap: var(--spacing-2);
  padding-inline: var(--spacing-3);
  flex-shrink: 0;
}

.workshop-test-panel-toggle {
  display: flex;
  align-items: center;
  gap: var(--spacing-2);
  color: var(--color-text-primary);
}

.workshop-test-panel-toggle h3 {
  margin: 0;
}

.workshop-test-panel-count {
  border-radius: 999px;
  padding-inline: var(--spacing-2);
  background: var(--color-selected-line);
  color: var(--color-text-subtle);
  font-size: var(--font-ui-eyebrow);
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
  padding: var(--spacing-1) var(--spacing-3) var(--spacing-2);
}

/* 用例行沿用全局 workshop-case 样式（父级非 scoped 部分已定义），这里补紧凑布局。 */
.workshop-test-panel-body :deep(.workshop-case-list) {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-2);
}

.workshop-case-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--spacing-2);
}

.workshop-format-hint {
  flex-basis: 100%;
  margin: 0;
  color: var(--color-text-subtle);
  font-size: var(--font-ui-eyebrow);
}

.workshop-testing-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--spacing-2);
  flex-shrink: 0;
}

/* 环境准备状态与用例行直接复用父组件已有的全局类（workshop-env-warning 等）。 */
</style>
