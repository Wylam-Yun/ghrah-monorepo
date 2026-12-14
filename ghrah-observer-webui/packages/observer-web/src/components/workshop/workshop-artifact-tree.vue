<!--
SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>

SPDX-License-Identifier: Apache-2.0
-->

<script setup lang="ts">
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
const collapsed = new Map<string, boolean>();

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

.workshop-artifact-children {
  padding-inline-start: var(--spacing-2);
}

.workshop-artifact-row {
  display: flex;
  width: 100%;
  align-items: center;
  gap: var(--spacing-1);
  padding-block: 0.125rem;
  padding-inline: var(--spacing-1);
  border-radius: var(--radius-sm);
  color: var(--color-text-primary);
  font-size: var(--font-ui-eyebrow);
  text-align: start;
  overflow-wrap: anywhere;
}

.workshop-artifact-row--branch {
  font-weight: var(--font-weight-semibold);
}

/* 不可选择的目录/分区仍是可点击的（收起展开），只是视觉弱化；真正不可用的对象行
   （empty 占位、被门控禁用的对象）没有点击语义，弱化 + 缩进符号一致即可。 */
.workshop-artifact-row--muted {
  color: var(--color-text-subtle);
}

.workshop-artifact-row--selected {
  background: var(--color-selected-line);
}

.workshop-artifact-row:hover:not(.workshop-artifact-row--selected) {
  background: var(--color-hover);
}

.workshop-artifact-caret {
  flex-shrink: 0;
  width: 0.875rem;
  color: var(--color-text-subtle);
}
</style>
