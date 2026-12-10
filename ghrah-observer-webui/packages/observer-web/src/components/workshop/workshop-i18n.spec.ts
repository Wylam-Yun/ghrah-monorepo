// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

// @vitest-environment happy-dom
// 文案语法门禁：工坊用到的每一条文案，在中英两种语言下都必须能被 vue-i18n 编译。
//
// 背景（2026-12-10 真机）：`workshop.testing.formatHint` 里写了字面量 `{ cases: [...] }`，
// vue-i18n 把花括号当占位符语法解析，渲染环境测试页时抛 SyntaxError，整个组件补丁失败，
// 用户批准安装后页面一片空白。现有三个 workshop spec 只测纯函数和接口，没有任何一条会
// 触碰文案，所以这个问题全绿入库。字面量花括号要写成 `{'{'}` / `{'}'}`。

import { afterEach, describe, expect, it } from "vitest";
import { i18n, setLocale, type AppLocale } from "@/i18n";
import en from "@/locales/en";
import zhCN from "@/locales/zh-CN";

type Tree = { [key: string]: Tree | string };

function leaves(tree: Tree, prefix = ""): { key: string; text: string }[] {
  return Object.entries(tree).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return typeof value === "string" ? [{ key: path, text: value }] : leaves(value, path);
  });
}

const WORKSHOP = "workshop";
const LOCALES: AppLocale[] = ["en", "zh-CN"];

function workshopLeaves(tree: Tree): { key: string; text: string }[] {
  const root = tree[WORKSHOP];
  if (typeof root === "string") return [{ key: WORKSHOP, text: root }];
  return leaves(root as Tree, WORKSHOP);
}

// 带参数的文案要给出全部参数才会真正走完编译；这里不关心参数值，所以先收占位符名字。
function placeholders(text: string): Record<string, string> {
  const names = [...text.matchAll(/\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}/g)].map((match) => match[1]);
  return Object.fromEntries(names.map((name) => [name, "x"]));
}

describe("workshop 文案", () => {
  afterEach(() => setLocale("en"));

  it("能列出工坊文案（防止前缀写错导致空跑）", () => {
    expect(workshopLeaves(en as Tree).length).toBeGreaterThan(50);
  });

  for (const locale of LOCALES) {
    it(`${locale} 下每条工坊文案都能编译`, () => {
      setLocale(locale);
      const broken: string[] = [];
      for (const { key, text } of workshopLeaves(en as Tree)) {
        try {
          const rendered = i18n.global.t(key, placeholders(text));
          // 缺失或没走到这条文案时 vue-i18n 会原样返回键名。
          if (rendered === key) broken.push(`${key}: 没有翻译，原样返回了键名`);
        } catch (error) {
          broken.push(`${key}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      expect(broken).toEqual([]);
    });
  }

  it("两种语言的工坊文案键完全一致", () => {
    const keysOf = (tree: Tree) =>
      workshopLeaves(tree)
        .map((item) => item.key)
        .sort();
    expect(keysOf(zhCN as Tree)).toEqual(keysOf(en as Tree));
  });
});
