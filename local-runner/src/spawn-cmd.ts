import { spawn } from "node:child_process";
import { childProcessSpawnOptions } from "./spawn-options.js";
import { jobProcessEnv } from "./job-env.js";

export type GhResult = { code: number; stdout: string; stderr: string };

/**
 * Spawn a CLI; never rejects — ENOENT and other spawn errors resolve as code 1.
 * Defaults to the running job's env overlay (#274) on top of `process.env`.
 */
export function spawnCommand(
  cmd: string,
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv = jobProcessEnv(),
): Promise<GhResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, childProcessSpawnOptions({ cwd, env }));
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      resolve({ code, stdout, stderr });
    };
    child.stdout?.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", (err) => {
      if (!stderr) stderr = err.message;
      else stderr += `\n${err.message}`;
      finish(1);
    });
    child.on("close", (code) => finish(code ?? 1));
  });
}
