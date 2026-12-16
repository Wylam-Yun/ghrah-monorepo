// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { BUILDER_TEMPLATE_NAME, BUILDER_TEMPLATE_NAMESPACE } from "./workshop-api";

describe("builder template identity", () => {
  it("points at the subject-seeded builtin template", () => {
    // 出厂模板由 subject 启动期 ensure 种入（shipped_abilities/builder_template.py）；
    // 前端只按这个身份查库，不再现场拼装。
    expect(BUILDER_TEMPLATE_NAMESPACE).toBe("ghrah");
    expect(BUILDER_TEMPLATE_NAME).toBe("ability_builder");
  });
});
