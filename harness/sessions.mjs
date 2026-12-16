#!/usr/bin/env node
// Cronologia sessioni di un progetto: Claude Code (~/.claude/projects), Codex
// (~/.codex/sessions), Gemini/agy (~/.gemini/antigravity-cli/conversation_summaries.db)
// e chat di Herdr (data/agent-chat).
// Le sessioni nate da una chat di Herdr compaiono una volta sola, come chat.
//
// Uso: node sessions.mjs <appHome> <cartella> [<cartella> ...]
// Stampa JSON: [{ kind: "chat"|"claude"|"codex"|"gemini", id, folder, title, preview, updated, branch, source }]
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

const [appHome, ...folders] = process.argv.slice(2);
const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
const wanted = new Set(folders.flatMap((f) => [f, real(f)]));
const clip = (s, n = 160) => { s = String(s ?? "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const out = [];

// --- chat di Herdr ---
const chatSessions = new Set();
const chatRoot = path.join(appHome, "data", "agent-chat");
for (const id of fs.existsSync(chatRoot) ? fs.readdirSync(chatRoot) : []) {
  const dir = path.join(chatRoot, id);
  let meta;
  try { meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8")); } catch { continue; }
  const agents = new Set();
  let preview = "";
  try {
    for (const line of fs.readFileSync(path.join(dir, "events.jsonl"), "utf8").split("\n")) {
      if (!line) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.t === "session" && e.id) { chatSessions.add(e.id); agents.add(e.agent); }
      if (e.t === "text") preview = e.text;
    }
  } catch {}
  if (!wanted.has(meta.folder) && !wanted.has(real(meta.folder))) continue;
  out.push({ kind: "chat", id, folder: meta.folder, title: clip(meta.title, 90), preview: clip(preview), updated: meta.updated ?? meta.created ?? 0, agents: [...agents], source: "chat" });
}

// --- Claude Code ---
function readSlice(file, start, len) {
  const fd = fs.openSync(file, "r");
  try { const b = Buffer.alloc(len); const n = fs.readSync(fd, b, 0, len, start); return b.subarray(0, n).toString("utf8"); }
  finally { fs.closeSync(fd); }
}
const userText = (m) => {
  const c = m?.message?.content;
  const text = typeof c === "string" ? c : Array.isArray(c) ? c.filter((x) => x.type === "text").map((x) => x.text).join("\n") : "";
  if (!text.trim() || /^\s*</.test(text) || m.isMeta) return null; // comandi, promemoria di sistema
  return text;
};
const encode = (p) => p.replace(/[^a-zA-Z0-9]/g, "-");
const projects = path.join(os.homedir(), ".claude", "projects");
const allDirs = fs.existsSync(projects) ? fs.readdirSync(projects) : [];
// Claude accorcia i nomi lunghi: primi 200 caratteri + "-<codice>". Lì controllo la cwd di ogni sessione.
const claudeDirs = new Map();
for (const f of wanted) {
  const enc = encode(f);
  if (enc.length <= 200) { if (allDirs.includes(enc)) claudeDirs.set(enc, false); }
  else for (const d of allDirs) if (d.startsWith(enc.slice(0, 200) + "-")) claudeDirs.set(d, true);
}
for (const [dirName, checkCwd] of claudeDirs) {
  const dir = path.join(projects, dirName);
  const f = folders[0];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".jsonl")) continue;
    const id = name.slice(0, -6);
    if (chatSessions.has(id)) continue;
    const file = path.join(dir, name);
    const st = fs.statSync(file);
    const head = readSlice(file, 0, Math.min(st.size, 262144)).split("\n");
    const tail = st.size > 262144 ? readSlice(file, st.size - 262144, 262144).split("\n").slice(1) : head;
    let first = null, cwd = null, branch = null, entry = null, title = null, last = null;
    for (const l of head) {
      if (!l.startsWith("{")) continue;
      let m; try { m = JSON.parse(l); } catch { continue; }
      cwd ??= m.cwd ?? null; branch ??= m.gitBranch ?? null; entry ??= m.entrypoint ?? null;
      if (m.type === "user" && !first && !m.isSidechain) first = userText(m);
      if (first && cwd) break;
    }
    for (const l of tail) {
      if (!l.startsWith("{")) continue;
      let m; try { m = JSON.parse(l); } catch { continue; }
      if (m.type === "custom-title" && m.customTitle) title = m.customTitle;
      else if (m.type === "ai-title" && m.aiTitle && !title) title = m.aiTitle;
      else if (m.type === "summary" && m.summary && !title) title = m.summary;
      else if (m.type === "last-prompt" && m.lastPrompt) last = m.lastPrompt;
      else if (m.type === "user" && !m.isSidechain) { const t = userText(m); if (t) last = t; }
      if (m.gitBranch) branch = m.gitBranch;
      if (m.entrypoint) entry = m.entrypoint;
      if (m.cwd && !cwd) cwd = m.cwd;
    }
    if (!first && !last) continue; // sessione vuota
    if (checkCwd && !(cwd && (wanted.has(cwd) || wanted.has(real(cwd))))) continue;
    const source = /desktop/i.test(entry ?? "") ? "app Claude" : /sdk/i.test(entry ?? "") ? "script" : "terminale";
    out.push({ kind: "claude", id, folder: cwd ?? f, title: clip(title ?? first ?? last, 90), preview: clip(last && last !== first ? last : ""), updated: st.mtimeMs, branch, source });
  }
}

// --- Gemini / agy ---
const db = path.join(os.homedir(), ".gemini", "antigravity-cli", "conversation_summaries.db");
if (fs.existsSync(db)) {
  try {
    const rows = JSON.parse(execFileSync("/usr/bin/sqlite3", ["-json", db,
      "select conversation_id id, title, preview, step_count, last_modified_time, workspace_uris, parent_conversation_id parent from conversation_summaries"], { encoding: "utf8", maxBuffer: 64 << 20 }) || "[]");
    for (const r of rows) {
      if (r.parent || chatSessions.has(r.id)) continue;
      let uris = [];
      try { uris = JSON.parse(r.workspace_uris); } catch {}
      const folder = uris.map((u) => decodeURIComponent(u.replace(/^file:\/\//, ""))).find((p) => wanted.has(p) || wanted.has(real(p)));
      if (!folder) continue;
      const preview = String(r.preview ?? "").replace(/^\/(plan|auto)\s+/, "");
      out.push({ kind: "gemini", id: r.id, folder, title: clip(r.title || preview, 90), preview: "", updated: Date.parse(r.last_modified_time.replace(" ", "T").replace(/\.(\d{3})\d*/, ".$1")) || 0, steps: r.step_count, source: "terminale" });
    }
  } catch {}
}

// --- Codex ---
function walkJsonl(dir, acc = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJsonl(full, acc);
    else if (ent.isFile() && ent.name.endsWith(".jsonl")) acc.push(full);
  }
  return acc;
}
const codexRoot = path.join(os.homedir(), ".codex");
const codexSessionsDir = path.join(codexRoot, "sessions");
if (fs.existsSync(codexSessionsDir)) {
  const codexTitles = new Map();
  try {
    const idxPath = path.join(codexRoot, "session_index.jsonl");
    if (fs.existsSync(idxPath)) {
      for (const line of fs.readFileSync(idxPath, "utf8").split("\n")) {
        if (!line.startsWith("{")) continue;
        try {
          const r = JSON.parse(line);
          if (r.id && r.thread_name) codexTitles.set(r.id, r.thread_name);
        } catch {}
      }
    }
  } catch {}
  const codexMsgText = (payload) => {
    const content = payload?.content;
    const text = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.filter((x) => x && (x.type === "input_text" || x.type === "text")).map((x) => x.text ?? "").join("\n")
        : "";
    if (!text.trim() || /^\s*<(?:environment_context|permissions|AGENTS|INSTRUCTIONS|user_instructions)/i.test(text)) return null;
    return text;
  };
  for (const file of walkJsonl(codexSessionsDir)) {
    let st;
    try { st = fs.statSync(file); } catch { continue; }
    if (!st.size) continue;
    let head, tail;
    try {
      head = readSlice(file, 0, Math.min(st.size, 262144)).split("\n");
      tail = st.size > 262144 ? readSlice(file, st.size - 262144, 262144).split("\n").slice(1) : head;
    } catch { continue; }
    let id = null, cwd = null, branch = null, originator = null, first = null, last = null;
    for (const l of head) {
      if (!l.startsWith("{")) continue;
      let m; try { m = JSON.parse(l); } catch { continue; }
      if (m.type === "session_meta" && m.payload) {
        id ??= m.payload.id ?? null;
        cwd ??= m.payload.cwd ?? null;
        branch ??= m.payload.git?.branch ?? null;
        originator ??= m.payload.originator ?? m.payload.source ?? null;
      } else if (m.type === "turn_context" && m.payload) {
        cwd ??= m.payload.cwd ?? null;
      } else if (m.type === "event_msg" && m.payload?.type === "user_message" && !first) {
        const msg = String(m.payload.message ?? "").trim();
        if (msg) first = msg;
      } else if (m.type === "response_item" && m.payload?.type === "message" && m.payload?.role === "user" && !first) {
        const t = codexMsgText(m.payload);
        if (t) first = t;
      }
      if (id && cwd && first) break;
    }
    if (!id) {
      const mId = path.basename(file).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
      id = mId ? mId[1] : path.basename(file, ".jsonl");
    }
    if (!id || chatSessions.has(id)) continue;
    if (!cwd || (!wanted.has(cwd) && !wanted.has(real(cwd)))) continue;
    for (const l of tail) {
      if (!l.startsWith("{")) continue;
      let m; try { m = JSON.parse(l); } catch { continue; }
      if (m.type === "event_msg" && m.payload?.type === "user_message") {
        const msg = String(m.payload.message ?? "").trim();
        if (msg) last = msg;
      } else if (m.type === "response_item" && m.payload?.type === "message" && m.payload?.role === "user") {
        const t = codexMsgText(m.payload);
        if (t) last = t;
      } else if (m.type === "session_meta" && m.payload?.git?.branch) {
        branch = m.payload.git.branch;
      }
    }
    const title = codexTitles.get(id) ?? first ?? last;
    if (!title) continue;
    const source = /vscode|desktop|app/i.test(originator ?? "") ? "app Codex" : /exec/i.test(originator ?? "") ? "script" : "terminale";
    out.push({ kind: "codex", id, folder: cwd, title: clip(title, 90), preview: clip(last && last !== first ? last : ""), updated: st.mtimeMs, branch, source });
  }
}

out.sort((a, b) => b.updated - a.updated);
process.stdout.write(JSON.stringify(out));
