import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parseAgyModels, parseCodexModels, resolveModelId, CLAUDE_MODELS } from "../harness/models.mjs";
import { buildInvocation, cleanModelSpec } from "../harness/providers.mjs";

const RUNNER = path.resolve(import.meta.dirname, "../harness/runner.mjs");

test("parseAgyModels groups Gemini variants by family and effort", () => {
  const out = parseAgyModels([
    "Fetching available models...",
    "gemini-4-neon-high\tGemini 4 Neon (High)",
    "gemini-4-neon-low\tGemini 4 Neon (Low)",
    "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
    "gemini-3.5-flash\tGemini 3.5 Flash (High)",
    "gemini-3-flash-preview\tGemini 3 Flash",
    "gemini-pro-orchestrator\tOrchestrator",
  ].join("\n"));
  assert.deepEqual(out.map((m) => m.name), ["Gemini 4 Neon", "Gemini 3.5 Flash", "Gemini 3 Flash"]);
  assert.deepEqual(out[0].efforts, ["low", "high", "xhigh"]);
  assert.equal(resolveModelId(out[0], "xhigh"), "gemini-4-neon-xhigh");
  assert.equal(resolveModelId(out[0], "max"), "gemini-4-neon-high");
  assert.equal(resolveModelId(out[1], "high"), "gemini-3.5-flash");
  assert.equal(resolveModelId(out[2], null), "gemini-3-flash-preview");
});

test("parseCodexModels keeps listed models and their effort levels", () => {
  const out = parseCodexModels(JSON.stringify({ models: [
    { slug: "gpt-5.5", display_name: "GPT-5.5", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] },
    { slug: "hidden", display_name: "Hidden", visibility: "hide", supported_reasoning_levels: [] },
    { slug: "gpt-x", display_name: "GPT-X", visibility: "list", supported_reasoning_levels: [{ effort: "max" }, { effort: "persistent" }] },
  ] }));
  assert.deepEqual(out, [
    { id: "gpt-5.5", name: "GPT-5.5", efforts: ["low", "high"] },
    { id: "gpt-x", name: "GPT-X", efforts: ["max"] },
  ]);
  assert.deepEqual(parseCodexModels("non json"), []);
  assert.equal(resolveModelId(CLAUDE_MODELS[1], "high"), "opus");
});

test("buildInvocation passes model and effort to each CLI", () => {
  const cwd = os.tmpdir();
  const claude = buildInvocation({ agent: "claude", mode: "plan", prompt: "x", cwd, model: "opus", effort: "high" });
  assert.deepEqual(claude.argv.slice(claude.argv.indexOf("--model"), claude.argv.indexOf("--model") + 4), ["--model", "opus", "--effort", "high"]);

  const gemini = buildInvocation({ agent: "gemini", mode: "plan", prompt: "x", cwd, programs: { gemini: { run: ["agyn"] } }, model: "gemini-4-neon-low", effort: "low" });
  assert.equal(gemini.argv[gemini.argv.indexOf("--model") + 1], "gemini-4-neon-low");
  assert.equal(gemini.argv.includes("--effort"), false);

  const codex = buildInvocation({ agent: "codex", mode: "plan", prompt: "x", cwd, programs: { codex: { run: ["/bin/codex"] } }, model: "gpt-5.5", effort: "low", session: "s1" });
  const r = codex.argv.indexOf("resume");
  assert.ok(codex.argv.indexOf("-m") > 0 && codex.argv.indexOf("-m") < r);
  assert.equal(codex.argv[codex.argv.indexOf("-m") + 1], "gpt-5.5");
  assert.ok(codex.argv.includes("model_reasoning_effort=low"));

  const none = buildInvocation({ agent: "claude", mode: "plan", prompt: "x", cwd });
  assert.equal(none.argv.includes("--model"), false);
  assert.equal(none.argv.includes("--effort"), false);
});

test("cleanModelSpec drops anything that is not a plain model name or effort", () => {
  assert.deepEqual(cleanModelSpec({ model: "opus; rm -rf /", effort: "turbo" }), { model: null, effort: null });
  assert.deepEqual(cleanModelSpec({ model: "--dangerous", effort: "max" }), { model: null, effort: "max" });
  assert.deepEqual(cleanModelSpec(null), { model: null, effort: null });
});

test("runner: --builder/--reviewer and --models pick the roles and the models", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "models-test-"));
  const binDir = path.join(tmp, "bin");
  const chatDir = path.join(tmp, "data", "chat");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(chatDir, { recursive: true });
  try {
    execFileSync("git", ["init", "-q"], { cwd: tmp });
    const claudeArgs = path.join(tmp, "claude-args");
    const codexArgs = path.join(tmp, "codex-args");
    fs.writeFileSync(path.join(binDir, "codex"), `#!/bin/sh
printf "%s\\n" "$@" > "${codexArgs}"
cat >/dev/null
cat <<JSON
{"type":"thread.started","thread_id":"cx1"}
{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"Fatto."}}
{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}
JSON
`, { mode: 0o755 });
    fs.writeFileSync(path.join(binDir, "claude"), `#!/bin/sh
printf "%s\\n" "$@" > "${claudeArgs}"
cat <<JSON
{"type":"system","subtype":"init","session_id":"c1","model":"opus"}
{"type":"assistant","message":{"content":[{"type":"text","text":"APPROVED"}]}}
{"type":"result","is_error":false,"usage":{"input_tokens":10,"output_tokens":5}}
JSON
`, { mode: 0o755 });
    const promptFile = path.join(chatDir, "prompt.txt");
    fs.writeFileSync(promptFile, "Fai una modifica");
    execFileSync(process.execPath, [
      RUNNER,
      "--agent", "claude",
      "--mode", "edits",
      "--collab", "review",
      "--allowed", "claude,codex",
      "--collab-agents", "claude,codex",
      "--builder", "codex",
      "--reviewer", "claude",
      "--models", JSON.stringify({ claude: { model: "opus", effort: "high" }, codex: { model: "gpt-5.5", effort: "low" } }),
      "--cwd", tmp,
      "--dir", chatDir,
      "--prompt-file", promptFile,
    ], { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, HERDR_CODEX_BIN: path.join(binDir, "codex") } });
    const events = fs.readFileSync(path.join(chatDir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const collabs = events.filter((e) => e.t === "collab");
    assert.deepEqual(collabs.map((c) => [c.phase, c.agents[0]]), [["build", "codex"], ["review", "claude"]]);
    const ca = fs.readFileSync(claudeArgs, "utf8").split("\n");
    assert.equal(ca[ca.indexOf("--model") + 1], "opus");
    assert.equal(ca[ca.indexOf("--effort") + 1], "high");
    const xa = fs.readFileSync(codexArgs, "utf8").split("\n");
    assert.equal(xa[xa.indexOf("-m") + 1], "gpt-5.5");
    assert.ok(xa.includes("model_reasoning_effort=low"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
