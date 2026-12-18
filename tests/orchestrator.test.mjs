import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import {
  gitSnapshot,
  gitDiffSnapshot,
  updateLedger,
  readState,
  buildHandoffPrompt,
  buildDiscussRound1Prompt,
  buildDiscussRound2Prompt,
  buildDiscussSynthesisPrompt,
  buildReviewerPrompt,
  buildFixPrompt,
} from "../harness/handoff.mjs";
import { buildContextFor } from "../mods/agent-chat/compact.js";

const RUNNER = path.resolve(import.meta.dirname, "../harness/runner.mjs");

function makeTmpDir(prefix = "orch-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeBin(dir, name, script) {
  const bin = path.join(dir, name);
  fs.writeFileSync(bin, "#!/bin/sh\n" + script + "\n", { mode: 0o755 });
  return bin;
}

function readJsonl(filePath) {
  return fs
    .readFileSync(filePath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "app.js"), "export const v = 1;\n");
  execFileSync("git", ["add", "app.js"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

// ============================================================================
// Unit tests: harness/handoff.mjs
// ============================================================================

test("handoff: gitSnapshot outside git repo returns ok:false", () => {
  const tmp = makeTmpDir();
  try {
    const snap = gitSnapshot(tmp);
    assert.equal(snap.ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("handoff: gitSnapshot and gitDiffSnapshot inside git repo", () => {
  const tmp = makeTmpDir();
  try {
    initGitRepo(tmp);
    fs.writeFileSync(path.join(tmp, "app.js"), "export const v = 2;\n");
    fs.writeFileSync(path.join(tmp, "extra.txt"), "hello\n");

    const snap = gitSnapshot(tmp);
    assert.equal(snap.ok, true);
    assert.ok(snap.branch.length > 0);
    assert.match(snap.status, /app\.js/);
    assert.match(snap.status, /extra\.txt/);
    assert.match(snap.diffStat, /app\.js/);

    const diff = gitDiffSnapshot(tmp);
    assert.match(diff, /-export const v = 1;/);
    assert.match(diff, /\+export const v = 2;/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("handoff: updateLedger writes bounded state.md with compact, plan, checklist, dialogue, tools, git", () => {
  const tmp = makeTmpDir();
  const chatDir = path.join(tmp, "chat");
  fs.mkdirSync(chatDir, { recursive: true });
  try {
    initGitRepo(tmp);
    fs.writeFileSync(path.join(tmp, "app.js"), "export const v = 99;\n");

    const events = [
      { t: "compact", agent: "claude", summary: "Riassunto precedente: modulo auth pronto." },
      { t: "plan", agent: "claude", text: "1. Aggiornare app.js\n2. Aggiungere test" },
      { t: "tool", agent: "gemini", name: "update_steps", detail: "✓ Leggi repo   ▸ Modifica app.js" },
      { t: "user", text: "Primo messaggio vecchio" },
      { t: "text", agent: "claude", text: "Risposta vecchia" },
      { t: "user", text: "Secondo messaggio" },
      { t: "text", agent: "codex", text: "Risposta 2" },
      { t: "user", text: "Terzo messaggio" },
      { t: "text", agent: "gemini", text: "Risposta 3" },
      { t: "user", text: "Quarto messaggio" },
      { t: "text", agent: "claude", text: "Risposta 4 finale" },
      { t: "start", agent: "claude", mode: "edits" },
      { t: "tool", agent: "claude", name: "Edit", detail: "app.js" },
    ];

    const md = updateLedger({ dir: chatDir, cwd: tmp, events });
    const onDisk = readState(chatDir);
    assert.equal(md, onDisk);
    assert.ok(Buffer.byteLength(onDisk, "utf8") <= 12000);
    assert.match(onDisk, /modulo auth pronto/);
    assert.match(onDisk, /Aggiornare app\.js/);
    assert.match(onDisk, /update_steps/);
    assert.match(onDisk, /Risposta 4 finale/);
    // I primi 2 messaggi (oltre gli ultimi 6) non dovrebbero essere nel dialogo recente
    assert.doesNotMatch(onDisk, /Primo messaggio vecchio/);
    assert.match(onDisk, /Azioni del turno interrotto/);
    assert.match(onDisk, /`Edit`: app\.js/);
    assert.match(onDisk, /Stato del repository \(git\)/);
    assert.match(onDisk, /app\.js/);

    // Bounding test con testo enorme
    const hugeEvents = Array.from({ length: 20 }, (_, i) => ({
      t: i % 2 === 0 ? "user" : "text",
      agent: "claude",
      text: `Turno ${i}: ` + "x".repeat(4000),
    }));
    const bounded = updateLedger({ dir: chatDir, cwd: tmp, events: hugeEvents });
    assert.ok(Buffer.byteLength(bounded, "utf8") <= 12000);
    assert.equal(readState(path.join(tmp, "non-existent")), "");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("handoff: prompt builders produce structured Italian prompts", () => {
  const tmp = makeTmpDir();
  const chatDir = path.join(tmp, "chat");
  fs.mkdirSync(chatDir, { recursive: true });
  try {
    const handoff = buildHandoffPrompt({
      dir: chatDir,
      cwd: tmp,
      events: [{ t: "user", text: "Sistema il bug del parser" }],
      fromAgent: "claude",
      toAgent: "codex",
      originalRequest: "Sistema il bug del parser",
      reason: "HTTP 429 rate limit",
      interruptedTools: [{ agent: "claude", name: "Edit", detail: "src/parser.js" }],
    });
    assert.match(handoff, /Codex/);
    assert.match(handoff, /Claude/);
    assert.match(handoff, /HTTP 429/);
    assert.match(handoff, /src\/parser\.js/);
    assert.match(handoff, /Sistema il bug del parser/);

    const r1 = buildDiscussRound1Prompt("Ridisegna la cache", "# Stato\nCache attuale in memoria");
    assert.match(r1, /Round 1/);
    assert.match(r1, /sola lettura/i);
    assert.match(r1, /Ridisegna la cache/);
    assert.match(r1, /Cache attuale in memoria/);

    const r2 = buildDiscussRound2Prompt(
      "Ridisegna la cache",
      "claude",
      "Propongo Redis.",
      { claude: "Propongo Redis.", codex: "Propongo SQLite.", gemini: "Propongo file JSON." }
    );
    assert.match(r2, /Round 2/);
    assert.match(r2, /Propongo Redis\./);
    assert.match(r2, /Propongo SQLite\./);
    assert.match(r2, /Propongo file JSON\./);
    // Critica anonima: le risposte altrui arrivano come «Risposta A/B», senza nome.
    assert.match(r2, /Risposta A/);
    assert.match(r2, /Risposta B/);
    assert.doesNotMatch(r2, /Codex|Gemini/);
    assert.match(r2, /ACCORDO: SI/);

    const synth = buildDiscussSynthesisPrompt(
      "Ridisegna la cache",
      { claude: "Redis", codex: "SQLite" },
      { claude: "SQLite ok per single-node", codex: "Concordiamo su SQLite" }
    );
    assert.match(synth, /SINTESI FINALE/);
    assert.match(synth, /SQLite ok per single-node/);

    const rev = buildReviewerPrompt("Fix bug", "claude", "Modificato foo.js", "diff --git a/foo.js b/foo.js");
    assert.match(rev, /APPROVED/);
    assert.match(rev, /CHANGES_REQUESTED/);
    assert.match(rev, /diff --git a\/foo\.js/);

    const fix = buildFixPrompt("Fix bug", "codex", "CHANGES_REQUESTED\n1. Manca null check");
    assert.match(fix, /Codex/);
    assert.match(fix, /Manca null check/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// Integration tests: harness/runner.mjs (with fake claude / codex / agy bins)
// ============================================================================

test("orchestrator: --agent auto picks least-used unblocked agent from quota.json", () => {
  const tmp = makeTmpDir();
  const binDir = path.join(tmp, "bin");
  const dataDir = path.join(tmp, "data");
  const chatDir = path.join(dataDir, "chat-1");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(chatDir, { recursive: true });

  try {
    const now = Date.now();
    fs.writeFileSync(
      path.join(dataDir, "quota.json"),
      JSON.stringify({
        claude: {
          at: now,
          five_hour: { utilization: 0.85, resetsAt: new Date(now + 3600_000).toISOString(), status: "allowed" },
          blockedUntil: 0,
          recent: [{ at: now, tokens: 850_000 }],
        },
        codex: {
          at: now,
          blockedUntil: 0,
          recent: [{ at: now, tokens: 900_000 }],
        },
        gemini: {
          at: now,
          blockedUntil: 0,
          recent: [{ at: now, tokens: 10_000 }],
        },
      })
    );

    makeFakeBin(binDir, "agy", `cat <<'JSON'
{"event":"init","conversation_id":"g-auto-1","init":{"model":"gemini-pro"}}
{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"Scelto Gemini!","state":"DONE"}}
{"event":"result","result":{"status":"SUCCESS","usage":{"total_tokens":500}}}
JSON`);

    const promptFile = path.join(chatDir, "prompt.txt");
    fs.writeFileSync(promptFile, "Ciao auto");

    execFileSync(
      process.execPath,
      [
        RUNNER,
        "--agent", "auto",
        "--mode", "plan",
        "--allowed", "claude,codex,gemini",
        "--cwd", tmp,
        "--dir", chatDir,
        "--prompt-file", promptFile,
      ],
      { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } }
    );

    const events = readJsonl(path.join(chatDir, "events.jsonl"));
    const txt = events.find((e) => e.t === "text");
    assert.ok(txt);
    assert.equal(txt.agent, "gemini");
    assert.equal(txt.text, "Scelto Gemini!");
    const done = events.find((e) => e.t === "done");
    assert.equal(done.ok, true);
    assert.equal(done.agent, "gemini");
    assert.ok(fs.existsSync(path.join(chatDir, "state.md")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("orchestrator: proactive cooldown switch emits handoff and skips blocked agent", () => {
  const tmp = makeTmpDir();
  const binDir = path.join(tmp, "bin");
  const dataDir = path.join(tmp, "data");
  const chatDir = path.join(dataDir, "chat-proactive");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(chatDir, { recursive: true });

  try {
    const future = Date.now() + 300_000;
    fs.writeFileSync(
      path.join(dataDir, "quota.json"),
      JSON.stringify({
        claude: { at: Date.now(), blockedUntil: future, lastError: "429" },
        codex: { at: Date.now(), blockedUntil: 0, recent: [] },
      })
    );

    // Se claude venisse chiamato, fallirebbe il test scrivendo un marker
    const claudeCalled = path.join(tmp, "claude-called");
    makeFakeBin(binDir, "claude", `touch "${claudeCalled}"; exit 1`);

    // Fake codex legge stdin e risponde in JSONL codex exec
    makeFakeBin(binDir, "codex", `cat > /dev/null
cat <<'JSON'
{"type":"thread.started","thread_id":"cx-1"}
{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"Fatto da Codex dopo cooldown."}}
{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":40}}
JSON`);

    const promptFile = path.join(chatDir, "prompt.txt");
    fs.writeFileSync(promptFile, "Fai qualcosa");

    execFileSync(
      process.execPath,
      [
        RUNNER,
        "--agent", "claude",
        "--mode", "edits",
        "--auto-swap", "1",
        "--allowed", "claude,codex",
        "--fallback-order", "claude,codex",
        "--cwd", tmp,
        "--dir", chatDir,
        "--prompt-file", promptFile,
      ],
      { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } }
    );

    assert.equal(fs.existsSync(claudeCalled), false);
    const events = readJsonl(path.join(chatDir, "events.jsonl"));
    const handoff = events.find((e) => e.t === "handoff");
    assert.ok(handoff);
    assert.equal(handoff.from, "claude");
    assert.equal(handoff.to, "codex");
    assert.match(handoff.reason, /cooldown/i);

    const done = events.find((e) => e.t === "done");
    assert.equal(done.ok, true);
    assert.equal(done.agent, "codex");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("orchestrator: runtime rate limit triggers auto-swap, updates state.md & quota.json, passes handoff prompt", () => {
  const tmp = makeTmpDir();
  const binDir = path.join(tmp, "bin");
  const dataDir = path.join(tmp, "data");
  const chatDir = path.join(dataDir, "chat-swap");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(chatDir, { recursive: true });

  try {
    initGitRepo(tmp);
    const codexPromptDump = path.join(tmp, "codex-prompt.txt");

    // Claude esegue un tool poi colpisce rate limit 429
    makeFakeBin(binDir, "claude", `cat <<'JSON'
{"type":"system","subtype":"init","session_id":"c-rl","model":"claude-sonnet"}
{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"app.js"}}]}}
{"type":"result","is_error":true,"result":"API Error: 429 rate_limit_error - usage limit reached, try again in 30m"}
JSON
exit 1`);

    // Codex cattura lo stdin (il prompt di handoff) e completa il turno
    makeFakeBin(binDir, "codex", `cat > "${codexPromptDump}"
cat <<'JSON'
{"type":"thread.started","thread_id":"cx-handoff"}
{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"Ripreso da Codex e completato."}}
{"type":"turn.completed","usage":{"input_tokens":500,"output_tokens":120}}
JSON`);

    const promptFile = path.join(chatDir, "prompt.txt");
    fs.writeFileSync(promptFile, "Aggiorna app.js e verifica tutto");

    execFileSync(
      process.execPath,
      [
        RUNNER,
        "--agent", "claude",
        "--mode", "edits",
        "--auto-swap", "1",
        "--allowed", "claude,codex",
        "--fallback-order", "claude,codex",
        "--cwd", tmp,
        "--dir", chatDir,
        "--prompt-file", promptFile,
      ],
      { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } }
    );

    const events = readJsonl(path.join(chatDir, "events.jsonl"));
    assert.ok(events.some((e) => e.t === "tool" && e.agent === "claude" && e.name === "Edit"));
    const handoff = events.find((e) => e.t === "handoff");
    assert.ok(handoff);
    assert.equal(handoff.from, "claude");
    assert.equal(handoff.to, "codex");

    const text = events.find((e) => e.t === "text" && e.agent === "codex");
    assert.ok(text);
    assert.match(text.text, /Ripreso da Codex/);

    const done = events.find((e) => e.t === "done");
    assert.equal(done.ok, true);
    assert.equal(done.agent, "codex");

    // Verifica contenuto del prompt di handoff ricevuto da Codex via stdin
    const handoffPrompt = fs.readFileSync(codexPromptDump, "utf8");
    assert.match(handoffPrompt, /Claude/);
    assert.match(handoffPrompt, /Edit/);
    assert.match(handoffPrompt, /app\.js/);
    assert.match(handoffPrompt, /Aggiorna app\.js e verifica tutto/);

    // Verifica quota.json marcato per claude
    const quota = JSON.parse(fs.readFileSync(path.join(dataDir, "quota.json"), "utf8"));
    assert.ok(quota.claude.blockedUntil > Date.now());
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("orchestrator: --wait-reset 1 waits for short reset and retries cleanly", () => {
  const tmp = makeTmpDir();
  const binDir = path.join(tmp, "bin");
  const dataDir = path.join(tmp, "data");
  const chatDir = path.join(dataDir, "chat-wait");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(chatDir, { recursive: true });

  try {
    const marker = path.join(tmp, "attempt-1");
    const resetIso = new Date(Date.now() + 900).toISOString();

    makeFakeBin(binDir, "claude", `if [ ! -f "${marker}" ]; then
  touch "${marker}"
  cat <<JSON
{"type":"rate_limit_event","rate_limit_info":{"unifiedWindows":{"five_hour":{"utilization":1.0,"resetsAt":"${resetIso}","status":"rejected"}}}}
{"type":"result","is_error":true,"result":"rate limit exceeded"}
JSON
  exit 1
else
  cat <<'JSON'
{"type":"system","subtype":"init","session_id":"c-retry","model":"claude-sonnet"}
{"type":"assistant","message":{"content":[{"type":"text","text":"Riuscito dopo attesa reset!"}]}}
{"type":"result","is_error":false,"usage":{"input_tokens":50,"output_tokens":20}}
JSON
fi`);

    const promptFile = path.join(chatDir, "prompt.txt");
    fs.writeFileSync(promptFile, "Test attesa reset");

    execFileSync(
      process.execPath,
      [
        RUNNER,
        "--agent", "claude",
        "--mode", "plan",
        "--auto-swap", "1",
        "--wait-reset", "1",
        "--allowed", "claude",
        "--cwd", tmp,
        "--dir", chatDir,
        "--prompt-file", promptFile,
      ],
      { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` }, timeout: 10000 }
    );

    const events = readJsonl(path.join(chatDir, "events.jsonl"));
    const waitEvent = events.find((e) => e.t === "handoff" && e.to === null);
    assert.ok(waitEvent);
    assert.match(waitEvent.reason, /attendo il reset/i);

    const txt = events.find((e) => e.t === "text");
    assert.equal(txt.text, "Riuscito dopo attesa reset!");
    const done = events.find((e) => e.t === "done");
    assert.equal(done.ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("orchestrator: --collab discuss runs Round 1, Round 2 cross-critique, and Round 3 synthesis", () => {
  const tmp = makeTmpDir();
  const binDir = path.join(tmp, "bin");
  const dataDir = path.join(tmp, "data");
  const chatDir = path.join(dataDir, "chat-discuss");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(chatDir, { recursive: true });

  try {
    const promptsLog = path.join(tmp, "prompts.log");

    // Fake claude: controlla argomento -p per distinguere round1 / round2 / synthesis
    makeFakeBin(binDir, "claude", `PROMPT=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-p" ]; then PROMPT="$2"; shift 2; else shift; fi
done
printf "===CLAUDE===\\n%s\\n" "$PROMPT" >> "${promptsLog}"
if echo "$PROMPT" | grep -q "SINTESI FINALE"; then
  TXT="Sintesi finale: approccio ibrido condiviso."
elif echo "$PROMPT" | grep -q "Round 2"; then
  TXT="Critica Claude: Codex ha tralasciato i test."
else
  TXT="Proposta Claude R1: architettura a moduli."
fi
cat <<JSON
{"type":"system","subtype":"init","session_id":"c-d","model":"claude-sonnet"}
{"type":"assistant","message":{"content":[{"type":"text","text":"$TXT"}]}}
{"type":"result","is_error":false,"usage":{"input_tokens":100,"output_tokens":50}}
JSON`);

    // Fake codex: legge stdin
    makeFakeBin(binDir, "codex", `PROMPT=$(cat)
printf "===CODEX===\\n%s\\n" "$PROMPT" >> "${promptsLog}"
if echo "$PROMPT" | grep -q "SINTESI FINALE"; then
  TXT="Sintesi finale Codex."
elif echo "$PROMPT" | grep -q "Round 2"; then
  TXT="Critica Codex: Gemini e troppo ottimista."
else
  TXT="Proposta Codex R1: pipeline semplice."
fi
cat <<JSON
{"type":"thread.started","thread_id":"cx-d"}
{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"$TXT"}}
{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":50}}
JSON`);

    // Fake gemini (agy)
    makeFakeBin(binDir, "agy", `PROMPT=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-p" ]; then PROMPT="$2"; shift 2; else shift; fi
done
printf "===GEMINI===\\n%s\\n" "$PROMPT" >> "${promptsLog}"
if echo "$PROMPT" | grep -q "Round 2"; then
  TXT="Critica Gemini: Claude aggiunge complessita."
else
  TXT="Proposta Gemini R1: stato su disco."
fi
cat <<JSON
{"event":"init","conversation_id":"g-d","init":{"model":"gemini"}}
{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"$TXT","state":"DONE"}}
{"event":"result","result":{"status":"SUCCESS","usage":{"total_tokens":150}}}
JSON`);

    const promptFile = path.join(chatDir, "prompt.txt");
    fs.writeFileSync(promptFile, "Progetta l'architettura delle notifiche");

    execFileSync(
      process.execPath,
      [
        RUNNER,
        "--agent", "claude",
        "--mode", "plan",
        "--collab", "discuss",
        "--allowed", "claude,codex,gemini",
        "--collab-agents", "claude,codex,gemini",
        "--cwd", tmp,
        "--dir", chatDir,
        "--prompt-file", promptFile,
      ],
      { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } }
    );

    const events = readJsonl(path.join(chatDir, "events.jsonl"));
    const collabs = events.filter((e) => e.t === "collab");
    assert.deepEqual(
      collabs.map((c) => [c.phase, c.round]),
      [
        ["round1", 1],
        ["round2", 2],
        ["synthesis", 3],
      ]
    );

    const r1Texts = events.filter((e) => e.t === "text" && e.phase === "round1");
    const r2Texts = events.filter((e) => e.t === "text" && e.phase === "round2");
    const synthTexts = events.filter((e) => e.t === "text" && e.phase === "synthesis");
    assert.equal(r1Texts.length, 3);
    assert.equal(r2Texts.length, 3);
    assert.equal(synthTexts.length, 1);
    assert.match(synthTexts[0].text, /Sintesi finale/);

    // Verifica che i prompt del Round 2 contenessero le risposte altrui del Round 1
    const logged = fs.readFileSync(promptsLog, "utf8");
    assert.match(logged, /Proposta Codex R1: pipeline semplice\./);
    assert.match(logged, /Proposta Gemini R1: stato su disco\./);

    const done = events.find((e) => e.t === "done");
    assert.equal(done.ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("orchestrator: --collab review loops on CHANGES_REQUESTED and stops on APPROVED", () => {
  const tmp = makeTmpDir();
  const binDir = path.join(tmp, "bin");
  const dataDir = path.join(tmp, "data");
  const chatDir = path.join(dataDir, "chat-review");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(chatDir, { recursive: true });

  try {
    initGitRepo(tmp);
    const buildCountFile = path.join(tmp, "build-count");
    const reviewPrompt1 = path.join(tmp, "review-prompt-1.txt");
    const builderPrompt2 = path.join(tmp, "builder-prompt-2.txt");

    // Builder (claude): al round 1 scrive app.js v=2; al round 2 scrive app.js v=3
    makeFakeBin(binDir, "claude", `PROMPT=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-p" ]; then PROMPT="$2"; shift 2; else shift; fi
done
if [ ! -f "${buildCountFile}" ]; then
  echo 1 > "${buildCountFile}"
  printf "export const v = 2;\\n" > "${tmp}/app.js"
  TXT="Implementata versione 2."
else
  printf "%s" "$PROMPT" > "${builderPrompt2}"
  printf "export const v = 3; // safe\\n" > "${tmp}/app.js"
  TXT="Corretto secondo il feedback: versione 3 safe."
fi
cat <<JSON
{"type":"system","subtype":"init","session_id":"c-rev","model":"claude-sonnet"}
{"type":"assistant","message":{"content":[{"type":"text","text":"$TXT"}]}}
{"type":"result","is_error":false,"usage":{"input_tokens":120,"output_tokens":40}}
JSON`);

    // Reviewer (codex): al primo giro chiede correzioni, al secondo approva
    const revCountFile = path.join(tmp, "rev-count");
    makeFakeBin(binDir, "codex", `PROMPT=$(cat)
if [ ! -f "${revCountFile}" ]; then
  echo 1 > "${revCountFile}"
  printf "%s" "$PROMPT" > "${reviewPrompt1}"
  TXT="CHANGES_REQUESTED\\n1. Aggiungi commento safe e aggiorna v a 3."
else
  TXT="APPROVED\\nTutto corretto."
fi
cat <<JSON
{"type":"thread.started","thread_id":"cx-rev"}
{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"$TXT"}}
{"type":"turn.completed","usage":{"input_tokens":80,"output_tokens":30}}
JSON`);

    const promptFile = path.join(chatDir, "prompt.txt");
    fs.writeFileSync(promptFile, "Aggiorna la costante v in app.js");

    execFileSync(
      process.execPath,
      [
        RUNNER,
        "--agent", "claude",
        "--mode", "edits",
        "--collab", "review",
        "--max-review-rounds", "3",
        "--allowed", "claude,codex",
        "--collab-agents", "claude,codex",
        "--cwd", tmp,
        "--dir", chatDir,
        "--prompt-file", promptFile,
      ],
      { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } }
    );

    const events = readJsonl(path.join(chatDir, "events.jsonl"));
    const collabs = events.filter((e) => e.t === "collab");
    assert.deepEqual(
      collabs.map((c) => [c.phase, c.round]),
      [
        ["build", 1],
        ["review", 1],
        ["build", 2],
        ["review", 2],
      ]
    );

    // Il reviewer del round 1 ha ricevuto il git diff reale!
    const r1Prompt = fs.readFileSync(reviewPrompt1, "utf8");
    assert.match(r1Prompt, /\+export const v = 2;/);

    // Il builder del round 2 ha ricevuto il feedback del reviewer!
    const b2Prompt = fs.readFileSync(builderPrompt2, "utf8");
    assert.match(b2Prompt, /Aggiungi commento safe/);

    const done = events.find((e) => e.t === "done");
    assert.equal(done.ok, true);
    assert.equal(done.agent, "claude");
    assert.equal(done.reviewPending, undefined);
    assert.equal(events.some((e) => e.t === "collab" && e.phase === "pending"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("orchestrator: --collab review warns when the round limit ends with CHANGES_REQUESTED", () => {
  const tmp = makeTmpDir();
  const binDir = path.join(tmp, "bin");
  const dataDir = path.join(tmp, "data");
  const chatDir = path.join(dataDir, "chat-review-pending");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(chatDir, { recursive: true });

  try {
    initGitRepo(tmp);
    makeFakeBin(binDir, "claude", `printf "export const v = 2;\\n" > "${tmp}/app.js"
cat <<JSON
{"type":"system","subtype":"init","session_id":"c-pend","model":"claude-sonnet"}
{"type":"assistant","message":{"content":[{"type":"text","text":"Implementata versione 2."}]}}
{"type":"result","is_error":false,"usage":{"input_tokens":120,"output_tokens":40}}
JSON`);
    makeFakeBin(binDir, "codex", `cat > /dev/null
cat <<JSON
{"type":"thread.started","thread_id":"cx-pend"}
{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"CHANGES_REQUESTED\\n1. Manca la gestione del 404."}}
{"type":"turn.completed","usage":{"input_tokens":80,"output_tokens":30}}
JSON`);

    const promptFile = path.join(chatDir, "prompt.txt");
    fs.writeFileSync(promptFile, "Aggiorna la costante v in app.js");

    execFileSync(
      process.execPath,
      [
        RUNNER,
        "--agent", "claude",
        "--mode", "edits",
        "--collab", "review",
        "--max-review-rounds", "1",
        "--allowed", "claude,codex",
        "--collab-agents", "claude,codex",
        "--cwd", tmp,
        "--dir", chatDir,
        "--prompt-file", promptFile,
      ],
      { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } }
    );

    const events = readJsonl(path.join(chatDir, "events.jsonl"));
    const pending = events.find((e) => e.t === "collab" && e.phase === "pending");
    assert.ok(pending, "manca l'avviso di correzioni aperte");
    assert.match(pending.label, /Limite di 1 giri raggiunto/);

    const done = events.find((e) => e.t === "done");
    assert.equal(done.ok, true);
    assert.equal(done.agent, "claude");
    assert.equal(done.collab, "review");
    assert.equal(done.reviewPending, true);

    // Al turno dopo il builder riceve la review che non ha mai letto.
    const ctx = buildContextFor(events, "claude");
    assert.match(ctx, /Manca la gestione del 404/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("orchestrator: SIGTERM kills active parallel children and cleans run.pid", async () => {
  const tmp = makeTmpDir();
  const binDir = path.join(tmp, "bin");
  const dataDir = path.join(tmp, "data");
  const chatDir = path.join(dataDir, "chat-sigterm");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(chatDir, { recursive: true });

  try {
    makeFakeBin(binDir, "claude", `sleep 20`);
    makeFakeBin(binDir, "codex", `cat > /dev/null; sleep 20`);

    const promptFile = path.join(chatDir, "prompt.txt");
    fs.writeFileSync(promptFile, "Operazione lunga");

    const proc = spawn(
      process.execPath,
      [
        RUNNER,
        "--agent", "claude",
        "--mode", "plan",
        "--collab", "discuss",
        "--allowed", "claude,codex",
        "--collab-agents", "claude,codex",
        "--cwd", tmp,
        "--dir", chatDir,
        "--prompt-file", promptFile,
      ],
      { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` }, stdio: "ignore" }
    );

    // Attendi che run.pid compaia
    const pidPath = path.join(chatDir, "run.pid");
    const deadline = Date.now() + 3000;
    while (!fs.existsSync(pidPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(fs.existsSync(pidPath), "run.pid should exist while running");

    proc.kill("SIGTERM");
    const exitCode = await new Promise((resolve) => proc.on("close", (code) => resolve(code)));
    assert.equal(exitCode, 0);
    assert.equal(fs.existsSync(pidPath), false, "run.pid should be removed on shutdown");

    const events = readJsonl(path.join(chatDir, "events.jsonl"));
    const done = events.find((e) => e.t === "done");
    assert.ok(done);
    assert.equal(done.stopped, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("orchestrator: --collab discuss falls back to single when <2 unblocked agents remain", () => {
  const tmp = makeTmpDir();
  const binDir = path.join(tmp, "bin");
  const dataDir = path.join(tmp, "data");
  const chatDir = path.join(dataDir, "chat-discuss-fallback");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(chatDir, { recursive: true });

  try {
    const future = Date.now() + 600_000;
    fs.writeFileSync(
      path.join(dataDir, "quota.json"),
      JSON.stringify({
        claude: { at: Date.now(), blockedUntil: future },
        codex: { at: Date.now(), blockedUntil: 0, recent: [] },
      })
    );

    makeFakeBin(binDir, "codex", `cat > /dev/null
cat <<'JSON'
{"type":"thread.started","thread_id":"cx-single"}
{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"Risposta singola da Codex."}}
{"type":"turn.completed","usage":{"input_tokens":40,"output_tokens":20}}
JSON`);

    const promptFile = path.join(chatDir, "prompt.txt");
    fs.writeFileSync(promptFile, "Analizza");

    execFileSync(
      process.execPath,
      [
        RUNNER,
        "--agent", "claude",
        "--mode", "plan",
        "--collab", "discuss",
        "--allowed", "claude,codex",
        "--collab-agents", "claude,codex",
        "--cwd", tmp,
        "--dir", chatDir,
        "--prompt-file", promptFile,
      ],
      { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } }
    );

    const events = readJsonl(path.join(chatDir, "events.jsonl"));
    assert.equal(events.some((e) => e.t === "collab"), false);
    const txt = events.find((e) => e.t === "text");
    assert.equal(txt.agent, "codex");
    assert.equal(txt.text, "Risposta singola da Codex.");
    assert.equal(events.find((e) => e.t === "done").ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("orchestrator: --collab review auto-swaps builder on rate limit and re-picks distinct reviewer", () => {
  const tmp = makeTmpDir();
  const binDir = path.join(tmp, "bin");
  const dataDir = path.join(tmp, "data");
  const chatDir = path.join(dataDir, "chat-review-swap");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(chatDir, { recursive: true });

  try {
    initGitRepo(tmp);

    // Claude (builder) colpisce 429
    makeFakeBin(binDir, "claude", `cat <<'JSON'
{"type":"result","is_error":true,"result":"429 rate limit exceeded"}
JSON
exit 1`);

    // Codex subentra come builder
    makeFakeBin(binDir, "codex", `cat > /dev/null
printf "export const v = 42;\\n" > "${tmp}/app.js"
cat <<'JSON'
{"type":"thread.started","thread_id":"cx-b"}
{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"Codex ha completato la modifica."}}
{"type":"turn.completed","usage":{"input_tokens":60,"output_tokens":30}}
JSON`);

    // Gemini viene scelto come reviewer (distinto dal nuovo builder Codex)
    makeFakeBin(binDir, "agy", `cat <<'JSON'
{"event":"init","conversation_id":"g-r","init":{"model":"gemini"}}
{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"APPROVED\\nRevisione OK da Gemini.","state":"DONE"}}
{"event":"result","result":{"status":"SUCCESS","usage":{"total_tokens":90}}}
JSON`);

    const promptFile = path.join(chatDir, "prompt.txt");
    fs.writeFileSync(promptFile, "Imposta v = 42");

    execFileSync(
      process.execPath,
      [
        RUNNER,
        "--agent", "claude",
        "--mode", "edits",
        "--collab", "review",
        "--auto-swap", "1",
        "--allowed", "claude,codex,gemini",
        "--collab-agents", "claude,codex,gemini",
        "--fallback-order", "claude,codex,gemini",
        "--cwd", tmp,
        "--dir", chatDir,
        "--prompt-file", promptFile,
      ],
      { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } }
    );

    const events = readJsonl(path.join(chatDir, "events.jsonl"));
    const handoff = events.find((e) => e.t === "handoff");
    assert.ok(handoff);
    assert.equal(handoff.from, "claude");
    assert.equal(handoff.to, "codex");

    const revCollab = events.find((e) => e.t === "collab" && e.phase === "review");
    assert.ok(revCollab);
    assert.deepEqual(revCollab.agents, ["gemini"]);

    const done = events.find((e) => e.t === "done");
    assert.equal(done.ok, true);
    assert.equal(done.agent, "codex");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
