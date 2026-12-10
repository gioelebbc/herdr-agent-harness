#!/usr/bin/env node
// Dettatura locale: registra dal microfono con ffmpeg e trascrive con whisper.cpp (whisper-cli).
// Tutto resta sul computer. Funziona su macOS (avfoundation), Windows (dshow) e Linux (pulse).
//
// Uso:
//   node dictate.mjs check                 -> JSON: cosa c'è e cosa manca
//   node dictate.mjs record <cartella>     -> registra finché in <cartella> compare "stop" (o "cancel"),
//                                             poi trascrive. Stato in <cartella>/state.json:
//                                             {status: recording|transcribing|done|cancelled|error, text?, error?}
//   node dictate.mjs transcribe <file>     -> JSON {text} (per provare senza microfono)
//
// Configurazione facoltativa: ~/.config/herdr-app/dictation.json
//   { "whisper": "/percorso/whisper-cli", "model": "/percorso/ggml-....bin", "language": "it",
//     "device": "default" | "Nome microfono" | 1, "prompt": "parole tecniche da riconoscere", "maxSeconds": 300 }
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const APP = path.dirname(HERE);
const WIN = process.platform === "win32";
const cfg = (() => { try { return JSON.parse(fs.readFileSync(path.join(APP, "dictation.json"), "utf8")); } catch { return {}; } })();

const which = (name) => {
  const r = spawnSync(WIN ? "where" : "/bin/sh", WIN ? [name] : ["-c", `command -v ${name}`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.split(/\r?\n/)[0].trim() : null;
};
const exists = (p) => { try { return Boolean(p) && fs.statSync(p).isFile(); } catch { return false; } };

function findWhisper() {
  const exe = WIN ? "whisper-cli.exe" : "whisper-cli";
  const candidates = [
    cfg.whisper,
    path.join(os.homedir(), ".local/share/whisper.cpp/build/bin", exe),
    WIN ? path.join(process.env.LOCALAPPDATA ?? "", "whisper.cpp", exe) : null,
    WIN ? path.join(process.env.LOCALAPPDATA ?? "", "whisper.cpp", "Release", exe) : null,
    "/opt/homebrew/bin/whisper-cli", "/usr/local/bin/whisper-cli",
  ];
  return candidates.find(exists) ?? which(exe.replace(/\.exe$/, ""));
}
const findModel = () => [cfg.model, path.join(APP, "data/whisper/ggml-large-v3-turbo-q5_0.bin")].find(exists) ?? null;
const findFfmpeg = () => [cfg.ffmpeg, "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].find(exists) ?? which("ffmpeg");

const PROMPT = cfg.prompt ?? "Dettatura per un agente di programmazione. Termini: commit, branch, pull request, merge, push, task, changelog, CHANGELOG.md, worktree, API, MCP, Claude, Gemini, TypeScript, JavaScript, Python, React, Herdr.";

// Correzioni dopo la trascrizione: parole che Whisper storpia anche con il suggerimento.
// Le tue in dictation.json: "replace": { "espressione regolare": "testo" } (senza maiuscole/minuscole).
const REPLACE = {
  "\\b(?!changelog\\b)(?:c[h]?[ae]n?[gc]?e?|cheng|cenci)[ -]?log\\b": "changelog",
  "\\bT(\\d{3})\\b": "T-$1",
  ...(cfg.replace ?? {}),
};
const fixTerms = (text) => Object.entries(REPLACE).reduce((t, [re, to]) => { try { return t.replace(new RegExp(re, "gi"), to); } catch { return t; } }, text);

// Argomenti di input di ffmpeg per il microfono, per sistema operativo.
function inputArgs(ffmpeg) {
  const dev = cfg.device ?? "default";
  if (process.platform === "darwin") return ["-f", "avfoundation", "-i", `:${dev}`];
  if (WIN) {
    let name = dev;
    if (dev === "default" || typeof dev === "number") {
      // dshow vuole il nome: prendo il primo (o l'n-esimo) dispositivo audio.
      const r = spawnSync(ffmpeg, ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"], { encoding: "utf8" });
      const names = [...(r.stderr ?? "").matchAll(/"([^"]+)"\s*\(audio\)/g)].map((m) => m[1]);
      name = names[typeof dev === "number" ? dev : 0];
      if (!name) throw new Error("Nessun microfono trovato (dshow)");
    }
    return ["-f", "dshow", "-i", `audio=${name}`];
  }
  return ["-f", "pulse", "-i", dev === "default" ? "default" : String(dev)];
}

function transcribe(file) {
  const whisper = findWhisper(), model = findModel();
  if (!whisper) throw new Error("Manca whisper-cli (whisper.cpp)");
  if (!model) throw new Error("Manca il modello Whisper");
  const threads = String(Math.max(2, Math.min(8, os.cpus().length - 2)));
  const r = spawnSync(whisper, ["-m", model, "-f", file, "-l", cfg.language ?? "it", "-nt", "-np", "-t", threads, "--prompt", PROMPT],
    { encoding: "utf8", maxBuffer: 16 << 20, timeout: 300000 });
  if (r.status !== 0) throw new Error((r.stderr || "whisper-cli non riuscito").trim().split("\n").slice(-3).join(" "));
  // whisper scrive "[BLANK_AUDIO]" o simili quando non sente niente.
  const raw = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^\[[A-Z_ ]+\]$|^\([^)]*\)$/.test(l)).join(" ").replace(/\s+/g, " ").trim();
  return fixTerms(raw);
}

function record(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ["stop", "cancel", "audio.wav"]) fs.rmSync(path.join(dir, f), { force: true });
  const statePath = path.join(dir, "state.json");
  const setState = (s) => { const tmp = statePath + ".tmp"; fs.writeFileSync(tmp, JSON.stringify({ ...s, at: Date.now() })); fs.renameSync(tmp, statePath); };
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) { setState({ status: "error", error: "Manca ffmpeg" }); return; }
  if (!findWhisper() || !findModel()) { setState({ status: "error", error: !findWhisper() ? "Manca whisper-cli (whisper.cpp)" : "Manca il modello Whisper" }); return; }
  const wav = path.join(dir, "audio.wav");
  let args;
  try { args = ["-hide_banner", "-loglevel", "error", "-y", ...inputArgs(ffmpeg), "-ac", "1", "-ar", "16000", "-t", String(cfg.maxSeconds ?? 300), wav]; }
  catch (e) { setState({ status: "error", error: e.message }); return; }
  const started = Date.now();
  const child = spawn(ffmpeg, args, { stdio: ["pipe", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-2000); });
  setState({ status: "recording", since: started, pid: process.pid });
  let cancelled = false;
  const poll = setInterval(() => {
    if (fs.existsSync(path.join(dir, "cancel"))) cancelled = true;
    if (cancelled || fs.existsSync(path.join(dir, "stop"))) {
      clearInterval(poll);
      try { child.stdin.write("q"); child.stdin.end(); } catch {}
      setTimeout(() => { try { child.kill(); } catch {} }, 3000).unref();
    }
  }, 100);
  child.on("error", (e) => { clearInterval(poll); setState({ status: "error", error: `ffmpeg: ${e.message}` }); });
  child.on("close", () => {
    clearInterval(poll);
    if (cancelled) { fs.rmSync(wav, { force: true }); setState({ status: "cancelled" }); return; }
    if (!exists(wav) || fs.statSync(wav).size < 4000) {
      const denied = /permission|not authorized|denied|Input\/output error/i.test(stderr);
      setState({ status: "error", error: denied ? "Il microfono non è accessibile: consenti Herdr in Impostazioni di Sistema > Privacy e sicurezza > Microfono." : (stderr.trim().split("\n").pop() || "Registrazione vuota") });
      return;
    }
    setState({ status: "transcribing", secs: Math.round((Date.now() - started) / 1000) });
    try {
      const t0 = Date.now();
      const text = transcribe(wav);
      setState({ status: "done", text, secs: Math.round((Date.now() - started) / 1000), took: Math.round((Date.now() - t0) / 100) / 10 });
    } catch (e) {
      setState({ status: "error", error: e.message });
    } finally {
      fs.rmSync(wav, { force: true }); // l'audio non resta su disco
    }
  });
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === "check") {
  process.stdout.write(JSON.stringify({ ffmpeg: findFfmpeg(), whisper: findWhisper(), model: findModel(), platform: process.platform }));
} else if (cmd === "transcribe") {
  try { process.stdout.write(JSON.stringify({ text: transcribe(arg) })); }
  catch (e) { process.stderr.write(e.message + "\n"); process.exit(1); }
} else if (cmd === "record") {
  record(arg);
} else {
  process.stderr.write("uso: dictate.mjs check | record <cartella> | transcribe <file>\n");
  process.exit(1);
}
