// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

export type StageStepperState = "idle" | "done" | "active" | "waiting" | "failed" | "interrupted";

export interface StageStepperNode {
  key: string;
  state: StageStepperState;
  note: string;
  glyph: string;
  label?: string;
}
