import assert from "node:assert/strict";
import { mkdtemp, readdir, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { GhResult } from "./spawn-cmd.js";
import {
  GH_ACCOUNT_PROMPT_RULE,
  configuredGhAccountFor,
  jobGhEnvOverlay,
  parseGhAuthStatus,
  prepareJobGhConfigDir,
  resolveGhIdentity,
  restoreGlobalGhAccountIfChanged,
  withGhAccountPromptRule,
  type GhExec,
} from "./gh-identity.js";

const STATUS = `github.com
  ✓ Logged in to github.com account radiancelux (keyring)
  - Active account: true
  - Git operations protocol: https

  ✓ Logged in to github.com account ccc-radiancelux (keyring)
  - Active account: false
`;

const ok = (stdout: string): GhResult => ({ code: 0, stdout, stderr: "" });
const notFound: GhResult = {
  code: 1,
  stdout: '{"message":"Not Found","status":"404"}',
  stderr: "gh: Not Found (HTTP 404)",
};

/** Fake gh: tokens are `tok-<user>`; `access` maps token → api result for the repo. */
function fakeGh(opts: {
  status?: string;
  access: Record<string, GhResult>;
  calls?: { args: string[]; env: NodeJS.ProcessEnv }[];
}): GhExec {
  return async (args, env) => {
    opts.calls?.push({ args, env });
    if (args[0] === "auth" && args[1] === "status") return ok(opts.status ?? STATUS);
    if (args[0] === "auth" && args[1] === "token") {
      const user = args[args.indexOf("-u") + 1];
      return ok(`tok-${user}\n`);
    }
    if (args[0] === "auth" && args[1] === "switch") return ok("");
    if (args[0] === "api") {
      const token = env.GH_TOKEN ?? "";
      return opts.access[token] ?? notFound;
    }
    return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
}

describe("parseGhAuthStatus (#274)", () => {
  it("lists every github.com account and the active one", () => {
    assert.deepEqual(parseGhAuthStatus(STATUS), {
      accounts: ["radiancelux", "ccc-radiancelux"],
      active: "radiancelux",
    });
  });

  it("treats a single account as active", () => {
    assert.deepEqual(parseGhAuthStatus("  ✓ Logged in to github.com account solo (keyring)"), {
      accounts: ["solo"],
      active: "solo",
    });
  });
});

describe("configuredGhAccountFor (#274)", () => {
  const map = { "southline-tech": "ccc-radiancelux", "southline-tech/public": "radiancelux" };
  it("prefers an exact owner/repo key over the owner key", () => {
    assert.equal(configuredGhAccountFor("southline-tech/public", map), "radiancelux");
    assert.equal(configuredGhAccountFor("Southline-Tech/genuine-flutter", map), "ccc-radiancelux");
  });
  it("returns null for unmapped owners", () => {
    assert.equal(configuredGhAccountFor("radiancelux/prgenie", map), null);
    assert.equal(configuredGhAccountFor("radiancelux/prgenie", undefined), null);
  });
});

describe("resolveGhIdentity (#274)", () => {
  it("auto-detects the non-active account that can see a private repo", async () => {
    const calls: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
    const res = await resolveGhIdentity({
      ownerRepo: "southline-tech/genuine-flutter",
      env: {},
      exec: fakeGh({ access: { "tok-ccc-radiancelux": ok("true\n") }, calls }),
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.account, "ccc-radiancelux");
    assert.equal(res.token, "tok-ccc-radiancelux");
    assert.equal(res.source, "auto");
    assert.equal(res.readOnly, false);
    assert.deepEqual(
      res.tried.map((t) => t.account),
      ["radiancelux", "ccc-radiancelux"],
      "active account is tried first",
    );
    assert.ok(
      !calls.some((c) => c.args[0] === "auth" && c.args[1] === "switch"),
      "resolution never switches the global account",
    );
    const tokenCalls = calls.filter((c) => c.args[1] === "token");
    assert.ok(tokenCalls.every((c) => c.env.GH_TOKEN === undefined));
  });

  it("fails fast naming every account tried, without leaking tokens", async () => {
    const res = await resolveGhIdentity({
      ownerRepo: "southline-tech/genuine-flutter",
      env: {},
      exec: fakeGh({ access: {} }),
    });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.match(res.error, /southline-tech\/genuine-flutter/);
    assert.match(res.error, /radiancelux: .*404/);
    assert.match(res.error, /ccc-radiancelux: .*404/);
    assert.match(res.error, /githubAccounts/);
    assert.doesNotMatch(res.error, /tok-/);
  });

  it("uses the configured account and does not fall back when it lacks access", async () => {
    const hit = await resolveGhIdentity({
      ownerRepo: "southline-tech/genuine-flutter",
      accountsMap: { "southline-tech": "ccc-radiancelux" },
      env: {},
      exec: fakeGh({ access: { "tok-ccc-radiancelux": ok("true") } }),
    });
    assert.ok(hit.ok && hit.account === "ccc-radiancelux" && hit.source === "config");

    const miss = await resolveGhIdentity({
      ownerRepo: "southline-tech/genuine-flutter",
      accountsMap: { "southline-tech": "radiancelux" },
      env: {},
      exec: fakeGh({ access: { "tok-ccc-radiancelux": ok("true") } }),
    });
    assert.equal(miss.ok, false);
    if (!miss.ok) {
      assert.match(miss.error, /configured gh account radiancelux/);
      assert.deepEqual(
        miss.tried.map((t) => t.account),
        ["radiancelux"],
      );
    }
  });

  it("prefers an account with push over a read-only one", async () => {
    const res = await resolveGhIdentity({
      ownerRepo: "org/repo",
      env: {},
      exec: fakeGh({
        access: { "tok-radiancelux": ok("false"), "tok-ccc-radiancelux": ok("true") },
      }),
    });
    assert.ok(res.ok && res.account === "ccc-radiancelux" && !res.readOnly);
  });

  it("falls back to a read-only account when none can push", async () => {
    const res = await resolveGhIdentity({
      ownerRepo: "org/repo",
      env: {},
      exec: fakeGh({ access: { "tok-radiancelux": ok("false") } }),
    });
    assert.ok(res.ok && res.account === "radiancelux" && res.readOnly);
  });

  it("uses a GH_TOKEN from the runner env before stored accounts", async () => {
    const res = await resolveGhIdentity({
      ownerRepo: "org/repo",
      env: { GH_TOKEN: "env-token" },
      exec: fakeGh({ access: { "env-token": ok("true") } }),
    });
    assert.ok(res.ok && res.source === "env" && res.token === "env-token");
  });
});

describe("job gh isolation (#274)", () => {
  it("builds an overlay with a token, a private config dir, and git https via gh", () => {
    const overlay = jobGhEnvOverlay("t0k", "/data/gh-config/j1", "ccc-radiancelux", {});
    assert.equal(overlay.GH_TOKEN, "t0k");
    assert.equal(overlay.GITHUB_TOKEN, "t0k");
    assert.equal(overlay.GH_CONFIG_DIR, "/data/gh-config/j1");
    assert.equal(overlay.PRGENIE_GH_ACCOUNT, "ccc-radiancelux");
    assert.equal(overlay.GIT_CONFIG_VALUE_1, "!gh auth git-credential");
    const keep = jobGhEnvOverlay("t0k", "/d", "a", { GIT_CONFIG_COUNT: "1" });
    assert.equal(keep.GIT_CONFIG_COUNT, undefined, "never clobbers a caller's GIT_CONFIG_*");
  });

  it("copies config.yml but never hosts.yml into the per-job config dir", async () => {
    const globalDir = await mkdtemp(path.join(os.tmpdir(), "gh-global-"));
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "gh-data-"));
    await writeFile(path.join(globalDir, "config.yml"), "git_protocol: https\n", "utf8");
    await writeFile(path.join(globalDir, "hosts.yml"), "github.com: {}\n", "utf8");
    const dir = await prepareJobGhConfigDir(dataDir, "job1", { GH_CONFIG_DIR: globalDir });
    assert.equal(dir, path.join(dataDir, "gh-config", "job1"));
    assert.deepEqual(await readdir(dir), ["config.yml"]);
    await mkdir(path.join(dataDir, "gh-config", "job2"), { recursive: true });
    const empty = await mkdtemp(path.join(os.tmpdir(), "gh-none-"));
    await prepareJobGhConfigDir(dataDir, "job2", { GH_CONFIG_DIR: empty });
    assert.deepEqual(await readdir(path.join(dataDir, "gh-config", "job2")), []);
  });

  it("restores the global active account only when an agent changed it", async () => {
    const lines: string[] = [];
    const calls: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
    const switched = STATUS.replace("Active account: true", "Active account: X").replace(
      "Active account: false",
      "Active account: true",
    );
    const changed = await restoreGlobalGhAccountIfChanged(
      "radiancelux",
      (l) => void lines.push(l),
      fakeGh({ status: switched, access: {}, calls }),
    );
    assert.equal(changed, true);
    const sw = calls.find((c) => c.args[1] === "switch");
    assert.deepEqual(sw?.args.slice(-2), ["-u", "radiancelux"]);
    assert.match(lines[0], /changed to ccc-radiancelux.*restored radiancelux/);

    const calls2: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
    const unchanged = await restoreGlobalGhAccountIfChanged(
      "radiancelux",
      () => undefined,
      fakeGh({ access: {}, calls: calls2 }),
    );
    assert.equal(unchanged, false);
    assert.ok(!calls2.some((c) => c.args[1] === "switch"));
  });

  it("appends the no-switch prompt rule once", () => {
    const once = withGhAccountPromptRule("do the task");
    assert.ok(once.endsWith(GH_ACCOUNT_PROMPT_RULE));
    assert.match(once, /Never run `gh auth switch`/);
    assert.equal(withGhAccountPromptRule(once), once);
  });
});
