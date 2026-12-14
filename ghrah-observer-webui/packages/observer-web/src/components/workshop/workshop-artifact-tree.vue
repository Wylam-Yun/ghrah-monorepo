<!--
SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>

SPDX-License-Identifier: Apache-2.0
-->

<script setup lang="ts">
import { reactive } from "vue";
import { useI18n } from "vue-i18n";

import type { WorkshopArtifactNode } from "./workshop-artifacts";

defineOptions({ name: "WorkshopArtifactTree" });

const props = defineProps<{
  /** 当前层要渲染的节点（递归时是某目录/分区的 children）。 */
  nodes: readonly WorkshopArtifactNode[];
  selectedId: string;
  /** 深度缩进由层级自身承担，不额外传。 */
}>();

const emit = defineEmits<{
  select: [node: WorkshopArtifactNode];
}>();

const { t } = useI18n();

/** 展开状态：节点 id → 是否收起。非受控，组件生命周期内保留（第一版不持久化）。 */
const collapsed = reactive(new Map<string, boolean>());

function isExpanded(node: WorkshopArtifactNode): boolean {
  return !(collapsed.get(node.id) ?? false);
}

function toggleCollapse(node: WorkshopArtifactNode) {
  collapsed.set(node.id, isExpanded(node));
}

function nodeLabel(node: WorkshopArtifactNode): string {
  return node.labelKey ? t(node.labelKey) : (node.label ?? node.id);
}

function onClick(node: WorkshopArtifactNode) {
  // 分区/目录行点击即收起展开；对象行点击是选中。
  if (node.children) {
    toggleCollapse(node);
    return;
  }
  // 父级已算好 selectable（阶段门控和 spec 例外）；这里只照此禁用。
  if (node.selectable) emit("select", node);
}
</script>

<template>
  <!-- 递归自引用：按自身文件名引用，渲染任意深度的目录。 -->
  <ul class="workshop-artifact-tree" role="tree" :aria-label="t('workshop.ide.artifacts')">
    <li
      v-for="node in props.nodes"
      :key="node.id"
      role="treeitem"
      :aria-expanded="node.children ? isExpanded(node) : undefined"
    >
      <button
        type="button"
        class="workshop-artifact-row"
        :class="{
          'workshop-artifact-row--branch': Boolean(node.children),
          'workshop-artifact-row--selected': props.selectedId === node.id,
          'workshop-artifact-row--muted': !node.selectable,
        }"
        :aria-current="props.selectedId === node.id ? 'true' : undefined"
        :disabled="!node.children && !node.selectable"
        :title="nodeLabel(node)"
        @click="onClick(node)"
      >
        <span class="workshop-artifact-caret" aria-hidden="true">{{
          node.children ? (isExpanded(node) ? "▾" : "▸") : "•"
        }}</span>
        <span class="workshop-artifact-label">{{ nodeLabel(node) }}</span>
      </button>
      <WorkshopArtifactTree
        v-if="node.children && isExpanded(node)"
        class="workshop-artifact-children"
        :nodes="node.children"
        :selected-id="props.selectedId"
        role="group"
        @select="emit('select', $event)"
      />
    </li>
  </ul>
</template>

<style scoped>
.workshop-artifact-tree,
.workshop-artifact-children {
  margin: 0;
  padding: 0;
  list-style: none;
}

.workshop-artifact-tree > li + li > .workshop-artifact-row--branch {
  margin-top: var(--spacing-2);
}

.workshop-artifact-children {
  margin-inline-start: 0.5rem;
  padding-inline-start: var(--spacing-2);
  border-inline-start: 1px solid var(--color-border);
}

.workshop-artifact-row {
  appearance: none;
  border: 0;
  background: transparent;
  cursor: pointer;
  display: flex;
  width: 100%;
  min-height: 1.75rem;
  align-items: center;
  gap: 0.375rem;
  padding: 0.25rem var(--spacing-2);
  border-radius: var(--radius-md);
  color: var(--color-text);
  font-size: var(--font-ui-note);
  line-height: var(--leading-tight);
  text-align: start;
  transition:
    background-color 0.12s ease,
    color 0.12s ease;
}

.workshop-artifact-row--branch {
  color: var(--color-text-muted);
  font-size: var(--font-ui-eyebrow);
  font-weight: 600;
  letter-spacing: 0.02em;
}

.workshop-artifact-row--muted {
  color: var(--color-text-subtle);
}

.workshop-artifact-row:disabled {
  cursor: default;
  opacity: 0.72;
}

.workshop-artifact-row--selected {
  background: var(--color-selected);
  color: var(--color-text);
  font-weight: 600;
  box-shadow: inset 0.125rem 0 0 var(--color-selected-line);
}

.workshop-artifact-row:hover:not(.workshop-artifact-row--selected, :disabled) {
  background: var(--row-tint-hover);
}

.workshop-artifact-caret {
  flex-shrink: 0;
  width: 0.75rem;
  text-align: center;
  color: var(--color-text-subtle);
  font-size: var(--font-ui-eyebrow);
}

.workshop-artifact-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
