import type { RunnerConfig } from "./config.js";
import type { JobInput, JobRecord } from "./types.js";
import {
  BUILTIN_CHALLENGER_MODEL,
  BUILTIN_FIX_MODEL,
  BUILTIN_REREVIEW_MODEL,
} from "./runner-policy.js";
import type { DriverKind, RunnerSettings, StageModelDefaults } from "./settings.js";
import { findDriverEntry } from "./settings.js";
import { ValidationError } from "./validation-error.js";

export type ResolvedStageModels = {
  build: string;
  review: string;
  rereview: string;
  fix: string;
  challenger: string;
};

export type ModelSource = "job" | "preset" | "settings" | "env" | "builtin";

export type ResolvedStageModelsWithSources = ResolvedStageModels & {
  sources: Record<keyof ResolvedStageModels, ModelSource>;
};

/** Only cursor-agent resolves the `auto` model id; other drivers would receive it literally. */
const AUTO_SUPPORTED_KINDS = new Set<DriverKind>(["cursor-agent"]);

export function driverSupportsAutoForKind(kind: DriverKind): boolean {
  return AUTO_SUPPORTED_KINDS.has(kind);
}

export function driverSupportsAuto(driverId: string): boolean {
  return driverId.trim() === "cursor-agent";
}

type StageModelKey = "build" | "review" | "rereview" | "fix" | "challenger";

/** Driver id for one stage: job override, then settings, then the job driver. */
export function driverIdForStageModels(
  settings: RunnerSettings,
  input: Pick<JobInput, "stageDrivers"> | undefined,
  jobDriverId: string,
  key: StageModelKey,
): string {
  const fromJob = input?.stageDrivers?.[key];
  const fromSettings = settings.stageDrivers?.[key];
  return (
    (typeof fromJob === "string" && fromJob.trim() ? fromJob.trim() : null) ??
    (typeof fromSettings === "string" && fromSettings.trim() ? fromSettings.trim() : null) ??
    jobDriverId
  );
}

export function driverSupportsAutoForStage(
  settings: RunnerSettings,
  jobDriverId: string,
  input: Pick<JobInput, "stageDrivers"> | undefined,
  key: StageModelKey,
): boolean {
  const id = driverIdForStageModels(settings, input, jobDriverId, key);
  const entry = findDriverEntry(settings, id);
  if (entry) return driverSupportsAutoForKind(entry.kind);
  return driverSupportsAuto(id);
}

/**
 * Model to use when an openai-compatible stage falls back to the cloud driver.
 * Uses the cloud stage's own configured model (settings / default), never the
 * local model id that the failed stage was running.
 */
export function cloudFallbackModelForStage(
  settings: RunnerSettings,
  job: JobRecord,
  stage: "building" | "reviewing" | "fixing",
  localModel: string,
  cloudDriverKind: DriverKind,
): string {
  const key = stageModelKeyForRun(stage, job.reviewRound ?? 1);
  const local = localModel.trim();
  const usable = (value: string | null | undefined): string | null => {
    const v = value?.trim();
    if (!v || v === local) return null;
    if (v === "auto" && !driverSupportsAutoForKind(cloudDriverKind)) return null;
    return v;
  };

  const settingsModels = settings.stageModels;
  const candidates: Array<string | null | undefined> = [];
  if (key === "review") {
    candidates.push(settingsModels?.review, settings.defaultModel, job.model);
  } else if (key === "rereview") {
    candidates.push(
      settingsModels?.rereview,
      settingsModels?.review,
      settings.defaultModel,
      job.model,
    );
  } else if (key === "fix") {
    candidates.push(settingsModels?.fix, settingsModels?.build, settings.defaultModel, job.model);
  } else {
    candidates.push(settingsModels?.build, settings.defaultModel, job.model);
  }
  for (const c of candidates) {
    const v = usable(c);
    if (v) return v;
  }
  if (driverSupportsAutoForKind(cloudDriverKind)) return "auto";
  return "composer-2.5";
}

export function normalizeStageModels(
  raw: Partial<StageModelDefaults> | undefined,
): StageModelDefaults {
  return {
    build: typeof raw?.build === "string" && raw.build.trim() ? raw.build.trim() : null,
    review: typeof raw?.review === "string" && raw.review.trim() ? raw.review.trim() : null,
    rereview: typeof raw?.rereview === "string" && raw.rereview.trim() ? raw.rereview.trim() : null,
    fix: typeof raw?.fix === "string" && raw.fix.trim() ? raw.fix.trim() : null,
    challenger:
      typeof raw?.challenger === "string" && raw.challenger.trim() ? raw.challenger.trim() : null,
  };
}

type ModelCandidate = readonly [value: string | null | undefined, source: ModelSource];

type ResolvedModel = { value: string; source: ModelSource };

function firstModel(candidates: ModelCandidate[], fallback: ResolvedModel): ResolvedModel {
  for (const [value, source] of candidates) {
    const v = value?.trim();
    if (v) return { value: v, source };
  }
  return fallback;
}

function challengerFallback(
  review: ResolvedModel,
  rereview: ResolvedModel,
  supportsAuto: boolean,
): ResolvedModel {
  if (rereview.value !== review.value) return rereview;
  if (supportsAuto) return { value: BUILTIN_CHALLENGER_MODEL, source: "builtin" };
  return rereview;
}

/**
 * Resolve per-stage models at job creation. Each stage takes the first value set, in order:
 * request `stageModels[stage]`, request `model` (legacy, every stage), settings
 * `stageModels[stage]`, the stage default (build: settings `defaultModel`; review: the settings
 * build model; re-review: `auto` on drivers that support it, else the review model; fix: `auto`
 * on drivers that support it, else the build model; challenger: `auto` when supported, else
 * re-review when it differs from review), then the env model.
 */
export function resolveStageModelsForJob(
  config: RunnerConfig,
  settings: RunnerSettings,
  input: JobInput,
  driverId: string,
): ResolvedStageModelsWithSources {
  const requested = input.stageModels;
  const requestAll = input.model;
  const defaults = settings.stageModels;
  const env: ResolvedModel = { value: config.defaultModel, source: "env" };
  const autoFor = (key: StageModelKey): boolean =>
    driverSupportsAutoForStage(settings, driverId, input, key);

  const settingsBuild: ModelCandidate[] = [
    [defaults.build, "settings"],
    [settings.defaultModel, "settings"],
  ];
  const build = firstModel([[requested?.build, "job"], [requestAll, "job"], ...settingsBuild], env);
  const review = firstModel(
    [
      [requested?.review, "job"],
      [requestAll, "job"],
      [defaults.review, "settings"],
      ...settingsBuild,
    ],
    env,
  );
  const settingsRereview = defaults.rereview?.trim();
  const rereview = firstModel(
    [
      [requested?.rereview, "job"],
      [requestAll, "job"],
      [settingsRereview === "auto" && !autoFor("rereview") ? null : settingsRereview, "settings"],
      [autoFor("rereview") ? BUILTIN_REREVIEW_MODEL : null, "builtin"],
    ],
    review,
  );
  const settingsFix = defaults.fix?.trim();
  const fix = firstModel(
    [
      [requested?.fix, "job"],
      [requestAll, "job"],
      [settingsFix === "auto" && !autoFor("fix") ? null : settingsFix, "settings"],
      [autoFor("fix") ? BUILTIN_FIX_MODEL : null, "builtin"],
    ],
    build,
  );
  const settingsChallenger = defaults.challenger?.trim();
  let challenger = firstModel(
    [
      [requested?.challenger, "job"],
      [
        settingsChallenger === "auto" && !autoFor("challenger") ? null : settingsChallenger,
        "settings",
      ],
      [autoFor("challenger") ? BUILTIN_CHALLENGER_MODEL : null, "builtin"],
    ],
    challengerFallback(review, rereview, autoFor("challenger")),
  );
  if (challenger.value === review.value && rereview.value !== review.value) {
    challenger = { ...rereview };
  }

  for (const [stage, model] of [
    ["fix", fix.value],
    ["build", build.value],
    ["review", review.value],
    ["rereview", rereview.value],
    ["challenger", challenger.value],
  ] as const) {
    if (model === "auto" && !autoFor(stage)) {
      const stageDriver = driverIdForStageModels(settings, input, driverId, stage);
      throw new ValidationError(
        `driver ${stageDriver} does not support model "auto" for ${stage} stage`,
      );
    }
  }

  return {
    build: build.value,
    review: review.value,
    rereview: rereview.value,
    fix: fix.value,
    challenger: challenger.value,
    sources: {
      build: build.source,
      review: review.source,
      rereview: rereview.source,
      fix: fix.source,
      challenger: challenger.source,
    },
  };
}

/** `rereview` is review round 2 and later; earlier review rounds use `review`. */
export function stageModelKeyForRun(
  stage: "building" | "reviewing" | "fixing",
  reviewRound: number,
): keyof Pick<ResolvedStageModels, "build" | "review" | "rereview" | "fix"> {
  if (stage === "building") return "build";
  if (stage === "fixing") return "fix";
  return reviewRound >= 2 ? "rereview" : "review";
}

export function modelForActiveStage(
  job: JobRecord,
  stage: "building" | "reviewing" | "fixing",
): string {
  const models = job.stageModels;
  if (!models) return job.model;
  const key = stageModelKeyForRun(stage, job.reviewRound);
  const actual = job.stageModelActual?.[key];
  if (actual) return actual;
  if (key === "rereview") return models.rereview || models.review;
  return models[key];
}

export function challengerModelForJob(job: JobRecord): string {
  const models = job.stageModels;
  if (!models) return job.model;
  return job.stageModelActual?.challenger ?? models.challenger ?? models.rereview ?? models.review;
}

export function recordActualModel(
  job: JobRecord,
  stage: keyof ResolvedStageModels,
  model: string,
): void {
  if (!job.stageModelActual) job.stageModelActual = {};
  job.stageModelActual[stage] = model;
}
