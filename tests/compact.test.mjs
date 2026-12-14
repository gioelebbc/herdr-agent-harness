import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_COMPACT_AT,
  COMPACT_PROMPT,
  compactThreshold,
  isAutoCompactEnabled,
  mergeChatConfig,
  patchAutoCompactJson,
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
