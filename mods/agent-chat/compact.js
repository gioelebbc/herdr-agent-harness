// Logica di compattazione del contesto (manuale e automatica) per agent-chat.
// Modulo puro senza dipendenze da Herdr, cosi e testabile direttamente con node --test.

export const DEFAULT_COMPACT_AT = {
  claude: 120000,
  gemini: 250000,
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
  const merged = {
    ...defaults,
    ...(globalConfig && typeof globalConfig === "object" ? globalConfig : {}),
    ...(projectConfig && typeof projectConfig === "object" ? projectConfig : {}),
  };
  if (typeof globalConfig?.autoCompact === "boolean") {
    merged.autoCompact = globalConfig.autoCompact;
  }
  return merged;
}

export function patchAutoCompactJson(rawText, enabled) {
  let data = {};
  try {
    const parsed = rawText ? JSON.parse(rawText) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed;
  } catch {}
  return JSON.stringify({ ...data, autoCompact: Boolean(enabled) }, null, 2) + "\n";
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
  return null;
}

export function buildContextFor(
  events,
  agent,
  agentNames = { claude: "Claude", gemini: "Gemini" },
  maxChars = 16000,
) {
  let lastDone = -1;
  let lastCompact = -1;
  events.forEach((e, i) => {
    if (e.agent !== agent) return;
    if (e.t === "done" && !e.compact) lastDone = i;
    else if (e.t === "compact") lastCompact = i;
  });

  const lines = [];
  if (lastCompact > lastDone) {
    lines.push(`### Contesto compattato\n${events[lastCompact].summary}`);
    for (const e of events.slice(lastCompact + 1)) {
      if (e.t === "user") lines.push(`### Utente\n${e.text}`);
      else if ((e.t === "text" || e.t === "plan" || e.t === "compact") && e.agent !== agent) {
        const line = formatLine(e, agentNames);
        if (line) lines.push(line);
      }
    }
  } else {
    for (const e of events.slice(lastDone + 1)) {
      if (e.t === "user") lines.push(`### Utente\n${e.text}`);
      else if ((e.t === "text" || e.t === "plan" || e.t === "compact") && e.agent !== agent) {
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
  agentNames = { claude: "Claude", gemini: "Gemini" },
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
