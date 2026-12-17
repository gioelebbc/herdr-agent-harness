import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_COMPACT_AT,
  DEFAULT_AGENT_NAMES,
  DEFAULT_CHAT_CONFIG,
  COMPACT_PROMPT,
  compactThreshold,
  isAutoCompactEnabled,
  mergeChatConfig,
  resolveChatSelection,
  patchHarnessJson,
  patchAutoCompactJson,
  formatQuotaStatus,
  activeSessions,
  latestContext,
  shouldAutoCompact,
  canCompact,
  buildContextFor,
  buildCompactPrompt,
} from "../mods/agent-chat/compact.js";

test("compactThreshold uses defaults, single number, per-agent map, or disables", () => {
  assert.equal(compactThreshold({}, "claude"), DEFAULT_COMPACT_AT.claude);
  assert.equal(compactThreshold({}, "gemini"), DEFAULT_COMPACT_AT.gemini);
  assert.equal(compactThreshold({ autoCompact: false }, "claude"), 0);
  assert.equal(compactThreshold({ compactAt: 90000 }, "claude"), 90000);
  assert.equal(compactThreshold({ compactAt: 0 }, "claude"), 0);
  assert.equal(compactThreshold({ compactAt: { claude: 80000, gemini: 0 } }, "claude"), 80000);
  assert.equal(compactThreshold({ compactAt: { claude: 80000, gemini: 0 } }, "gemini"), 0);
  assert.equal(compactThreshold({ compactAt: { claude: 80000 } }, "gemini"), DEFAULT_COMPACT_AT.gemini);
});

test("activeSessions drops only the compacted agent session and accepts a new one later", () => {
  const events = [
    { t: "session", agent: "claude", id: "c-1" },
    { t: "session", agent: "gemini", id: "g-1" },
    { t: "compact", agent: "claude", summary: "Handoff 1" },
  ];
  assert.deepEqual(activeSessions(events), { gemini: "g-1" });

  events.push({ t: "session", agent: "claude", id: "c-2" });
  assert.deepEqual(activeSessions(events), { gemini: "g-1", claude: "c-2" });
});

test("latestContext returns 0 right after compact and tracks subsequent turns", () => {
  const events = [
    { t: "done", agent: "claude", ok: true, context: 135000 },
  ];
  assert.equal(latestContext(events, "claude"), 135000);
  assert.equal(shouldAutoCompact(events, "claude", { compactAt: 120000 }), true);

  events.push({ t: "compact", agent: "claude", summary: "Riassunto" });
  events.push({ t: "done", agent: "claude", ok: true, compact: true, context: 136000 });
  assert.equal(latestContext(events, "claude"), 0);
  assert.equal(shouldAutoCompact(events, "claude", { compactAt: 120000 }), false);

  events.push({ t: "done", agent: "claude", ok: true, context: 8500 });
  assert.equal(latestContext(events, "claude"), 8500);
  assert.equal(shouldAutoCompact(events, "claude", { compactAt: 120000 }), false);
});

test("canCompact is false on empty or freshly compacted chat, true with session or new messages", () => {
  assert.equal(canCompact([], "claude"), false);
  assert.equal(canCompact([{ t: "session", agent: "claude", id: "c-1" }], "claude"), true);

  const afterCompact = [
    { t: "session", agent: "claude", id: "c-1" },
    { t: "user", agent: "claude", text: "ciao" },
    { t: "compact", agent: "claude", summary: "Riassunto" },
  ];
  assert.equal(canCompact(afterCompact, "claude"), false);

  afterCompact.push({ t: "user", agent: "gemini", text: "continua" });
  assert.equal(canCompact(afterCompact, "claude"), true);
});

test("buildContextFor injects compact summary once and includes post-compact messages", () => {
  const events = [
    { t: "user", agent: "claude", text: "Vecchio messaggio" },
    { t: "text", agent: "claude", text: "Vecchia risposta" },
    { t: "done", agent: "claude", ok: true, context: 130000 },
    { t: "compact", agent: "claude", summary: "Obiettivo: login. File: auth.py." },
    { t: "done", agent: "claude", ok: true, compact: true },
  ];

  const firstAfterCompact = buildContextFor(events, "claude");
  assert.match(firstAfterCompact, /### Contesto compattato/);
  assert.match(firstAfterCompact, /Obiettivo: login\. File: auth\.py\./);
  assert.doesNotMatch(firstAfterCompact, /Vecchio messaggio/);

  // Other agent speaks after compact: included alongside the compact summary.
  events.push({ t: "user", agent: "gemini", text: "Controlla i test" });
  events.push({ t: "text", agent: "gemini", text: "Test verdi" });
  const withOther = buildContextFor(events, "claude");
  assert.match(withOther, /### Contesto compattato/);
  assert.match(withOther, /### Gemini\nTest verdi/);

  // Once claude completes a normal turn on the new session, contextFor becomes empty.
  events.push({ t: "session", agent: "claude", id: "c-2" });
  events.push({ t: "done", agent: "claude", ok: true, context: 6000 });
  assert.equal(buildContextFor(events, "claude"), "");
});

test("buildCompactPrompt uses direct prompt when session exists, or includes transcript otherwise", () => {
  const events = [
    { t: "user", agent: "claude", text: "Implementa X" },
    { t: "text", agent: "claude", text: "Fatto X in src/x.js" },
  ];
  assert.equal(buildCompactPrompt(events, "claude", true), COMPACT_PROMPT);

  const withoutSession = buildCompactPrompt(events, "gemini", false);
  assert.match(withoutSession, /Implementa X/);
  assert.match(withoutSession, /Fatto X in src\/x\.js/);
  assert.match(withoutSession, /handoff compatto/);
});

test("isAutoCompactEnabled, mergeChatConfig and patchAutoCompactJson preserve user dial preference", () => {
  assert.equal(isAutoCompactEnabled({ autoCompact: true }, "claude"), true);
  assert.equal(isAutoCompactEnabled({ autoCompact: false }, "claude"), false);
  assert.equal(isAutoCompactEnabled({ compactAt: { claude: 0 } }, "claude"), false);
  assert.equal(isAutoCompactEnabled({ compactAt: { claude: 0 } }, "gemini"), true);

  const defaults = { agents: ["claude", "gemini"], autoCompact: true, compactAt: { ...DEFAULT_COMPACT_AT } };
  const project = { agents: ["gemini"], autoCompact: true, compactAt: { claude: 100000, gemini: 200000 } };

  // Without a personal override in harness.json, project config wins.
  const noOverride = mergeChatConfig(defaults, null, project);
  assert.equal(noOverride.autoCompact, true);
  assert.deepEqual(noOverride.agents, ["gemini"]);
  assert.equal(noOverride.compactAt.gemini, 200000);

  // Personal dial in harness.json overrides template autoCompact, while project agent restrictions stay.
  const userOff = mergeChatConfig(defaults, { autoCompact: false, defaultMode: "auto" }, project);
  assert.equal(userOff.autoCompact, false);
  assert.deepEqual(userOff.agents, ["gemini"]);

  // patchAutoCompactJson preserves other keys and handles empty/invalid files.
  const patched = JSON.parse(patchAutoCompactJson('{"defaultAgent":"gemini","compactAt":90000}\n', false));
  assert.deepEqual(patched, { defaultAgent: "gemini", compactAt: 90000, autoCompact: false });
  assert.deepEqual(JSON.parse(patchAutoCompactJson(null, true)), { autoCompact: true });
  assert.deepEqual(JSON.parse(patchAutoCompactJson("{broken", false)), { autoCompact: false });
});

test("Codex defaults and names are supported in compact thresholds and context builders", () => {
  assert.equal(DEFAULT_COMPACT_AT.codex, 150000);
  assert.equal(DEFAULT_AGENT_NAMES.codex, "Codex");
  assert.equal(compactThreshold({}, "codex"), 150000);
  assert.equal(compactThreshold({ compactAt: { codex: 100000 } }, "codex"), 100000);

  const events = [
    { t: "user", agent: "codex", text: "Fix parser" },
    { t: "text", agent: "codex", text: "Patch applicata in parser.mjs" },
    { t: "done", agent: "codex", ok: true, context: 9000 },
  ];
  const forClaude = buildContextFor(events, "claude");
  assert.match(forClaude, /### Codex\nPatch applicata in parser\.mjs/);

  const forAuto = buildContextFor(events, "auto");
  assert.match(forAuto, /### Utente\nFix parser/);
  assert.match(forAuto, /### Codex\nPatch applicata in parser\.mjs/);

  const compactPrompt = buildCompactPrompt(events, "gemini", false);
  assert.match(compactPrompt, /### Codex\nPatch applicata in parser\.mjs/);
});

test("patchHarnessJson merges orchestrator settings and preserves unrelated keys", () => {
  const initial = JSON.stringify({ defaultAgent: "auto", autoCompact: true, autoSwap: true }) + "\n";
  const updated = JSON.parse(patchHarnessJson(initial, { autoSwap: false, waitReset: true }));
  assert.deepEqual(updated, {
    defaultAgent: "auto",
    autoCompact: true,
    autoSwap: false,
    waitReset: true,
  });

  const removed = JSON.parse(patchHarnessJson(JSON.stringify(updated), { waitReset: undefined }));
  assert.equal("waitReset" in removed, false);
  assert.equal(removed.autoSwap, false);

  assert.deepEqual(JSON.parse(patchHarnessJson("", { autoSwap: false })), { autoSwap: false });
  assert.deepEqual(JSON.parse(patchHarnessJson("not-json", { waitReset: true })), { waitReset: true });
});

test("mergeChatConfig merges orchestrator defaults, global overrides, and project agent restrictions", () => {
  const base = mergeChatConfig(DEFAULT_CHAT_CONFIG, null, null);
  assert.deepEqual(base.agents, ["claude", "codex", "gemini"]);
  assert.deepEqual(base.fallbackOrder, ["claude", "codex", "gemini"]);
  assert.equal(base.autoSwap, true);
  assert.equal(base.waitReset, false);
  assert.equal(base.collabMode, "single");

  const globalCfg = {
    autoSwap: false,
    waitReset: true,
    fallbackOrder: ["codex", "claude", "gemini"],
    collabMode: "discuss",
  };
  const projectCfg = {
    agents: ["claude", "codex"],
    autoSwap: true,
    waitReset: false,
  };
  const merged = mergeChatConfig(DEFAULT_CHAT_CONFIG, globalCfg, projectCfg);
  assert.deepEqual(merged.agents, ["claude", "codex"]);
  assert.deepEqual(merged.fallbackOrder, ["codex", "claude", "gemini"]);
  assert.equal(merged.autoSwap, false);
  assert.equal(merged.waitReset, true);
  assert.equal(merged.collabMode, "discuss");

  // Invalid collabMode falls back to single.
  const sanitized = mergeChatConfig(DEFAULT_CHAT_CONFIG, { collabMode: "invalid" }, null);
  assert.equal(sanitized.collabMode, "single");
});

test("formatQuotaStatus formats Claude, Codex, Gemini, hot load, and cooldown states", () => {
  const now = new Date(2026, 11, 16, 18, 0, 0).getTime();
  const todayIso = new Date(now).toISOString().slice(0, 10);

  // Empty / untouched -> libero
  assert.deepEqual(formatQuotaStatus(null, "codex", now), {
    text: "libero",
    hot: false,
    blocked: false,
    blockedUntil: 0,
  });

  // Claude normal & hot
  const qNormal = {
    claude: {
      at: now - 60_000,
      five_hour: { utilization: 0.42, resetsAt: new Date(now + 3600_000).toISOString(), status: "allowed" },
      seven_day: { utilization: 0.18, status: "allowed" },
    },
    codex: { at: now - 30_000, date: todayIso, tokens: 45000, recent: [{ at: now - 30_000, tokens: 45000 }] },
    gemini: { at: now - 30_000, date: todayIso, tokens: 80000, recent: [{ at: now - 30_000, tokens: 80000 }] },
  };
  assert.deepEqual(formatQuotaStatus(qNormal, "claude", now), {
    text: "5h 42%",
    hot: false,
    blocked: false,
    blockedUntil: 0,
  });
  assert.deepEqual(formatQuotaStatus(qNormal, "codex", now), {
    text: "45k oggi",
    hot: false,
    blocked: false,
    blockedUntil: 0,
  });
  assert.deepEqual(formatQuotaStatus(qNormal, "gemini", now), {
    text: "80k oggi",
    hot: false,
    blocked: false,
    blockedUntil: 0,
  });

  // Claude hot >= 80%
  const qHot = {
    claude: {
      at: now - 60_000,
      five_hour: { utilization: 0.86, status: "allowed" },
      seven_day: { utilization: 0.82, status: "allowed" },
    },
  };
  const claudeHot = formatQuotaStatus(qHot, "claude", now);
  assert.equal(claudeHot.text, "5h 86% · 7g 82%");
  assert.equal(claudeHot.hot, true);
  assert.equal(claudeHot.blocked, false);

  // Explicit blockedUntil -> cooldown HH:MM
  const until = new Date(2026, 11, 16, 19, 20, 0).getTime();
  const blockedCodex = formatQuotaStatus({ codex: { blockedUntil: until } }, "codex", now);
  assert.deepEqual(blockedCodex, {
    text: "cooldown 19:20",
    hot: true,
    blocked: true,
    blockedUntil: until,
  });

  // Claude rejected five_hour -> cooldown HH:MM
  const rejectedClaude = formatQuotaStatus(
    { claude: { five_hour: { utilization: 1.0, status: "rejected", resetsAt: new Date(until).toISOString() } } },
    "claude",
    now,
  );
  assert.equal(rejectedClaude.text, "cooldown 19:20");
  assert.equal(rejectedClaude.blocked, true);
  assert.equal(rejectedClaude.hot, true);
});

test("resolveChatSelection defaults to auto and preserves user choices across reloads", () => {
  assert.equal(DEFAULT_CHAT_CONFIG.defaultMode, "auto");

  // Brand-new chat with no mode prop uses defaultMode ("auto") from config.
  const fresh = resolveChatSelection({
    props: { folder: "/repo", chat: "c1" },
    savedUi: null,
    events: [],
    config: { defaultAgent: "gemini", defaultMode: "auto", collabMode: "single" },
    allowed: ["claude", "codex", "gemini"],
  });
  assert.deepEqual(fresh, { agent: "gemini", mode: "auto", collabMode: "single", role: null });

  // Brand-new specialized chat (e.g., Review PR) still honors explicit props.mode.
  const review = resolveChatSelection({
    props: { agent: "gemini", mode: "plan" },
    savedUi: null,
    events: [],
    config: { defaultAgent: "gemini", defaultMode: "auto", collabMode: "single" },
    allowed: ["claude", "codex", "gemini"],
  });
  assert.equal(review.mode, "plan");

  // Reloading an existing chat whose initial props had stale mode: "plan" restores the last user turn's mode.
  const reloadedFromEvents = resolveChatSelection({
    props: { agent: "claude", mode: "plan" },
    savedUi: null,
    events: [
      { t: "user", agent: "gemini", mode: "plan", role: null, text: "prima" },
      { t: "user", agent: "gemini", mode: "auto", role: "legale", text: "dopo" },
    ],
    config: { defaultAgent: "gemini", defaultMode: "auto", collabMode: "single" },
    allowed: ["claude", "codex", "gemini"],
  });
  assert.deepEqual(reloadedFromEvents, { agent: "gemini", mode: "auto", collabMode: "single", role: "legale" });

  // Live UI change saved in shared state wins over both stale props and older events.
  const reloadedFromUi = resolveChatSelection({
    props: { agent: "claude", mode: "plan" },
    savedUi: { agent: "codex", mode: "auto", collabMode: "review", role: null },
    events: [{ t: "user", agent: "gemini", mode: "plan", role: "legale", text: "vecchio" }],
    config: { defaultAgent: "gemini", defaultMode: "auto", collabMode: "single" },
    allowed: ["claude", "codex", "gemini"],
  });
  assert.deepEqual(reloadedFromUi, { agent: "codex", mode: "auto", collabMode: "review", role: null });

  // Disallowed agent falls back to allowed list, single-agent project forces collabMode = "single".
  const restricted = resolveChatSelection({
    props: { agent: "gemini", collabMode: "discuss" },
    savedUi: { agent: "codex", mode: "auto", collabMode: "review" },
    events: [],
    config: { defaultAgent: "gemini", defaultMode: "auto", collabMode: "discuss" },
    allowed: ["claude"],
  });
  assert.deepEqual(restricted, { agent: "claude", mode: "auto", collabMode: "single", role: null });
});

test("buildContextFor passes the reviewer's last review to the builder after Builder + Reviewer", () => {
  const events = [
    { t: "user", agent: "gemini", text: "Implementa la pagina progetti" },
    { t: "collab", mode: "review", phase: "build", round: 1, agents: ["gemini"] },
    { t: "text", agent: "gemini", text: "Pagina fatta" },
    { t: "collab", mode: "review", phase: "review", round: 1, agents: ["claude"] },
    { t: "text", agent: "claude", text: "CHANGES_REQUESTED\n1. Manca il 404" },
    { t: "collab", mode: "review", phase: "pending", round: 1, agents: ["claude"] },
    { t: "done", agent: "gemini", ok: true, collab: "review", reviewPending: true },
    { t: "user", agent: "gemini", text: "sistema" },
  ];
  const ctx = buildContextFor(events, "gemini");
  assert.match(ctx, /### Claude\nCHANGES_REQUESTED/);
  assert.match(ctx, /### Utente\nsistema/);
  assert.doesNotMatch(ctx, /Implementa la pagina progetti/);
  assert.doesNotMatch(ctx, /Pagina fatta/);

  // Dopo un turno normale del builder la review non viene ripetuta.
  events.push({ t: "text", agent: "gemini", text: "Sistemato" });
  events.push({ t: "done", agent: "gemini", ok: true });
  assert.equal(buildContextFor(events, "gemini"), "");
});
