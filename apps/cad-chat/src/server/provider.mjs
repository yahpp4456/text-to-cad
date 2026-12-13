import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveAuth, resolveEffort, resolveModelFor } from "./config.mjs";
import { codexUsable } from "./codexState.mjs";

// Codex 模型 / 推理強度:預設 gpt-6.2-astra / high;部署端可用 CADCHAT_CODEX_MODEL、
// CADCHAT_CODEX_EFFORT 覆寫(不合法的強度 → 預設)。啟動時讀一次,改了要重啟。
const CODEX_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"];
export function resolveCodexModel(env = process.env) {
  return String(env.CADCHAT_CODEX_MODEL || "").trim() || "gpt-6.2-astra";
}
export function resolveCodexEffort(env = process.env) {
  const raw = String(env.CADCHAT_CODEX_EFFORT || "").trim().toLowerCase();
  return CODEX_EFFORTS.includes(raw) ? raw : "high";
}
// Codex 服務層級(CADCHAT_CODEX_SERVICE_TIER):未設 = 一般;"priority" = Fast(約 2 倍速、用量較高)。
export function resolveCodexServiceTier(env = process.env) {
  return String(env.CADCHAT_CODEX_SERVICE_TIER || "").trim() || null;
}
export const CODEX_SERVICE_TIER = resolveCodexServiceTier();
export const CODEX_MODEL = resolveCodexModel();
export const CODEX_EFFORT = resolveCodexEffort();

// DEMO 訪客要不要走 Codex:CADCHAT_DEMO_PROVIDER=codex 才開(預設 Claude)。
// 刻意不重用 CADCHAT_PROVIDER——那個旗標同時會開啟本機桌面模式(health / session-snapshot)。
export function demoProvider(env = process.env) {
  return String(env.CADCHAT_DEMO_PROVIDER || "").trim().toLowerCase() === "codex"
    ? "codex"
    : "claude";
}

// 團隊帳號要不要走 Codex:CADCHAT_TEAM_PROVIDER=codex 才開(預設 Claude)。與 DEMO 各自獨立。
export function teamProvider(env = process.env) {
  return String(env.CADCHAT_TEAM_PROVIDER || "").trim().toLowerCase() === "codex"
    ? "codex"
    : "claude";
}

// 固定走 Claude 的帳號(CADCHAT_CLAUDE_USERS,逗號分隔的帳號名;未設 = 沒有)。
// 用途:服務帳號(例如另一個系統來要 3D 模型的 ee-bridge)不跟著團隊走 Codex,
// 模型 / 強度照 CADCHAT_MODEL / CADCHAT_EFFORT。只認完整帳號名,不支援萬用字元;DEMO 身分不適用。
export function claudePinnedUser(user, env = process.env) {
  if (typeof user !== "string" || !user) return false;
  return String(env.CADCHAT_CLAUDE_USERS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(user);
}

// 這個請求該用哪個代理(同步、不碰外部程序;登入狀態另由 pickProvider 把關)。
//   無身分(本機桌面版) → 照 CADCHAT_PROVIDER,行為不變。
//   DEMO 訪客           → CADCHAT_DEMO_PROVIDER=codex 且訂閱未到期(codexState)才是 Codex。
//   團隊帳號            → CADCHAT_TEAM_PROVIDER=codex 且訂閱未到期才是 Codex;未設 = Claude。
//   固定走 Claude 的帳號 → CADCHAT_CLAUDE_USERS 列到的帳號名一律 Claude(見 claudePinnedUser)。
// user 可以是帳號名(字串)或只表示「有身分」的布林;布林認不出是哪個帳號,不會套用固定名單。
export function providerFor({ user = false, demo = false } = {}) {
  if (!user && !demo)
    return process.env.CADCHAT_PROVIDER === "codex" ? "codex" : "claude";
  if (!demo && claudePinnedUser(user)) return "claude";
  const wanted = demo ? demoProvider() : teamProvider();
  return wanted === "codex" && codexUsable().usable ? "codex" : "claude";
}

// ── 同時進行的 Codex 回合上限(只管網站訪客;桌面版單人不設限)──
// 每個 Codex 回合多一個 app-server 程序,VM 記憶體有限;滿了的請求改走 Claude。
export function resolveCodexMaxTurns(env = process.env) {
  const n = Number(String(env.CADCHAT_CODEX_MAX_TURNS || "").trim());
  return Number.isInteger(n) && n > 0 ? n : 2;
}
let codexTurnsActive = 0;
/** 領一個 Codex 回合名額;滿了回 null。回傳的函式釋放名額(可重複呼叫)。 */
export function acquireCodexSlot(env = process.env) {
  if (codexTurnsActive >= resolveCodexMaxTurns(env)) return null;
  codexTurnsActive += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    codexTurnsActive -= 1;
  };
}
export function codexBinary() {
  const installed = path.join(
    os.homedir(),
    "AppData/Local/Programs/OpenAI/Codex/bin/codex.exe",
  );
  return (
    process.env.CADCHAT_CODEX_BIN ||
    (process.platform === "win32" && fs.existsSync(installed)
      ? installed
      : "codex")
  );
}
export function codexEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/^(ANTHROPIC_|OPENAI_|CLAUDE_|CADCHAT_|CODEX_API_KEY$)/i.test(key),
    ),
  );
}
// `codex login status` 每次要 spawn 一個程序;結果快取 60 秒(回合失敗時由 forgetCodexLogin 作廢)。
const LOGIN_TTL_MS = 60_000;
let loginCache = { at: 0, ready: false };
export function forgetCodexLogin() {
  loginCache = { at: 0, ready: false };
}
async function codexLoggedIn() {
  if (Date.now() - loginCache.at < LOGIN_TTL_MS) return loginCache.ready;
  let ready = false;
  try {
    const { stdout, stderr } = await promisify(execFile)(
      codexBinary(),
      ["login", "status"],
      {
        env: codexEnv(),
        windowsHide: true,
        timeout: 8000,
      },
    );
    ready = /logged in using chatgpt/i.test(stdout + stderr);
  } catch {
    /* health should remain available without the CLI */
  }
  loginCache = { at: Date.now(), ready };
  return ready;
}

function claudeHealth(demo) {
  return {
    ...resolveAuth(),
    provider: "claude",
    model: resolveModelFor({ demo }) || "(CLI 預設)",
    effort: resolveEffort(),
  };
}

// 這個請求實際會用的代理 + 就緒狀態(chat 與 /api/health 共用,兩邊結論一致)。
// 網站訪客選到 Codex 但 Codex CLI 沒登入 → 直接改回 Claude,不讓訪客看到維運訊息;
// 本機桌面版維持原樣(回報未就緒,提示使用者 codex login)。
export async function providerHealth({ user = false, demo = false } = {}) {
  if (providerFor({ user, demo }) === "claude") return claudeHealth(demo);
  const agentReady = await codexLoggedIn();
  if (!agentReady && (user || demo)) return claudeHealth(demo);
  return {
    agentReady,
    provider: "codex",
    model: CODEX_MODEL,
    effort: CODEX_EFFORT,
    authMode: agentReady ? "chatgpt" : "missing",
    warnings: agentReady
      ? []
      : ["請以啟動 cad-chat 的帳號登入 Codex CLI（codex login）。"],
  };
}
