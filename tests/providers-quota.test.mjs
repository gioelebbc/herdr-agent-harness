import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  DEFAULT_FALLBACK_ORDER,
  SOFT_5H_BUDGET,
  readQuota,
  updateQuota,
  recordUsage,
  markRateLimited,
  blockedUntil,
  isBlocked,
  agentLoad,
  pickAgent,
} from "../harness/quota.mjs";

import {
  SUPPORTED_AGENTS,
  AGENT_NAMES,
  resolveCodexBin,
  clip,
  toolDetail,
  detectRateLimit,
  buildInvocation,
  createParser,
} from "../harness/providers.mjs";

const SESSIONS_SCRIPT = path.resolve(import.meta.dirname, "../harness/sessions.mjs");

function makeTmpDir(prefix = "herdr-pq-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ============================================================================
// quota.mjs
// ============================================================================

test("quota: readQuota returns {} for missing or invalid file and updateQuota writes atomically", () => {
  const tmp = makeTmpDir();
  try {
    const qPath = path.join(tmp, "nested", "dir", "quota.json");
    assert.deepEqual(readQuota(qPath), {});

    updateQuota(qPath, (q) => {
      q.claude = { at: 1000, blockedUntil: 0 };
    });
    assert.deepEqual(readQuota(qPath), { claude: { at: 1000, blockedUntil: 0 } });
    // No leftover .tmp files
    const files = fs.readdirSync(path.dirname(qPath));
    assert.deepEqual(files, ["quota.json"]);

    // Corrupted JSON falls back cleanly to {}
    fs.writeFileSync(qPath, "{not-valid-json");
    assert.deepEqual(readQuota(qPath), {});

    // Returning new object from callback works too
    updateQuota(qPath, () => ({ codex: { tokens: 42 } }));
    assert.deepEqual(readQuota(qPath), { codex: { tokens: 42 } });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("quota: recordUsage preserves backward compat, rolls 5h recent, prunes old entries, clears expired block", () => {
  const tmp = makeTmpDir();
  try {
    const qPath = path.join(tmp, "quota.json");
    const t0 = Date.parse("2026-12-16T10:00:00Z");

    // Mark codex blocked until t0 + 10 min
    markRateLimited(qPath, "codex", { resetsAt: t0 + 600_000, reason: "429", now: t0 });
    assert.equal(isBlocked(readQuota(qPath).codex, t0 + 1000), true);

    // Record usage for codex on same day after block expired
    const t1 = t0 + 700_000;
    recordUsage(qPath, "codex", { tokens: 50_000, now: t1 });
    recordUsage(qPath, "codex", { tokens: 25_000, now: t1 + 60_000 });

    const q1 = readQuota(qPath);
    assert.equal(q1.codex.date, "2026-12-16");
    assert.equal(q1.codex.tokens, 75_000);
    assert.equal(q1.codex.turns, 2);
    assert.equal(q1.codex.blockedUntil, 0);
    assert.equal(q1.codex.lastError, null);
    assert.equal(q1.codex.recent.length, 2);

    // 6 hours later (still same day or next day): old recent entries pruned
    const t2 = t1 + 6 * 3600_000;
    recordUsage(qPath, "codex", { tokens: 10_000, now: t2 });
    const q2 = readQuota(qPath);
    assert.equal(q2.codex.recent.length, 1);
    assert.equal(q2.codex.recent[0].tokens, 10_000);

    // Next day resets daily counters for gemini
    recordUsage(qPath, "gemini", { tokens: 100_000, now: t0 });
    assert.equal(readQuota(qPath).gemini.turns, 1);
    const nextDay = Date.parse("2026-12-17T08:00:00Z");
    recordUsage(qPath, "gemini", { tokens: 15_000, now: nextDay });
    const q3 = readQuota(qPath);
    assert.equal(q3.gemini.date, "2026-12-17");
    assert.equal(q3.gemini.tokens, 15_000);
    assert.equal(q3.gemini.turns, 1);

    // Claude windows preserved & updated
    recordUsage(qPath, "claude", {
      tokens: 12_000,
      windows: {
        five_hour: { utilization: 0.42, resetsAt: "2026-12-16T15:00:00Z", status: "allowed" },
        seven_day: { utilization: 0.18, resetsAt: "2026-12-22T00:00:00Z", status: "allowed" },
      },
      now: t0,
    });
    const claude = readQuota(qPath).claude;
    assert.equal(claude.five_hour.utilization, 0.42);
    assert.equal(claude.seven_day.utilization, 0.18);
    assert.equal(claude.recent.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("quota: markRateLimited, blockedUntil, and isBlocked handle direct cooldown and Claude windows", () => {
  const tmp = makeTmpDir();
  try {
    const qPath = path.join(tmp, "quota.json");
    const now = Date.parse("2026-12-16T12:00:00Z");

    // Default cooldown when resetsAt is null
    markRateLimited(qPath, "gemini", { reason: "RESOURCE_EXHAUSTED", defaultCooldownMs: 10 * 60_000, now });
    let g = readQuota(qPath).gemini;
    assert.equal(blockedUntil(g, now), now + 10 * 60_000);
    assert.equal(isBlocked(g, now), true);
    assert.equal(g.lastError, "RESOURCE_EXHAUSTED");

    // Explicit future resetsAt (ISO string)
    const futureIso = "2026-12-16T13:30:00Z";
    const futureMs = Date.parse(futureIso);
    markRateLimited(qPath, "gemini", { resetsAt: futureIso, reason: "429", now });
    g = readQuota(qPath).gemini;
    assert.equal(blockedUntil(g, now), futureMs);
    assert.equal(isBlocked(g, futureMs + 1), false);

    // Claude rejected window
    const claudeRejected = {
      at: now,
      five_hour: { utilization: 0.85, resetsAt: futureIso, status: "rejected" },
      seven_day: { utilization: 0.2, resetsAt: "2026-12-22T00:00:00Z", status: "allowed" },
    };
    assert.equal(blockedUntil(claudeRejected, now), futureMs);
    assert.equal(isBlocked(claudeRejected, now), true);

    // Claude >= 0.99 utilization with future resetsAt
    const claudeFull = {
      at: now,
      five_hour: { utilization: 0.995, resetsAt: futureMs / 1000, status: "allowed" }, // epoch seconds
    };
    assert.equal(blockedUntil(claudeFull, now), futureMs);
    assert.equal(isBlocked(claudeFull, now), true);

    // Claude rejected with past resetsAt is NOT blocked
    const claudeExpired = {
      at: now - 3600_000,
      five_hour: { utilization: 1.0, resetsAt: "2026-12-16T11:00:00Z", status: "rejected" },
    };
    assert.equal(blockedUntil(claudeExpired, now), 0);
    assert.equal(isBlocked(claudeExpired, now), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("quota: agentLoad uses fresh Claude windows, falls back to rolling 5h when stale", () => {
  const now = Date.parse("2026-12-16T12:00:00Z");

  // Fresh Claude windows -> max(five_hour, seven_day)
  const freshClaude = {
    at: now - 30 * 60_000,
    five_hour: { utilization: 0.35, resetsAt: "2026-12-16T15:00:00Z", status: "allowed" },
    seven_day: { utilization: 0.62, resetsAt: "2026-12-22T00:00:00Z", status: "allowed" },
    recent: [{ at: now - 10_000, tokens: 100_000 }],
  };
  assert.equal(agentLoad(freshClaude, "claude", now), 0.62);

  // Stale Claude (>6h) -> rolling 5h tokens / SOFT_5H_BUDGET.claude
  const staleClaude = {
    at: now - 7 * 3600_000,
    five_hour: { utilization: 0.9, resetsAt: "2026-12-16T15:00:00Z", status: "allowed" },
    recent: [{ at: now - 60_000, tokens: 250_000 }],
  };
  assert.equal(agentLoad(staleClaude, "claude", now), 250_000 / SOFT_5H_BUDGET.claude);

  // Codex rolling 5h ignores entries older than 5h
  const codex = {
    at: now - 10_000,
    recent: [
      { at: now - 6 * 3600_000, tokens: 900_000 },
      { at: now - 30 * 60_000, tokens: 300_000 },
    ],
  };
  assert.equal(agentLoad(codex, "codex", now), 300_000 / SOFT_5H_BUDGET.codex);

  // Legacy Gemini without `recent` falls back to same-day `tokens`
  const legacyGemini = {
    at: now - 1000,
    date: "2026-12-16",
    tokens: 400_000,
    turns: 2,
  };
  assert.equal(agentLoad(legacyGemini, "gemini", now), 400_000 / SOFT_5H_BUDGET.gemini);
});

test("quota: pickAgent selects preferred, least-used, tie-breaks by fallbackOrder, handles all_blocked", () => {
  const now = Date.parse("2026-12-16T12:00:00Z");
  const quota = {
    claude: {
      at: now - 60_000,
      five_hour: { utilization: 0.55, resetsAt: "2026-12-16T15:00:00Z", status: "allowed" },
    },
    codex: {
      at: now - 60_000,
      recent: [{ at: now - 60_000, tokens: 150_000 }], // load = 0.10
    },
    gemini: {
      at: now - 60_000,
      recent: [{ at: now - 60_000, tokens: 400_000 }], // load = 0.20
    },
  };

  // Auto picks lowest load (codex = 0.10)
  const rAuto = pickAgent(quota, { preferred: "auto", now });
  assert.equal(rAuto.agent, "codex");
  assert.equal(rAuto.reason, "least_used");
  assert.equal(rAuto.waitUntil, 0);
  assert.equal(rAuto.scores.claude, 0.55);

  // Explicit preferred unblocked wins even with higher load
  const rPref = pickAgent(quota, { preferred: "claude", now });
  assert.equal(rPref.agent, "claude");
  assert.equal(rPref.reason, "preferred");

  // Tie-break on empty quota respects fallbackOrder
  const rTieDefault = pickAgent({}, { preferred: "auto", now });
  assert.equal(rTieDefault.agent, DEFAULT_FALLBACK_ORDER[0]);
  const rTieCustom = pickAgent({}, { preferred: "auto", fallbackOrder: ["gemini", "codex", "claude"], now });
  assert.equal(rTieCustom.agent, "gemini");

  // Exclude skips codex -> picks gemini (0.20 < 0.55)
  const rExclude = pickAgent(quota, { preferred: "auto", exclude: ["codex"], now });
  assert.equal(rExclude.agent, "gemini");

  // Preferred blocked -> fallback to least loaded
  const qBlockedPref = {
    ...quota,
    claude: { ...quota.claude, blockedUntil: now + 600_000 },
  };
  const rFallback = pickAgent(qBlockedPref, { preferred: "claude", now });
  assert.equal(rFallback.agent, "codex");
  assert.equal(rFallback.reason, "fallback");

  // Allowed restriction (e.g. Strada A triage = claude only)
  const rAllowed = pickAgent(quota, { preferred: "auto", allowed: ["claude"], now });
  assert.equal(rAllowed.agent, "claude");

  // All blocked returns earliest waitUntil
  const allBlocked = {
    claude: { at: now, blockedUntil: now + 900_000 },
    codex: { at: now, blockedUntil: now + 300_000 },
    gemini: { at: now, blockedUntil: now + 600_000 },
  };
  const rAllBlocked = pickAgent(allBlocked, { preferred: "auto", now });
  assert.equal(rAllBlocked.agent, null);
  assert.equal(rAllBlocked.reason, "all_blocked");
  assert.equal(rAllBlocked.waitUntil, now + 300_000);
});

// ============================================================================
// providers.mjs
// ============================================================================

test("providers: constants, clip, and toolDetail", () => {
  assert.deepEqual(SUPPORTED_AGENTS, ["claude", "codex", "gemini"]);
  assert.equal(AGENT_NAMES.codex, "Codex");
  assert.equal(clip("  hello   world  ", 20), "hello world");
  assert.equal(clip("abcdefghij", 5), "abcd…");

  assert.equal(
    toolDetail({ file_path: "/repo/src/app.js" }, "/repo", "/repo"),
    "src/app.js",
  );
  assert.equal(
    toolDetail({ steps: [{ title: "Build", status: "done" }, { title: "Test", status: "in_progress" }] }),
    "✓ Build ▸ Test",
  );
  assert.equal(
    toolDetail({ todos: [{ content: "Fix bug", status: "completed" }] }),
    "✓ Fix bug",
  );
});

test("providers: resolveCodexBin follows PATH -> Codex.app -> latest VS Code ext -> fallback", () => {
  // 1. PATH match
  assert.equal(
    resolveCodexBin({
      env: { PATH: "/custom/bin:/usr/bin" },
      isExecutable: (p) => p === "/custom/bin/codex",
      readdirSync: () => [],
    }),
    "/custom/bin/codex",
  );

  // 2. Codex.app bundle
  assert.equal(
    resolveCodexBin({
      env: { PATH: "/usr/bin" },
      isExecutable: (p) => p === "/Applications/Codex.app/Contents/Resources/codex",
      readdirSync: () => [],
    }),
    "/Applications/Codex.app/Contents/Resources/codex",
  );

  // 3. Latest VS Code extension (numeric version sorting + arch preference)
  const fakeHome = "/fakehome";
  const extBase = path.join(fakeHome, ".vscode", "extensions");
  const validLatest = path.join(extBase, "openai.chatgpt-26.1212.42035-darwin-arm64", "bin", "macos-aarch64", "codex");
  const validOlder = path.join(extBase, "openai.chatgpt-26.9.100-darwin-arm64", "bin", "macos-aarch64", "codex");
  assert.equal(
    resolveCodexBin({
      env: { PATH: "/usr/bin" },
      homedir: fakeHome,
      arch: "arm64",
      isExecutable: (p) => p === validLatest || p === validOlder,
      readdirSync: (dir) => {
        if (dir === extBase) {
          return [
            "other.ext-1.0.0",
            "openai.chatgpt-26.9.100-darwin-arm64",
            "openai.chatgpt-26.1212.42035-darwin-arm64",
          ];
        }
        if (dir.endsWith("/bin")) return ["macos-x86_64", "macos-aarch64"];
        return [];
      },
    }),
    validLatest,
  );

  // 4. Fallback
  assert.equal(
    resolveCodexBin({
      env: { PATH: "" },
      isExecutable: () => false,
      readdirSync: () => {
        throw new Error("ENOENT");
      },
    }),
    "codex",
  );
});

test("providers: detectRateLimit recognizes structured and text limits + reset times", () => {
  const now = Date.parse("2026-12-16T12:00:00Z");

  // Claude structured rejected event with epoch seconds
  const resetSec = Math.floor(Date.parse("2026-12-16T15:00:00Z") / 1000);
  const rlClaude = detectRateLimit(
    "claude",
    "",
    {
      type: "rate_limit_event",
      rate_limit_info: {
        unifiedWindows: {
          five_hour: { utilization: 1.0, resetsAt: resetSec, status: "rejected" },
        },
      },
    },
    now,
  );
  assert.equal(rlClaude.limited, true);
  assert.equal(rlClaude.resetsAt, resetSec * 1000);

  // Relative minutes
  const rlMin = detectRateLimit("codex", "HTTP 429 Too Many Requests. Please try again in 12 minutes.", null, now);
  assert.equal(rlMin.limited, true);
  assert.equal(rlMin.resetsAt, now + 12 * 60_000);

  // Relative hours + minutes
  const rlHm = detectRateLimit("claude", "You've hit your usage limit. Try again in 2h 15m.", null, now);
  assert.equal(rlHm.limited, true);
  assert.equal(rlHm.resetsAt, now + (2 * 60 + 15) * 60_000);

  // Gemini RESOURCE_EXHAUSTED + ISO timestamp
  const rlGem = detectRateLimit(
    "gemini",
    "Error RESOURCE_EXHAUSTED: quota exceeded, resets at 2026-12-16T14:00:00Z",
    null,
    now,
  );
  assert.equal(rlGem.limited, true);
  assert.equal(rlGem.resetsAt, Date.parse("2026-12-16T14:00:00Z"));

  // Capacity error
  const rlCap = detectRateLimit("gemini", "Model capacity exhausted, retry after 45s", null, now);
  assert.equal(rlCap.limited, true);
  assert.equal(rlCap.resetsAt, now + 45_000);

  // Benign text should NOT trigger false positive
  const rlBenign = detectRateLimit("claude", "SyntaxError at line 429: unexpected token", null, now);
  assert.equal(rlBenign.limited, false);
  assert.equal(rlBenign.resetsAt, null);
});

test("providers: buildInvocation builds exact CLI args for Claude, Gemini, and Codex", () => {
  const tmp = makeTmpDir();
  try {
    // Write MCP configs for Claude and Gemini
    fs.writeFileSync(path.join(tmp, ".mcp.json"), JSON.stringify({ mcpServers: { db: {} } }));
    fs.mkdirSync(path.join(tmp, ".agents/plugins/progetto"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".agents/plugins/progetto/mcp_config.json"),
      JSON.stringify({ mcpServers: { docs: {} } }),
    );
    const noAuto = path.join(tmp, "gemini-no-auto");

    // Claude edits + MCP + resume + addDirs
    const c = buildInvocation({
      agent: "claude",
      mode: "edits",
      prompt: "Ciao",
      session: "sess-1",
      cwd: tmp,
      addDirs: ["/extra"],
      programs: { claude: { run: ["my-claude", "--flag"] } },
    });
    assert.equal(c.cmd, "my-claude");
    assert.equal(c.stdin, null);
    assert.ok(c.argv.includes("--flag"));
    assert.ok(c.argv.includes("--permission-mode"));
    assert.equal(c.argv[c.argv.indexOf("--permission-mode") + 1], "acceptEdits");
    assert.equal(c.argv[c.argv.indexOf("--resume") + 1], "sess-1");
    assert.equal(c.argv[c.argv.indexOf("--add-dir") + 1], "/extra");
    assert.match(c.argv[c.argv.indexOf("--allowedTools") + 1], /mcp__db/);

    // Gemini auto with noAutoPath present -> falls back to accept-edits but keeps --dangerously-skip-permissions
    fs.writeFileSync(noAuto, "");
    const g = buildInvocation({
      agent: "gemini",
      mode: "auto",
      prompt: "Fai",
      session: "conv-1",
      cwd: tmp,
      noAutoPath: noAuto,
    });
    assert.equal(g.cmd, "agy");
    assert.equal(g.stdin, null);
    assert.equal(g.argv[g.argv.indexOf("--mode") + 1], "accept-edits");
    assert.equal(g.argv[g.argv.indexOf("--conversation") + 1], "conv-1");
    assert.ok(g.argv.includes("--dangerously-skip-permissions"));
    assert.match(g.argv[g.argv.indexOf("--settings") + 1], /mcp\(progetto_docs\/\*\)/);

    // Codex fresh (plan, with addDirs and images, prompt on stdin)
    const cxFresh = buildInvocation({
      agent: "codex",
      mode: "plan",
      prompt: "Big handoff prompt",
      cwd: tmp,
      addDirs: ["/extra1"],
      images: ["/img/a.png"],
      programs: { codex: { run: ["/bin/codex"] } },
    });
    assert.equal(cxFresh.cmd, "/bin/codex");
    assert.equal(cxFresh.stdin, "Big handoff prompt");
    assert.deepEqual(cxFresh.argv, [
      "exec",
      "--json",
      "-C",
      tmp,
      "-s",
      "read-only",
      "--add-dir",
      "/extra1",
      "-i",
      "/img/a.png",
      "--",
      "-",
    ]);

    // Codex edits
    const cxEdits = buildInvocation({
      agent: "codex",
      mode: "edits",
      prompt: "Edit",
      cwd: tmp,
      programs: { codex: { run: ["codex"] } },
    });
    assert.equal(cxEdits.argv[cxEdits.argv.indexOf("-s") + 1], "workspace-write");
    assert.equal(cxEdits.argv.at(-1), "-");

    // Codex auto + resume (sandbox & -C before `resume`, --json & -i & session after `resume`)
    const cxResume = buildInvocation({
      agent: "codex",
      mode: "auto",
      prompt: "Continua",
      session: "thread-abc",
      cwd: tmp,
      addDirs: ["/extra2"],
      images: ["/img/b.png"],
      programs: { codex: { run: ["codex"] } },
    });
    assert.equal(cxResume.stdin, "Continua");
    assert.deepEqual(cxResume.argv, [
      "exec",
      "-C",
      tmp,
      "--dangerously-bypass-approvals-and-sandbox",
      "--add-dir",
      "/extra2",
      "resume",
      "--json",
      "-i",
      "/img/b.png",
      "thread-abc",
      "-",
    ]);

    assert.throws(() => buildInvocation({ agent: "unknown", cwd: tmp }), /sconosciuto/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("providers: createParser handles Claude events (session, delta, tool, plan, rate_limit, result)", () => {
  const seen = [];
  const parse = createParser("claude", {
    mode: "plan",
    cwd: "/repo",
    onSession: (s) => seen.push(["session", s]),
    onTextDelta: (d) => seen.push(["delta", d]),
    onTextDone: (t) => seen.push(["text", t]),
    onTool: (t) => seen.push(["tool", t.name, t.detail]),
    onPlan: (p) => seen.push(["plan", p]),
    onRateLimit: (rl) => seen.push(["rateLimit", rl.limited]),
    onUsage: (u) => seen.push(["usage", u]),
    onError: (e) => seen.push(["error", e]),
    onDone: (d) => seen.push(["done", d]),
  });

  parse({ type: "system", subtype: "init", session_id: "c-1", model: "claude-opus" });
  parse({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hi " } } });
  parse({
    type: "assistant",
    message: {
      usage: { input_tokens: 1000, cache_read_input_tokens: 5000 },
      content: [
        { type: "text", text: "Hi there" },
        { type: "tool_use", name: "Read", input: { file_path: "/repo/a.js" } },
        { type: "tool_use", name: "ExitPlanMode", input: { plan: "# Plan" } },
      ],
    },
  });
  parse({
    type: "rate_limit_event",
    rate_limit_info: {
      unifiedWindows: { five_hour: { utilization: 1.0, resetsAt: "2026-12-16T20:00:00Z", status: "rejected" } },
    },
  });
  parse({ type: "result", is_error: false, usage: { input_tokens: 1000, output_tokens: 200 } });

  assert.deepEqual(seen.find(([k]) => k === "session"), ["session", { id: "c-1", model: "claude-opus" }]);
  assert.deepEqual(seen.find(([k]) => k === "delta"), ["delta", "Hi "]);
  assert.deepEqual(seen.find(([k]) => k === "text"), ["text", "Hi there"]);
  assert.deepEqual(seen.find(([k]) => k === "tool"), ["tool", "Read", "a.js"]);
  assert.deepEqual(seen.find(([k]) => k === "plan"), ["plan", "# Plan"]);
  assert.deepEqual(seen.find(([k]) => k === "rateLimit"), ["rateLimit", true]);
  assert.deepEqual(seen.find(([k]) => k === "done"), ["done", { ok: true, tokens: 1200, context: 6000 }]);
});

test("providers: createParser handles Codex events (thread, items, dedupe, turn.completed, turn.failed, error)", () => {
  const seen = [];
  const parse = createParser("codex", {
    cwd: "/repo",
    onSession: (s) => seen.push(["session", s]),
    onTextDelta: (d) => seen.push(["delta", d]),
    onTextDone: (t) => seen.push(["text", t]),
    onTool: (t) => seen.push(["tool", t.name, t.detail]),
    onRateLimit: (rl) => seen.push(["rateLimit", rl.limited]),
    onUsage: (u) => seen.push(["usage", u]),
    onError: (e) => seen.push(["error", e]),
    onDone: (d) => seen.push(["done", d]),
  });

  parse({ type: "thread.started", thread_id: "thr-123" });
  parse({ type: "item.started", item: { id: "cmd-1", type: "command_execution", command: "npm test" } });
  parse({ type: "item.completed", item: { id: "cmd-1", type: "command_execution", command: "npm test", exit_code: 0 } });
  parse({ type: "item.started", item: { id: "fc-1", type: "file_change", changes: [] } });
  parse({
    type: "item.completed",
    item: { id: "fc-1", type: "file_change", changes: [{ path: "/repo/src/x.js", kind: "update" }] },
  });
  parse({
    type: "item.started",
    item: { id: "mcp-1", type: "mcp_tool_call", server: "db", tool: "query", arguments: { query: "SELECT 1" } },
  });
  parse({ type: "item.completed", item: { id: "r-1", type: "reasoning", text: "thinking..." } });
  parse({ type: "item.updated", item: { id: "m-1", type: "agent_message", text: "Fatto" } });
  parse({ type: "item.updated", item: { id: "m-1", type: "agent_message", text: "Fatto tutto." } });
  parse({ type: "item.completed", item: { id: "m-1", type: "agent_message", text: "Fatto tutto." } });
  parse({ type: "turn.completed", usage: { input_tokens: 4000, cached_input_tokens: 1000, output_tokens: 500 } });

  assert.deepEqual(seen.find(([k]) => k === "session"), ["session", { id: "thr-123", model: "codex" }]);
  const tools = seen.filter(([k]) => k === "tool");
  assert.equal(tools.length, 3); // command_execution deduped!
  assert.deepEqual(tools[0], ["tool", "Bash", "npm test"]);
  assert.deepEqual(tools[1], ["tool", "FileChange", "update: src/x.js"]);
  assert.deepEqual(tools[2], ["tool", "mcp:db/query", "SELECT 1"]);
  assert.deepEqual(
    seen.filter(([k]) => k === "delta"),
    [
      ["delta", "Fatto"],
      ["delta", " tutto."],
    ],
  );
  assert.deepEqual(seen.find(([k]) => k === "text"), ["text", "Fatto tutto."]);
  assert.deepEqual(seen.find(([k]) => k === "done"), ["done", { ok: true, tokens: 4500, context: 5000 }]);

  // turn.failed with rate limit
  const failSeen = [];
  const parseFail = createParser("codex", {
    onRateLimit: (rl) => failSeen.push(["rateLimit", rl.limited]),
    onError: (e) => failSeen.push(["error", e]),
    onDone: (d) => failSeen.push(["done", d]),
  });
  parseFail({ type: "error", message: "Warning: retrying" });
  parseFail({ type: "turn.failed", error: { message: "429 Too Many Requests: usage limit reached" } });
  assert.deepEqual(failSeen.find(([k]) => k === "rateLimit"), ["rateLimit", true]);
  assert.deepEqual(failSeen.find(([k]) => k === "done"), ["done", { ok: false }]);
});

test("providers: createParser handles Gemini events (init, step_update, tool, result, rate limit)", () => {
  const seen = [];
  const parse = createParser("gemini", {
    cwd: "/repo",
    onSession: (s) => seen.push(["session", s]),
    onTextDelta: (d) => seen.push(["delta", d]),
    onTextDone: (t) => seen.push(["text", t]),
    onTool: (t) => seen.push(["tool", t.name, t.detail]),
    onRateLimit: (rl) => seen.push(["rateLimit", rl.limited]),
    onUsage: (u) => seen.push(["usage", u]),
    onError: (e) => seen.push(["error", e]),
    onDone: (d) => seen.push(["done", d]),
  });

  parse({ event: "init", conversation_id: "g-99", init: { model: "gemini-2.5" } });
  parse({
    event: "step_update",
    step_update: { step_type: "tool", state: "ACTIVE", tool_name: "read_file", tool_info: { parameters: { Path: "/repo/a.ts" } } },
  });
  parse({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "Ciao ", state: "ACTIVE" } });
  parse({
    event: "step_update",
    step_update: { step_type: "agent_response", text_delta: "mondo", state: "DONE", usage: { input_tokens: 2000, cache_read_tokens: 500 } },
  });
  parse({ event: "result", result: { status: "SUCCESS", usage: { total_tokens: 2700 } } });

  assert.deepEqual(seen.find(([k]) => k === "session"), ["session", { id: "g-99", model: "gemini-2.5" }]);
  assert.deepEqual(seen.find(([k]) => k === "tool"), ["tool", "read_file", "a.ts"]);
  assert.deepEqual(seen.find(([k]) => k === "text"), ["text", "Ciao mondo"]);
  assert.deepEqual(seen.find(([k]) => k === "done"), ["done", { ok: true, tokens: 2700, context: 2500 }]);

  // Error with RESOURCE_EXHAUSTED triggers onRateLimit
  const errSeen = [];
  const parseErr = createParser("gemini", {
    onRateLimit: (rl) => errSeen.push(rl.limited),
    onError: (e) => errSeen.push(e),
    onDone: (d) => errSeen.push(d.ok),
  });
  parseErr({ event: "result", result: { status: "ERROR", error: "RESOURCE_EXHAUSTED: quota exceeded" } });
  assert.equal(errSeen[0], true);
  assert.equal(errSeen[2], false);
});

// ============================================================================
// sessions.mjs (Codex discovery + graceful skip)
// ============================================================================

test("sessions.mjs discovers Codex sessions, respects folder filter and dedupes Herdr chats", () => {
  const tmp = makeTmpDir();
  try {
    const fakeHome = path.join(tmp, "home");
    const appHome = path.join(tmp, "appHome");
    const projDir = path.join(tmp, "my-project");
    const otherDir = path.join(tmp, "other-project");
    fs.mkdirSync(projDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });
    fs.mkdirSync(appHome, { recursive: true });

    // 1. Missing ~/.codex/sessions -> skips gracefully
    const outEmpty = JSON.parse(
      execFileSync(process.execPath, [SESSIONS_SCRIPT, appHome, projDir], {
        env: { ...process.env, HOME: fakeHome },
        encoding: "utf8",
      }),
    );
    assert.deepEqual(outEmpty, []);

    // 2. Populate ~/.codex/sessions and session_index.jsonl
    const sessDir = path.join(fakeHome, ".codex", "sessions", "2026", "12", "16");
    fs.mkdirSync(sessDir, { recursive: true });
    const id1 = "019d4582-4e27-75f0-9807-41cabef7d37e";
    const id2 = "019d459c-64a1-7cb2-b962-5bbc8cdf9de1";
    const idOther = "019d403a-d36a-7cf0-97a6-a06812951f78";

    fs.writeFileSync(
      path.join(sessDir, `rollout-2026-12-16T10-00-00-${id1}.jsonl`),
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: id1, cwd: projDir, originator: "codex_cli_rs", git: { branch: "main" } },
        }),
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Primo prompt codex" } }),
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Ultimo prompt codex" } }),
      ].join("\n") + "\n",
    );

    // Session already tracked in Herdr chat -> must be deduplicated
    fs.writeFileSync(
      path.join(sessDir, `rollout-2026-12-16T11-00-00-${id2}.jsonl`),
      [
        JSON.stringify({ type: "session_meta", payload: { id: id2, cwd: projDir, originator: "codex_exec" } }),
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Chat di Herdr" } }),
      ].join("\n") + "\n",
    );
    const chatDir = path.join(appHome, "data", "agent-chat", "chat-1");
    fs.mkdirSync(chatDir, { recursive: true });
    fs.writeFileSync(path.join(chatDir, "meta.json"), JSON.stringify({ folder: projDir, title: "Herdr Chat", updated: 5000 }));
    fs.writeFileSync(
      path.join(chatDir, "events.jsonl"),
      JSON.stringify({ t: "session", id: id2, agent: "codex" }) + "\n",
    );

    // Session in another folder -> must be filtered out
    fs.writeFileSync(
      path.join(sessDir, `rollout-2026-12-16T09-00-00-${idOther}.jsonl`),
      [
        JSON.stringify({ type: "session_meta", payload: { id: idOther, cwd: otherDir } }),
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Altro progetto" } }),
      ].join("\n") + "\n",
    );

    // session_index.jsonl title override for id1
    fs.writeFileSync(
      path.join(fakeHome, ".codex", "session_index.jsonl"),
      JSON.stringify({ id: id1, thread_name: "Titolo da index", updated_at: "2026-12-16T10:05:00Z" }) + "\n",
    );

    const out = JSON.parse(
      execFileSync(process.execPath, [SESSIONS_SCRIPT, appHome, projDir], {
        env: { ...process.env, HOME: fakeHome },
        encoding: "utf8",
      }),
    );

    const codexItems = out.filter((x) => x.kind === "codex");
    const chatItems = out.filter((x) => x.kind === "chat");
    assert.equal(codexItems.length, 1);
    assert.equal(codexItems[0].id, id1);
    assert.equal(codexItems[0].title, "Titolo da index");
    assert.equal(codexItems[0].preview, "Ultimo prompt codex");
    assert.equal(codexItems[0].branch, "main");
    assert.equal(codexItems[0].source, "terminale");
    assert.equal(chatItems.length, 1);
    assert.deepEqual(chatItems[0].agents, ["codex"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
