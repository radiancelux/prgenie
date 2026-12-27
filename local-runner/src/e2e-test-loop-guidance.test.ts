import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_FIX_PROMPT, DEFAULT_IMPLEMENT_PROMPT } from "./prompts.js";
import {
  CODE_E2E_TEST_LOOP_GUIDANCE_SECTION,
  E2E_TEST_LOOP_GUIDANCE_HEADING,
  promptIncludesE2eTestLoopGuidance,
} from "./e2e-test-loop-guidance.js";

describe("E2E test-loop prompt guidance (#306)", () => {
  it("default build and fix prompts include isolation and PR-open guidance", () => {
    for (const prompt of [DEFAULT_IMPLEMENT_PROMPT, DEFAULT_FIX_PROMPT]) {
      assert.ok(promptIncludesE2eTestLoopGuidance(prompt));
      assert.match(prompt, /--retries=0/);
      assert.match(prompt, /without `CI=true`/);
      assert.match(prompt, /reuse an already-running local dev/i);
      assert.match(prompt, /polling loops/i);
      assert.match(prompt, /full E2E suite once at the end/i);
      assert.match(prompt, /open the draft PR/i);
    }
    assert.ok(DEFAULT_IMPLEMENT_PROMPT.includes(CODE_E2E_TEST_LOOP_GUIDANCE_SECTION));
    assert.ok(DEFAULT_IMPLEMENT_PROMPT.includes(E2E_TEST_LOOP_GUIDANCE_HEADING));
  });
});
