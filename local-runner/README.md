# PR Genie local CLI runner

Standalone **localhost** orchestrator for the implement → PR → review → fix loop using pluggable **AI CLI drivers** (`cursor-agent` default). This package does **not** replace the Cursor plugin steward or extension; it is for workstation local development and automation via MCP.

**End users:** install the published npm package — see [packages/npm-prgenie/README.md](../packages/npm-prgenie/README.md) (`npx -y prgenie mcp`). This folder is the development source; `pnpm build` copies the bundle into `packages/npm-prgenie` for `npm pack`.

See **`docs/drivers.md`** for the driver adapter contract and built-in drivers.

### OpenAI-compatible local models (#299)

Opt-in driver kind **`openai-compatible`** talks to any OpenAI-style HTTP server (llama.cpp **llama-server**, Ollama **`/v1`**, LM Studio, vLLM). It is **off by default** — `defaultDriver` stays `cursor-agent`.

1. In **Setup**, configure the built-in `openai-compatible` entry (or add your own id with `kind: openai-compatible`) with a base URL. Examples (localhost only):
   - llama-server: `http://127.0.0.1:8080/v1`
   - Ollama: `http://127.0.0.1:11434/v1`
   - LM Studio: `http://127.0.0.1:1234/v1`
   - vLLM: `http://127.0.0.1:8000/v1`
2. **Test connection** (Setup button, `POST /api/drivers/test-connection`, or `prgenie test-connection --driver openai-compatible`) probes `GET /v1/models` and a tiny chat completion.
3. Set **`stageDrivers.review`** (Setup or `start_job`) to your driver id and pick a **model id** from the server (`GET /v1/models`). Build / fix / re-review keep the job cloud driver unless you route them too.

**MVP:** first review pass only is the typical use; other stages stay on `cursor-agent` unless explicitly routed. The first review is **completions-only** (no tools): the runner packs the scoped `git diff <base>...HEAD` and the changed files' contents into the prompt (within `contextLimit`) and tells the model not to suggest or pretend to run commands. **`onError: fallback`** (default) re-runs the failed stage on the job cloud driver using that stage's cloud model (or the cloud default `auto` / `composer-2.5`), never the local model id. Settings-default `auto` on re-review or fix is resolved to the review or build model when those stages are routed to `openai-compatible`. Local usage is logged as **`local: true`** / **$0** and **does not** count toward `tokenBudget`. Default **concurrency is 1** per endpoint; default **context limit** is **16384** tokens (conservative prompt estimate).

## Batch G lessons (cursor-agent)

| Topic       | Behavior                                                                                                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shell       | **`cursor-agent -p --force --trust`** — without `--force`, nested shell is blocked                                                                                        |
| Text output | **`--output-format text`** — output appears **only at process exit** (not live)                                                                                           |
| Live logs   | This runner uses **`--output-format stream-json`** for agent steps so the UI SSE tail updates during runs                                                                 |
| No-PR guard | Default: no GitHub PR after build → **`stuck`**. Pass **`expectPr: false`** on `start_job` for issues-only jobs (audit, no code) to finish **`approved`** without review. |

Every subprocess the runner spawns uses:

```bash
cursor-agent -p --force --trust --model "${MODEL:-composer-2.5}" --output-format stream-json
```

## Install

From the monorepo root:

```bash
pnpm install
pnpm build
```

`pnpm build` runs Tailwind v4 (`@tailwindcss/cli`) on `local-runner/src/dashboard.css`, writes minified CSS to `local-runner/dist/dashboard.min.css` (gitignored), and embeds it in the single `local-runner/dist/runner.cjs` bundle (no CDN or runtime compiler).

Doc lint findings (docs jobs) are stored on `ciStatus.findings` (cap **250** per poll). When the worktree has no markdownlint config, the runner uses bundled prose-friendly defaults (`local-runner/markdownlint-prose-defaults.jsonc`); repository configs take precedence.

Binary: `pnpm local-runner --help` (or `node local-runner/dist/runner.cjs`).

## Config

| Variable                                             | Purpose                                                                                                                 |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `PRGENIE_RUNNER_TOKEN`                               | **Required for `serve` only** (HTTP UI + bearer MCP). Stdio `mcp` needs no token. `prgenie init` writes `runner.token`. |
| `PRGENIE_RUNNER_HOST`                                | Bind address (default `127.0.0.1`; use `0.0.0.0` for same-LAN phones/tablets)                                           |
| `PRGENIE_RUNNER_PORT`                                | HTTP port (default `9473`)                                                                                              |
| `PRGENIE_RUNNER_DATA_DIR`                            | Job JSON + logs (default `~/.prgenie/local-runner`)                                                                     |
| `PRGENIE_RUNNER_MODEL`                               | Default model (default `composer-2.5`)                                                                                  |
| `PRGENIE_RUNNER_DRY_RUN`                             | `1` — skip real `cursor-agent` / git worktrees (tests & smoke)                                                          |
| `PRGENIE_RUNNER_DEFAULT_REPO_PATH`                   | Optional local path fallback for **code** jobs when Setup has no code default preset                                    |
| `PRGENIE_RUNNER_NOTIFY_EMAIL`                        | Resend notification recipient                                                                                           |
| `PRGENIE_RUNNER_FROM_EMAIL`                          | Resend sender (default `PR Genie Local Runner <runner@example.com>`; full `Name <addr>` or bare addr)                   |
| `RESEND_API_KEY` or `PRGENIE_RUNNER_RESEND_KEY_FILE` | Resend API key (never logged)                                                                                           |

Worktrees (non-dry-run): `~/.cursor/worktrees/<repo-slug>/<job-id>`.

Worktrees are **not** removed immediately on `approved` — the runner keeps them until draft→ready promotion finishes or **auto-cleanup** runs (merged PR hidden ≥ ~1h, or terminal jobs when branch is merged/clean). Cleanup **skips** dirty or unpushed worktrees (warning on the job). Manual prune:

```bash
pnpm local-runner prune-worktrees
```

## Start MCP + UI

```bash
# serve reads ~/.prgenie/local-runner/runner.token after init (export PRGENIE_RUNNER_TOKEN only to override)
pnpm local-runner serve
```

Default bind is **localhost only** (`127.0.0.1`). To open the dashboard from another device on your Wi‑Fi/LAN:

```bash
export PRGENIE_RUNNER_HOST=0.0.0.0
# serve reads runner.token after init (export PRGENIE_RUNNER_TOKEN only to override the file)
pnpm local-runner serve
```

On startup the runner prints reachable URLs (loopback plus a best-effort LAN IP when bound to `0.0.0.0`). Allow the chosen TCP port through your host firewall if needed. Do **not** expose the runner to the public internet without TLS and a proper reverse proxy (out of scope here).

- **UI:** http://127.0.0.1:9473/ (paste token once; stored in `localStorage`)
- **Setup:** http://127.0.0.1:9473/setup — default model/driver, **`defaultMaxRounds`**, **`maxActiveJobs`**, per-stage **build/review/re-review/fix** models, **watchdog** limits (code/docs plus **compute** overrides under `jobTypes.compute.watchdog`), notify, driver binaries, **docs repo presets** and default repo per job type (bearer-gated `GET`/`PATCH /api/settings`; form validation matches MCP `settings`)
- **MCP HTTP:** `POST http://127.0.0.1:9473/mcp` with `Authorization: Bearer $PRGENIE_RUNNER_TOKEN`
- **MCP stdio:** `pnpm local-runner mcp` (for Cursor `mcp.json`)

### MCP tools

- `start_job` — `repoPath` or `remote`, `branch`, `promptFile` (code jobs), optional **`jobType`** / **`profile`** (`docs` | code), optional **`docsTemplate`** (`marketing` | `policy` | `research`), optional **`expectPr`** (`false` → finish approved when build succeeds with no PR), optional `reviewPromptFile`, `fixPromptFile`, `maxRounds`, `model` (every stage), optional **`stageModels`** (`{ build, review, rereview, fix, challenger }`), optional **`interrogateReview`** (second adversarial challenger pass after the primary reviewer — **off by default**; adds another full review model call per round), optional **`arenaImplement`** / **`arenaCandidates`** / **`arenaCandidateModels`** (parallel build arena — **off by default**; multiplies build cost), optional **`driver`** (id), `dryRun`, optional `ticketUrl` / `linearIssue` (when omitted, the runner parses `issue-<n>` from the branch name), optional `ticketUrls` (every ticket the job covers; http(s), at most 10), optional **`notify`** / `callbackUrl` (webhook pushed on `changes_remaining`, `approved`, `failed`, `stuck`, `interrupted`, `stopped`), optional **`checkpointPolicy`** (what happens at the round cap; see [Job notifications](#job-notifications-webhook-and-round-cap-checkpoints)), optional **`tokenBudget`** (pause at `budget_exceeded` when the job has spent this many tokens; see [Token budget checkpoint](#token-budget-checkpoint)), optional **`scopedReview`** / **`followUpTarget`** (`issue` | `comment`; see [Scoped review](#scoped-review)), optional **`reviewOutput`** (`pr` | `local`; `local` keeps review off GitHub, see [Local review](#local-review-reviewoutput-local))
- `list_jobs` — optional `includeArchived` (archived jobs carry `archivedAt`)
- `get_job` — status + log tail (also resolves archived jobs, read-only)
- `steer_job` — queue follow-up text for the next agent step on a **running** job, or as pending guidance applied on the next `continue_job` when the job is `failed`, `stuck`, `interrupted`, `stopped`, or `changes_remaining`. Refuses `approved`, archived, and merged jobs; for those, pass `prompt` to `continue_job` / `POST …/continue`.
- `stop_job`
- `archive_job` — `id`; removes a finished job from the dashboard (see [Removing jobs](#removing-jobs-archive)). Errors while the job is running.
- `restore_job` — `id`; moves an archived job back. Errors if a live job already uses that id.
- `continue_job` — `id`, optional `prompt` / `promptFile`, `extraRounds`, optional `model` (fix stage), optional **`tokenBudget`** (new absolute budget; `0` removes it). Runs additional fix→review round(s) on a **terminal** job (`approved`, `changes_remaining`, `budget_exceeded`, `stuck`, `stopped`, `failed`, `interrupted`) when a PR exists. A `budget_exceeded` job resumes exactly where it paused (`extraRounds` defaults to 0) and is refused until `tokenBudget` leaves room above the tokens already used. `extraRounds` is **cumulative**: omitting it defaults to 1 and raises `maxRounds`. Pass `extraRounds: 0` to retry without raising the cap, as long as `reviewRound < maxRounds` (unused budget remains). The response includes `priorMaxRounds` and `maxRounds` so you can see the before/after cap, and `tokenBudget` / `priorTokenBudget` (the budget after and before this continue). When there is **no PR yet**, any allowed terminal job re-runs its **build** stage on the same branch and worktree (`extraRounds` defaults to 0, and `model` overrides the build model). Refuses archived jobs (restore first), jobs a live worker still owns, and branches held by another active job.
- `extend_job_watchdog` — `id`, plus `stageCapMs` (raise the running job's cap, up to 8h) and/or `grantRecovery: true` (one more recovery attempt, maximum 3). Refuses jobs that are not `building` / `reviewing` / `fixing`, and archived jobs. Same payload as `POST /api/jobs/:id/watchdog`.
- `restart_runner` — adoption preview for graceful HTTP restart (pair with `prgenie restart` or `POST /api/runner/restart`).
- `test_notify` — send one signed sample event to the runner's saved webhook, or to `url` / `secret` / `headers` you pass. Same as `POST /api/notify/test`.
- `settings` — read (no args) or patch runner defaults (same shape as `PATCH /api/settings`).

### Job stages

`building` → `reviewing` (round N) → `fixing` → … → `approved` | `changes_remaining` | `budget_exceeded` (token budget spent; paused at a stage boundary) | `stuck` | `failed` | `stopped` | `interrupted` (worker died; see [Restart and upgrade](#restart-and-upgrade-while-jobs-run))

Default **`maxRounds`** = 3 (review/fix cycles). N review rounds allow at most N−1 intervening fix passes. Reviewer must post **one** GitHub issue comment on the PR ending with `VERDICT: APPROVE` or `VERDICT: CHANGES` (built-in default review prompt enforces this). The runner also accepts the same `VERDICT:` line on PR review bodies as a fallback. If neither has a verdict for the round (for example, a custom `reviewPromptFile` that asks for a verdict line but not a PR comment), the runner reads the `VERDICT:` line from the reviewer's final message instead, posts that message to the PR as a comment so the fixer and humans can see it, and notes this in the job log. A posted GitHub verdict always wins over the local one. The job fails only when no verdict is found anywhere.

With **`interrogateReview`** enabled (runner settings and/or per job), the primary reviewer returns the review locally, a **challenger** model tries to break the change, the runner re-runs each reported command and drops unproven findings, then posts **one** combined PR comment ending with a single `VERDICT:` line. Verified challenger findings send the loop to `CHANGES` like a primary `CHANGES` verdict; no verified findings is a valid `APPROVE` when the primary review also approved. Expect roughly **2× review-stage model time and cost** when interrogate is on.

With **`arenaImplement`** enabled (runner settings and/or per job `start_job`), the **build** stage fans out **N** parallel implementors (default **2**, max **4**), each in its own worktree on a temporary `branch--arena-c*` ref. Candidates see only the task; an internal rubric and synthesis step pick a base, hand-graft at most one or two strong parts from losers, and verify with the same **`PROVE: EVIDENCE`** bar. The draft PR is opened only from the job’s main branch worktree; arena worktrees are removed afterward. Silent or empty candidates drop out; the job continues when at least two survive, otherwise it fails clearly. Expect roughly **N+1× build-stage model time and cost** (N candidates plus one synthesis pass). Optional **`arenaCandidateModels`** overrides per seat.

**Pre-push CI gate:** after the build and each fix, the runner runs the scoped local checks for the changed files (`jobTypes.prePushCi` in settings overrides or skips them). A fresh job worktree has no `node_modules`, so when the repo has a lockfile the runner first installs dependencies (`pnpm install --frozen-lockfile --prefer-offline`, `yarn install --frozen-lockfile --prefer-offline`, or `npm ci --prefer-offline`). A failed install, or a check that fails only because its tool is missing (`command not found`, exit 127), is an environment problem: the runner logs a warning and continues, and GitHub CI still gates the PR. Real check failures fail the stage as before.

### GitHub accounts per job

Each code job runs as the gh account that can access its repo, without touching gh's global active account (#274). Before the build stage, the runner resolves the account in this order:

1. **`githubAccounts`** in runner settings, keyed by owner or `owner/repo` (an exact repo key beats the owner key), for example `{"southline-tech": "ccc-radiancelux"}`. A mapped account that can't see the repo fails the job; the runner doesn't fall back to another account.
2. A `GH_TOKEN` or `GITHUB_TOKEN` already set in the runner's environment.
3. Every account in `gh auth status`, starting with the active one. Accounts with push access win over read-only ones.

If no account can reach the repo, the job fails before any agent starts, and the error lists each account it tried with GitHub's response. The chosen token goes to the job's runner `gh` and `git` calls and its agent processes only through `GH_TOKEN` and `GITHUB_TOKEN`. Git https auth for github.com goes through `gh auth git-credential`. Each job also gets its own `GH_CONFIG_DIR` under `<dataDir>/gh-config/<jobId>`, which holds your `config.yml` but never `hosts.yml`, so an agent's `gh auth switch` can't change the account for other jobs or for you. Agents are also told not to switch accounts. The runner never changes your global active account for its own work, and it never reverts your own `gh auth switch`. Agent processes run with a small `gh` shim first on `PATH` (`<dataDir>/gh-audit/gh`) that records `gh auth switch|login|logout` (account name, config dir, exit code; never tokens) to a per-job file. After every agent stage, if the global account changed, the runner undoes it only when that record shows this job's agent made a global switch to the now-active account. A switch inside the job's private config is contained and only noted. Any other change (yours, another tool's, or one the runner can't attribute) is logged and left alone. Runner work outside the job loop that touches a job's repo (CI and doc-check polling, draft→ready promotion, merge watch and worktree cleanup, `continue_job`'s PR lookup and worktree fetch, start preflight, archive, and the CI watcher's REST quota check) resolves the same account the same way and runs with that token. The token is cached in memory for 10 minutes per repo and uses a shared `<dataDir>/gh-config/_runner` config dir (no `hosts.yml`). Set `PRGENIE_RUNNER_GH_IDENTITY=off` to turn all of this off. SSH remotes still use your SSH key for git.

### Docs mode

Non-technical **docs** jobs worktree a **user-configured** business/policy repo (Setup presets + default for `docs`, or per-job `repoPath` / `remote` override). They use built-in implement/review prompts (`docsTemplate`: marketing, policy, research) and open **draft Markdown PRs**. GitHub Actions CI is **not** waited on; optional **doc checks** (markdown lint on changed `.md`) show as **Doc checks** on the dashboard. Draft→ready still requires **`VERDICT: APPROVE`** on the current HEAD and doc checks green (or N/A when disabled). No auto-merge.

Configure research/web in Cursor CLI: [`autoAcceptWebSearch`](https://cursor.com/docs/cli/changelog), WebFetch [`permissions.allow`](https://cursor.com/docs/cli/reference/permissions), headless [`--force`](https://cursor.com/docs/cli/using). Configure docs repo presets on the Setup screen (org/repo slug only in settings — never hardcode private paths in prompts).

MCP callers share the runner host owner's compute, Cursor login, and `gh` identity unless they run a separate runner + token.

### Dashboard (localhost UI)

Default implement and fix prompts require a **`PROVE: EVIDENCE`** section in the agent's final message (command + output from a real run or verification). Custom `promptFile` / `fixPromptFile` opt out of that gate. The runner fails the stage when the agent exits 0 but omits evidence.

Default implement prompt requires **`gh pr create --draft`**. After **`VERDICT: APPROVE`** on the current HEAD and **green CI** for that same HEAD, the runner runs **`gh pr ready`** (stays draft if CI is pending/failed or head moves). It then re-reads the PR and records the promotion (`readyPromotedAt`) only once GitHub reports it is no longer a draft. A failed attempt is logged on the job and retried on a later CI poll, up to 5 attempts (`readyPromoteAttempts`); after that, run `gh pr ready` by hand.

**Pre-push CI, CI status and agent processes (#290).**

- **Format fixes are committed.** Before each push, build and fix stages run scoped CI. When `format:check` fails, the runner reformats the failing files and commits just those files as a separate `style: apply prettier formatting (runner pre-push gate)` commit. The commit uses the author of the job's own latest commit and the job's environment. The runner then re-runs the check, and in the fix stage it pushes the new commit. If a file has uncommitted edits it isn't touched. If the re-check still fails, the job fails with an error naming the formatting commit.
- **CI status follows the head commit.** Each recorded status carries the PR head SHA it describes (`ciStatus.headSha`). When the runner sees the job push a new head (`pushedHeadSha`), the old result is replaced with `pending` for that commit, and the CI watcher polls on its next tick instead of after the settled interval. For up to 10 minutes after a push, a poll that still reports the previous head doesn't overwrite it. Draft→ready waits until CI has reported on the approved head.
- **Agent leftovers are stopped.** Each agent stage runs in its own process group on Linux/macOS and carries a per-run `PRGENIE_AGENT_RUN_ID`. When the agent exits, the runner stops whatever the stage left running (for example `typescript-language-server`): SIGTERM, then SIGKILL after 2s. Targets are the group and, on Linux, any of your processes carrying that run id or still in that group. On Windows it tree-kills the agent's descendants started during the stage. Processes outside the stage are never touched. Dashboard shows **Draft** vs **Ready** from GitHub `isDraft`. No auto-merge.

The jobs table shows **Ticket** (issue id), **PR**, **Ready** (draft/ready), **Status** (CI), **Model**, **Tokens** (summed from cursor-agent `stream-json` usage in the job log), and **Updated**. On narrow screens (~390px) rows become cards: the title uses the full card width (two lines, then an ellipsis) and a 44px ticket icon beside it opens the ticket in a new tab, or a short list when the job covers several tickets (`ticketUrls`, plus leading `#n` refs in a GitHub job's title). The job detail view shows a **Cursor-style agent transcript** (stream-json), optional raw log toggle, and a **Steer** box that queues follow-up text via the same bearer-protected API as MCP `steer_job` (on a running job, or as pending guidance for the next continue on a failed, stuck, interrupted, stopped, or changes_remaining job; approved, archived, and merged jobs stay disabled — use Continue with a prompt). **Email notifications** and runner defaults live on the **Setup** screen; settings persist in `$PRGENIE_RUNNER_DATA_DIR/settings.json` (legacy `notify-settings.json` migrates on first load). The Resend API key is never shown in the UI — only `RESEND_API_KEY` / `PRGENIE_RUNNER_RESEND_KEY_FILE` on the server. When the dashboard recipient is empty, notify email falls back to `PRGENIE_RUNNER_NOTIFY_EMAIL`. While a job has a PR, the runner polls CI on a modest interval during active stages and until checks settle on terminal jobs. It uses GitHub **`gh pr view --json statusCheckRollup`** first; when that is unavailable it falls back to **`origin pr checks`** when the Origin CLI can read the PR. The CI badge includes the source (`github` or `origin`).

Authenticated API: `GET` / `PATCH /api/settings`, `GET` / `PUT /api/notify-settings` (legacy) with bearer token (same as other `/api/*` routes). Out-of-range or wrong-type settings (`defaultMaxRounds` 1–10, `maxActiveJobs` 1–8, `watchdog.*` bounds, `expectedRevision`) return `400 { error }`; a stale `expectedRevision` returns `409`. A hand-edited out-of-range value already in `settings.json` is clamped on load instead of resetting the file.

`POST /api/jobs` and MCP `start_job` share one validator, so the same bad payload yields the same message (`400` over HTTP, a tool error over MCP): `branch` is required, `maxRounds` must be a number in 1–10, and `driver` / `jobType` / `profile` / `docsTemplate` must be known values. Starting a job on a branch that another running or queued job in the same repo already uses returns `409`; unexpected server failures return `500`.

**Preflight (real jobs):** before any worktree or agent run, the runner checks that `repoPath` exists and is a git checkout with a GitHub `origin` remote, that `gh` is on PATH and authenticated, and that the job's driver binary is on PATH. Failures return a specific error (and point to `prgenie doctor`). **Dry runs** use the same checks but only `repoPath` problems block start; other gaps are stored as `preflightWarnings` on the job. Dry-run rows show a **Dry run** badge and **Simulated** instead of a PR link. The dashboard **New agent** form has a dry-run checkbox defaulting to `PRGENIE_RUNNER_DRY_RUN`.

At most `maxActiveJobs` jobs run at once; further starts are queued (shown as **queued** on the dashboard, removable before they start) and fill every free slot as running jobs finish. Each stage model is resolved once, at job start, from the first value set: the request's `stageModels.<stage>`, the request's `model`, Setup's per-stage model, the stage default (build: Setup default model; review: the Setup build model; re-review: `auto`; fix: `auto`), then `PRGENIE_RUNNER_MODEL`. Re-review is review round 2 and later. The `auto` defaults apply only to `cursor-agent`, so `PRGENIE_RUNNER_MODEL` never replaces them there; other drivers re-review with the review model and fix with the build model. When the watchdog kills a stalled agent, the child gets `SIGTERM`, then `SIGKILL` if it is still alive after the grace period.

**Compute-heavy jobs (`jobType: compute`):** same repo + prompt flow as code jobs, but the frozen watchdog snapshot uses longer built-ins (1h inactivity, 8h stage cap, 0 recovery attempts unless you override). Patch defaults under `settings.json` → `jobTypes.compute.watchdog`, or pass `watchdog` on `start_job` / `POST /api/jobs`. The per-stage watchdog still applies. For compute jobs only, it also treats **sustained CPU in a process the agent spawned** as activity, so a silent `blender`/`timeout` run is not mistaken for a stalled agent: one descendant (never the agent CLI itself) has to stay at or above 20% of a core for 3 consecutive 1s samples. An idle tree still trips the inactivity limit. Code and docs jobs count only agent output. CPU sampling reads `/proc` and is **Linux-only**; on other platforms compute jobs get only the longer limits. The detached worker supervisor's heartbeat and stage budget read the same snapshot (not live Setup values). A running job can still raise that snapshot with `extend_job_watchdog` / `POST /api/jobs/:id/watchdog`: `stageCapMs` up to 8h, or one extra recovery attempt. The supervisor recomputes its stage budget on the next poll, and the in-stage watchdog reads the updated cap before each check. Job status sets `watchdogCapApproaching` (and a "cap approaching" activity line) once the stage has used 80% of that budget. `jobTypes.<profile>.watchdog` and a per-job `watchdog` on start still set the cap for new jobs, including longer compute defaults. On the dashboard, an open **Running** shell step shows elapsed time and optional process label, with CPU reported per core like `top` (`blender (270% CPU)` means about 2.7 cores busy); the detail header switches between **waiting on command** and **agent thinking**, and tool errors the agent later recovered from render dimmed.

### Removing jobs (archive)

Finished jobs (`failed`, `stuck`, `stopped`, `approved`, `changes_remaining`) show a **Remove** button on the row, the mobile card, and the inline detail panel. Running jobs (`building`, `reviewing`, `fixing`) never do, and the server rejects them too. **Clear failed** removes every `failed` job, and with **Include stuck & stopped** checked it also removes `stuck` and `stopped` jobs. Both actions ask for confirmation first, using the browser's native `confirm()` so it works with touch and keyboard. **Show archived** lists archived jobs with a **Restore** button.

Archiving moves files within the data dir:

```text
$PRGENIE_RUNNER_DATA_DIR/
  jobs/<id>.json            live jobs
  logs/<id>.log
  archived/jobs/<id>.json   archived jobs (archivedAt set)
  archived/logs/<id>.log
```

Restore moves both files back and clears `archivedAt`. It refuses (`409`) if a live job already uses the id. Job ids must match `[A-Za-z0-9_-]` before any file is touched.

Worktrees: archiving removes the job's git worktree only when it is **clean and pushed**, so the branch is free for a new job. A worktree with uncommitted changes or unpushed commits is **kept** and never force-removed. The response then includes a `warning` (shown on the dashboard) with the path to clean up by hand.

| Route                             | Body                                             | Result                                                                                                                                                                                                                                                                    |
| --------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/jobs/:id/archive`      | —                                                | `200 { ok, id, archivedAt, worktree: "removed" \| "kept" \| "none", warning? }`                                                                                                                                                                                           |
|                                   |                                                  | `409` while running (`{ error, stage }`), `404` unknown id, `400` invalid id                                                                                                                                                                                              |
| `POST /api/jobs/:id/restore`      | —                                                | `200 { ok, id, stage }`; `409` on id collision, `404` not archived                                                                                                                                                                                                        |
| `POST /api/jobs/:id/steer`        | `{ prompt }`                                     | `200 { ok, stage, steerQueueLength }` on a running job or a failed/stuck/interrupted/stopped/changes_remaining job (queued until the next continue); `409` approved/archived/merged (message points at continue + prompt); `404` unknown id (parity with MCP `steer_job`) |
| `POST /api/jobs/:id/continue`     | `{ prompt?, promptFile?, extraRounds?, model? }` | `200 { ok, id, stage, priorMaxRounds, maxRounds, reviewRound, worktree, queued }`; `409` running/archived/branch; `400` validation (`extraRounds: 0` is valid when unused rounds remain; parity with MCP `continue_job`)                                                  |
| `POST /api/jobs/:id/watchdog`     | `{ stageCapMs?, grantRecovery? }`                | `200 { ok, id, stage, watchdogStageCapMs, watchdogRecoveryAttempts, previousStageCapMs, previousRecoveryAttempts, stageBudgetMs, watchdogCapApproaching }`; `409` not running/archived; `400` validation (parity with MCP `extend_job_watchdog`)                          |
| `POST /api/jobs/clear-failed`     | `{ "includeStuckStopped"?: bool }`               | `200 { ok, stages, archived: [ids], warnings: [{ id, warning }], skipped: [{ id, error }] }`                                                                                                                                                                              |
| `GET /api/jobs?includeArchived=1` | —                                                | Live jobs plus archived ones                                                                                                                                                                                                                                              |
| `GET /api/jobs/meta`              | —                                                | `{ totalOnDisk, mergedHidden, archived }`                                                                                                                                                                                                                                 |
| `GET /api/events?token=…`         | —                                                | SSE: `data: {"type":"jobs"}` whenever a job is started, archived, restored, or its watchdog is extended                                                                                                                                                                   |

The dashboard subscribes to `/api/events`, so other open dashboards drop or re-add rows without a reload. The 8s poll still covers changes made through a separate `mcp` stdio process.

## Example job

```bash
export PRGENIE_RUNNER_TOKEN=dev
export PRGENIE_RUNNER_NOTIFY_EMAIL=you@example.com
export RESEND_API_KEY=re_...

pnpm local-runner serve
```

MCP `start_job`:

```json
{
  "repoPath": "/path/to/radiancelux/prgenie",
  "branch": "feat/my-ticket",
  "promptFile": "/path/to/implementor-prompt.md",
  "maxRounds": 2
}
```

## local development / smoke (no CI)

Dry-run loop without network email or real agents:

```bash
export PRGENIE_RUNNER_TOKEN=smoke
pnpm build
node local-runner/scripts/smoke-dry-run.mjs
```

Real local development: use a ticket prompt file, local `repoPath`, valid `gh auth`, and Resend env vars; watch the UI stage and PR link.

## Job notifications (webhook) and round-cap checkpoints

When a job reaches an attention or terminal state the runner **pushes** an event to whoever queued it, so nobody has to poll `get_job`. Events:

| Event               | When                                                                                                                    |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `changes_remaining` | Round cap reached with the reviewer still asking for changes. This is a **checkpoint**, not a stop (see below).         |
| `budget_exceeded`   | The job spent its `tokenBudget`. Paused at the end of a stage; a **checkpoint** like the round cap (see below).         |
| `approved`          | Reviewer approved.                                                                                                      |
| `failed`            | Job failed (agent error, GitHub access, worktree, ...).                                                                 |
| `stuck`             | Watchdog stall / exhausted recovery, no-PR guard, or the worker supervisor killed a silent worker (`"watchdog": true`). |
| `interrupted`       | The job process died (crash, reboot, runner down). Detected by the supervisor, or on the next runner start.             |
| `stopped`           | `stop_job` / Stop button.                                                                                               |

### Configure

Per job (MCP `start_job` or `POST /api/jobs`), persisted with the job and kept across `continue_job`:

```json
{
  "notify": {
    "url": "https://example.com/hooks/prgenie",
    "secret": "at-least-16-chars-secret",
    "headers": { "X-Sender-Key": "..." },
    "events": ["changes_remaining", "failed", "stuck", "interrupted"]
  }
}
```

`notify` also accepts a bare URL string (or the alias `callbackUrl`), and `notify: false` turns the runner default off for that job. Without `events` every event is sent. URLs must be `http(s)` without embedded credentials; `secret` is 16–512 chars; `headers` are at most 10 and cannot set `Content-Type`, `Content-Length`, `Host`, `User-Agent`, `Idempotency-Key`, `Connection`, `Transfer-Encoding`, or any `X-PRGenie-*` header.

Runner-wide default: **Setup → Webhook notify** (or `PATCH /api/settings` / MCP `settings` with `{ "webhook": { "url", "secret", "headers", "events" } }`). The secret and header values are stored in `settings.json` but are never returned by the API, the dashboard, or `get_job` (shown as `••••••••`). A per-job `notify` replaces the default for that job.

**Send test notification** (Setup button, `POST /api/notify/test`, MCP `test_notify`) posts one signed sample event (`"test": true`) to the saved target, or to a `url` / `secret` / `headers` you pass, and returns `{ ok, status, error?, signed }`. A saved secret is only ever used with the saved URL.

### Delivery guarantees

- **Durable outbox.** Each transition becomes one record under `$PRGENIE_RUNNER_DATA_DIR/notify-outbox/` (fsync + rename) **before** anything is sent. The job process attempts the first send immediately; `serve` / MCP processes retry, so a crash mid-send resumes on the next start.
- **Exactly one event per transition.** Every stage change bumps `stageSeq` on the job. The idempotency key is `jobId:event:stageSeq`, sent as the `Idempotency-Key` header and `idempotencyKey` field. A short lease under the outbox lock keeps two processes from sending the same record; receivers should still drop repeats by key (possible only after a crash mid-send).
- **Retries.** Network errors, `408`, `429` and `5xx` retry with exponential backoff and jitter (5s doubling, capped at 1h per gap) for **24h**; a longer `Retry-After` wins (capped at 6h). Other `4xx` fail at once. Each attempt times out after 10s and never follows redirects.
- **Never blocks a job.** Delivery runs beside the job; a dead endpoint cannot fail, slow, or stop it.
- **Missed transitions.** On startup, and every 30s, the runner back-fills transitions from the last 7 days that have no outbox record (for example a worker that died while the runner was down is marked `interrupted` and notified).
- **Email fallback.** When the webhook still fails after the window (or on a non-retryable `4xx`), the event is emailed through Resend if it is configured, and the job shows a red **Notify FAILED** badge with the last error.
- **Status.** `get_job` / `list_jobs` / `GET /api/jobs/:id` include `notifications` (per event and channel: `pending` / `delivered` / `failed`, attempts, `lastError`, `nextAttemptAt`) and a rolled-up `notifyStatus`. The job log records each send as `[notify] ...`. Payloads and logs never include tokens.
- Dry-run jobs record the transition but never send.

### Request

`POST <url>` with `Content-Type: application/json` and these headers:

| Header                | Value                                                              |
| --------------------- | ------------------------------------------------------------------ |
| `Idempotency-Key`     | `jobId:event:stageSeq` (same for every retry)                      |
| `X-PRGenie-Event`     | event name                                                         |
| `X-PRGenie-Delivery`  | same as `Idempotency-Key`                                          |
| `X-PRGenie-Attempt`   | 1, 2, ...                                                          |
| `X-PRGenie-Timestamp` | unix seconds (signed requests)                                     |
| `X-PRGenie-Signature` | `t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` (signed) |

To verify: recompute the HMAC over `"<t>.<raw body>"`, compare in constant time, and reject a `t` more than 5 minutes from now (replay). `verifyWebhookSignature(secret, header, body)` in `src/notify-delivery.ts` is a reference implementation.

Example body (the genuine-flutter round-cap case):

```json
{
  "version": 1,
  "test": false,
  "event": "changes_remaining",
  "idempotencyKey": "fbb21bc2:changes_remaining:5",
  "jobId": "fbb21bc2",
  "title": "Fix the flutter",
  "repo": "southline-tech/genuine-flutter",
  "branch": "feat/x",
  "prUrl": "https://github.com/southline-tech/genuine-flutter/pull/34",
  "prNumber": 34,
  "stage": "changes_remaining",
  "stageSeq": 5,
  "verdict": "CHANGES",
  "rounds": { "used": 3, "max": 3 },
  "reason": "Round cap reached (3/3) with VERDICT: CHANGES; continue_job to add rounds or review the PR",
  "attention": true,
  "watchdog": false,
  "dashboardUrl": "http://127.0.0.1:9473/?job=fbb21bc2",
  "occurredAt": "2026-11-30T20:37:05.466Z",
  "text": "PR Genie: Round cap reached with changes remaining — southline-tech/genuine-flutter feat/x (round 3/3). ...",
  "runner": { "name": "prgenie-local-runner", "version": "0.1.11" },
  "checkpoint": {
    "policy": "wait",
    "rounds": [
      {
        "round": 1,
        "verdict": "CHANGES",
        "at": "2026-11-30T20:10:00.000Z",
        "findings": ["Null check missing in parseConfig"],
        "filesChanged": ["lib/config.dart"],
        "headSha": "a1b2c3d"
      },
      {
        "round": 3,
        "verdict": "CHANGES",
        "at": "2026-11-30T20:37:00.000Z",
        "findings": ["Golden image not updated for the new header"],
        "filesChanged": ["test/goldens/home.png", "lib/home.dart"],
        "headSha": "c3d4e5f"
      }
    ],
    "loop": { "suspected": false, "repeatRatio": 0, "repeatedFindings": [], "reasons": [] },
    "ceiling": 10,
    "remainingRounds": 7,
    "suggestedExtraRounds": 2,
    "continue": {
      "tool": "continue_job",
      "args": { "id": "fbb21bc2", "extraRounds": 2 },
      "http": {
        "method": "POST",
        "path": "/api/jobs/fbb21bc2/continue",
        "body": { "extraRounds": 2 }
      }
    },
    "autoContinueAt": null,
    "waitReason": "Checkpoint policy is wait: continue_job when the rounds look productive",
    "reminderIntervalMs": 3600000,
    "maxReminders": 2
  }
}
```

`reason`, `watchdog`, `checkpoint` and `reminder` (reminder number, on reminder events) are present when they apply. `text` is a one-line human summary.

### Round-cap checkpoint

`maxRounds` exists so a PM bot or owner can check that the fix→review loop is making progress, not to end the work. At the cap the job stops at `changes_remaining` and the event carries:

- `checkpoint.rounds`: per round, the reviewer's findings (from its bullet list) and the files changed since the previous round;
- `checkpoint.loop`: repeat detection across rounds. It is `suspected` when at least half of the last round's findings repeat earlier ones, or a round produced no new commit;
- `checkpoint.continue`: the ready-made call. One `continue_job { id, extraRounds }` resumes fix→review on the same PR.

`checkpointPolicy` (per job on `start_job`, runner-wide in **Setup → Round-cap checkpoint** or `settings.checkpointPolicy`):

| Field                 | Default  | Meaning                                                           |
| --------------------- | -------- | ----------------------------------------------------------------- |
| `mode`                | `"wait"` | `wait` for a `continue_job`, or `auto` continue                   |
| `autoContinueAfterMs` | 30 min   | `auto`: continue this long after the checkpoint if nobody acted   |
| `autoExtraRounds`     | 2        | rounds added per auto-continue (also the suggested `extraRounds`) |
| `maxTotalRounds`      | 10       | hard ceiling on total rounds; never auto-continued past it        |
| `reminderIntervalMs`  | 60 min   | while waiting, re-notify after this long                          |
| `maxReminders`        | 2        | reminders per checkpoint (0 turns them off)                       |

`auto` never continues when loop detection flags repeats or the ceiling is reached; the event says why (`waitReason`) and the checkpoint waits with reminders like `wait`. Reminders are `changes_remaining` events with `reminder: n` and key `<key>:reminder-<n>`. A shorthand `"checkpointPolicy": "auto"` is accepted.

Every event also carries `tokens`: `used` (input, output, cache read/write, total), `budget`, `byStage` (`build`, `review`, `fix`) and `perRound` (`[{ round, total }]`). Each `checkpoint.rounds[]` entry has `tokens` (`review`, `fix`, `total`) for that round.

### Token budget checkpoint

`tokenBudget` caps the tokens one job may spend (the dashboard **Tokens** total: input + output + cache reads/writes from the agent log). Set it per job on `start_job`, or runner-wide in **Setup → Token budget & scoped review** / `settings.tokenBudget` (`null` = none, the default). A job's own value wins; `0` or `null` on the job turns it off.

The runner checks the budget at stage boundaries: before each review (after the build or a fix) and after a `CHANGES` review (before the fix). When the job has spent its budget it stops at **`budget_exceeded`** (it never kills a running stage) and sends the `budget_exceeded` event with:

- `budget`: `budget`, `used`, `overBy`, `after` (the stage that just finished), `resumeStage` (`reviewing` or `fixing`), `byStage`, per-round `rounds[].tokens`, and `suggestedBudget` (tokens used plus room for one more unit of work: the larger of the last review round's cost and the average stage cost, at least a quarter of the tokens used and at least 1,000);
- `budget.continue`: the ready-made call, `continue_job { id, tokenBudget: suggestedBudget }`. It resumes exactly where the job paused, with no extra rounds.

A budget pause never auto-continues, even under `checkpointPolicy` `auto`: spending more needs someone to raise the budget. It does send reminders on the `checkpointPolicy` interval. `continue_job` without a `tokenBudget` above the tokens already used is refused with the suggested value. Webhook event lists saved before this event existed get `budget_exceeded` added when they include `changes_remaining`.

### Scoped review

Off by default. With `scopedReview` on (per job, or **Setup → Scoped review by default** / `settings.scopedReview.enabled`), the reviewer ends its message with an `IN-SCOPE:` list (blocking problems in what this PR adds or changes) and a `FOLLOW-UPS:` list (problems outside the PR's scope: pre-existing code, unrelated files, nice-to-haves), then the verdict. Follow-ups never block:

- a `CHANGES` round whose findings are all follow-ups is treated as `APPROVE` (logged, and said in the PR comment);
- new follow-ups are filed per `followUpTarget` (`settings.scopedReview.followUpTarget`): `comment` (default) lists them in one PR comment; `issue` opens one GitHub issue each, then posts the PR comment linking them. At most 5 per round and 15 per job; repeats of an already-filed follow-up are skipped;
- round history (and loop detection) only counts in-scope findings; each round lists its `followUps`, and the job keeps `followUps` with issue URLs.

A review without the two sections keeps the reviewer's verdict. When interrogate review verifies a challenger finding, that round stays `CHANGES`.

### Local review (`reviewOutput: "local"`)

By default (`reviewOutput: "pr"`) the reviewer posts one PR comment with its verdict, and when it only returns the verdict locally the runner mirrors that message to the PR (interrogate review posts one combined comment). The fixer is also told to put prove-it-works evidence on the PR body or in a comment. With **`reviewOutput: "local"`** (per job on `start_job`, or runner-wide in **Setup → Review output** / `settings.reviewOutput`), **nothing is written to GitHub except the commits themselves**. The runner still opens or adopts the draft PR after build, and later marks it ready when policy matches.

- **Verdict:** read from the reviewer's final message only (PR comments are not consulted), and never mirrored. Interrogate review keeps its combined review local.
- **Feedback:** the full review (redacted, last 20,000 characters) is stored as `roundHistory[].feedback`, shown in the dashboard job detail under **Local review**, and included in every notify payload as `localReview` (`round`, `verdict`, the last 4,000 characters of `feedback`, `truncated`). The fixer's final message is stored as `roundHistory[].fixSummary` on the same round.
- **Fixer:** the fix prompt carries the latest round's feedback directly (`--- review feedback (round N, local review mode) ---`), so the fixer never needs PR comments. A re-review gets the previous round's feedback the same way.
- **Prompts:** built-in "post a PR comment" / "add evidence to the PR body" lines are rewritten for every stage (build, fix, review, custom prompt files included). Each prompt gets a local-mode section that forbids comments, reviews, labels and PR edits, and asks for the summary in the final message only. `gh pr create --draft` remains allowed so a draft PR can still be opened.
- **Guard:** on macOS/Linux every agent stage (build, fix, review, challenger, arena) runs with a `gh` shim first on `PATH` (`<dataDir>/gh-guard/gh`) that refuses write commands (`gh pr comment|review|edit|close|merge|ready`, `gh issue create|comment|…`, `gh label` writes, and `gh api` with a non-GET method or fields). `git push` and `gh pr create --draft` still work. Read commands pass through to the real `gh`. After **every** stage the runner checks the PR for new comments or reviews by the job's own account; if any appeared, it logs a warning and sets `postedToPr: true` on the job and the current round. The runner never deletes them.
- **Runner comments:** the runner itself does not post PR comments in local mode (no mirrored verdict, no interrogate combined comment, no scoped follow-up comment or GitHub issues).
- **Scoped review:** follow-ups stay local (`followUps[].filedAs: "local"`, listed in the round and the job); nothing is posted. A runner-wide `followUpTarget: "issue"` is ignored for local jobs, and passing `reviewOutput: "local"` together with `followUpTarget: "issue"` on `start_job` is rejected.

Pushes, CI watch, progress emails and webhooks work as usual. The guard covers `gh`; an agent that calls the GitHub API another way is caught only by the after-stage check.

### Grok Bot routine webhook trigger

To wake a Grok Bot routine (for example the PM bot reviewing a checkpoint):

1. Create a routine with a **webhook trigger** and copy its webhook URL (and sender key, if the panel shows one).
2. Pass the URL as `notify.url` on `start_job` (or save it under Setup → Webhook notify). If the routine needs a sender key header, put it in `notify.headers`.
3. Optional: set a `secret` and have the routine check `X-PRGenie-Signature`.
4. The routine receives the JSON body above: `event`, `jobId`, `prUrl`, `text`, and for checkpoints `checkpoint.loop` and `checkpoint.continue`, which it can pass straight to `continue_job`.

```json
{
  "repoPath": "/home/brett/dev/genuine-flutter",
  "branch": "fix/x",
  "promptFile": "prompt.md",
  "maxRounds": 3,
  "notify": {
    "url": "<Grok Bot routine webhook URL>",
    "headers": { "<sender key header>": "<sender key>" },
    "events": ["changes_remaining", "failed", "stuck", "interrupted"]
  },
  "checkpointPolicy": { "mode": "wait", "reminderIntervalMs": 3600000, "maxReminders": 2 }
}
```

## Resend

Emails send when notify is **enabled** in the dashboard (or persisted settings), a recipient is set (dashboard or `PRGENIE_RUNNER_NOTIFY_EMAIL`), and Resend is configured. Progress mails (PR opened, PR pushed after a fix round) go out directly. Terminal events (`approved`, `changes_remaining`, `failed`, `stuck`, `interrupted`, `stopped`, each gated by its `notifyEvents` toggle) go through the same durable outbox as webhooks, with one Resend `Idempotency-Key` per transition, so a transition is mailed once. Email is also the fallback when a webhook fails for good (see [Job notifications](#job-notifications-webhook-and-round-cap-checkpoints)). Integration tests mock HTTP; unit tests live in `src/resend.test.ts`.

## Persistence

Jobs are JSON under `$PRGENIE_RUNNER_DATA_DIR/jobs/` (archived ones under `archived/jobs/`, see [Removing jobs](#removing-jobs-archive)). Runner settings (notify, defaults, drivers, reserved `jobTypes` / `presets` bags) live in `$PRGENIE_RUNNER_DATA_DIR/settings.json`. Pending and recent job notifications live in `$PRGENIE_RUNNER_DATA_DIR/notify-outbox/` (one JSON file per transition; settled records are pruned after 30 days).

## Restart and upgrade while jobs run

HTTP `serve` runs each active job in a **detached `job-worker` process** (own PID, logs on disk). Upgrading `main` no longer requires waiting for every slot to drain: rebuild, then restart the HTTP front-end; workers keep running through the relaunch.

| Action                              | CLI                                                                        | MCP                                                                                              | HTTP                                                                          |
| ----------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| Graceful shutdown + relaunch helper | `prgenie restart` (`--build` runs `pnpm build` first, aborting on failure) | `restart_runner` (preview adopt/interrupt lists; pair with `prgenie restart` or your supervisor) | `POST /api/runner/restart` (responds then exits **only** the HTTP/MCP server) |

**`prgenie restart [--build]`**, in order:

1. With `--build`, runs `pnpm build` at the repo root (the nearest directory above the runner entry that has `pnpm-workspace.yaml`; npm installs have none, so `--build` errors there). A failed build exits `1` and leaves the old server running.
2. Calls `POST /api/runner/restart`. Any status other than `200` (for example `401` on a wrong token) exits `1` without relaunching. If nothing is listening, it skips straight to launching.
3. Waits for the old server to release the port, then launches `serve` detached and waits until `/api/jobs/meta` answers.

**Shutdown:** the restart endpoint flushes its response, then ends every dashboard event stream (`/api/events`, `/api/jobs/:id/stream`), stops listening, closes idle keep-alive sockets, and cuts any request still running after 2s. Open dashboards therefore cannot hold the restart; they reconnect to the new server. `SIGINT` on `serve` takes the same path.

**Ownership:** a worker claims its job by creating `$PRGENIE_RUNNER_DATA_DIR/workers/<job-id>.lock` with `O_EXCL`, recording its PID, hostname, a random token, and the OS process start time (`/proc/<pid>/stat` on Linux, `ps -o lstart` on macOS). A second worker for the same job, from a duplicate spawn or two `serve` processes starting at once, finds a live holder and exits `3` without touching the job. A dead holder's lock is replaced under the store lock. A PID whose start time no longer matches counts as dead, so a recycled PID is never adopted or signalled. The job JSON mirrors the claim in `worker`. On exit the worker releases both, but only while its token still owns them, and the cleared `worker: null` persists through later saves of older copies.

**Adoption and supervision:** the next `prgenie serve` (or the relaunch that `prgenie restart` spawns) **re-adopts** live workers. The stage machine and per-stage watchdog keep running in the worker. The serve process forwards the worker's stage, PR, and log progress to dashboard event streams, and supervises the worker using the job's own watchdog snapshot instead of a fixed total:

- **Heartbeat:** the worker refreshes its lock every 5s. If it stays silent longer than the job's watchdog inactivity limit, the worker is treated as hung (for compute jobs on Linux, agent log silence with a busy child under the agent still counts as active for the stage watchdog).
- **Stage budget:** a single stage may run for at most `stageCapMs × (recoveryAttempts + 1)` plus kill grace and 5 min of slack, counted from when that stage started (or from when the worker started, whichever is later). Extending the job's snapshot (`extend_job_watchdog`) recomputes this budget on the next poll.
- A hung or over-budget worker gets `SIGTERM` to its process group, then `SIGKILL` after a grace period. The job is marked only once the process is confirmed gone. A healthy worker is never abandoned, however long the job runs.

When a worker is confirmed dead and its job is still `building` / `reviewing` / `fixing`, the job becomes **`interrupted`** (or `stopped` if a stop was pending) and is never silently dropped. Resume it with `continue_job` / `POST …/continue`, or let the next `prgenie serve` auto-continue a `worker_exit` (see [Start at boot](#start-at-boot)). A terminal job with no PR yet (including `stuck` from the no-PR guard) re-runs its build stage on the same branch and worktree.

**Idle restart** (no `building` / `reviewing` / `fixing` jobs) behaves as before.

Env: `PRGENIE_RUNNER_ROLE=serve` (set automatically by `prgenie serve`). Stdio `mcp` also runs jobs in **detached workers** (it sets `PRGENIE_RUNNER_ROLE=mcp`), so a short-lived MCP client that exits does not take its job down; when the client hangs up, `mcp` waits for pending workers to claim their jobs and exits. `PRGENIE_RUNNER_INLINE_JOBS=1` forces inline jobs (used inside workers). `prgenie serve` sweeps every 30s: it adopts live workers that another process spawned, and marks an active job with no live worker and no live owning process `interrupted` (`worker_missing`) after 60s without updates. Do not point restart helpers at a production port (default `9473`) from tests or automation without an isolated `PRGENIE_RUNNER_DATA_DIR` and port.

## Start at boot

A full machine reboot kills detached job workers. A normal `prgenie restart` does not: live workers are re-adopted. After a reboot the next `prgenie serve` finds those jobs in `interrupted` with `Interrupted (worker_exit)` and, when **Auto-continue jobs interrupted by a reboot** is on (the default, `autoContinueOnBoot`), resumes each one whose worktree directory still exists. Jobs past `maxActiveJobs` are queued. Each job is auto-continued at most once per boot (`/proc/sys/kernel/random/boot_id`), so a worker that dies again is not restarted in a loop until the next boot. The dashboard stage label gains `· auto-continued`. Stdio `mcp` does not auto-continue. Turn the behavior off in Runner setup or with `PATCH /api/settings` `{ "autoContinueOnBoot": false }`.

The workstation starts the runner at boot with a systemd **user** unit `prgenie-runner.service`:

- `Type=oneshot` and `RemainAfterExit=yes` so the unit stays active after `ExecStart` exits
- `KillMode=process` so stopping the unit does not kill the detached `serve` process or job workers
- `ExecStart` runs `restart --build` (rebuild the checkout already on disk; **no `git pull`**)
- `Environment=PRGENIE_RUNNER_HOST=0.0.0.0` so the dashboard stays on the LAN address
- linger enabled (`loginctl enable-linger`) so the user service runs without an interactive login

```bash
node local-runner/dist/runner.cjs install-service
# preview only: node local-runner/dist/runner.cjs install-service --print
systemctl --user start prgenie-runner.service
```

`install-service` writes `~/.config/systemd/user/prgenie-runner.service`, runs `systemctl --user daemon-reload` and `enable` (not `--now`), and tries `loginctl enable-linger`. From an npm install with no pnpm workspace, the unit runs `restart` without `--build`.
