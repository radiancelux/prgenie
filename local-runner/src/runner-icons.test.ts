import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runnerIconForPath, runnerIconHeadLinks, runnerLogoImg } from "./runner-icons.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

describe("runner icons", () => {
  it("loads the site lamp PNGs and SVG", () => {
    const png32 = runnerIconForPath("/favicon-32.png");
    const png64 = runnerIconForPath("/favicon-64.png");
    const png180 = runnerIconForPath("/favicon-180.png");
    const apple = runnerIconForPath("/apple-touch-icon.png");
    const ico = runnerIconForPath("/favicon.ico");
    const svg = runnerIconForPath("/favicon.svg");
    assert.ok(png32 && png64 && png180 && apple && ico && svg);
    assert.equal(png32.contentType, "image/png");
    assert.equal(png64.contentType, "image/png");
    assert.equal(png180.contentType, "image/png");
    assert.equal(apple.contentType, "image/png");
    assert.equal(ico.contentType, "image/png");
    assert.equal(svg.contentType, "image/svg+xml");
    for (const icon of [png32, png64, png180, apple, ico]) {
      assert.ok(icon.body.subarray(0, 4).equals(PNG_MAGIC));
    }
    assert.ok(svg.body.includes(Buffer.from("<svg", "utf8")));
    assert.ok(png32.body.equals(readFileSync(path.join(repoRoot, "site/favicon-32.png"))));
    assert.ok(png64.body.equals(readFileSync(path.join(repoRoot, "site/favicon-64.png"))));
    assert.ok(png180.body.equals(readFileSync(path.join(repoRoot, "site/favicon-180.png"))));
    assert.ok(apple.body.equals(png180.body));
    assert.ok(ico.body.equals(png32.body));
    assert.equal(runnerIconForPath("/nope.png"), undefined);
  });

  it("emits favicon link tags and a header logo image", () => {
    const links = runnerIconHeadLinks();
    assert.match(links, /rel="icon"[^>]*href="\/favicon-32\.png"/);
    assert.match(links, /rel="icon"[^>]*href="\/favicon-64\.png"/);
    assert.match(links, /rel="icon"[^>]*href="\/favicon\.svg"/);
    assert.match(links, /rel="apple-touch-icon"[^>]*href="\/apple-touch-icon\.png"/);
    const img = runnerLogoImg();
    assert.match(img, /src="\/favicon-64\.png"/);
    assert.match(img, /width="28"/);
    assert.match(img, /alt=""/);
  });
});
