// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

// @vitest-environment happy-dom

import { beforeEach, describe, expect, it } from "vitest";
import {
  WORKSHOP_CHAT_WIDTH_DEFAULT_REM,
  WORKSHOP_CHAT_WIDTH_MAX_REM,
  WORKSHOP_CHAT_WIDTH_MIN_REM,
  WORKSHOP_TREE_WIDTH_DEFAULT_REM,
  WORKSHOP_TREE_WIDTH_MAX_REM,
  WORKSHOP_TREE_WIDTH_MIN_REM,
  cancelWorkshopChatWidthPreview,
  cancelWorkshopTreeWidthPreview,
  initWorkshopColumnWidths,
  normalizeWorkshopChatWidth,
  normalizeWorkshopTreeWidth,
  previewWorkshopChatWidth,
  previewWorkshopTreeWidth,
  resetWorkshopChatWidth,
  resetWorkshopTreeWidth,
  setWorkshopChatWidth,
  setWorkshopTreeWidth,
  workshopChatWidthHasPreference,
  workshopChatWidthRem,
  workshopTreeWidthHasPreference,
  workshopTreeWidthRem,
} from "./useWorkshopColumnWidths";

const TREE_KEY = "ghrah.workspace.workshop-tree-width";
const CHAT_KEY = "ghrah.workspace.workshop-chat-width";

function appliedTreeWidth(): string {
  return document.documentElement.style.getPropertyValue("--workshop-tree-width");
}

function appliedChatWidth(): string {
  return document.documentElement.style.getPropertyValue("--workshop-chat-width");
}

describe("workshop column width normalization", () => {
  it("无偏好或值损坏时回默认，越界时夹到范围内", () => {
    expect(normalizeWorkshopTreeWidth(null)).toBe(WORKSHOP_TREE_WIDTH_DEFAULT_REM);
    expect(normalizeWorkshopTreeWidth("bad")).toBe(WORKSHOP_TREE_WIDTH_DEFAULT_REM);
    expect(normalizeWorkshopTreeWidth(1)).toBe(WORKSHOP_TREE_WIDTH_MIN_REM);
    expect(normalizeWorkshopTreeWidth(100)).toBe(WORKSHOP_TREE_WIDTH_MAX_REM);
    expect(normalizeWorkshopChatWidth(undefined)).toBe(WORKSHOP_CHAT_WIDTH_DEFAULT_REM);
    expect(normalizeWorkshopChatWidth(1)).toBe(WORKSHOP_CHAT_WIDTH_MIN_REM);
    expect(normalizeWorkshopChatWidth(100)).toBe(WORKSHOP_CHAT_WIDTH_MAX_REM);
  });
});

describe("workshop column width storage and preview", () => {
  beforeEach(() => {
    localStorage.clear();
    resetWorkshopTreeWidth();
    resetWorkshopChatWidth();
  });

  it("没有存储偏好时初始化不写 CSS 变量，列宽继续跟随流体默认", () => {
    initWorkshopColumnWidths();
    expect(workshopTreeWidthRem.value).toBe(WORKSHOP_TREE_WIDTH_DEFAULT_REM);
    expect(workshopChatWidthRem.value).toBe(WORKSHOP_CHAT_WIDTH_DEFAULT_REM);
    expect(workshopTreeWidthHasPreference.value).toBe(false);
    expect(workshopChatWidthHasPreference.value).toBe(false);
    expect(appliedTreeWidth()).toBe("");
    expect(appliedChatWidth()).toBe("");
  });

  it("有存储偏好时初始化恢复宽度和偏好标记", () => {
    localStorage.setItem(TREE_KEY, "12");
    localStorage.setItem(CHAT_KEY, "31");
    initWorkshopColumnWidths();
    expect(workshopTreeWidthRem.value).toBe(12);
    expect(workshopChatWidthRem.value).toBe(31);
    expect(workshopTreeWidthHasPreference.value).toBe(true);
    expect(workshopChatWidthHasPreference.value).toBe(true);
    expect(appliedTreeWidth()).toBe("12rem");
    expect(appliedChatWidth()).toBe("31rem");
  });

  it("损坏的存储值不算用户偏好，初始化仍跟随流体默认", () => {
    localStorage.setItem(TREE_KEY, "bad");
    localStorage.setItem(CHAT_KEY, "");
    initWorkshopColumnWidths();
    expect(workshopTreeWidthRem.value).toBe(WORKSHOP_TREE_WIDTH_DEFAULT_REM);
    expect(workshopChatWidthRem.value).toBe(WORKSHOP_CHAT_WIDTH_DEFAULT_REM);
    expect(workshopTreeWidthHasPreference.value).toBe(false);
    expect(workshopChatWidthHasPreference.value).toBe(false);
    expect(appliedTreeWidth()).toBe("");
    expect(appliedChatWidth()).toBe("");
  });

  it("预览只写内联变量，不改提交值也不写盘", () => {
    previewWorkshopTreeWidth(13);
    previewWorkshopChatWidth(33);
    expect(appliedTreeWidth()).toBe("13rem");
    expect(appliedChatWidth()).toBe("33rem");
    expect(workshopTreeWidthRem.value).toBe(WORKSHOP_TREE_WIDTH_DEFAULT_REM);
    expect(workshopChatWidthRem.value).toBe(WORKSHOP_CHAT_WIDTH_DEFAULT_REM);
    expect(localStorage.getItem(TREE_KEY)).toBeNull();
    expect(localStorage.getItem(CHAT_KEY)).toBeNull();
  });

  it("提交后写状态和存储，复位后回到无偏好状态", () => {
    setWorkshopTreeWidth(13);
    setWorkshopChatWidth(33);
    expect(localStorage.getItem(TREE_KEY)).toBe("13");
    expect(localStorage.getItem(CHAT_KEY)).toBe("33");
    expect(workshopTreeWidthHasPreference.value).toBe(true);
    expect(workshopChatWidthHasPreference.value).toBe(true);

    resetWorkshopTreeWidth();
    resetWorkshopChatWidth();
    expect(localStorage.getItem(TREE_KEY)).toBeNull();
    expect(localStorage.getItem(CHAT_KEY)).toBeNull();
    expect(appliedTreeWidth()).toBe("");
    expect(appliedChatWidth()).toBe("");
    expect(workshopTreeWidthHasPreference.value).toBe(false);
    expect(workshopChatWidthHasPreference.value).toBe(false);
  });

  it("无偏好时取消预览会移除变量，而不是把当前流体宽度钉死", () => {
    previewWorkshopTreeWidth(13);
    previewWorkshopChatWidth(33);
    cancelWorkshopTreeWidthPreview();
    cancelWorkshopChatWidthPreview();
    expect(appliedTreeWidth()).toBe("");
    expect(appliedChatWidth()).toBe("");
  });

  it("有偏好时取消预览回到已提交宽度", () => {
    setWorkshopTreeWidth(12);
    setWorkshopChatWidth(31);
    previewWorkshopTreeWidth(14);
    previewWorkshopChatWidth(34);
    cancelWorkshopTreeWidthPreview();
    cancelWorkshopChatWidthPreview();
    expect(appliedTreeWidth()).toBe("12rem");
    expect(appliedChatWidth()).toBe("31rem");
  });
});
