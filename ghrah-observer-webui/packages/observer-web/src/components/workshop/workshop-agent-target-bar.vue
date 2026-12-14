<!--
SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>

SPDX-License-Identifier: Apache-2.0
-->

<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";

defineOptions({ name: "WorkshopAgentTargetBar" });

const props = defineProps<{
  /** 构造 Agent（恒有）。 */
  builderAgentId: string;
  builderAgentName: string;
  /** 测试 Agent（可选；不存在时对应按钮 disabled）。 */
  testAgentId: string;
  testAgentName: string;
  /** 当前生效 targets（可能因 @mention 临时变成多目标）。 */
  targets: readonly string[];
}>();

const emit = defineEmits<{
  select: [agentId: string];
}>();

const { t } = useI18n();

const builderActive = computed(() => props.targets.includes(props.builderAgentId));
const testActive = computed(() =>
  props.testAgentId ? props.targets.includes(props.testAgentId) : false,
);
</script>

<template>
  <div
    class="workshop-agent-target-bar"
    role="group"
    :aria-label="t('workshop.ide.chatTarget.label')"
  >
    <span class="workshop-agent-target-label">{{ t("workshop.ide.chatTarget.label") }}</span>
    <button
      type="button"
      class="workshop-agent-target-chip"
      :class="{ 'workshop-agent-target-chip--active': builderActive }"
      :aria-pressed="builderActive"
      @click="emit('select', builderAgentId)"
    >
      {{ t("workshop.ide.chatTarget.builder") }} · {{ builderAgentName }}
    </button>
    <button
      type="button"
      class="workshop-agent-target-chip"
      :class="{ 'workshop-agent-target-chip--active': testActive }"
      :aria-pressed="testActive"
      :disabled="!testAgentId"
      :title="testAgentId ? testAgentName : t('workshop.ide.chatTarget.testUnavailable')"
      @click="testAgentId && emit('select', testAgentId)"
    >
      {{ t("workshop.ide.chatTarget.test") }} · {{ testAgentName || "—" }}
    </button>
  </div>
</template>

<style scoped>
.workshop-agent-target-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.375rem var(--spacing-2);
  padding: var(--spacing-2) var(--spacing-3);
  border-block-end: 1px solid var(--color-border);
  background: var(--color-surface-2);
  flex-shrink: 0;
}

.workshop-agent-target-label {
  flex-shrink: 0;
  color: var(--color-text-muted);
  font-size: var(--font-ui-eyebrow);
  font-weight: 500;
}

.workshop-agent-target-chip {
  appearance: none;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  min-width: 0;
  max-width: 14rem;
  border-radius: 999px;
  padding: 0.1875rem 0.625rem;
  border: 1px solid var(--color-border-strong);
  background: var(--color-surface);
  color: var(--color-text-muted);
  font-size: var(--font-ui-eyebrow);
  line-height: var(--leading-meta);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  transition:
    border-color 0.12s ease,
    background-color 0.12s ease,
    color 0.12s ease;
}

.workshop-agent-target-chip:hover:not(:disabled, .workshop-agent-target-chip--active) {
  border-color: var(--color-selected-line);
  color: var(--color-text);
}

.workshop-agent-target-chip--active {
  border-color: var(--color-selected-line);
  background: var(--color-selected);
  color: var(--color-text);
  font-weight: 600;
}

.workshop-agent-target-chip:disabled {
  opacity: 0.45;
  cursor: not-allowed;
  background: transparent;
}
</style>
