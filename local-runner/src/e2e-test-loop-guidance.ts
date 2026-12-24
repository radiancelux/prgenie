/** Shared build/fix guidance to avoid cold-boot E2E test thrash (#306). */

export const E2E_TEST_LOOP_GUIDANCE_HEADING = "E2E debugging (slow/flaky tests)";

export const CODE_E2E_TEST_LOOP_GUIDANCE_SECTION = `## ${E2E_TEST_LOOP_GUIDANCE_HEADING}
When a Playwright or other end-to-end test is failing or flaky:
1. Run one targeted spec (file, \`--grep\`, or equivalent) with \`--retries=0\` and without \`CI=true\` auto-retries until it is green.
2. Reuse an already-running local dev/test server across debug iterations; do not kill the port and cold-boot/reseed on every test shell call.
3. Do not sit in shell polling loops (\`sleep\` / \`while\` / \`tail -f\`) on hung test runs — read the logs, kill the hung process, and isolate the failure.
4. Run the full E2E suite once at the end, after targeted tests pass.
5. Commit, push, and open the draft PR as soon as core changes are verified — do not wait until the end of a long stage budget.`;

/** Steer text when the runner detects repeated slow test loops without code progress (#306). */
export const TEST_LOOP_THRASH_STEER = `[runner] Test-loop thrash detected: you have spent a long time re-running slow E2E commands without new commits.

Stop re-running the full suite or cold-booting the app on every attempt. Run ONE targeted spec with \`--retries=0\` (no CI retries), reuse the running dev server, fix the flake, then commit/push and open the draft PR before a final full-suite pass.`;

export function promptIncludesE2eTestLoopGuidance(prompt: string): boolean {
  return prompt.includes(E2E_TEST_LOOP_GUIDANCE_HEADING);
}
