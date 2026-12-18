// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

// @vitest-environment happy-dom
import { mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import WorkshopColumnResizer from "./workshop-column-resizer.vue";

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

// happy-dom 的指针捕获实现不完整；这里只要求事件流，不需要真实捕获。
for (const method of ["setPointerCapture", "releasePointerCapture"] as const) {
  if (typeof HTMLElement.prototype[method] !== "function") {
    Object.defineProperty(HTMLElement.prototype, method, {
      configurable: true,
      value: () => undefined,
    });
  }
}
if (typeof HTMLElement.prototype.hasPointerCapture !== "function") {
  Object.defineProperty(HTMLElement.prototype, "hasPointerCapture", {
    configurable: true,
    value: () => true,
  });
}

function mountInGrid(side: "tree" | "chat" = "chat") {
  const grid = document.createElement("div");
  grid.style.display = "grid";
  grid.style.gridTemplateColumns = "168px 626px 512px";
  document.body.append(grid);
  document.documentElement.style.fontSize = "16px";
  const wrapper = mount(WorkshopColumnResizer, {
    attachTo: grid,
    props:
      side === "chat"
        ? { side, width: 30, min: 18, max: 36, step: 1 }
        : { side, width: 10.5, min: 9, max: 16, step: 1 },
  });
  // 宽度的权威来源是组件父网格的计算列宽，而不是 props 里的名义默认值。
  const host = wrapper.element.parentElement as HTMLElement;
  host.style.display = "grid";
  host.style.gridTemplateColumns = "168px 626px 512px";
  return wrapper;
}

describe("WorkshopColumnResizer", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    document.documentElement.removeAttribute("style");
  });

  it("键盘调整以父网格真实列宽为起点，不用名义默认值", async () => {
    const wrapper = mountInGrid();
    await wrapper.trigger("keydown", { key: "ArrowLeft" });
    expect(wrapper.emitted("commit")).toEqual([[33]]);
    wrapper.unmount();
  });

  it("separator 的 aria-valuenow 也报父网格里的真实列宽", async () => {
    const wrapper = mountInGrid();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await wrapper.vm.$nextTick();
    expect(wrapper.attributes("aria-valuenow")).toBe("32");
    wrapper.unmount();
  });

  it("tree 手柄的键盘方向与栏位方向一致", async () => {
    const wrapper = mountInGrid("tree");
    await wrapper.trigger("keydown", { key: "ArrowRight" });
    await wrapper.trigger("keydown", { key: "ArrowLeft" });
    expect(wrapper.emitted("commit")).toEqual([[11.5], [9.5]]);
    wrapper.unmount();
  });

  it("Home 和 End 直接提交最小与最大宽度", async () => {
    const wrapper = mountInGrid();
    await wrapper.trigger("keydown", { key: "End" });
    await wrapper.trigger("keydown", { key: "Home" });
    expect(wrapper.emitted("commit")).toEqual([[36], [18]]);
    wrapper.unmount();
  });

  it("动态上限允许超出旧固定值，只保留中间工作区最小宽", async () => {
    const wrapper = mountInGrid("chat");
    await wrapper.setProps({ max: 55 });
    await wrapper.trigger("keydown", { key: "End" });
    expect(wrapper.emitted("commit")).toEqual([[55]]);
    wrapper.unmount();
  });

  it("无法测得父网格宽度时只用下限限制，不执行 End 提交", async () => {
    const wrapper = mountInGrid("chat");
    await wrapper.setProps({ max: null });
    await wrapper.trigger("keydown", { key: "ArrowLeft" });
    await wrapper.trigger("keydown", { key: "End" });
    expect(wrapper.emitted("commit")).toEqual([[33]]);
    wrapper.unmount();
  });

  it("chat 指针拖拽先预览、松手才提交，位移按根字号换算", async () => {
    const wrapper = mountInGrid();
    await wrapper.trigger("pointerdown", { button: 0, pointerId: 1, clientX: 500 });
    await wrapper.trigger("pointermove", { pointerId: 1, clientX: 460 });
    expect(wrapper.emitted("preview")).toEqual([[34.5]]);
    expect(wrapper.emitted("commit")).toBeUndefined();
    await wrapper.trigger("pointerup", { pointerId: 1, clientX: 460 });
    expect(wrapper.emitted("commit")).toEqual([[34.5]]);
    wrapper.unmount();
  });

  it("tree 指针拖拽方向与栏位方向一致", async () => {
    const wrapper = mountInGrid("tree");
    await wrapper.trigger("pointerdown", { button: 0, pointerId: 1, clientX: 300 });
    await wrapper.trigger("pointermove", { pointerId: 1, clientX: 340 });
    await wrapper.trigger("pointerup", { pointerId: 1, clientX: 340 });
    expect(wrapper.emitted("preview")).toEqual([[13]]);
    expect(wrapper.emitted("commit")).toEqual([[13]]);
    wrapper.unmount();
  });

  it("pointercancel 发出取消事件且不提交半途宽度", async () => {
    const wrapper = mountInGrid();
    await wrapper.trigger("pointerdown", { button: 0, pointerId: 1, clientX: 500 });
    await wrapper.trigger("pointermove", { pointerId: 1, clientX: 460 });
    await wrapper.trigger("pointercancel", { pointerId: 1 });
    expect(wrapper.emitted("preview")).toEqual([[34.5]]);
    expect(wrapper.emitted("cancel")).toEqual([[]]);
    expect(wrapper.emitted("commit")).toBeUndefined();
    wrapper.unmount();
  });

  it("零位移点击不提交宽度，避免把流体默认意外钉成偏好", async () => {
    const wrapper = mountInGrid();
    await wrapper.trigger("pointerdown", { button: 0, pointerId: 1, clientX: 500 });
    await wrapper.trigger("pointerup", { pointerId: 1, clientX: 500 });
    expect(wrapper.emitted("commit")).toBeUndefined();
    expect(wrapper.emitted("cancel")).toEqual([[]]);
    wrapper.unmount();
  });

  it("lostpointercapture 会取消未提交的预览", async () => {
    const wrapper = mountInGrid();
    await wrapper.trigger("pointerdown", { button: 0, pointerId: 1, clientX: 500 });
    await wrapper.trigger("pointermove", { pointerId: 1, clientX: 460 });
    await wrapper.trigger("lostpointercapture", { pointerId: 1 });
    expect(wrapper.emitted("cancel")).toEqual([[]]);
    expect(wrapper.emitted("commit")).toBeUndefined();
    wrapper.unmount();
  });

  it("拖拽中卸载也会取消未提交的预览", async () => {
    const wrapper = mountInGrid();
    await wrapper.trigger("pointerdown", { button: 0, pointerId: 1, clientX: 500 });
    await wrapper.trigger("pointermove", { pointerId: 1, clientX: 460 });
    wrapper.unmount();
    expect(wrapper.emitted("cancel")).toEqual([[]]);
    expect(wrapper.emitted("commit")).toBeUndefined();
  });

  it("双击发出复位事件", async () => {
    const wrapper = mountInGrid();
    await wrapper.trigger("dblclick");
    expect(wrapper.emitted("reset")).toEqual([[]]);
    wrapper.unmount();
  });
});
