import type { JobInput, JobRecord } from "./types.js";
import type { RunnerSettings, StageDriverDefaults } from "./settings.js";
import { findDriverEntry, normalizeStageDrivers } from "./settings.js";
import { ValidationError } from "./validation-error.js";
import { builtInDriverEntry, driverKindHasImplementation } from "./drivers/built-in.js";
import { driverSupportsAutoForKind } from "./job-models.js";

export type StageDriverKey = keyof StageDriverDefaults;

const STAGE_KEYS: readonly StageDriverKey[] = ["build", "review", "rereview", "fix", "challenger"];

export type ResolvedStageDrivers = Record<StageDriverKey, string>;

export { normalizeStageDrivers };

export function resolveStageDriversForJob(
  settings: RunnerSettings,
  input: JobInput,
  jobDriverId: string,
): ResolvedStageDrivers {
  const requested = input.stageDrivers;
  const defaults = settings.stageDrivers ?? {};
  const resolved = {} as ResolvedStageDrivers;
  for (const key of STAGE_KEYS) {
    const fromJob = requested?.[key];
    const fromSettings = defaults[key];
    const id =
      (typeof fromJob === "string" && fromJob.trim() ? fromJob.trim() : null) ??
      (typeof fromSettings === "string" && fromSettings.trim() ? fromSettings.trim() : null) ??
      jobDriverId;
    resolved[key] = id;
  }
  return resolved;
}

export function stageDriverKeyForRun(
  stage: "building" | "reviewing" | "fixing",
  reviewRound: number,
): StageDriverKey {
  if (stage === "building") return "build";
  if (stage === "fixing") return "fix";
  return reviewRound >= 2 ? "rereview" : "review";
}

export function driverIdForActiveStage(
  job: JobRecord,
  settings: RunnerSettings,
  stage: "building" | "reviewing" | "fixing",
): string {
  const key = stageDriverKeyForRun(stage, job.reviewRound);
  const fromJob = job.stageDrivers?.[key];
  if (fromJob?.trim()) return fromJob.trim();
  const fromSnap = job.effectiveSnapshot?.stageDrivers?.[key];
  if (fromSnap?.trim()) return fromSnap.trim();
  return job.driverId;
}

export function challengerDriverIdForJob(job: JobRecord, settings: RunnerSettings): string {
  const fromJob = job.stageDrivers?.challenger;
  if (fromJob?.trim()) return fromJob.trim();
  const fromSnap = job.effectiveSnapshot?.stageDrivers?.challenger;
  if (fromSnap?.trim()) return fromSnap.trim();
  return driverIdForActiveStage(job, settings, "reviewing");
}

export function outputFormatForDriverKind(kind: string): "stream-json" | "text" {
  if (kind === "local-model" || kind === "openai-compatible") return "text";
  return "stream-json";
}

/** Settings entry, or a built-in id (including test-only `slow-dry-run`) not listed in settings. */
export function resolveDriverEntry(
  settings: RunnerSettings,
  driverId: string,
): NonNullable<ReturnType<typeof findDriverEntry>> | null {
  return findDriverEntry(settings, driverId) ?? builtInDriverEntry(driverId);
}

export function resolveDriverEntryOrDefault(
  settings: RunnerSettings,
  driverId: string,
): NonNullable<ReturnType<typeof findDriverEntry>> | null {
  return (
    resolveDriverEntry(settings, driverId) ??
    findDriverEntry(settings, "cursor-agent") ??
    builtInDriverEntry("cursor-agent")
  );
}

/** Validates configured driver ids and openai endpoint / auto routing at job start. */
export function validateJobDriverRouting(
  settings: RunnerSettings,
  args: {
    driver?: string;
    stageDrivers?: Partial<StageDriverDefaults>;
    stageModels?: JobInput["stageModels"];
    model?: string;
  },
): void {
  const jobDriver = args.driver?.trim() || settings.defaultDriver?.trim() || "cursor-agent";
  const stageDrivers = resolveStageDriversForJob(
    settings,
    {
      repoPath: "",
      branch: "",
      promptFile: "",
      driver: jobDriver,
      stageDrivers: args.stageDrivers,
    },
    jobDriver,
  );

  const checkDriver = (driverId: string, label: string) => {
    const entry = findDriverEntry(settings, driverId);
    if (!entry) {
      throw new ValidationError(`Unknown driver for ${label}: ${driverId}`);
    }
    if (!driverKindHasImplementation(entry.kind)) {
      throw new ValidationError(`Driver ${driverId} (kind ${entry.kind}) has no implementation`);
    }
    if (entry.kind === "openai-compatible" && !entry.endpoint?.trim()) {
      throw new ValidationError(
        `OpenAI-compatible driver "${driverId}" has no endpoint; set it in Setup before routing ${label} here`,
      );
    }
  };

  for (const key of STAGE_KEYS) {
    const driverId = stageDrivers[key];
    const explicitly = args.stageDrivers?.[key] != null && args.stageDrivers[key] !== undefined;
    const settingsExplicit =
      settings.stageDrivers?.[key] != null && settings.stageDrivers[key] !== undefined;
    if (driverId !== jobDriver || explicitly || settingsExplicit) {
      checkDriver(driverId, `stageDrivers.${key}`);
    }
  }
  checkDriver(jobDriver, "job driver");

  const sm = args.stageModels;
  const legacy = args.model?.trim();
  for (const key of STAGE_KEYS) {
    const driverId = stageDrivers[key];
    const entry = findDriverEntry(settings, driverId);
    if (!entry) continue;
    const model =
      sm?.[key]?.trim() ||
      (legacy && (key === "build" || key === "review") ? legacy : undefined) ||
      undefined;
    if (model === "auto" && !driverSupportsAutoForKind(entry.kind)) {
      const routed = args.stageDrivers?.[key] != null || settings.stageDrivers?.[key] != null;
      if (routed || driverId !== jobDriver) {
        throw new ValidationError(
          `stageModels.${key} model "auto" is not supported for driver ${driverId}`,
        );
      }
    }
  }
}

export function isConfiguredDriverId(settings: RunnerSettings, driverId: string): boolean {
  const id = driverId.trim();
  if (!id) return false;
  const entry = findDriverEntry(settings, id);
  return entry != null && driverKindHasImplementation(entry.kind);
}
