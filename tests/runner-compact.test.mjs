import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const RUNNER = path.resolve(import.meta.dirname, "../harness/runner.mjs");

function makeFakeBin(dir, name, script) {
  const bin = path.join(dir, name);
  fs.writeFileSync(bin, "#!/bin/sh\n" + script + "\n", { mode: 0o755 });
  return bin;
}

test("runner.mjs --compact 1 emits compact event (no session/text) for Claude", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-test-"));
  const binDir = path.join(tmp, "bin");
  const chatDir = path.join(tmp, "chat");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(chatDir, { recursive: true });

  makeFakeBin(binDir, "claude", `cat <<'JSON'
{"type":"system","subtype":"init","session_id":"c-old","model":"claude-sonnet"}
{"type":"assistant","message":{"content":[{"type":"text","text":"### Handoff\\nObiettivo: test compact."}],"usage":{"input_tokens":5000,"cache_read_input_tokens":120000}}}
{"type":"result","is_error":false,"usage":{"input_tokens":5000,"output_tokens":120}}
JSON`);

  const promptFile = path.join(chatDir, "prompt.txt");
  fs.writeFileSync(promptFile, "Riassumi");

  execFileSync(process.execPath, [
    RUNNER,
    "--agent", "claude",
    "--mode", "auto",
    "--compact", "1",
    "--auto", "1",
    "--prev-context", "125000",
    "--session", "c-old",
    "--cwd", tmp,
    "--dir", chatDir,
    "--prompt-file", promptFile,
  ], { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } });

  const events = fs.readFileSync(path.join(chatDir, "events.jsonl"), "utf8")
    .trim().split("\n").map((l) => JSON.parse(l));

  assert.equal(events.some((e) => e.t === "session"), false);
  assert.equal(events.some((e) => e.t === "text"), false);
  const start = events.find((e) => e.t === "start");
  assert.equal(start.mode, "plan");
  assert.equal(start.compact, true);
  assert.equal(start.auto, true);

  const compact = events.find((e) => e.t === "compact");
  assert.ok(compact);
  assert.equal(compact.prevContext, 125000);
  assert.equal(compact.auto, true);
  assert.match(compact.summary, /Obiettivo: test compact\./);

  const done = events.find((e) => e.t === "done");
  assert.equal(done.ok, true);
  assert.equal(done.compact, true);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("runner.mjs --compact 1 emits compact event for Gemini (agy)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-test-"));
  const binDir = path.join(tmp, "bin");
  const chatDir = path.join(tmp, "chat");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(chatDir, { recursive: true });

  makeFakeBin(binDir, "agy", `cat <<'JSON'
{"event":"init","conversation_id":"g-old","init":{"model":"gemini"}}
{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"Handoff Gemini ","state":"ACTIVE"}}
{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"completo.","state":"DONE","usage":{"input_tokens":260000,"cache_read_tokens":0}}}
{"event":"result","result":{"status":"SUCCESS","usage":{"total_tokens":260500}}}
JSON`);

  const promptFile = path.join(chatDir, "prompt.txt");
  fs.writeFileSync(promptFile, "Riassumi");

  execFileSync(process.execPath, [
    RUNNER,
    "--agent", "gemini",
    "--mode", "plan",
    "--compact", "1",
    "--auto", "0",
    "--prev-context", "260000",
    "--session", "g-old",
    "--cwd", tmp,
    "--dir", chatDir,
    "--prompt-file", promptFile,
  ], { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } });

  const events = fs.readFileSync(path.join(chatDir, "events.jsonl"), "utf8")
    .trim().split("\n").map((l) => JSON.parse(l));

  assert.equal(events.some((e) => e.t === "session"), false);
  assert.equal(events.some((e) => e.t === "text"), false);
  const compact = events.find((e) => e.t === "compact");
  assert.ok(compact);
  assert.equal(compact.auto, false);
  assert.equal(compact.prevContext, 260000);
  assert.equal(compact.summary, "Handoff Gemini completo.");

  fs.rmSync(tmp, { recursive: true, force: true });
});
