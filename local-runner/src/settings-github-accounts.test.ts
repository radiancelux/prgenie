import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadSettings, saveSettings } from "./settings.js";
import { parseSettingsPatch, ValidationError } from "./settings-validation.js";

describe("githubAccounts setting (#274)", () => {
  it("defaults to an empty map and round-trips through save/load", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "lr-gh-accounts-"));
    assert.deepEqual((await loadSettings(dataDir)).githubAccounts, {});
    await saveSettings(dataDir, {
      githubAccounts: { "southline-tech": "ccc-radiancelux", "org/repo": "radiancelux" },
    });
    assert.deepEqual((await loadSettings(dataDir)).githubAccounts, {
      "southline-tech": "ccc-radiancelux",
      "org/repo": "radiancelux",
    });
    await saveSettings(dataDir, { defaultMaxRounds: 3 });
    assert.equal(
      (await loadSettings(dataDir)).githubAccounts["southline-tech"],
      "ccc-radiancelux",
      "unrelated patches keep the map",
    );
  });

  it("validates PATCH bodies", () => {
    assert.deepEqual(parseSettingsPatch({ githubAccounts: { " acme ": " bob " } }).githubAccounts, {
      acme: "bob",
    });
    assert.deepEqual(parseSettingsPatch({ githubAccounts: null }).githubAccounts, {});
    assert.throws(() => parseSettingsPatch({ githubAccounts: [] }), ValidationError);
    assert.throws(
      () => parseSettingsPatch({ githubAccounts: { "a/b/c": "bob" } }),
      /owner" or "owner\/repo/,
    );
    assert.throws(() => parseSettingsPatch({ githubAccounts: { acme: "bad user" } }), /username/);
  });
});
