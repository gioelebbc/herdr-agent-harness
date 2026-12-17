// Logica di compattazione del contesto (manuale e automatica) per agent-chat.
// Modulo puro senza dipendenze da Herdr, cosi e testabile direttamente con node --test.

export const DEFAULT_COMPACT_AT = {
  claude: 120000,
  codex: 150000,
  gemini: 250000,
};

export const DEFAULT_AGENT_NAMES = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
};

export const DEFAULT_CHAT_CONFIG = {
  agents: ["claude", "codex", "gemini"],
  defaultAgent: "claude",
  defaultMode: "auto",
  fallbackOrder: ["claude", "codex", "gemini"],
  autoSwap: true,
  waitReset: false,
  collabMode: "single",
  autoCompact: true,
  compactAt: { ...DEFAULT_COMPACT_AT },
};

export const VALID_CHAT_MODES = ["plan", "edits", "auto"];
export const VALID_COLLAB_MODES = ["single", "discuss", "review"];

const SOFT_5H_BUDGET = {
  claude: 1_000_000,
  codex: 1_500_000,
  gemini: 2_000_000,
};

export const COMPACT_PROMPT = [
  "Riassumi questa conversazione in un handoff compatto e fedele in italiano,",
  "per ripartire da una sessione nuova senza perdere il filo.",
  "Includi solo cio che serve per continuare il lavoro:",
  "1. Obiettivo corrente e stato di avanzamento.",
  "2. Decisioni prese, vincoli e preferenze emerse.",
  "3. File letti o modificati (con percorsi) e risultati di test/comandi rilevanti.",
  "4. Problemi aperti e prossimo passo immediato.",
  "Niente convenevoli, niente codice lungo: massimo ~600 parole, in Markdown chiaro.",
].join(" ");

export function compactThreshold(config, agent) {
  if (config?.autoCompact === false) return 0;
  const raw = config?.compactAt;
  if (typeof raw === "number") return raw > 0 ? Math.floor(raw) : 0;
  if (raw && typeof raw === "object" && Object.prototype.hasOwnProperty.call(raw, agent)) {
    const v = raw[agent];
    return typeof v === "number" && v > 0 ? Math.floor(v) : 0;
  }
  return DEFAULT_COMPACT_AT[agent] ?? 120000;
}

export function isAutoCompactEnabled(config, agent) {
  return compactThreshold(config, agent) > 0;
}

export function mergeChatConfig(defaults, globalConfig, projectConfig) {
  const base = {
    ...DEFAULT_CHAT_CONFIG,
    ...(defaults && typeof defaults === "object" ? defaults : {}),
  };
  const merged = {
    ...base,
    ...(globalConfig && typeof globalConfig === "object" ? globalConfig : {}),
    ...(projectConfig && typeof projectConfig === "object" ? projectConfig : {}),
  };
  if (typeof globalConfig?.autoCompact === "boolean") {
    merged.autoCompact = globalConfig.autoCompact;
  }
  if (typeof globalConfig?.autoSwap === "boolean") {
    merged.autoSwap = globalConfig.autoSwap;
  }
  if (typeof globalConfig?.waitReset === "boolean") {
    merged.waitReset = globalConfig.waitReset;
  }
  if (typeof globalConfig?.defaultAgent === "string" && globalConfig.defaultAgent) {
    merged.defaultAgent = globalConfig.defaultAgent;
  }
  if (typeof globalConfig?.defaultMode === "string" && globalConfig.defaultMode) {
    merged.defaultMode = globalConfig.defaultMode;
  }
  if (!Array.isArray(merged.agents) || !merged.agents.length) {
    merged.agents = [...DEFAULT_CHAT_CONFIG.agents];
  }
  if (!Array.isArray(merged.fallbackOrder) || !merged.fallbackOrder.length) {
    merged.fallbackOrder = [...DEFAULT_CHAT_CONFIG.fallbackOrder];
  }
  if (!["single", "discuss", "review"].includes(merged.collabMode)) {
    merged.collabMode = "single";
  }
  return merged;
}

export function resolveChatSelection({
  props = null,
  savedUi = null,
  events = [],
  config = DEFAULT_CHAT_CONFIG,
  allowed = ["claude"],
} = {}) {
  const allowedList = Array.isArray(allowed) && allowed.length ? allowed : ["claude"];
  const validAgent = (a) => a === "auto" || allowedList.includes(a);
  const validMode = (m) => VALID_CHAT_MODES.includes(m);
  const validCollab = (c) => VALID_COLLAB_MODES.includes(c);

  let lastUser = null;
  if (Array.isArray(events)) {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]?.t === "user") {
        lastUser = events[i];
        break;
      }
    }
  }

  const agent = validAgent(savedUi?.agent)
    ? savedUi.agent
    : validAgent(lastUser?.agent)
      ? lastUser.agent
      : validAgent(props?.agent)
        ? props.agent
        : validAgent(config?.defaultAgent)
          ? config.defaultAgent
          : allowedList[0];

  const mode = validMode(savedUi?.mode)
    ? savedUi.mode
    : validMode(lastUser?.mode)
      ? lastUser.mode
      : validMode(props?.mode)
        ? props.mode
        : validMode(config?.defaultMode)
          ? config.defaultMode
          : "auto";

  let collabMode = validCollab(savedUi?.collabMode)
    ? savedUi.collabMode
    : validCollab(lastUser?.collab)
      ? lastUser.collab
      : validCollab(props?.collabMode)
        ? props.collabMode
        : validCollab(config?.collabMode)
          ? config.collabMode
          : "single";
  if (allowedList.length < 2) collabMode = "single";

  let role;
  if (savedUi && Object.prototype.hasOwnProperty.call(savedUi, "role")) {
    role = savedUi.role;
  } else if (lastUser && Object.prototype.hasOwnProperty.call(lastUser, "role")) {
    role = lastUser.role;
  } else if (props && props.role !== undefined) {
    role = props.role;
  } else {
    role = config?.defaultRole ?? null;
  }

  return { agent, mode, collabMode, role };
}

export function patchHarnessJson(rawText, patch) {
  let data = {};
  try {
    const parsed = rawText ? JSON.parse(rawText) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed;
  } catch {}
  const next = { ...data };
  if (patch && typeof patch === "object" && !Array.isArray(patch)) {
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete next[k];
      else next[k] = v;
    }
  }
  return JSON.stringify(next, null, 2) + "\n";
}

export function patchAutoCompactJson(rawText, enabled) {
  return patchHarnessJson(rawText, { autoCompact: Boolean(enabled) });
}

function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function formatClock(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function formatQuotaStatus(quota, agent, now = Date.now()) {
  const entry = quota?.[agent];
  if (!entry || typeof entry !== "object") {
    return { text: "libero", hot: false, blocked: false, blockedUntil: 0 };
  }

  let until = parseTimestampMs(entry.blockedUntil);
  if (agent === "claude") {
    for (const win of [entry.five_hour, entry.seven_day]) {
      if (!win || typeof win !== "object") continue;
      if (win.status === "rejected" || (typeof win.utilization === "number" && win.utilization >= 0.99)) {
        const resets = parseTimestampMs(win.resetsAt);
        if (resets > now) until = Math.max(until, resets);
      }
    }
  }
  if (until > now) {
    return {
      text: `cooldown ${formatClock(until)}`,
      hot: true,
      blocked: true,
      blockedUntil: until,
    };
  }

  const SIX_HOURS = 6 * 3600 * 1000;
  const FIVE_HOURS = 5 * 3600 * 1000;
  if (agent === "claude") {
    const fresh = !entry.at || now - parseTimestampMs(entry.at) < SIX_HOURS;
    if (fresh && typeof entry.five_hour?.utilization === "number") {
      const pct5 = Math.round(entry.five_hour.utilization * 100);
      const u7 = typeof entry.seven_day?.utilization === "number" ? entry.seven_day.utilization : null;
      const hot = entry.five_hour.utilization >= 0.8 || (u7 !== null && u7 >= 0.8);
      const text = u7 !== null && u7 >= 0.8 ? `5h ${pct5}% · 7g ${Math.round(u7 * 100)}%` : `5h ${pct5}%`;
      return { text, hot, blocked: false, blockedUntil: 0 };
    }
    if (fresh && typeof entry.seven_day?.utilization === "number") {
      const pct7 = Math.round(entry.seven_day.utilization * 100);
      return { text: `7g ${pct7}%`, hot: entry.seven_day.utilization >= 0.8, blocked: false, blockedUntil: 0 };
    }
  }

  const recent5h = Array.isArray(entry.recent)
    ? entry.recent.reduce((sum, r) => {
        const at = parseTimestampMs(r?.at);
        const tok = typeof r?.tokens === "number" && r.tokens > 0 ? r.tokens : 0;
        return at && now - at <= FIVE_HOURS ? sum + tok : sum;
      }, 0)
    : 0;
  const budget = SOFT_5H_BUDGET[agent] ?? 1_500_000;
  const hot = recent5h >= budget * 0.8;
  const todayIso = new Date(now).toISOString().slice(0, 10);
  const fmtTok = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

  if (entry.date === todayIso && typeof entry.tokens === "number" && entry.tokens > 0) {
    return { text: `${fmtTok(entry.tokens)} oggi`, hot, blocked: false, blockedUntil: 0 };
  }
  if (recent5h > 0) {
    return { text: `${fmtTok(recent5h)} (5h)`, hot, blocked: false, blockedUntil: 0 };
  }
  return { text: "libero", hot: false, blocked: false, blockedUntil: 0 };
}

export function activeSessions(events) {
  const sessions = {};
  for (const e of events) {
    if (e.t === "session" && e.agent && e.id) sessions[e.agent] = e.id;
    else if (e.t === "compact" && e.agent) delete sessions[e.agent];
  }
  return sessions;
}

export function latestContext(events, agent) {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.agent !== agent) continue;
    if (e.t === "compact") return 0;
    if (e.t === "done" && !e.compact && typeof e.context === "number" && e.context > 0) {
      return e.context;
    }
  }
  return 0;
}

export function shouldAutoCompact(events, agent, config) {
  const limit = compactThreshold(config, agent);
  if (!limit) return false;
  return latestContext(events, agent) >= limit;
}

export function canCompact(events, agent) {
  if (activeSessions(events)[agent]) return true;
  let lastCompact = -1;
  events.forEach((e, i) => {
    if (e.t === "compact" && e.agent === agent) lastCompact = i;
  });
  return events.slice(lastCompact + 1).some((e) => e.t === "user" || e.t === "text" || e.t === "plan");
}

function formatLine(e, agentNames) {
  const name = agentNames[e.agent] ?? e.agent ?? "Agente";
  if (e.t === "user") return `### Utente\n${e.text}`;
  if (e.t === "text") return `### ${name}\n${e.text}`;
  if (e.t === "plan") return `### Piano di ${name}\n${e.text}`;
  if (e.t === "compact") return `### Contesto compattato (${name})\n${e.summary}`;
  if (e.t === "shell") {
    const out = String(e.output ?? "").trim();
    const clipped = out.length > 4000 ? out.slice(0, 1500) + "\n… [output troncato] …\n" + out.slice(-2200) : out;
    const status = e.stopped ? "interrotto" : `uscita ${e.code ?? 0}`;
    return `### Comando terminale eseguito dall'utente\n\`$ ${e.command}\` (${status})\n\`\`\`\n${clipped || "(nessun output)"}\n\`\`\``;
  }
  return null;
}

export function buildContextFor(
  events,
  agent,
  agentNames = DEFAULT_AGENT_NAMES,
  maxChars = 16000,
) {
  if (agent === "auto") {
    let since = -1;
    events.forEach((e, i) => {
      if (e.t === "compact") since = i;
    });
    const lines = [];
    if (since >= 0) lines.push(`### Contesto compattato\n${events[since].summary}`);
    for (const e of events.slice(since + 1)) {
      const line = formatLine(e, agentNames);
      if (line) lines.push(line);
    }
    let text = lines.join("\n\n");
    if (text.length > maxChars) text = "…\n" + text.slice(-maxChars);
    return text;
  }

  let lastDone = -1;
  let lastCompact = -1;
  let lastOwnOut = -1;
  events.forEach((e, i) => {
    if (e.agent !== agent) return;
    if (e.t === "text" || e.t === "plan") lastOwnOut = i;
    else if (e.t === "done" && !e.compact) {
      // Builder + Reviewer: il "done" è a nome del builder ma arriva dopo la review dell'altro
      // agente, che il builder non ha mai letto. Il taglio va al suo ultimo messaggio, così la
      // review entra nel prossimo contesto.
      lastDone = e.collab === "review" && lastOwnOut > lastDone ? lastOwnOut : i;
    } else if (e.t === "compact") lastCompact = i;
  });

  const lines = [];
  if (lastCompact > lastDone) {
    lines.push(`### Contesto compattato\n${events[lastCompact].summary}`);
    for (const e of events.slice(lastCompact + 1)) {
      if (e.t === "user") lines.push(`### Utente\n${e.text}`);
      else if (e.t === "shell") {
        const line = formatLine(e, agentNames);
        if (line) lines.push(line);
      } else if ((e.t === "text" || e.t === "plan" || e.t === "compact") && e.agent !== agent) {
        const line = formatLine(e, agentNames);
        if (line) lines.push(line);
      }
    }
  } else {
    for (const e of events.slice(lastDone + 1)) {
      if (e.t === "user") lines.push(`### Utente\n${e.text}`);
      else if (e.t === "shell") {
        const line = formatLine(e, agentNames);
        if (line) lines.push(line);
      } else if ((e.t === "text" || e.t === "plan" || e.t === "compact") && e.agent !== agent) {
        const line = formatLine(e, agentNames);
        if (line) lines.push(line);
      }
    }
  }

  let text = lines.join("\n\n");
  if (text.length > maxChars) text = "…\n" + text.slice(-maxChars);
  return text;
}

export function buildCompactPrompt(
  events,
  agent,
  hasSession,
  agentNames = DEFAULT_AGENT_NAMES,
  maxChars = 24000,
) {
  if (hasSession) return COMPACT_PROMPT;
  let since = -1;
  events.forEach((e, i) => {
    if (e.t === "compact") since = i;
  });
  const lines = [];
  if (since >= 0) lines.push(`### Riassunto precedente\n${events[since].summary}`);
  for (const e of events.slice(since + 1)) {
    const line = formatLine(e, agentNames);
    if (line) lines.push(line);
  }
  let transcript = lines.join("\n\n");
  if (transcript.length > maxChars) transcript = "…\n" + transcript.slice(-maxChars);
  return transcript
    ? `Ecco la conversazione da compattare:\n\n${transcript}\n\n---\n\n${COMPACT_PROMPT}`
    : COMPACT_PROMPT;
}
