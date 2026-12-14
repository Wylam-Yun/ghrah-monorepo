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
  gap: var(--spacing-2);
  padding: var(--spacing-1) var(--spacing-2);
  border-block-end: 1px solid var(--color-border);
}

.workshop-agent-target-label {
  flex-shrink: 0;
  color: var(--color-text-subtle);
  font-size: var(--font-ui-eyebrow);
}

.workshop-agent-target-chip {
  border-radius: 999px;
  padding-block: 0.125rem;
  padding-inline: var(--spacing-2);
  border: 1px solid var(--color-border-strong);
  color: var(--color-text-primary);
  font-size: var(--font-ui-eyebrow);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workshop-agent-target-chip--active {
  border-color: var(--color-accent);
  background: var(--color-selected-line);
  font-weight: var(--font-weight-semibold);
}

.workshop-agent-target-chip:disabled {
  opacity: var(--opacity-disabled);
  cursor: not-allowed;
}
</style>
