#!/usr/bin/env node
// Esegue un comando di terminale dalla chat di Herdr (`!comando`),
// streammando l'output live in live.txt e salvando l'esito in events.jsonl
// cosi anche gli agenti AI successivi vedono il comando e il suo output.
//
// Uso: node shell-run.mjs --cwd <progetto> --dir <cartella-chat> --cmd-file <file>
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const args = {};
for (let i = 2; i < process.argv.length; i += 2) {
  args[process.argv[i].replace(/^--/, "")] = process.argv[i + 1];
}

const dir = args.dir;
const cwd = fs.realpathSync(args.cwd);
const command = fs.readFileSync(args["cmd-file"], "utf8").trim();

const eventsPath = path.join(dir, "events.jsonl");
const livePath = path.join(dir, "live.txt");
const pidPath = path.join(dir, "run.pid");
const started = Date.now();

const emit = (e) => fs.appendFileSync(eventsPath, JSON.stringify({ ...e, agent: "shell", at: Date.now() }) + "\n");

// Rimuove codici ANSI/CSI e carriage return isolati per output leggibile in chat.
const ANSI_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;
function cleanText(s) {
  return String(s ?? "").replace(ANSI_RE, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

const MAX_STORE = 48 * 1024;
const MAX_LIVE = 16 * 1024;

function clipOutput(text) {
  if (text.length <= MAX_STORE) return { text, truncated: false };
  const head = Math.floor(MAX_STORE * 0.35);
  const tail = MAX_STORE - head;
  return {
    text: `${text.slice(0, head)}\n\n… [${text.length - MAX_STORE} caratteri omessi] …\n\n${text.slice(-tail)}`,
    truncated: true,
  };
}

fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(pidPath, String(process.pid));
fs.writeFileSync(livePath, "");
emit({ t: "start", mode: "shell", command });

let rawOut = "";
let liveTimer = null;
let stopping = false;
let finished = false;

function flushLive() {
  liveTimer = null;
  const cleaned = cleanText(rawOut);
  const tail = cleaned.length > MAX_LIVE ? "…\n" + cleaned.slice(-MAX_LIVE) : cleaned;
  try { fs.writeFileSync(livePath, tail); } catch {}
}

function scheduleLive() {
  if (!liveTimer) liveTimer = setTimeout(flushLive, 100);
}

const child = spawn("/bin/zsh", ["-lc", command], {
  cwd,
  detached: true,
  env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", CLICOLOR: "0", TERM: "dumb" },
  stdio: ["ignore", "pipe", "pipe"],
});

const onData = (chunk) => {
  rawOut += chunk.toString("utf8");
  if (rawOut.length > 512 * 1024) {
    // Mantiene testa e coda in memoria per comandi molto verbosi.
    rawOut = rawOut.slice(0, 64 * 1024) + "\n… [output molto lungo] …\n" + rawOut.slice(-256 * 1024);
  }
  scheduleLive();
};

child.stdout.on("data", onData);
child.stderr.on("data", onData);

function cleanup(exitCode) {
  if (liveTimer) clearTimeout(liveTimer);
  try { fs.writeFileSync(livePath, ""); } catch {}
  try { fs.unlinkSync(pidPath); } catch {}
  process.exit(exitCode);
}

function finish(code, signal) {
  if (finished) return;
  finished = true;
  if (liveTimer) { clearTimeout(liveTimer); liveTimer = null; }
  const secs = Math.round((Date.now() - started) / 1000);
  const wasStopped = Boolean(signal) || stopping;
  const cleaned = cleanText(rawOut).replace(/\n+$/, "");
  const { text, truncated } = clipOutput(cleaned);
  const exitCode = typeof code === "number" ? code : (wasStopped ? 130 : 1);
  emit({ t: "shell", command, output: text, code: exitCode, stopped: wasStopped, secs, truncated });
  emit({ t: "done", ok: exitCode === 0 && !wasStopped, stopped: wasStopped, secs });
  cleanup(0);
}

child.on("error", (err) => {
  rawOut += `\nErrore avvio comando: ${err.message}`;
  finish(1, null);
});

child.on("close", (code, signal) => finish(code, signal));

function stop() {
  stopping = true;
  if (child.pid) {
    try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
    setTimeout(() => {
      try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
    }, 2500).unref();
  }
}

process.on("SIGTERM", stop);
process.on("SIGINT", stop);
