/** Favicon and header logo for the runner dashboard, inlined into runner.cjs. */

import { readFileSync } from "node:fs";
import path from "node:path";

/** Populated by esbuild `define` when `pnpm build` compiles the runner. */
declare const __RUNNER_ICON_32__: string | undefined;
declare const __RUNNER_ICON_64__: string | undefined;
declare const __RUNNER_ICON_180__: string | undefined;
declare const __RUNNER_ICON_SVG__: string | undefined;

export type RunnerIcon = {
  body: Buffer;
  contentType: string;
};

function definedString(value: string | undefined): string | undefined {
  return typeof value !== "undefined" && value ? value : undefined;
}

/** Unit-test fallback: `pnpm test` runs with cwd at the repo root. The
 * production bundle always inlines the assets via esbuild `define`. */
function loadPng(defined: string | undefined, repoRelative: string): Buffer {
  const b64 = definedString(defined);
  if (b64) return Buffer.from(b64, "base64");
  return readFileSync(path.join(process.cwd(), repoRelative));
}

function loadText(defined: string | undefined, repoRelative: string): Buffer {
  const text = definedString(defined);
  if (text) return Buffer.from(text, "utf8");
  return readFileSync(path.join(process.cwd(), repoRelative));
}

const png32 = loadPng(
  typeof __RUNNER_ICON_32__ !== "undefined" ? __RUNNER_ICON_32__ : undefined,
  "site/favicon-32.png",
);
const png64 = loadPng(
  typeof __RUNNER_ICON_64__ !== "undefined" ? __RUNNER_ICON_64__ : undefined,
  "site/favicon-64.png",
);
const png180 = loadPng(
  typeof __RUNNER_ICON_180__ !== "undefined" ? __RUNNER_ICON_180__ : undefined,
  "site/favicon-180.png",
);
const svg = loadText(
  typeof __RUNNER_ICON_SVG__ !== "undefined" ? __RUNNER_ICON_SVG__ : undefined,
  "site/favicon.svg",
);

const ICONS: Record<string, RunnerIcon> = {
  "/favicon-32.png": { body: png32, contentType: "image/png" },
  "/favicon-64.png": { body: png64, contentType: "image/png" },
  "/favicon-180.png": { body: png180, contentType: "image/png" },
  "/apple-touch-icon.png": { body: png180, contentType: "image/png" },
  "/favicon.svg": { body: svg, contentType: "image/svg+xml" },
  "/favicon.ico": { body: png32, contentType: "image/png" },
};

/** Unauthenticated icon routes served from the inlined (or repo) assets. */
export function runnerIconForPath(pathname: string): RunnerIcon | undefined {
  return ICONS[pathname];
}

/** Favicon + apple-touch-icon link tags for the dashboard and setup HTML. */
export function runnerIconHeadLinks(): string {
  return `<link rel="icon" href="/favicon-32.png" type="image/png" sizes="32x32" />
  <link rel="icon" href="/favicon-64.png" type="image/png" sizes="64x64" />
  <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
  <link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180" />`;
}

/** 64px lamp logo used in the page header next to the product name. */
export function runnerLogoImg(): string {
  return `<img src="/favicon-64.png" width="28" height="28" alt="" class="size-7 shrink-0" />`;
}
