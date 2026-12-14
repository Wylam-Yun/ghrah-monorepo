// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

import { ref } from "vue";

/**
 * 工坊 IDE 三栏的两侧栏宽（左导航树、右聊天）。中间工作区弹性吃剩余宽度，
 * 所以只持久化这两列；列宽是用户在同一块屏幕上的偏好，不按任务/项目分键。
 *
 * 交互模式与 useConversationWidth 一致：拖拽过程只写内联变量（预览），
 * 松手/键盘才提交响应式状态并写盘；宽度经 CSS 变量流进样式表，
 * 窄屏单列堆叠由媒体查询覆盖，变量自然失效。
 */
const TREE_STORAGE_KEY = "ghrah.workspace.workshop-tree-width";
const CHAT_STORAGE_KEY = "ghrah.workspace.workshop-chat-width";

export const WORKSHOP_TREE_WIDTH_DEFAULT_REM = 12.5;
export const WORKSHOP_TREE_WIDTH_MIN_REM = 9;
export const WORKSHOP_TREE_WIDTH_MAX_REM = 16;

export const WORKSHOP_CHAT_WIDTH_DEFAULT_REM = 26;
export const WORKSHOP_CHAT_WIDTH_MIN_REM = 18;
export const WORKSHOP_CHAT_WIDTH_MAX_REM = 32;

/** 方向键每按一次的步长。 */
export const WORKSHOP_COLUMN_WIDTH_STEP_REM = 1;

export const workshopTreeWidthRem = ref(WORKSHOP_TREE_WIDTH_DEFAULT_REM);
export const workshopChatWidthRem = ref(WORKSHOP_CHAT_WIDTH_DEFAULT_REM);

function readStored(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null; // 嵌入/隐私上下文可能禁用存储
  }
}

function writeStored(key: string, value: number) {
  try {
    globalThis.localStorage?.setItem(key, String(value));
  } catch {
    // 存不下就只保留内存状态，交互不受影响
  }
}

function clearStored(key: string) {
  try {
    globalThis.localStorage?.removeItem(key);
  } catch {
    // 同上：存储不可用时内存状态已足够
  }
}

function normalize(
  value: string | number | null | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value == null || (typeof value === "string" && value.trim() === "")) return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  // 两位小数足够，避免拖拽产生的浮点噪声写进存储。
  return Number(Math.min(max, Math.max(min, parsed)).toFixed(2));
}

function applyTreeWidth(value: number) {
  document.documentElement.style.setProperty("--workshop-tree-width", `${value}rem`);
}

function applyChatWidth(value: number) {
  document.documentElement.style.setProperty("--workshop-chat-width", `${value}rem`);
}

export function normalizeWorkshopTreeWidth(value: string | number | null | undefined): number {
  return normalize(
    value,
    WORKSHOP_TREE_WIDTH_DEFAULT_REM,
    WORKSHOP_TREE_WIDTH_MIN_REM,
    WORKSHOP_TREE_WIDTH_MAX_REM,
  );
}

export function normalizeWorkshopChatWidth(value: string | number | null | undefined): number {
  return normalize(
    value,
    WORKSHOP_CHAT_WIDTH_DEFAULT_REM,
    WORKSHOP_CHAT_WIDTH_MIN_REM,
    WORKSHOP_CHAT_WIDTH_MAX_REM,
  );
}

export function initWorkshopColumnWidths() {
  // 没有用户偏好时【不写】CSS 变量：样式表的 fallback 表达式随视口宽度响应式变化
  //（宽屏宽松、≤75rem 收窄），一旦写了变量就把响应式默认钉死了。
  const treeStored = readStored(TREE_STORAGE_KEY);
  const chatStored = readStored(CHAT_STORAGE_KEY);
  workshopTreeWidthRem.value = normalizeWorkshopTreeWidth(treeStored);
  workshopChatWidthRem.value = normalizeWorkshopChatWidth(chatStored);
  if (treeStored !== null) applyTreeWidth(workshopTreeWidthRem.value);
  if (chatStored !== null) applyChatWidth(workshopChatWidthRem.value);
}

export function setWorkshopTreeWidth(value: number) {
  workshopTreeWidthRem.value = normalizeWorkshopTreeWidth(value);
  applyTreeWidth(workshopTreeWidthRem.value);
  writeStored(TREE_STORAGE_KEY, workshopTreeWidthRem.value);
}

export function setWorkshopChatWidth(value: number) {
  workshopChatWidthRem.value = normalizeWorkshopChatWidth(value);
  applyChatWidth(workshopChatWidthRem.value);
  writeStored(CHAT_STORAGE_KEY, workshopChatWidthRem.value);
}

/** 复位 = 回到「无用户偏好」：清存储并移除变量，列宽重新跟随响应式默认。 */
export function resetWorkshopTreeWidth() {
  workshopTreeWidthRem.value = WORKSHOP_TREE_WIDTH_DEFAULT_REM;
  document.documentElement.style.removeProperty("--workshop-tree-width");
  clearStored(TREE_STORAGE_KEY);
}

export function resetWorkshopChatWidth() {
  workshopChatWidthRem.value = WORKSHOP_CHAT_WIDTH_DEFAULT_REM;
  document.documentElement.style.removeProperty("--workshop-chat-width");
  clearStored(CHAT_STORAGE_KEY);
}

/** 拖拽预览：只写内联变量，不碰响应式状态也不写盘，每帧不引起重渲染。 */
export function previewWorkshopTreeWidth(value: number) {
  applyTreeWidth(normalizeWorkshopTreeWidth(value));
}

export function previewWorkshopChatWidth(value: number) {
  applyChatWidth(normalizeWorkshopChatWidth(value));
}
