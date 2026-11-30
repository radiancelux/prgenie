import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { jobProcessEnv, runAfterAgentStageHook, runWithJobEnv } from "./job-env.js";
import { spawnCommand } from "./spawn-cmd.js";

const printEnv = (key: string) => [
  "-e",
  `process.stdout.write(process.env[${JSON.stringify(key)}] ?? "<unset>")`,
];

describe("job env overlay (#274)", () => {
  it("keeps parallel jobs' overlays separate and never mutates process.env", async () => {
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const [a, b] = await Promise.all([
      runWithJobEnv({ env: { PRGENIE_TEST_GH: "job-a" } }, async () => {
        await delay(20);
        return jobProcessEnv().PRGENIE_TEST_GH;
      }),
      runWithJobEnv({ env: { PRGENIE_TEST_GH: "job-b" } }, async () => {
        await delay(5);
        return jobProcessEnv().PRGENIE_TEST_GH;
      }),
    ]);
    assert.equal(a, "job-a");
    assert.equal(b, "job-b");
    assert.equal(process.env.PRGENIE_TEST_GH, undefined);
    assert.equal(jobProcessEnv(), process.env, "no job context: plain process.env");
  });

  it("child processes spawned inside a job see its GH_TOKEN; others do not", async () => {
    const inside = await runWithJobEnv({ env: { PRGENIE_TEST_GH_TOKEN: "x" } }, () =>
      spawnCommand(process.execPath, process.cwd(), printEnv("PRGENIE_TEST_GH_TOKEN")),
    );
    assert.equal(inside.stdout, "x");
    const outside = await spawnCommand(
      process.execPath,
      process.cwd(),
      printEnv("PRGENIE_TEST_GH_TOKEN"),
    );
    assert.equal(outside.stdout, "<unset>");
  });

  it("runs the after-stage hook and swallows its errors", async () => {
    let ran = 0;
    await runWithJobEnv(
      {
        env: {},
        afterAgentStage: async () => {
          ran += 1;
          throw new Error("boom");
        },
      },
      () => runAfterAgentStageHook(),
    );
    await runAfterAgentStageHook();
    assert.equal(ran, 1);
  });
});
