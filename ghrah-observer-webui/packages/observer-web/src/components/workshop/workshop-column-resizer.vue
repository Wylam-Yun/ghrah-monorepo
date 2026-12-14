<!--
SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>

SPDX-License-Identifier: Apache-2.0
-->

<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";

/**
 * 工坊 IDE 三栏的宽度手柄：树|中间 一条，中间|聊天 一条。
 *
 * 交互协议与 chat/conversation-resizer 相同（拖拽预览、松手提交、键盘步进、双击复位），
 * 区别在于列不是居中的：位移 1:1 映射到列宽，左手柄向右拖变宽、右手柄向左拖变宽。
 *
 * 只负责交互，不持有状态：preview 由父级写内联变量，commit 才写响应式状态与存储。
 */
const props = defineProps<{
  /** tree：树|中间手柄，向右拖树变宽；chat：中间|聊天手柄，向左拖聊天变宽。 */
  side: "tree" | "chat";
  /** 已提交的列宽（rem）。 */
  width: number;
  min: number;
  max: number;
  step: number;
}>();

const emit = defineEmits<{
  preview: [width: number];
  commit: [width: number];
  reset: [];
}>();

const { t } = useI18n();

// 抓手只在悬停、拖拽或键盘聚焦时渲染；命中区本身常驻（否则无从悬停）。
const hovering = ref(false);
const dragging = ref(false);
const focused = ref(false);
const gripVisible = computed(() => hovering.value || dragging.value || focused.value);

/** tree 列在左，右移变宽；chat 列在右，左移变宽。 */
const direction = computed(() => (props.side === "tree" ? 1 : -1));
const growKey = computed(() => (props.side === "tree" ? "ArrowRight" : "ArrowLeft"));
const shrinkKey = computed(() => (props.side === "tree" ? "ArrowLeft" : "ArrowRight"));

let startX = 0;
let startWidth = 0;
let pending = 0;

function clamp(value: number): number {
  return Math.min(props.max, Math.max(props.min, value));
}

/** 1px 折合多少 rem：以根字号为准，字号缩放后拖拽手感保持一致。 */
function pxToRem(): number {
  const root = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  return Number.isFinite(root) && root > 0 ? 1 / root : 1 / 16;
}

function onPointerDown(event: PointerEvent) {
  if (event.button !== 0) return;
  dragging.value = true;
  startX = event.clientX;
  startWidth = props.width;
  pending = props.width;
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  // 拖拽时不要选中文本，也不要触发浏览器的原生拖拽。
  event.preventDefault();
}

function onPointerMove(event: PointerEvent) {
  if (!dragging.value) return;
  pending = clamp(startWidth + (event.clientX - startX) * pxToRem() * direction.value);
  emit("preview", pending);
}

function onPointerUp(event: PointerEvent) {
  if (!dragging.value) return;
  dragging.value = false;
  const target = event.currentTarget as HTMLElement;
  if (target.hasPointerCapture(event.pointerId)) target.releasePointerCapture(event.pointerId);
  emit("commit", pending);
}

function onPointerCancel(event: PointerEvent) {
  if (!dragging.value) return;
  dragging.value = false;
  const target = event.currentTarget as HTMLElement;
  if (target.hasPointerCapture(event.pointerId)) target.releasePointerCapture(event.pointerId);
  // 取消时回落到已提交值，避免停在半途的预览宽度上。
  emit("preview", props.width);
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === growKey.value) {
    event.preventDefault();
    emit("commit", clamp(props.width + props.step));
    return;
  }
  if (event.key === shrinkKey.value) {
    event.preventDefault();
    emit("commit", clamp(props.width - props.step));
    return;
  }
  if (event.key === "Home") {
    event.preventDefault();
    emit("commit", props.min);
    return;
  }
  if (event.key === "End") {
    event.preventDefault();
    emit("commit", props.max);
  }
}
</script>

<template>
  <div
    :class="['workshop-column-resizer', `is-${side}`, { 'is-active': dragging }]"
    role="separator"
    aria-orientation="vertical"
    :aria-label="t('workshop.ide.resize.handle')"
    :aria-valuenow="Math.round(width)"
    :aria-valuemin="min"
    :aria-valuemax="max"
    :title="t('workshop.ide.resize.hint')"
    tabindex="0"
    @pointerenter="hovering = true"
    @pointerleave="hovering = false"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerCancel"
    @keydown="onKeydown"
    @focus="focused = true"
    @blur="focused = false"
    @dblclick="emit('reset')"
  >
    <span v-if="gripVisible" class="workshop-column-grip" />
  </div>
</template>

<style scoped>
/*
 * 手柄跨在网格间隙上：命中区宽 0.75rem 居中于间隙，两侧各压栏内 0.125rem，
 * 不挡滚动条（栏自身的滚动条在内侧 padding 里）。位置用与列宽相同的 CSS 变量
 * 推算，列宽变化（含拖拽预览）手柄同步跟住。
 */
.workshop-column-resizer {
  position: absolute;
  inset-block: 0;
  display: flex;
  width: 0.75rem;
  align-items: center;
  justify-content: center;
  cursor: col-resize;
  touch-action: none;
  user-select: none;
  z-index: 4;
}

.workshop-column-resizer.is-tree {
  left: calc(
    var(--workshop-tree-width, var(--workshop-tree-width-fallback, 12.5rem)) + var(--spacing-2) /
      2 - 0.375rem
  );
}

.workshop-column-resizer.is-chat {
  right: calc(
    var(--workshop-chat-width, var(--workshop-chat-width-fallback, 26rem)) + var(--spacing-2) / 2 -
      0.375rem
  );
}

.workshop-column-grip {
  width: 0.1875rem;
  height: 2.5rem;
  border-radius: 999px;
  background: var(--color-border-strong);
  transition:
    background-color 0.15s ease,
    height 0.15s ease;
}

.workshop-column-resizer:hover .workshop-column-grip,
.workshop-column-resizer.is-active .workshop-column-grip,
.workshop-column-resizer:focus-visible .workshop-column-grip {
  height: 4rem;
  background: var(--color-text-subtle);
}

.workshop-column-resizer:focus-visible {
  outline: 0.125rem solid var(--color-selected-line);
  outline-offset: 0.125rem;
  border-radius: 0.25rem;
}

/* 窄屏单列堆叠时没有列宽可调，手柄隐藏。 */
@media (max-width: 56rem) {
  .workshop-column-resizer {
    display: none;
  }
}
</style>
