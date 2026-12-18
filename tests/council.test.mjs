import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  parseAgreement,
  parseChange,
  parseUserQuestion,
  buildDiscussRound2Prompt,
  buildDiscussSynthesisPrompt,
} from "../harness/handoff.mjs";

const RUNNER = path.resolve(import.meta.dirname, "../harness/runner.mjs");

test("parseAgreement reads the last ACCORDO line, with accents and bold", () => {
  assert.equal(parseAgreement("POSIZIONE: Redis\nACCORDO: SI"), true);
  assert.equal(parseAgreement("**ACCORDO:** SÌ"), true);
  assert.equal(parseAgreement("**ACCORDO**: NO"), false);
  assert.equal(parseAgreement("ACCORDO: SI\n...\nACCORDO: NO"), false);
  assert.equal(parseAgreement("nessuna riga"), null);
  assert.equal(parseAgreement("ACCORDO: SInceramente"), null);
});

test("parseUserQuestion reads the question block at the end of the synthesis", () => {
  const q = parseUserQuestion([
    "Piano finale: ...",
    "",
    "**DOMANDA PER L’UTENTE**",
    "Domanda: Cache su Redis o in memoria?",
    "1. Redis — Claude",
    "2. **Cache in memoria** — Gemini, Codex",
  ].join("\n"));
  assert.deepEqual(q, {
    question: "Cache su Redis o in memoria?",
    options: [
      { text: "Redis", by: "Claude" },
      { text: "Cache in memoria", by: "Gemini, Codex" },
    ],
  });
  assert.equal(parseUserQuestion("Piano senza domanda"), null);
  assert.equal(parseUserQuestion("DOMANDA PER L'UTENTE\nDomanda: sola opzione?\n1. Una"), null);
});

test("synthesis prompt explains the question block and the outcome of the rounds", () => {
  const p = buildDiscussSynthesisPrompt("Cache", { claude: "Redis" }, { claude: "ACCORDO: NO" }, undefined, { consensus: false, rounds: 3 });
  assert.match(p, /DOMANDA PER L'UTENTE/);
  assert.match(p, /ancora in disaccordo/);
});

test("runner: Confronto repeats anonymous critique until agreement, then asks the user", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "council-test-"));
  const binDir = path.join(tmp, "bin");
  const chatDir = path.join(tmp, "data", "chat");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(chatDir, { recursive: true });
  try {
    const log = path.join(tmp, "prompts.log");
    // Claude: Round 2 in disaccordo, Round 3 d'accordo; nella sintesi chiede all'utente.
    fs.writeFileSync(path.join(binDir, "claude"), `#!/bin/sh
PROMPT=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-p" ]; then PROMPT="$2"; shift 2; else shift; fi
done
printf "===CLAUDE===\\n%s\\n" "$PROMPT" >> "${log}"
if echo "$PROMPT" | grep -q "SINTESI FINALE"; then
  TXT="Piano: entrambe valide.\\\\n\\\\nDOMANDA PER L'UTENTE\\\\nDomanda: Redis o memoria?\\\\n1. Redis — Claude\\\\n2. Memoria — Codex"
elif echo "$PROMPT" | grep -q "Round 3"; then
  TXT="Va bene la memoria.\\\\nPOSIZIONE: memoria\\\\nACCORDO: SI"
elif echo "$PROMPT" | grep -q "Round 2"; then
  TXT="Resto su Redis.\\\\nPOSIZIONE: Redis\\\\nACCORDO: NO"
else
  TXT="Propongo Redis.\\\\nPOSIZIONE: Redis"
fi
cat <<JSON
{"type":"system","subtype":"init","session_id":"c1","model":"opus"}
{"type":"assistant","message":{"content":[{"type":"text","text":"$TXT"}]}}
{"type":"result","is_error":false,"usage":{"input_tokens":10,"output_tokens":5}}
JSON
`, { mode: 0o755 });
    fs.writeFileSync(path.join(binDir, "codex"), `#!/bin/sh
PROMPT=$(cat)
printf "===CODEX===\\n%s\\n" "$PROMPT" >> "${log}"
if echo "$PROMPT" | grep -q "Round"; then
  if echo "$PROMPT" | grep -q "Round 1"; then TXT="Propongo la memoria.\\\\nPOSIZIONE: memoria"; else TXT="Memoria.\\\\nPOSIZIONE: memoria\\\\nACCORDO: SI"; fi
else
  TXT="?"
fi
cat <<JSON
{"type":"thread.started","thread_id":"x1"}
{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"$TXT"}}
{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}
JSON
`, { mode: 0o755 });
    const promptFile = path.join(chatDir, "prompt.txt");
    fs.writeFileSync(promptFile, "Dove teniamo la cache?");
    execFileSync(process.execPath, [
      RUNNER,
      "--agent", "claude",
      "--mode", "plan",
      "--collab", "discuss",
      "--allowed", "claude,codex",
      "--collab-agents", "claude,codex",
      "--cwd", tmp,
      "--dir", chatDir,
      "--prompt-file", promptFile,
    ], { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, HERDR_CODEX_BIN: path.join(binDir, "codex") } });

    const events = fs.readFileSync(path.join(chatDir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const collabs = events.filter((e) => e.t === "collab");
    assert.deepEqual(collabs.map((c) => [c.phase, c.round]), [["round1", 1], ["round2", 2], ["round3", 3], ["synthesis", 4]]);
    assert.match(collabs[3].label, /d'accordo dopo 3 round/);

    const q = events.find((e) => e.t === "question");
    assert.equal(q.question, "Redis o memoria?");
    assert.deepEqual(q.options.map((o) => o.text), ["Redis", "Memoria"]);
    const done = events.find((e) => e.t === "done");
    assert.equal(done.ok, true);
    assert.equal(done.question, true);

    // Nei round di critica le risposte altrui sono anonime.
    const parts = fs.readFileSync(log, "utf8").split(/===(CLAUDE|CODEX)===\n/);
    const claudeRound2 = parts.find((p, k) => parts[k - 1] === "CLAUDE" && /Round 2/.test(p));
    assert.match(claudeRound2, /Risposta A\n+Propongo la memoria/);
    assert.doesNotMatch(claudeRound2, /### Codex/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseChange reads CAMBIATO with or without a reason", () => {
  assert.deepEqual(parseChange("POSIZIONE: x\nCAMBIATO: NO\nACCORDO: SI"), { changed: false, reason: "" });
  assert.deepEqual(parseChange("CAMBIATO: SI — il benchmark di B mostra 3x"), { changed: true, reason: "il benchmark di B mostra 3x" });
  assert.deepEqual(parseChange("**CAMBIATO:** SÌ"), { changed: true, reason: "" });
  assert.deepEqual(parseChange("CAMBIATO: SI — <motivo>"), { changed: true, reason: "" });
  assert.deepEqual(parseChange("niente"), { changed: null, reason: "" });
});

test("critique prompt asks for CAMBIATO, PROVA and what everyone missed; challenge variant attacks the consensus", () => {
  const others = [{ agent: "gemini", text: "Uso Redis" }];
  const p = buildDiscussRound2Prompt("Cache", "claude", "Memoria", others, undefined, 2);
  assert.match(p, /CAMBIATO: SI — </);
  assert.match(p, /PROVA: </);
  assert.match(p, /Cosa avete mancato tutti/);
  assert.match(p, /ACCORDO: SI/);
  const c = buildDiscussRound2Prompt("Cache", "claude", "Memoria", others, undefined, 3, { challenge: true });
  assert.match(c, /Round 3 \(sfida al consenso\)/);
  assert.match(c, /Cosa rompe la soluzione condivisa/);
  assert.match(c, /Risposta A\n+Uso Redis/);
});

test("synthesis prompt asks how to prove each open disagreement and flags caving", () => {
  const p = buildDiscussSynthesisPrompt("Cache", { claude: "Redis" }, { claude: "x" }, undefined, {
    consensus: true, rounds: 3, challenged: true, caved: ["gemini"],
  });
  assert.match(p, /cosa dimostrerebbe chi ha ragione/);
  assert.match(p, /round di sfida/);
  assert.match(p, /Gemini ha dichiarato accordo cambiando posizione senza un motivo preciso/);
});

// Runner con due finti agenti: `script(round, prompt)` decide il testo di ogni turno.
function runFakeDiscuss({ claude, codex }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "council2-test-"));
  const binDir = path.join(tmp, "bin");
  const chatDir = path.join(tmp, "data", "chat");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(chatDir, { recursive: true });
  const branch = (cases) => cases.map(([pat, txt], i) => `${i ? "elif" : "if"} echo "$PROMPT" | grep -q "${pat}"; then TXT="${txt}"`).join("\n") + `\nelse TXT="?"\nfi`;
  fs.writeFileSync(path.join(binDir, "claude"), `#!/bin/sh
PROMPT=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-p" ]; then PROMPT="$2"; shift 2; else shift; fi
done
${branch(claude)}
cat <<JSON
{"type":"system","subtype":"init","session_id":"c1","model":"opus"}
{"type":"assistant","message":{"content":[{"type":"text","text":"$TXT"}]}}
{"type":"result","is_error":false,"usage":{"input_tokens":10,"output_tokens":5}}
JSON
`, { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, "codex"), `#!/bin/sh
PROMPT=$(cat)
${branch(codex)}
cat <<JSON
{"type":"thread.started","thread_id":"x1"}
{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"$TXT"}}
{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}
JSON
`, { mode: 0o755 });
  const promptFile = path.join(chatDir, "prompt.txt");
  fs.writeFileSync(promptFile, "Dove teniamo la cache?");
  try {
    execFileSync(process.execPath, [
      RUNNER, "--agent", "claude", "--mode", "plan", "--collab", "discuss",
      "--allowed", "claude,codex", "--collab-agents", "claude,codex",
      "--cwd", tmp, "--dir", chatDir, "--prompt-file", promptFile,
    ], { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, HERDR_CODEX_BIN: path.join(binDir, "codex") } });
    return fs.readFileSync(path.join(chatDir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const NL = "\\\\n";

test("runner: immediate agreement triggers one challenge round before the synthesis", () => {
  const agree = `Memoria.${NL}POSIZIONE: memoria${NL}CAMBIATO: NO${NL}ACCORDO: SI`;
  const events = runFakeDiscuss({
    claude: [["SINTESI FINALE", "Piano: memoria."], ["sfida al consenso", agree], ["Round 2", agree], ["Round 1", `Memoria.${NL}POSIZIONE: memoria`]],
    codex: [["sfida al consenso", agree], ["Round 2", agree], ["Round 1", `Memoria.${NL}POSIZIONE: memoria`]],
  });
  const collabs = events.filter((e) => e.t === "collab");
  assert.deepEqual(collabs.map((c) => [c.phase, c.round, Boolean(c.challenge)]), [
    ["round1", 1, false], ["round2", 2, false], ["round3", 3, true], ["synthesis", 4, false],
  ]);
  assert.match(collabs[3].label, /d'accordo anche dopo la sfida/);
  assert.deepEqual(collabs[1].letters, { claude: { A: "codex" }, codex: { A: "claude" } });
  assert.equal(events.find((e) => e.t === "done").ok, true);
});

test("runner: agreeing after changing position without a reason counts as disagreement", () => {
  const events = runFakeDiscuss({
    claude: [
      ["SINTESI FINALE", "Piano."],
      ["Round 3", `Memoria.${NL}POSIZIONE: memoria${NL}CAMBIATO: NO${NL}ACCORDO: SI`],
      ["Round 2", `Ok memoria.${NL}POSIZIONE: memoria${NL}CAMBIATO: SI${NL}ACCORDO: SI`],
      ["Round 1", `Redis.${NL}POSIZIONE: Redis`],
    ],
    codex: [["Round 1", `Memoria.${NL}POSIZIONE: memoria`], ["Round", `Memoria.${NL}POSIZIONE: memoria${NL}CAMBIATO: NO${NL}ACCORDO: SI`]],
  });
  const collabs = events.filter((e) => e.t === "collab");
  // Il Round 2 non chiude: Claude ha ceduto senza motivo, quindi serve un altro giro di critica (non di sfida).
  assert.deepEqual(collabs.map((c) => [c.phase, Boolean(c.challenge)]), [
    ["round1", false], ["round2", false], ["round3", false], ["synthesis", false],
  ]);
  assert.match(collabs[2].label, /ancora in disaccordo/);
});
