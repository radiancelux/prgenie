import type { JobRecord } from "./types.js";
import type { RunnerSettings } from "./settings.js";
import { isDocsJob } from "./doc-checks.js";
import { buildPrePushCiPlan } from "./scoped-ci/plan.js";
import { changedPathsVsBase } from "./scoped-ci/paths.js";
import { parsePrePushCiSettings, resolvePrePushCiOverride } from "./scoped-ci/settings.js";
import { formatPrePushCiEvidence } from "./scoped-ci/evidence.js";
import { runPlannedCiChecks } from "./scoped-ci/run.js";
import type { PrePushCiCheckResult, PrePushCiGateResult } from "./scoped-ci/types.js";
import { existsSync } from "node:fs";
import path from "node:path";
import { spawnCommand, type GhResult } from "./spawn-cmd.js";

export type PrePushCiGateOptions = {
  cwd: string;
  baseRef: string;
  job: JobRecord;
  settings: RunnerSettings;
  onLog?: (line: string) => void | Promise<void>;
  /** Injectable dependency install (tests). Defaults to spawning the package manager. */
  installDeps?: (cwd: string, cmd: string, args: string[]) => Promise<GhResult>;
  /** Injectable check runner (tests). Defaults to {@link runPlannedCiChecks}. */
  runChecks?: typeof runPlannedCiChecks;
};

/** Install command for a worktree with a lockfile but no `node_modules` (#286). Null: nothing to do. */
export function depsInstallCommand(cwd: string): { cmd: string; args: string[] } | null {
  if (!existsSync(path.join(cwd, "package.json"))) return null;
  if (existsSync(path.join(cwd, "node_modules"))) return null;
  if (existsSync(path.join(cwd, "pnpm-lock.yaml"))) {
    return { cmd: "pnpm", args: ["install", "--frozen-lockfile", "--prefer-offline"] };
  }
  if (existsSync(path.join(cwd, "yarn.lock"))) {
    return { cmd: "yarn", args: ["install", "--frozen-lockfile", "--prefer-offline"] };
  }
  if (existsSync(path.join(cwd, "package-lock.json"))) {
    return { cmd: "npm", args: ["ci", "--prefer-offline", "--no-audit", "--no-fund"] };
  }
  return null;
}

const COMMAND_NOT_FOUND =
  /(?:command not found|: not found\b|is not recognized as an internal or external command|Command "[^"]+" not found|spawn \S+ ENOENT)/i;

/** A check that failed because a tool is missing, not because the code is wrong (#286). */
export function isCommandNotFound(
  result: Pick<PrePushCiCheckResult, "exitCode" | "excerpt">,
): boolean {
  if (result.exitCode === 127) return true;
  return COMMAND_NOT_FOUND.test(result.excerpt ?? "");
}

function environmentSkip(reason: string, results: PrePushCiCheckResult[], evidenceText = "") {
  return {
    ok: true,
    skipped: true,
    skipReason: `environment: ${reason}`,
    environmentError: reason,
    results,
    evidenceText,
  } satisfies PrePushCiGateResult;
}

export async function runPrePushCiGate(
  options: PrePushCiGateOptions,
): Promise<PrePushCiGateResult> {
  const { cwd, baseRef, job, settings, onLog } = options;
  const parsed = parsePrePushCiSettings(settings);
  const override = resolvePrePushCiOverride(parsed, job.repoSlug, job.input.repoPath);

  if (override?.skip) {
    const reason = "prePushCi.skip in runner settings";
    await onLog?.(`[runner] pre-push CI skipped: ${reason}`);
    return { ok: true, skipped: true, skipReason: reason, results: [], evidenceText: "" };
  }

  const changedPaths = await changedPathsVsBase(cwd, baseRef);
  const { selection } = await buildPrePushCiPlan({
    cwd,
    changedPaths,
    docsOnly: isDocsJob(job),
    override,
  });

  if (selection.skipped || selection.checks.length === 0) {
    const reason = selection.reason.join("; ") || "no checks selected";
    await onLog?.(`[runner] pre-push CI skipped: ${reason}`);
    return { ok: true, skipped: true, skipReason: reason, results: [], evidenceText: "" };
  }

  await onLog?.(
    `[runner] pre-push CI plan: ${selection.checks.join(", ")} (${selection.reason.join("; ")})`,
  );
  const install = depsInstallCommand(cwd);
  if (install) {
    const line = `${install.cmd} ${install.args.join(" ")}`;
    await onLog?.(`[runner] pre-push CI: node_modules missing in the worktree; running ${line}`);
    const res = await (options.installDeps ?? ((c, cmd, args) => spawnCommand(cmd, c, args)))(
      cwd,
      install.cmd,
      install.args,
    );
    if (res.code !== 0) {
      const tail = `${res.stdout}\n${res.stderr}`.trim().slice(-400);
      const reason = `dependency install failed (${line}, exit ${res.code})${tail ? `: ${tail}` : ""}`;
      await onLog?.(`[runner] pre-push CI skipped (environment): ${reason}`);
      return environmentSkip(reason, []);
    }
  }

  const results = await (options.runChecks ?? runPlannedCiChecks)({
    cwd,
    selection,
    override,
    onLog,
    baseRef,
  });
  const formatCommit = results.find((r) => r.formatCommit)?.formatCommit;
  const evidenceText = formatPrePushCiEvidence(results);
  await onLog?.(evidenceText);

  const failed = results.find((r) => !r.passed);
  if (failed && isCommandNotFound(failed)) {
    const reason = `${failed.name}: a tool was not found (${failed.command}); not counted as a CI failure`;
    await onLog?.(`[runner] pre-push CI skipped (environment): ${reason}`);
    return environmentSkip(reason, results, evidenceText);
  }
  if (failed) {
    const fmtNote =
      failed.name === "format:check" && failed.autoFixed
        ? `; still failing after the runner's formatting commit ${failed.formatCommit?.slice(0, 7) ?? ""}`.trimEnd()
        : failed.name === "format:check" && /auto-fix did not apply/.test(failed.excerpt)
          ? `; ${failed.excerpt.split("\n")[0]}`
          : "";
    return {
      ok: false,
      results,
      evidenceText,
      ...(formatCommit ? { formatCommit } : {}),
      error: `pre-push CI failed: ${failed.name} (exit ${failed.exitCode})${fmtNote}`,
    };
  }
  return { ok: true, results, evidenceText, ...(formatCommit ? { formatCommit } : {}) };
}
