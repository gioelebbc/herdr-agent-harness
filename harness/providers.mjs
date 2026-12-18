// Astrazione provider per Claude Code, OpenAI Codex e Gemini (Antigravity CLI, agy).
// Costruzione comandi, parsing JSONL unificato e rilevamento rate limit.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SUPPORTED_AGENTS = ["claude", "codex", "gemini"];

export const AGENT_NAMES = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
};

const MODES = {
  claude: { plan: "plan", edits: "acceptEdits", auto: "bypassPermissions" },
  gemini: { plan: "plan", edits: "accept-edits", auto: "auto" },
};

// Comandi di terminale che leggono e basta: consentiti anche in Piano e Modifiche (e quindi nei
// round del Confronto, che girano in Piano). Vale per Claude: Gemini ha tutti i permessi sempre.
const READ_ONLY_COMMANDS = [
  "ls", "pwd", "cat", "head", "tail", "wc", "grep", "tree", "stat", "du", "file",
  "git status", "git log", "git diff", "git show", "git branch", "git ls-files", "git rev-parse", "git remote -v",
];

const CLAUDE_ALLOW = {
  plan: ["Read", "Glob", "Grep", "LS", "WebFetch", "WebSearch", ...READ_ONLY_COMMANDS.map((c) => `Bash(${c}:*)`)],
  edits: ["Read", "Glob", "Grep", "LS", "WebFetch", "WebSearch", "Edit", "MultiEdit", "Write", "NotebookEdit", ...READ_ONLY_COMMANDS.map((c) => `Bash(${c}:*)`)],
  auto: [],
};

// Gemini lavora libero in ogni modalità (scelta dell'utente): stessi permessi di Auto anche in
// Piano e Modifiche. La modalità di agy (--mode plan/accept-edits) resta quella scelta.
const GEMINI_FULL = ["read_file(*)", "read_url(*)", "write_file(*)", "command(*)", "execute_url(*)", "mcp(*)"];
const GEMINI_ALLOW = {
  plan: GEMINI_FULL,
  edits: GEMINI_FULL,
  auto: GEMINI_FULL,
};

export function clip(s, n = 180) {
  s = String(s ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

export function toolDetail(input, cwd = "", rawCwd = cwd) {
  if (!input || typeof input !== "object") return "";
  if (Array.isArray(input.steps)) {
    return clip(
      input.steps
        .map((s) => (s.status === "done" ? "✓ " : s.status === "in_progress" ? "▸ " : "· ") + (s.title ?? ""))
        .join("   "),
      220,
    );
  }
  if (Array.isArray(input.todos)) {
    return clip(
      input.todos
        .map((s) => (s.status === "completed" ? "✓ " : s.status === "in_progress" ? "▸ " : "· ") + (s.content ?? ""))
        .join("   "),
      220,
    );
  }
  for (const k of [
    "command",
    "CommandLine",
    "file_path",
    "FilePath",
    "Path",
    "path",
    "TargetFile",
    "AbsolutePath",
    "pattern",
    "Query",
    "query",
    "url",
    "Url",
    "description",
    "prompt",
  ]) {
    if (input[k]) {
      let val = String(input[k]).replace(/^file:\/\//, "");
      if (cwd) val = val.replace(cwd + "/", "");
      if (rawCwd && rawCwd !== cwd) val = val.replace(rawCwd + "/", "");
      return clip(val);
    }
  }
  return clip(JSON.stringify(input), 120);
}

function compareVersionsDesc(a, b) {
  const pa = String(a).split(/[^0-9a-zA-Z]+/);
  const pb = String(b).split(/[^0-9a-zA-Z]+/);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const sa = pa[i] ?? "";
    const sb = pb[i] ?? "";
    if (sa === sb) continue;
    const na = /^\d+$/.test(sa) ? Number(sa) : NaN;
    const nb = /^\d+$/.test(sb) ? Number(sb) : NaN;
    if (!Number.isNaN(na) && !Number.isNaN(nb)) return nb - na;
    return sb.localeCompare(sa);
  }
  return 0;
}

function defaultIsExecutable(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Risolve il binario `codex` nell'ordine:
 * 1. `codex` in PATH
 * 2. `/Applications/Codex.app/Contents/Resources/codex`
 * 3. Ultima estensione VS Code `~/.vscode/extensions/openai.chatgpt-* /bin/* /codex`
 * 4. Fallback `"codex"`
 */
export function resolveCodexBin({
  env = process.env,
  homedir = os.homedir(),
  isExecutable = defaultIsExecutable,
  readdirSync = fs.readdirSync,
  arch = process.arch,
} = {}) {
  const pathEnv = env?.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, "codex");
    if (isExecutable(candidate)) return candidate;
  }

  const appBin = "/Applications/Codex.app/Contents/Resources/codex";
  if (isExecutable(appBin)) return appBin;

  const extRoot = path.join(homedir, ".vscode", "extensions");
  try {
    const exts = readdirSync(extRoot)
      .filter((name) => name.startsWith("openai.chatgpt-"))
      .sort(compareVersionsDesc);
    const preferArch = arch === "arm64" ? /(arm64|aarch64)/i : /(x64|x86_64|amd64)/i;
    for (const ext of exts) {
      const binDir = path.join(extRoot, ext, "bin");
      let platforms = [];
      try {
        platforms = readdirSync(binDir);
      } catch {
        continue;
      }
      platforms.sort((a, b) => Number(preferArch.test(b)) - Number(preferArch.test(a)));
      for (const plat of platforms) {
        const candidate = path.join(binDir, plat, "codex");
        if (isExecutable(candidate)) return candidate;
      }
    }
  } catch {}

  return "codex";
}

function parseTimestampValue(v) {
  if (v == null) return null;
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v <= 0) return null;
    return v < 1e12 ? v * 1000 : v;
  }
  if (typeof v === "string") {
    const t = v.trim();
    if (!t) return null;
    if (/^\d+(?:\.\d+)?$/.test(t)) {
      const n = Number(t);
      if (!Number.isFinite(n) || n <= 0) return null;
      return n < 1e12 ? n * 1000 : n;
    }
    const ms = Date.parse(t);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  return null;
}

function parseDurationMs(fragment) {
  let total = 0;
  let matched = false;
  const re = /(\d+)\s*(d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:utes?|s)?)?|s(?:ec(?:onds?|s)?)?)\b/gi;
  let m;
  while ((m = re.exec(fragment))) {
    const n = Number(m[1]);
    const unit = m[2][0].toLowerCase();
    if (!Number.isFinite(n) || n <= 0) continue;
    matched = true;
    if (unit === "d") total += n * 24 * 60 * 60 * 1000;
    else if (unit === "h") total += n * 60 * 60 * 1000;
    else if (unit === "m") total += n * 60 * 1000;
    else if (unit === "s") total += n * 1000;
  }
  return matched ? total : null;
}

function parseResetFromText(text, now) {
  if (!text) return null;

  // 1. Timestamp ISO-8601 esplicito
  const iso = text.match(/\b(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\b/);
  if (iso) {
    const ms = Date.parse(iso[1]);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }

  // 2. Durata relativa ("try again in 12 minutes", "in 2h 15m", "retry after 45s", "resets in 1 hour 30 min")
  const relPatterns = [
    /(?:try\s+again|retry|resets?|available|wait|cooldown|back)\s+(?:in\s+|after\s+)?((?:\d+\s*(?:d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:utes?|s)?)?|s(?:ec(?:onds?|s)?)?)\b[\s,]*(?:and\s+)?)+)/i,
    /\bin\s+((?:\d+\s*(?:d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:utes?|s)?)?|s(?:ec(?:onds?|s)?)?)\b[\s,]*(?:and\s+)?)+)/i,
  ];
  for (const re of relPatterns) {
    const m = text.match(re);
    if (m) {
      const dur = parseDurationMs(m[1]);
      if (dur && dur > 0) return now + dur;
    }
  }

  // 3. Orario del tipo "resets at 21:00 UTC" o "resets at 5:30 PM"
  const clock = text.match(/resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*(UTC|GMT))?\b/i);
  if (clock) {
    let hour = Number(clock[1]);
    const min = Number(clock[2] ?? 0);
    const ampm = clock[3]?.toLowerCase();
    const isUtc = Boolean(clock[4]);
    if (ampm === "pm" && hour < 12) hour += 12;
    else if (ampm === "am" && hour === 12) hour = 0;
    if (hour >= 0 && hour <= 23 && min >= 0 && min <= 59) {
      const d = new Date(now);
      if (isUtc) {
        d.setUTCHours(hour, min, 0, 0);
        if (d.getTime() <= now) d.setUTCDate(d.getUTCDate() + 1);
      } else {
        d.setHours(hour, min, 0, 0);
        if (d.getTime() <= now) d.setDate(d.getDate() + 1);
      }
      return d.getTime();
    }
  }

  return null;
}

const RATE_LIMIT_PATTERNS = [
  /(?:http|status|code|error|response)[\s:=]*429\b/i,
  /\b429\s+(?:too\s+many|rate|quota|resource)/i,
  /rate[\s_-]*limit(?:ed|s|\s+exceeded|\s+reached)?/i,
  /usage[\s_-]*limit(?:\s+reached|\s+exceeded)?/i,
  /quota[\s_-]*(?:exceeded|exhausted|reached|limit)/i,
  /too\s+many\s+requests/i,
  /hit\s+(?:your|the)\s+(?:\w+\s+)?limit/i,
  /(?:reached|exceeded)\s+(?:your|the)\s+(?:\w+\s+)?limit/i,
  /RESOURCE_EXHAUSTED/i,
  /(?:over|at|out\s+of|insufficient|no)\s+capacity|model\s+capacity\s+exhausted|capacity\s+(?:limit|exhausted|exceeded|reached)/i,
  /\bcapacity\b.*\b(?:retry|try\s+again|later|exhausted|limit|429)\b/i,
];

/**
 * Rileva errori/eventi di rate limit per Claude, Codex e Gemini.
 */
export function detectRateLimit(agent, text = "", rawEvent = null, now = Date.now()) {
  let limited = false;
  let resetsAt = null;
  const reasonParts = [];

  if (rawEvent && typeof rawEvent === "object") {
    // Claude structured rate_limit_event
    if (rawEvent.type === "rate_limit_event") {
      const info = rawEvent.rate_limit_info ?? {};
      if (info.status === "rejected") {
        limited = true;
        const r = parseTimestampValue(info.resetsAt);
        if (r) resetsAt = Math.max(resetsAt ?? 0, r);
        reasonParts.push(info.reason ?? "rate_limit_event rejected");
      }
      const windows = info.unifiedWindows ?? {};
      for (const k of ["five_hour", "seven_day"]) {
        const w = windows[k];
        if (w?.status === "rejected") {
          limited = true;
          const r = parseTimestampValue(w.resetsAt);
          if (r) resetsAt = Math.max(resetsAt ?? 0, r);
          reasonParts.push(`${k} rejected`);
        }
      }
    }

    // Structured HTTP 429 / rate_limit_exceeded
    const status = rawEvent.status ?? rawEvent.statusCode ?? rawEvent.code ?? rawEvent.error?.status ?? rawEvent.error?.code;
    if (status === 429 || status === "429" || status === "rate_limit_exceeded" || status === "RESOURCE_EXHAUSTED") {
      limited = true;
      reasonParts.push(String(status));
    }

    const rawReset = parseTimestampValue(
      rawEvent.resetsAt ?? rawEvent.resets_at ?? rawEvent.error?.resetsAt ?? rawEvent.error?.resets_at,
    );
    if (rawReset) resetsAt = Math.max(resetsAt ?? 0, rawReset);

    const rawMsg = rawEvent.message ?? rawEvent.error?.message ?? rawEvent.result ?? "";
    if (typeof rawMsg === "string" && rawMsg.trim()) reasonParts.push(rawMsg.trim());
  }

  const textStr = String(text ?? "").trim();
  const combined = [textStr, ...reasonParts].filter(Boolean).join(" | ");

  if (!limited && combined) {
    for (const re of RATE_LIMIT_PATTERNS) {
      if (re.test(combined)) {
        limited = true;
        break;
      }
    }
  }

  if (limited && !resetsAt && combined) {
    resetsAt = parseResetFromText(combined, now);
  }

  return {
    limited,
    resetsAt: resetsAt && Number.isFinite(resetsAt) ? resetsAt : null,
    reason: limited ? clip(textStr || reasonParts.join("; ") || `${agent || "agent"} rate limit`, 240) : "",
  };
}

function mcpNamesIn(cwd, relPath) {
  if (!cwd) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(cwd, relPath), "utf8"));
    return Object.keys(parsed?.mcpServers ?? {});
  } catch {
    return [];
  }
}

// Modello ed effort scelti nella chat: solo nomi semplici (lettere, cifre, . _ -), niente altro.
export const EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max", "ultra"];
export function cleanModelSpec(spec) {
  const model = typeof spec?.model === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(spec.model) ? spec.model : null;
  const effort = typeof spec?.effort === "string" && EFFORT_LEVELS.includes(spec.effort) ? spec.effort : null;
  return { model, effort };
}

function runOf(programs, key, fallback) {
  const r = programs?.[key]?.run;
  return Array.isArray(r) && r.length ? r : [fallback];
}

/**
 * Costruisce `{ cmd, argv, stdin }` per Claude, Codex o Gemini.
 */
export function buildInvocation({
  agent,
  mode = "plan",
  prompt = "",
  session = null,
  cwd,
  rawCwd = cwd,
  addDirs = [],
  images = [],
  programs = {},
  noAutoPath = null,
  model: rawModel = null,
  effort: rawEffort = null,
} = {}) {
  // Gemini: l'effort è nel nome del modello (gemini-4-neon-high), la chat passa già l'id completo.
  const { model, effort } = cleanModelSpec({ model: rawModel, effort: rawEffort });
  const effectiveMode = ["plan", "edits", "auto"].includes(mode) ? mode : "plan";
  const extraDirs = (Array.isArray(addDirs) ? addDirs : []).filter(Boolean);
  const imageList = (Array.isArray(images) ? images : []).filter(Boolean);

  if (agent === "claude") {
    const [cmd, ...pre] = runOf(programs, "claude", "claude");
    const argv = [
      ...pre,
      "-p",
      prompt,
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-mode",
      MODES.claude[effectiveMode],
    ];
    if (session) argv.push("--resume", session);
    if (model) argv.push("--model", model);
    if (effort && effort !== "none" && effort !== "ultra") argv.push("--effort", effort);
    for (const d of extraDirs) argv.push("--add-dir", d);
    const mcp = effectiveMode === "plan" ? [] : mcpNamesIn(cwd, ".mcp.json");
    const allowed = [...CLAUDE_ALLOW[effectiveMode], ...mcp.map((n) => `mcp__${n}`)];
    if (allowed.length) argv.push("--allowedTools", allowed.join(","));
    return { cmd, argv, stdin: null };
  }

  if (agent === "gemini") {
    const [cmd, ...pre] = runOf(programs, "gemini", "agy");
    let geminiMode = MODES.gemini[effectiveMode];
    if (effectiveMode === "auto" && noAutoPath && fs.existsSync(noAutoPath)) {
      geminiMode = "accept-edits";
    }
    const argv = [...pre, "-p", prompt, "--output-format", "stream-json", "--mode", geminiMode];
    if (session) argv.push("--conversation", session);
    // Va dopo quello del wrapper (agyn): agy usa l'ultimo --model.
    if (model) argv.push("--model", model);
    for (const d of extraDirs) argv.push("--add-dir", d);
    const mcp = mcpNamesIn(cwd, ".agents/plugins/progetto/mcp_config.json");
    const allow = [...GEMINI_ALLOW[effectiveMode], ...mcp.map((n) => `mcp(progetto_${n}/*)`)];
    argv.push("--dangerously-skip-permissions");
    if (allow.length) argv.push("--settings", JSON.stringify({ permissions: { allow } }));
    return { cmd, argv, stdin: null };
  }

  if (agent === "codex") {
    let [cmd, ...pre] = runOf(programs, "codex", "codex");
    if (cmd === "codex") cmd = resolveCodexBin();
    const sandboxFlags =
      effectiveMode === "auto"
        ? ["--dangerously-bypass-approvals-and-sandbox"]
        : effectiveMode === "edits"
          ? ["-s", "workspace-write"]
          : ["-s", "read-only"];
    const addDirFlags = extraDirs.flatMap((d) => ["--add-dir", d]);
    const imageFlags = imageList.flatMap((img) => ["-i", img]);
    const modelFlags = [
      ...(model ? ["-m", model] : []),
      ...(effort ? ["-c", `model_reasoning_effort=${effort}`] : []),
    ];

    let argv;
    if (session) {
      // `codex exec` accetta -C, -s e --add-dir PRIMA del sottocomando `resume`,
      // mentre `resume` accetta --json, -i <FILE>, <SESSION_ID> e `-` (stdin).
      argv = [
        ...pre,
        "exec",
        ...(cwd ? ["-C", cwd] : []),
        ...sandboxFlags,
        ...modelFlags,
        ...addDirFlags,
        "resume",
        "--json",
        ...imageFlags,
        session,
        "-",
      ];
    } else {
      // Quando `-i <FILE>...` è presente, `--` impedisce a clap di inglobare `-` come immagine.
      argv = [
        ...pre,
        "exec",
        "--json",
        ...(cwd ? ["-C", cwd] : []),
        ...sandboxFlags,
        ...modelFlags,
        ...addDirFlags,
        ...imageFlags,
        ...(imageFlags.length ? ["--"] : []),
        "-",
      ];
    }
    return { cmd, argv, stdin: prompt };
  }

  throw new Error(`Agente sconosciuto: ${agent}`);
}

const contextOfClaude = (u) =>
  (u?.input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0);

function stripCwd(str, cwd, rawCwd) {
  let out = String(str ?? "").replace(/^file:\/\//, "");
  if (cwd) out = out.replace(cwd + "/", "");
  if (rawCwd && rawCwd !== cwd) out = out.replace(rawCwd + "/", "");
  return out;
}

/**
 * Crea un parser di messaggi JSONL per `claude`, `codex` o `gemini`.
 */
export function createParser(agent, hooks = {}) {
  const mode = hooks.mode ?? "plan";
  const isCompact = Boolean(hooks.isCompact);
  const cwd = hooks.cwd ?? "";
  const rawCwd = hooks.rawCwd ?? cwd;

  if (agent === "claude") {
    let lastContext = 0;
    let claudePlanFile = null;
    return function parseClaude(m) {
      if (!m || typeof m !== "object") return;
      if (m.type === "rate_limit_event") {
        const w = m.rate_limit_info?.unifiedWindows ?? {};
        const windows = {};
        for (const k of ["five_hour", "seven_day"]) {
          if (w[k]) {
            windows[k] = {
              utilization: w[k].utilization,
              resetsAt: w[k].resetsAt,
              status: w[k].status,
            };
          }
        }
        if (Object.keys(windows).length) hooks.onUsage?.({ tokens: 0, windows });
        const rl = detectRateLimit("claude", "", m);
        if (rl.limited) hooks.onRateLimit?.(rl);
        return;
      }

      if (m.type === "assistant" && !m.parent_tool_use_id && m.message?.usage) {
        lastContext = Math.max(contextOfClaude(m.message.usage), 0) || lastContext;
      }

      if (m.type === "system" && m.subtype === "init") {
        if (!isCompact) hooks.onSession?.({ id: m.session_id, model: m.model });
        return;
      }

      if (m.type === "stream_event") {
        const ev = m.event;
        if (ev?.type === "content_block_delta" && ev.delta?.type === "text_delta" && ev.delta.text) {
          hooks.onTextDelta?.(ev.delta.text);
        }
        return;
      }

      if (m.type === "assistant" && !m.parent_tool_use_id) {
        for (const c of m.message?.content ?? []) {
          if (c.type === "text") {
            hooks.onTextDone?.(c.text);
          } else if (c.type === "tool_use") {
            if (c.name === "ExitPlanMode" && c.input?.plan) {
              hooks.onPlan?.(c.input.plan);
            } else {
              const fp = c.input?.file_path ?? "";
              if (mode === "plan" && c.name === "Write" && /\/\.claude\/plans\/[^/]+\.md$/.test(fp)) {
                claudePlanFile = fp;
              }
              hooks.onTool?.({ name: c.name, detail: toolDetail(c.input, cwd, rawCwd), input: c.input });
            }
          }
        }
        return;
      }

      if (m.type === "result") {
        if (!isCompact && claudePlanFile && fs.existsSync(claudePlanFile)) {
          try {
            hooks.onPlan?.(fs.readFileSync(claudePlanFile, "utf8"));
          } catch {}
        }
        const tokens = (m.usage?.input_tokens ?? 0) + (m.usage?.output_tokens ?? 0);
        if (m.is_error) {
          const errStr = String(m.result ?? "");
          const rl = detectRateLimit("claude", errStr, m);
          if (rl.limited) hooks.onRateLimit?.(rl);
          if (m.result) hooks.onError?.(clip(m.result, 2000));
        }
        if (tokens > 0) hooks.onUsage?.({ tokens, context: lastContext || undefined });
        hooks.onDone?.({ ok: !m.is_error, tokens, context: lastContext || undefined });
      }
    };
  }

  if (agent === "gemini") {
    let lastContext = 0;
    let geminiPlanFile = null;
    let live = "";
    let sawText = false;
    return function parseGemini(m) {
      if (!m || typeof m !== "object") return;
      if (m.event === "init") {
        if (!isCompact) hooks.onSession?.({ id: m.conversation_id, model: m.init?.model });
        return;
      }
      if (m.event === "step_update") {
        const s = m.step_update ?? {};
        if (s.step_type === "agent_response" && s.usage) {
          lastContext = (s.usage.input_tokens ?? 0) + (s.usage.cache_read_tokens ?? 0) || lastContext;
        }
        if (s.step_type === "agent_response") {
          if (s.text_delta) {
            live += s.text_delta;
            hooks.onTextDelta?.(s.text_delta);
          }
          if (s.state === "DONE") {
            if (live.trim()) {
              sawText = true;
              hooks.onTextDone?.(live.trim());
            }
            live = "";
          }
        } else if (s.step_type === "tool" && s.state === "ACTIVE") {
          const p = s.tool_info?.parameters ?? {};
          const file = p.Path ?? p.TargetFile ?? "";
          if (/implementation_plan\.md$/.test(file)) geminiPlanFile = file;
          hooks.onTool?.({ name: s.tool_name, detail: toolDetail(p, cwd, rawCwd), input: p });
        }
        return;
      }
      if (m.event === "result") {
        const r = m.result ?? {};
        if (!sawText && !live.trim() && r.response) {
          sawText = true;
          hooks.onTextDone?.(String(r.response).trim());
        } else if (live.trim()) {
          sawText = true;
          hooks.onTextDone?.(live.trim());
          live = "";
        }
        if (!isCompact && geminiPlanFile && fs.existsSync(geminiPlanFile)) {
          try {
            hooks.onPlan?.(fs.readFileSync(geminiPlanFile, "utf8"));
          } catch {}
        }
        const denied = [...new Set((r.denied_actions ?? []).map((a) => a.display_name ?? a.action))];
        if (denied.length && !sawText) {
          hooks.onError?.(
            `Gemini si è fermato: permesso negato per ${denied.join(", ")}. ${
              mode === "auto"
                ? "Riprova: se succede ancora, usa Gemini nel terminale."
                : `In ${mode === "plan" ? "Piano" : "Modifiche"} non può farlo: passa ad Auto (⇧Tab) e rimanda il messaggio.`
            }`,
          );
        }
        const ok = r.status === "SUCCESS";
        if (!ok) {
          const errStr = String(r.error ?? r.status ?? "Errore");
          const rl = detectRateLimit("gemini", errStr, r);
          if (rl.limited) hooks.onRateLimit?.(rl);
          hooks.onError?.(clip(errStr, 2000));
        }
        const tokens = r.usage?.total_tokens ?? 0;
        hooks.onUsage?.({ tokens, context: lastContext || undefined });
        hooks.onDone?.({ ok, tokens: r.usage?.total_tokens, context: lastContext || undefined });
      }
    };
  }

  if (agent === "codex") {
    const itemTextById = new Map();
    const emittedTools = new Set();

    const extractAgentText = (item) => {
      if (typeof item.text === "string") return item.text;
      if (Array.isArray(item.content)) {
        return item.content
          .map((c) => (typeof c === "string" ? c : c?.text ?? ""))
          .join("");
      }
      return "";
    };

    return function parseCodex(m) {
      if (!m || typeof m !== "object") return;

      if (m.type === "thread.started") {
        if (!isCompact && m.thread_id) {
          hooks.onSession?.({ id: m.thread_id, model: m.model ?? "codex" });
        }
        return;
      }

      if (m.type === "item.started" || m.type === "item.updated" || m.type === "item.completed") {
        const item = m.item ?? {};
        const itemId = item.id ?? null;
        const kind = item.type;

        if (kind === "agent_message") {
          const text = extractAgentText(item);
          if (m.type === "item.completed") {
            if (itemId) itemTextById.delete(itemId);
            if (text.trim()) hooks.onTextDone?.(text.trim());
          } else if (text) {
            const prev = itemId ? itemTextById.get(itemId) ?? "" : "";
            const delta = text.startsWith(prev) ? text.slice(prev.length) : text;
            if (itemId) itemTextById.set(itemId, text);
            if (delta) hooks.onTextDelta?.(delta);
          }
          return;
        }

        if (kind === "command_execution") {
          if (itemId && emittedTools.has(itemId)) return;
          if (itemId) emittedTools.add(itemId);
          hooks.onTool?.({
            name: "Bash",
            detail: toolDetail({ command: item.command ?? "" }, cwd, rawCwd),
            input: item,
          });
          return;
        }

        if (kind === "file_change") {
          const changes = Array.isArray(item.changes) ? item.changes : [];
          // In `item.started`, `changes` potrebbe essere ancora vuoto: aspetta `item.completed` in quel caso
          if (m.type === "item.started" && changes.length === 0) return;
          if (itemId && emittedTools.has(itemId)) return;
          if (itemId) emittedTools.add(itemId);
          const detail = changes.length
            ? clip(
                changes
                  .map((c) => {
                    const p = stripCwd(c.path ?? "", cwd, rawCwd);
                    return c.kind ? `${c.kind}: ${p}` : p;
                  })
                  .join(", "),
                180,
              )
            : toolDetail(item, cwd, rawCwd);
          hooks.onTool?.({ name: "FileChange", detail, input: item });
          return;
        }

        if (kind === "mcp_tool_call") {
          if (itemId && emittedTools.has(itemId)) return;
          if (itemId) emittedTools.add(itemId);
          const name = item.server && item.tool ? `mcp:${item.server}/${item.tool}` : item.tool ?? item.name ?? "MCP";
          const detail = toolDetail(item.arguments ?? item.input ?? item, cwd, rawCwd);
          hooks.onTool?.({ name, detail, input: item.arguments ?? item });
          return;
        }

        if (kind === "web_search") {
          if (itemId && emittedTools.has(itemId)) return;
          if (itemId) emittedTools.add(itemId);
          hooks.onTool?.({ name: "WebSearch", detail: clip(item.query ?? "", 180), input: item });
          return;
        }

        if (kind === "reasoning") {
          if (m.type === "item.completed" && item.text) hooks.onReasoning?.(item.text);
          return;
        }

        return;
      }

      if (m.type === "turn.completed") {
        const u = m.usage ?? {};
        const inputTok = Number(u.input_tokens ?? 0) || 0;
        const cachedTok = Number(u.cached_input_tokens ?? 0) || 0;
        const outputTok = Number(u.output_tokens ?? 0) || 0;
        const tokens = Number(u.total_tokens ?? inputTok + outputTok) || 0;
        const context = inputTok + cachedTok || undefined;
        hooks.onUsage?.({ tokens, context });
        hooks.onDone?.({ ok: true, tokens, context });
        return;
      }

      if (m.type === "turn.failed") {
        const errStr = String(m.error?.message ?? m.message ?? "Codex turn failed");
        const rl = detectRateLimit("codex", errStr, m);
        if (rl.limited) hooks.onRateLimit?.(rl);
        hooks.onError?.(clip(errStr, 2000));
        hooks.onDone?.({ ok: false });
        return;
      }

      if (m.type === "error") {
        const errStr = String(m.message ?? m.error?.message ?? "Codex error");
        const rl = detectRateLimit("codex", errStr, m);
        if (rl.limited) hooks.onRateLimit?.(rl);
        hooks.onError?.(clip(errStr, 2000));
      }
    };
  }

  throw new Error(`Agente sconosciuto: ${agent}`);
}
