import type { AgentRunner, AgentRunOptions } from "./agent.js";
import type { JobRecord } from "./types.js";
import type { RunnerSettings } from "./settings.js";
import { resolveDriverEntryOrDefault } from "./job-drivers.js";
import { cloudFallbackModelForStage } from "./job-models.js";
import { OpenAiContextOverflowError } from "./openai-compatible-context.js";
import { OpenAiCompatibleRequestError } from "./drivers/openai-compatible.js";
import { outputFormatForDriverKind } from "./job-drivers.js";

function errorKind(err: unknown): string {
  if (err instanceof OpenAiCompatibleRequestError) return err.kind;
  if (err instanceof OpenAiContextOverflowError) return "context_overflow";
  if (err instanceof Error && err.name === "TimeoutError") return "timeout";
  return "error";
}

export async function runAgentWithOptionalOpenAiFallback(
  runner: AgentRunner,
  opts: AgentRunOptions,
  settings: RunnerSettings,
  job: JobRecord,
  stageLabel: string,
  appendLog: (line: string) => Promise<void>,
): Promise<{ code: number; output: string; outputFormat: "stream-json" | "text" }> {
  const entry = opts.driverEntry;
  const cloudDriverId = job.driverId?.trim() || "cursor-agent";
  const tryRun = async (runOpts: AgentRunOptions) => {
    const result = await runner.run(runOpts);
    return {
      code: result.code,
      output: result.output,
      outputFormat: runOpts.outputFormat ?? "stream-json",
    };
  };

  if (entry.kind !== "openai-compatible") {
    return tryRun(opts);
  }

  const openOpts: AgentRunOptions = {
    ...opts,
    openAiCompatible: settings.openAiCompatible,
    outputFormat: "text",
  };
  try {
    return await tryRun(openOpts);
  } catch (err) {
    if (settings.openAiCompatible.onError === "fail") throw err;
    const endpoint = entry.endpoint?.trim() || "(missing endpoint)";
    const kind = errorKind(err);
    const msg = err instanceof Error ? err.message : String(err);
    await appendLog(
      `[runner] openai-compatible ${stageLabel} failed (${kind}) @ ${endpoint}: ${msg}; falling back to driver ${cloudDriverId}\n`,
    );
    job.openAiCompatibleFallbacks = [
      ...(job.openAiCompatibleFallbacks ?? []),
      {
        stage: stageLabel,
        endpoint,
        errorKind: kind,
        at: new Date().toISOString(),
      },
    ];
    const cloud = resolveDriverEntryOrDefault(settings, cloudDriverId);
    if (!cloud) throw err;
    const stage =
      stageLabel === "building" || stageLabel === "fixing" || stageLabel === "reviewing"
        ? stageLabel
        : "reviewing";
    const fallbackModel = cloudFallbackModelForStage(settings, job, stage, opts.model, cloud.kind);
    await appendLog(
      `[runner] openai-compatible fallback model for ${stageLabel}: ${fallbackModel} (not ${opts.model})
`,
    );
    const fallbackOpts: AgentRunOptions = {
      ...opts,
      driverId: cloudDriverId,
      driverEntry: cloud,
      model: fallbackModel,
      outputFormat: outputFormatForDriverKind(cloud.kind),
    };
    return tryRun(fallbackOpts);
  }
}
