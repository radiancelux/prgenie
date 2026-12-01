import { spawnCommand } from "../spawn-cmd.js";
import { discoverCiChecks, isPrGenieRepo, pmExecPrefix } from "./discover.js";
import { isFormatablePath, normalizeCiPath } from "./paths.js";
import { resolvePrgenieFormatFiles, runPrgenieCiChecks } from "./prgenie-core.js";
import type { CiCheckSelection, PrePushCiCheckResult, PrePushCiRepoOverride } from "./types.js";

function excerpt(stdout: string, stderr: string, max = 500): string {
  const merged = `${stdout}\n${stderr}`.trim();
  if (!merged) return "";
  return merged.length <= max ? merged : `${merged.slice(0, max)}…`;
}

async function runShell(
  cwd: string,
  command: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const trimmed = command.trim();
  const parts = trimmed.split(/\s+/);
  const cmd = parts[0]!;
  const args = parts.slice(1);
  if (cmd === "pnpm" || cmd === "npm" || cmd === "yarn") {
    return spawnCommand(cmd, cwd, args);
  }
  if (process.platform === "win32") {
    return spawnCommand("cmd.exe", cwd, ["/d", "/s", "/c", trimmed]);
  }
  return spawnCommand("sh", cwd, ["-c", trimmed]);
}

function scopeForCheck(selection: CiCheckSelection, check: string): string {
  const mapped = selection.mapping.find((m) => m.check === check);
  if (mapped?.reason) return mapped.reason;
  return selection.changedPaths.join(", ") || "full suite";
}

function resolveGenericCommand(
  cwd: string,
  check: string,
  selection: CiCheckSelection,
  override?: PrePushCiRepoOverride | null,
): { command: string; scope: string } {
  const scope = scopeForCheck(selection, check);
  if (override?.commands?.[check]) {
    return { command: override.commands[check]!, scope };
  }
  const discovered = discoverCiChecks(cwd);
  const prefix = pmExecPrefix(discovered.packageManager);
  if (check === "format:check" && selection.mapping.find((m) => m.check === check)) {
    const files = scope
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .filter(isFormatablePath);
    if (files.length > 0 && discovered.hasPrettier) {
      return {
        command: `pnpm exec prettier --check ${files.join(" ")}`,
        scope: files.join(", "),
      };
    }
  }
  if (check === "lint" && scope.includes(".")) {
    const files = scope
      .split(",")
      .map((s) => s.trim())
      .filter((p) => /\.[cm]?[jt]sx?$/i.test(p));
    if (files.length > 0) {
      return {
        command: `pnpm exec eslint ${files.join(" ")}`,
        scope: files.join(", "),
      };
    }
  }
  const testFiles = selection.testFiles?.[check];
  if (testFiles && testFiles.length > 0 && check.startsWith("test:")) {
    return {
      command: `pnpm exec tsx --test ${testFiles.join(" ")}`,
      scope: testFiles.join(", "),
    };
  }
  if (prefix === "npm run") return { command: `npm run ${check}`, scope };
  return { command: `${prefix} ${check}`, scope };
}

async function formatTargetFiles(cwd: string, selection: CiCheckSelection): Promise<string[]> {
  let files: string[] = [];
  const fmtMapping = selection.mapping.find((m) => m.check === "format:check");
  if (fmtMapping?.reason) {
    files = fmtMapping.reason
      .split(",")
      .map((s) => normalizeCiPath(s.trim()))
      .filter(Boolean)
      .filter(isFormatablePath);
  }
  if (files.length === 0 && isPrGenieRepo(cwd)) {
    try {
      files = await resolvePrgenieFormatFiles(cwd, selection.changedPaths);
    } catch {
      /* ignore */
    }
  }
  return files;
}

export type FormatFixOutcome =
  | { kind: "none"; note?: string }
  | { kind: "committed"; sha: string; files: string[] }
  | { kind: "failed"; note: string };

export type FormatFixDeps = {
  git?: (cwd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
  write?: (cwd: string, files: string[]) => Promise<{ code: number }>;
};

const FORMAT_COMMIT_MESSAGE = "style: apply prettier formatting (runner pre-push gate)";

/**
 * Reformat the failing files and commit just those files as a separate commit (#290). The commit
 * runs in the job's env (job gh identity) and reuses the author of the job's own latest commit, so
 * it looks like the rest of the branch. Files with uncommitted edits are left alone: committing them
 * would sweep unreviewed work into a "style" commit.
 */
export async function autoFormatAndCommit(
  cwd: string,
  selection: CiCheckSelection,
  baseRef: string | null | undefined,
  deps: FormatFixDeps = {},
): Promise<FormatFixOutcome> {
  const git = deps.git ?? ((c: string, a: string[]) => spawnCommand("git", c, a));
  const write =
    deps.write ??
    ((c: string, f: string[]) => runShell(c, `pnpm exec prettier --write ${f.join(" ")}`));
  const files = await formatTargetFiles(cwd, selection);
  if (files.length === 0) return { kind: "none", note: "no formatable files to fix" };
  const before = await git(cwd, ["status", "--porcelain", "--", ...files]);
  if (before.code !== 0) return { kind: "failed", note: "git status failed before formatting" };
  if (before.stdout.trim()) {
    return {
      kind: "failed",
      note: `not auto-fixing: uncommitted changes in ${porcelainPaths(before.stdout).join(", ")}`,
    };
  }
  const wrote = await write(cwd, files);
  if (wrote.code !== 0) return { kind: "failed", note: "prettier --write failed" };
  const after = await git(cwd, ["status", "--porcelain", "--", ...files]);
  const changed = porcelainPaths(after.stdout);
  if (changed.length === 0) return { kind: "none", note: "prettier made no changes" };
  const add = await git(cwd, ["add", "--", ...changed]);
  if (add.code !== 0) return { kind: "failed", note: `git add failed: ${firstLine(add)}` };
  const author = await jobCommitAuthor(cwd, baseRef, git);
  const commit = await git(cwd, [
    ...(author ? ["-c", `user.name=${author.name}`, "-c", `user.email=${author.email}`] : []),
    "commit",
    "-m",
    FORMAT_COMMIT_MESSAGE,
    "--",
    ...changed,
  ]);
  if (commit.code !== 0) return { kind: "failed", note: `git commit failed: ${firstLine(commit)}` };
  const head = await git(cwd, ["rev-parse", "HEAD"]);
  return { kind: "committed", sha: head.stdout.trim(), files: changed };
}

function porcelainPaths(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((l) => l.slice(3).trim())
    .filter(Boolean);
}

function firstLine(res: { stdout: string; stderr: string }): string {
  return (res.stderr.trim() || res.stdout.trim()).split("\n")[0]?.slice(0, 200) ?? "";
}

async function jobCommitAuthor(
  cwd: string,
  baseRef: string | null | undefined,
  git: NonNullable<FormatFixDeps["git"]>,
): Promise<{ name: string; email: string } | null> {
  const range = baseRef?.trim() ? [`${baseRef.trim()}..HEAD`] : ["HEAD"];
  const res = await git(cwd, ["log", "-1", "--format=%an%x00%ae", ...range]);
  const [name, email] = res.stdout.trim().split("\0");
  if (res.code !== 0 || !name?.trim() || !email?.trim()) return null;
  return { name: name.trim(), email: email.trim() };
}

function formatFixExcerpt(fix: FormatFixOutcome, recheck: string, passed: boolean): string {
  if (fix.kind === "committed") {
    const head = `auto-fixed formatting in ${fix.files.join(", ")} and committed ${fix.sha.slice(0, 7)}`;
    return passed ? head : `${head}, but the re-check still failed:\n${recheck}`;
  }
  return `format auto-fix did not apply (${fix.note ?? "no changes"})${recheck ? `\n${recheck}` : ""}`;
}

export async function runPlannedCiChecks(options: {
  cwd: string;
  selection: CiCheckSelection;
  override?: PrePushCiRepoOverride | null;
  onLog?: (line: string) => void | Promise<void>;
  /** Base for finding the job's own commits (author of the formatting commit). */
  baseRef?: string | null;
  formatFix?: FormatFixDeps;
}): Promise<PrePushCiCheckResult[]> {
  const { cwd, selection, override, onLog } = options;
  const fixFormat = () => autoFormatAndCommit(cwd, selection, options.baseRef, options.formatFix);
  if (selection.skipped || selection.checks.length === 0) return [];

  const results: PrePushCiCheckResult[] = [];
  const log = async (line: string) => {
    await onLog?.(line);
  };

  if (isPrGenieRepo(cwd)) {
    const raw = await runPrgenieCiChecks(cwd, selection, (ev) => {
      if (ev.command) void log(`[runner] pre-push CI ${ev.check ?? ""}: ${ev.command}`);
    });
    for (const r of raw) {
      let autoFixed = false;
      const command = (r as { command?: string }).command ?? `pnpm ${r.name}`;
      if (!r.passed && r.name === "format:check") {
        const fix = await fixFormat();
        if (fix.kind !== "none") await log(formatFixLogLine(fix));
        if (fix.kind === "committed") {
          // The prgenie check reads committed blobs, so it only passes once the fix is committed.
          const retry = await runPrgenieCiChecks(cwd, {
            ...selection,
            checks: ["format:check"],
          });
          const rr = retry[0];
          const passed = rr?.passed ?? false;
          results.push({
            name: r.name,
            command,
            scope: scopeForCheck(selection, r.name),
            exitCode: passed ? 0 : 1,
            excerpt: formatFixExcerpt(fix, rr?.excerpt ?? rr?.error ?? "", passed),
            passed,
            autoFixed: true,
            formatCommit: fix.sha,
          });
          continue;
        }
        if (fix.kind === "failed") {
          results.push({
            name: r.name,
            command,
            scope: scopeForCheck(selection, r.name),
            exitCode: 1,
            excerpt: formatFixExcerpt(fix, r.excerpt ?? r.error ?? "", false),
            passed: false,
          });
          continue;
        }
      }
      results.push({
        name: r.name,
        command,
        scope: scopeForCheck(selection, r.name),
        exitCode: r.passed ? 0 : 1,
        excerpt: r.excerpt ?? r.error ?? "",
        passed: r.passed,
        autoFixed,
      });
    }
    return results;
  }

  for (const check of selection.checks) {
    const { command, scope } = resolveGenericCommand(cwd, check, selection, override);
    await log(`[runner] pre-push CI ${check}: ${command}`);
    let run = await runShell(cwd, command);
    let autoFixed = false;
    let formatCommit: string | undefined;
    let note: string | null = null;
    if (run.code !== 0 && check === "format:check") {
      const fix = await fixFormat();
      if (fix.kind !== "none") await log(formatFixLogLine(fix));
      if (fix.kind === "committed") {
        autoFixed = true;
        formatCommit = fix.sha;
        run = await runShell(cwd, command);
        note = formatFixExcerpt(fix, excerpt(run.stdout, run.stderr), run.code === 0);
      } else if (fix.kind === "failed") {
        note = formatFixExcerpt(fix, excerpt(run.stdout, run.stderr), false);
      }
    }
    results.push({
      name: check,
      command,
      scope,
      exitCode: run.code,
      excerpt: note ?? excerpt(run.stdout, run.stderr),
      passed: run.code === 0,
      autoFixed,
      ...(formatCommit ? { formatCommit } : {}),
    });
    if (run.code !== 0) break;
  }
  return results;
}

function formatFixLogLine(fix: FormatFixOutcome): string {
  if (fix.kind === "committed") {
    return `[runner] pre-push CI: format:check failed; reformatted ${fix.files.join(", ")} and committed ${fix.sha.slice(0, 7)} ("${FORMAT_COMMIT_MESSAGE}"); re-running the check`;
  }
  return `[runner] pre-push CI: format auto-fix not applied: ${fix.kind === "failed" ? fix.note : (fix.note ?? "no changes")}`;
}
