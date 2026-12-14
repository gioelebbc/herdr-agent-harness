#!/usr/bin/env node
// Fa girare un turno di chat con Claude Code o Gemini (Antigravity CLI, agy) e
// scrive eventi semplici che il mod agent-chat di Herdr legge.
//
// Uso: node runner.mjs --agent claude|gemini --mode plan|edits|auto
//        --cwd <progetto> --dir <cartella-chat> --prompt-file <file>
//        [--session <id>] [--compact 1] [--auto 1] [--prev-context <n>]
//
// In <dir>:
//   events.jsonl  una riga JSON per evento (aggiunte in coda):
//                 {t:"start"|"session"|"text"|"tool"|"plan"|"compact"|"done"|"error", ...}
//   live.txt      testo che l'agente sta scrivendo adesso (sovrascritto)
//   run.pid       pid di questo processo finché gira
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, "")] = process.argv[i + 1];
const { agent, dir, session } = args;
const isCompact = args.compact === "1" || args.compact === "true";
const isAutoCompact = args.auto === "1" || args.auto === "true";
const prevContext = Number(args["prev-context"] || 0) || 0;
const mode = isCompact ? "plan" : (args.mode ?? "plan");
const cwd = fs.realpathSync(args.cwd);
const prompt = fs.readFileSync(args["prompt-file"], "utf8");

const eventsPath = path.join(dir, "events.jsonl");
const livePath = path.join(dir, "live.txt");
const pidPath = path.join(dir, "run.pid");
const started = Date.now();

const emit = (e) => fs.appendFileSync(eventsPath, JSON.stringify({ ...e, agent, at: Date.now() }) + "\n");
let live = "", liveTimer = null;
const compactChunks = [];
const flushLive = () => { liveTimer = null; fs.writeFileSync(livePath, live); };
const setLive = (text) => { live = text; if (!liveTimer) liveTimer = setTimeout(flushLive, 120); };
const endText = () => {
  if (live.trim()) {
    if (isCompact) compactChunks.push(live.trim());
    else emit({ t: "text", text: live.trim() });
  }
  live = ""; if (liveTimer) clearTimeout(liveTimer); liveTimer = null; fs.writeFileSync(livePath, "");
};

const clip = (s, n = 180) => { s = String(s ?? "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
function toolDetail(input) {
  if (!input || typeof input !== "object") return "";
  if (Array.isArray(input.steps)) return clip(input.steps.map((s) => (s.status === "done" ? "✓ " : s.status === "in_progress" ? "▸ " : "· ") + (s.title ?? "")).join("   "), 220);
  if (Array.isArray(input.todos)) return clip(input.todos.map((s) => (s.status === "completed" ? "✓ " : s.status === "in_progress" ? "▸ " : "· ") + (s.content ?? "")).join("   "), 220);
  for (const k of ["command", "CommandLine", "file_path", "FilePath", "Path", "path", "TargetFile", "AbsolutePath", "pattern", "Query", "query", "url", "Url", "description", "prompt"]) {
    if (input[k]) return clip(String(input[k]).replace(/^file:\/\//, "").replace(cwd + "/", "").replace(args.cwd + "/", ""));
  }
  return clip(JSON.stringify(input), 120);
}

// Comandi degli agenti: da programs.json accanto a harness/ ("claude"/"gemini" -> "run"), default claude / agy.
const programs = (() => { try { return JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(new URL(import.meta.url).pathname)), "programs.json"), "utf8")).programs ?? {}; } catch { return {}; } })();
const runOf = (k, def) => (Array.isArray(programs[k]?.run) && programs[k].run.length ? programs[k].run : [def]);

// Permessi di default, per scelta dell'utente (in chat nessuno può approvare una richiesta):
//   Piano    = legge file ovunque e pagine web, non modifica niente;
//   Modifiche = in più modifica file ovunque, ma non esegue comandi;
//   Auto     = tutto, senza chiedere (Claude bypassPermissions, Gemini --dangerously-skip-permissions).
const MODES = {
  claude: { plan: "plan", edits: "acceptEdits", auto: "bypassPermissions" },
  gemini: { plan: "plan", edits: "accept-edits", auto: "auto" },
};
const CLAUDE_ALLOW = {
  plan: ["Read", "Glob", "Grep", "LS", "WebFetch", "WebSearch"],
  edits: ["Read", "Glob", "Grep", "LS", "WebFetch", "WebSearch", "Edit", "MultiEdit", "Write", "NotebookEdit"],
  auto: [],
};
const GEMINI_ALLOW = {
  plan: ["read_file(*)", "read_url(*)"],
  edits: ["read_file(*)", "read_url(*)", "write_file(*)"],
  auto: ["read_file(*)", "read_url(*)", "write_file(*)", "command(*)", "execute_url(*)", "mcp(*)"],
};
// Alcuni account Google non hanno la modalità auto: agy ripiega su una che non può nemmeno
// modificare file. Al primo avviso lo segno, e da lì "Auto" usa accept-edits.
const noAutoPath = path.join(path.dirname(dir), "gemini-no-auto");
if (fs.existsSync(noAutoPath)) MODES.gemini.auto = "accept-edits";
let cmd, argv, pre;
// --add-dir: cartelle extra leggibili/scrivibili (es. la task list del repo principale da un worktree).
const addDirs = (args["add-dir"] ?? "").split("\n").filter(Boolean);
// MCP del progetto (.mcp.json per Claude, plugin .agents/plugins/progetto per Gemini):
// senza terminale nessuno può approvarli, quindi fuori da Piano li autorizzo per questa sessione.
const mcpNames = (file) => { try { return Object.keys(JSON.parse(fs.readFileSync(path.join(cwd, file), "utf8")).mcpServers ?? {}); } catch { return []; } };
if (agent === "claude") {
  [cmd, ...pre] = runOf("claude", "claude");
  argv = [...pre, "-p", prompt, "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-mode", MODES.claude[mode]];
  if (session) argv.push("--resume", session);
  for (const d of addDirs) argv.push("--add-dir", d);
  const mcp = mode === "plan" ? [] : mcpNames(".mcp.json");
  const allowed = [...CLAUDE_ALLOW[mode], ...mcp.map((n) => `mcp__${n}`)];
  if (allowed.length) argv.push("--allowedTools", allowed.join(","));
} else if (agent === "gemini") {
  [cmd, ...pre] = runOf("gemini", "agy");
  argv = [...pre, "-p", prompt, "--output-format", "stream-json", "--mode", MODES.gemini[mode]];
  if (session) argv.push("--conversation", session);
  for (const d of addDirs) argv.push("--add-dir", d);
  const mcp = mode === "plan" ? [] : mcpNames(".agents/plugins/progetto/mcp_config.json");
  const allow = [...GEMINI_ALLOW[mode], ...mcp.map((n) => `mcp(progetto_${n}/*)`)];
  // Auto = tutto, anche fuori dalla sandbox di agy (Docker, rete, file di altri repo): senza, decide un
  // controllo automatico di agy che a volte nega, e in chat nessuno può approvare. Solo per questa sessione.
  // Con il ripiego accept-edits (account senza auto) le regole sopra coprono comunque comandi e file.
  if (mode === "auto") argv.push("--dangerously-skip-permissions");
  if (allow.length) argv.push("--settings", JSON.stringify({ permissions: { allow } }));
} else {
  emit({ t: "error", text: `Agente sconosciuto: ${agent}` });
  process.exit(1);
}

fs.writeFileSync(pidPath, String(process.pid));
fs.writeFileSync(livePath, "");
emit(isCompact ? { t: "start", mode, compact: true, auto: isAutoCompact } : { t: "start", mode });

const child = spawn(cmd, argv, { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
let stopping = false; // Esc o Stop: claude esce con 143 invece che con un segnale
let stderr = "", buf = "", finished = false, geminiPlanFile = null, claudePlanFile = null, sawText = false;

function finish(e) {
  if (finished) return;
  finished = true;
  endText();
  const secs = Math.round((Date.now() - started) / 1000);
  if (isCompact) {
    const summary = compactChunks.join("\n\n").trim();
    if (e.ok && summary) {
      emit({
        t: "compact",
        summary,
        prevContext: prevContext || lastContext || undefined,
        auto: isAutoCompact,
      });
      emit({ t: "done", secs, ...e, compact: true, auto: isAutoCompact });
    } else {
      if (e.ok && !summary) emit({ t: "error", text: "Compattazione non riuscita: l'agente non ha restituito un riassunto." });
      emit({ t: "done", secs, ...e, ok: false, compact: true, auto: isAutoCompact });
    }
    return;
  }
  emit({ t: "done", secs, ...e });
}

// Quota condivisa tra le chat: data/agent-chat/quota.json
const quotaPath = path.join(path.dirname(dir), "quota.json");
function updateQuota(fn) {
  let q = {};
  try { q = JSON.parse(fs.readFileSync(quotaPath, "utf8")); } catch {}
  fn(q);
  const tmp = quotaPath + "." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(q, null, 2));
  fs.renameSync(tmp, quotaPath);
}
const contextOf = (u) => (u?.input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0);
let lastContext = 0;

function onClaude(m) {
  if (m.type === "rate_limit_event") {
    const w = m.rate_limit_info?.unifiedWindows ?? {};
    updateQuota((q) => {
      q.claude = { ...(q.claude ?? {}), at: Date.now() };
      for (const k of ["five_hour", "seven_day"]) if (w[k]) q.claude[k] = { utilization: w[k].utilization, resetsAt: w[k].resetsAt, status: w[k].status };
    });
    return;
  }
  if (m.type === "assistant" && !m.parent_tool_use_id && m.message?.usage) lastContext = Math.max(contextOf(m.message.usage), 0) || lastContext;
  if (m.type === "system" && m.subtype === "init") { if (!isCompact) emit({ t: "session", id: m.session_id, model: m.model }); }
  else if (m.type === "stream_event") {
    const ev = m.event;
    if (ev?.type === "content_block_delta" && ev.delta?.type === "text_delta") setLive(live + ev.delta.text);
  } else if (m.type === "assistant" && !m.parent_tool_use_id) {
    for (const c of m.message?.content ?? []) {
      if (c.type === "text") { live = c.text; endText(); sawText = true; }
      else if (c.type === "tool_use") {
        if (c.name === "ExitPlanMode" && c.input?.plan) emit({ t: "plan", text: c.input.plan });
        else {
          const fp = c.input?.file_path ?? "";
          if (mode === "plan" && c.name === "Write" && /\/\.claude\/plans\/[^/]+\.md$/.test(fp)) claudePlanFile = fp;
          emit({ t: "tool", name: c.name, detail: toolDetail(c.input) });
        }
      }
    }
  } else if (m.type === "result") {
    if (!isCompact && claudePlanFile && fs.existsSync(claudePlanFile)) emit({ t: "plan", text: fs.readFileSync(claudePlanFile, "utf8") });
    if (m.is_error && m.result) emit({ t: "error", text: clip(m.result, 2000) });
    finish({ ok: !m.is_error, tokens: (m.usage?.input_tokens ?? 0) + (m.usage?.output_tokens ?? 0), context: lastContext || undefined });
  }
}

function onGemini(m) {
  if (m.event === "init") { if (!isCompact) emit({ t: "session", id: m.conversation_id, model: m.init?.model }); }
  else if (m.event === "step_update") {
    const s = m.step_update;
    if (s.step_type === "agent_response" && s.usage) lastContext = (s.usage.input_tokens ?? 0) + (s.usage.cache_read_tokens ?? 0) || lastContext;
    if (s.step_type === "agent_response") {
      if (s.text_delta) setLive(live + s.text_delta);
      if (s.state === "DONE") { if (live.trim()) sawText = true; endText(); }
    } else if (s.step_type === "tool" && s.state === "ACTIVE") {
      const p = s.tool_info?.parameters ?? {};
      const file = p.Path ?? p.TargetFile ?? "";
      if (/implementation_plan\.md$/.test(file)) geminiPlanFile = file;
      emit({ t: "tool", name: s.tool_name, detail: toolDetail(p) });
    }
  } else if (m.event === "result") {
    const r = m.result ?? {};
    if (!sawText && !live.trim() && r.response) { live = r.response; sawText = true; }
    endText();
    if (!isCompact && geminiPlanFile && fs.existsSync(geminiPlanFile)) emit({ t: "plan", text: fs.readFileSync(geminiPlanFile, "utf8") });
    // Permesso negato e nessuna risposta: senza questo la chat resterebbe vuota.
    const denied = [...new Set((r.denied_actions ?? []).map((a) => a.display_name ?? a.action))];
    if (denied.length && !sawText) emit({ t: "error", text: `Gemini si è fermato: permesso negato per ${denied.join(", ")}. ${mode === "auto" ? "Riprova: se succede ancora, usa Gemini nel terminale." : `In ${mode === "plan" ? "Piano" : "Modifiche"} non può farlo: passa ad Auto (⇧Tab) e rimanda il messaggio.`}` });
    const ok = r.status === "SUCCESS";
    if (!ok) emit({ t: "error", text: clip(r.error ?? r.status ?? "Errore", 2000) });
    const today = new Date().toISOString().slice(0, 10);
    updateQuota((q) => {
      const g = q.gemini?.date === today ? q.gemini : { date: today, tokens: 0, turns: 0 };
      q.gemini = { ...g, tokens: g.tokens + (r.usage?.total_tokens ?? 0), turns: g.turns + 1, at: Date.now() };
    });
    finish({ ok, tokens: r.usage?.total_tokens, context: lastContext || undefined });
  }
}

child.stdout.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    try { agent === "claude" ? onClaude(m) : onGemini(m); } catch (err) { emit({ t: "error", text: "runner: " + err.message }); }
  }
});
child.stderr.on("data", (d) => {
  stderr = (stderr + d).slice(-4000);
  if (agent === "gemini" && /--mode auto is not available/.test(stderr)) try { fs.writeFileSync(noAutoPath, ""); } catch {}
});
child.on("error", (err) => { emit({ t: "error", text: `Non riesco ad avviare ${cmd}: ${err.message}` }); finish({ ok: false }); cleanup(1); });
child.on("close", (code, signal) => {
  if (!finished) {
    if (signal || stopping) emit({ t: "error", text: "Interrotto." });
    else if (code !== 0) emit({ t: "error", text: clip(stderr || `${cmd} è uscito con codice ${code}`, 2000) });
    finish({ ok: code === 0 && !signal, stopped: Boolean(signal) || stopping });
  }
  cleanup(0);
});

function cleanup(code) {
  try { fs.unlinkSync(pidPath); } catch {}
  process.exit(code);
}
const stop = () => { stopping = true; if (!child.killed) child.kill("SIGTERM"); setTimeout(() => child.kill("SIGKILL"), 3000).unref(); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
