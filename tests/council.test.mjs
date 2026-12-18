import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parseAgreement, parseUserQuestion, buildDiscussSynthesisPrompt } from "../harness/handoff.mjs";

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
