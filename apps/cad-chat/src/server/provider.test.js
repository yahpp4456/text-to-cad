import test from "node:test";
import assert from "node:assert/strict";
import { prepareHandoff, importHistory, remember } from "./handoff.mjs";
import fs from "node:fs";
import os from "node:os";
import { acquireCodexSlot, claudePinnedUser, CODEX_EFFORT, demoProvider, providerFor, resolveCodexEffort, resolveCodexMaxTurns, resolveCodexModel, resolveCodexServiceTier, teamProvider } from "./provider.mjs";
import { queryFiles } from "./agent/codexFiles.mjs";
import { REPO_ROOT } from "./config.mjs";
import path from "node:path";

test("legacy Claude resume, Codex → Claude → Codex uses latest work", () => {
  const s = {
    sdkSessionId: "old-claude",
    version: 1,
    lastName: "bracket",
    workdirAbs: "fixtures",
  };
  importHistory(s, [{ type: "user", text: "Left holes are mounting holes" }]);
  assert.equal(prepareHandoff(s, "claude"), "");
  assert.equal(s.sdkSessionId, "old-claude");
  assert.match(prepareHandoff(s, "codex"), /Left holes/);
  assert.equal(s.sdkSessionId, null);
  s.sdkSessionId = "codex-thread";
  assert.equal(prepareHandoff(s, "codex"), "");
  remember(s, "user", "8 mm mounting holes");
  s.version = 2;
  assert.match(prepareHandoff(s, "claude"), /v2.*bracket\.py[\s\S]*8 mm/);
  s.sdkSessionId = "new-claude";
  assert.match(prepareHandoff(s, "codex"), /8 mm/);
  assert.equal(s.sdkSessionId, null);
});

test("provider selection: desktop, team, demo", () => {
  function withProviderEnv(values, check) {
    const keys = ["CADCHAT_PROVIDER", "CADCHAT_DEMO_PROVIDER", "CADCHAT_TEAM_PROVIDER", "CADCHAT_CODEX_STATE_FILE", "CADCHAT_CLAUDE_USERS"];
    const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    try {
      for (const key of keys) {
        if (values[key] === undefined) delete process.env[key];
        else process.env[key] = values[key];
      }
      check();
    } finally {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  }
  withProviderEnv({ CADCHAT_PROVIDER: "codex" }, () => {
    assert.equal(providerFor(), "codex");
    assert.equal(CODEX_EFFORT, "high");
    // 部署端可覆寫 Codex 模型 / 強度;不合法的強度回預設,不讓回合帶著壞值出去
    assert.equal(resolveCodexModel({}), "gpt-6.2-astra");
    assert.equal(resolveCodexModel({ CADCHAT_CODEX_MODEL: " gpt-6.3-astra " }), "gpt-6.3-astra");
    assert.equal(resolveCodexEffort({ CADCHAT_CODEX_EFFORT: "Medium" }), "medium");
    assert.equal(resolveCodexEffort({ CADCHAT_CODEX_EFFORT: "turbo" }), "high");
    assert.equal(resolveCodexServiceTier({}), null);
    assert.equal(resolveCodexServiceTier({ CADCHAT_CODEX_SERVICE_TIER: " priority " }), "priority");
    assert.equal(providerFor({ user: true }), "claude");
    assert.equal(providerFor({ user: true, demo: true }), "claude");
  });
  withProviderEnv({ CADCHAT_DEMO_PROVIDER: "codex" }, () => {
    assert.equal(providerFor({ user: true, demo: true }), "codex");
    assert.equal(providerFor({ user: true }), "claude");
    assert.equal(providerFor(), "claude");
  });
  // 團隊帳號:CADCHAT_TEAM_PROVIDER 獨立於 DEMO 與桌面版旗標
  withProviderEnv({ CADCHAT_TEAM_PROVIDER: "codex" }, () => {
    assert.equal(providerFor({ user: true }), "codex");
    assert.equal(providerFor({ user: true, demo: true }), "claude");
    assert.equal(providerFor(), "claude");
  });
  withProviderEnv({ CADCHAT_TEAM_PROVIDER: "codex", CADCHAT_DEMO_PROVIDER: "codex" }, () => {
    assert.equal(providerFor({ user: true }), "codex");
    assert.equal(providerFor({ user: true, demo: true }), "codex");
  });
  // 固定走 Claude 的帳號(服務帳號):團隊走 Codex 時它仍是 Claude;只認完整帳號名,布林身分與 DEMO 不套用
  withProviderEnv({ CADCHAT_TEAM_PROVIDER: "codex", CADCHAT_DEMO_PROVIDER: "codex", CADCHAT_CLAUDE_USERS: "ee-bridge, other" }, () => {
    assert.equal(providerFor({ user: "ee-bridge" }), "claude");
    assert.equal(providerFor({ user: "other" }), "claude");
    assert.equal(providerFor({ user: "test" }), "codex");
    assert.equal(providerFor({ user: "ee-bridge2" }), "codex");
    assert.equal(providerFor({ user: true }), "codex");
    assert.equal(providerFor({ user: "ee-bridge", demo: true }), "codex");
    assert.equal(claudePinnedUser("ee-bridge"), true);
    assert.equal(claudePinnedUser(""), false);
    assert.equal(claudePinnedUser(true), false);
  });
  withProviderEnv({ CADCHAT_TEAM_PROVIDER: "codex" }, () => {
    assert.equal(providerFor({ user: "ee-bridge" }), "codex");
    assert.equal(claudePinnedUser("ee-bridge"), false);
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-provider-"));
  try {
    const file = path.join(dir, "state.json");
    fs.writeFileSync(file, JSON.stringify({ status: "expired" }));
    withProviderEnv({ CADCHAT_DEMO_PROVIDER: "codex", CADCHAT_CODEX_STATE_FILE: file }, () => {
      assert.equal(providerFor({ user: true, demo: true }), "claude");
    });
    withProviderEnv({ CADCHAT_TEAM_PROVIDER: "codex", CADCHAT_CODEX_STATE_FILE: file }, () => {
      assert.equal(providerFor({ user: true }), "claude");
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("codex turn slots cap concurrent remote turns", () => {
  const env = { CADCHAT_CODEX_MAX_TURNS: "2" };
  const releases = [];
  function acquire() {
    const release = acquireCodexSlot(env);
    if (typeof release === "function") releases.push(release);
    return release;
  }
  try {
    const first = acquire();
    assert.equal(typeof first, "function");
    assert.equal(typeof acquire(), "function");
    assert.equal(acquire(), null);
    first();
    assert.equal(typeof acquire(), "function");
    first();
    assert.equal(acquire(), null);
  } finally {
    for (const release of releases) release();
  }
});

test("demoProvider / resolveCodexMaxTurns parsing", () => {
  assert.equal(demoProvider({ CADCHAT_DEMO_PROVIDER: " Codex " }), "codex");
  assert.equal(demoProvider({}), "claude");
  for (const value of ["claude", "other"])
    assert.equal(demoProvider({ CADCHAT_DEMO_PROVIDER: value }), "claude");
  assert.equal(teamProvider({ CADCHAT_TEAM_PROVIDER: " Codex " }), "codex");
  assert.equal(teamProvider({}), "claude");
  assert.equal(teamProvider({ CADCHAT_DEMO_PROVIDER: "codex" }), "claude");
  assert.equal(resolveCodexMaxTurns({}), 2);
  assert.equal(resolveCodexMaxTurns({ CADCHAT_CODEX_MAX_TURNS: "5" }), 5);
  for (const value of ["0", "-1", "abc", "1.5"])
    assert.equal(resolveCodexMaxTurns({ CADCHAT_CODEX_MAX_TURNS: value }), 2);
});

test("Codex text tools can read skills and reject other sessions or repo configuration", async () => {
  const s = {
    workdir: path.join(REPO_ROOT, "models/.cadchat/provider-unit"),
    modelsRoot: path.join(REPO_ROOT, "models"),
  };
  const signal = new AbortController().signal;
  const read = (file_path) =>
    queryFiles("Read", { file_path, limit: 2 }, s, signal);
  assert.match(await read("skills/cad/SKILL.md"), /---/);
  await assert.rejects(read("apps/cad-chat/.env.local"), /越界/);
  await assert.rejects(read("models/.cadchat/another/session.json"), /越界/);
  await assert.rejects(
    queryFiles("Glob", { path: ".", pattern: "**/*.py" }, s, signal),
    /越界/,
  );
});
