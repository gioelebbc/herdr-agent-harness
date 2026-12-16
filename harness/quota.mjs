// Registro quote condiviso tra Herdr (Node) e request-loop (Python).
// Retrocompatibile con quota.json esistente (claude.five_hour/seven_day, gemini.date/tokens/turns).
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_FALLBACK_ORDER = ["claude", "codex", "gemini"];

export const SOFT_5H_BUDGET = {
  claude: 1_000_000,
  codex: 1_500_000,
  gemini: 2_000_000,
};

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const DEFAULT_COOLDOWN_MS = 15 * 60 * 1000;
const MAX_RECENT_ENTRIES = 500;

/**
 * Converte epoch seconds, epoch ms o ISO string in millisecondi (>0), oppure 0.
 */
function parseTimestamp(value) {
  if (value == null) return 0;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return 0;
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return 0;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (!Number.isFinite(n) || n <= 0) return 0;
      return n < 1e12 ? n * 1000 : n;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}

/**
 * Legge quota.json in modo sicuro. Ritorna {} se assente o corrotto.
 */
export function readQuota(quotaPath) {
  if (!quotaPath) return {};
  try {
    const raw = fs.readFileSync(quotaPath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Aggiorna quota.json atomicamente (file temporaneo + rename), creando le directory mancanti.
 */
export function updateQuota(quotaPath, fn) {
  const dir = path.dirname(quotaPath);
  fs.mkdirSync(dir, { recursive: true });
  const current = readQuota(quotaPath);
  const res = typeof fn === "function" ? fn(current) : current;
  const next = res && typeof res === "object" && !Array.isArray(res) ? res : current;
  const tmp = `${quotaPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, quotaPath);
  return next;
}

function pruneRecent(list, now) {
  if (!Array.isArray(list)) return [];
  const pruned = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const at = parseTimestamp(item.at);
    const tokens = Number(item.tokens ?? 0);
    if (at <= 0 || !Number.isFinite(tokens) || tokens <= 0) continue;
    if (now - at < FIVE_HOURS_MS && at <= now + 60_000) {
      pruned.push({ at, tokens });
    }
  }
  return pruned.length > MAX_RECENT_ENTRIES ? pruned.slice(-MAX_RECENT_ENTRIES) : pruned;
}

/**
 * Registra utilizzo (token e/o finestre Claude) mantenendo retrocompatibilità
 * con il vecchio formato di quota.json e la finestra mobile di 5 ore `recent`.
 */
export function recordUsage(quotaPath, agent, { tokens = 0, windows = null, now = Date.now() } = {}) {
  const tok = Number.isFinite(Number(tokens)) && Number(tokens) > 0 ? Math.round(Number(tokens)) : 0;
  let updatedEntry = null;
  updateQuota(quotaPath, (q) => {
    const prev = q[agent] && typeof q[agent] === "object" ? q[agent] : {};
    const entry = { ...prev, at: now };

    // Pulisce un eventuale blockedUntil già scaduto
    const prevBlocked = parseTimestamp(prev.blockedUntil);
    if (prevBlocked <= now) {
      entry.blockedUntil = 0;
      if (prevBlocked > 0) entry.lastError = null;
      else if (entry.lastError === undefined) entry.lastError = null;
    }

    if (agent === "claude") {
      if (windows && typeof windows === "object") {
        for (const k of ["five_hour", "seven_day"]) {
          if (windows[k] && typeof windows[k] === "object") {
            entry[k] = {
              utilization: windows[k].utilization,
              resetsAt: windows[k].resetsAt,
              status: windows[k].status,
            };
          }
        }
      }
    } else {
      const today = new Date(now).toISOString().slice(0, 10);
      if (prev.date === today) {
        entry.date = today;
        entry.tokens = (Number(prev.tokens) || 0) + tok;
        entry.turns = (Number(prev.turns) || 0) + 1;
      } else {
        entry.date = today;
        entry.tokens = tok;
        entry.turns = 1;
      }
    }

    const recent = pruneRecent(prev.recent, now);
    if (tok > 0) recent.push({ at: now, tokens: tok });
    entry.recent = recent.length > MAX_RECENT_ENTRIES ? recent.slice(-MAX_RECENT_ENTRIES) : recent;

    q[agent] = entry;
    updatedEntry = entry;
  });
  return updatedEntry;
}

/**
 * Segna un agente in cooldown per rate limit.
 */
export function markRateLimited(
  quotaPath,
  agent,
  { resetsAt = null, reason = "", defaultCooldownMs = DEFAULT_COOLDOWN_MS, now = Date.now() } = {},
) {
  const parsedReset = parseTimestamp(resetsAt);
  const until = parsedReset > now ? parsedReset : now + defaultCooldownMs;
  let updatedEntry = null;
  updateQuota(quotaPath, (q) => {
    const prev = q[agent] && typeof q[agent] === "object" ? q[agent] : {};
    const entry = {
      ...prev,
      at: now,
      blockedUntil: until,
      lastError: reason ?? "",
      recent: pruneRecent(prev.recent, now),
    };
    q[agent] = entry;
    updatedEntry = entry;
  });
  return updatedEntry;
}

/**
 * Ritorna il timestamp (ms) fino a cui l'agente è bloccato, oppure 0 se disponibile.
 */
export function blockedUntil(entry, now = Date.now()) {
  if (!entry || typeof entry !== "object") return 0;
  let until = 0;

  const direct = parseTimestamp(entry.blockedUntil);
  if (direct > now) until = Math.max(until, direct);

  for (const k of ["five_hour", "seven_day"]) {
    const w = entry[k];
    if (!w || typeof w !== "object") continue;
    const resetMs = parseTimestamp(w.resetsAt);
    const rejected = w.status === "rejected";
    const full = typeof w.utilization === "number" && Number.isFinite(w.utilization) && w.utilization >= 0.99;
    if ((rejected || full) && resetMs > now) {
      until = Math.max(until, resetMs);
    }
  }

  return until > now ? until : 0;
}

/**
 * True se l'agente è attualmente in cooldown / al limite.
 */
export function isBlocked(entry, now = Date.now()) {
  return blockedUntil(entry, now) > now;
}

/**
 * Calcola il carico normalizzato (>= 0) di un agente.
 * - Claude con finestre fresche (<6h): max(five_hour.utilization, seven_day.utilization)
 * - Altrimenti: somma token ultime 5h / SOFT_5H_BUDGET[agent]
 */
export function agentLoad(entry, agent, now = Date.now()) {
  if (!entry || typeof entry !== "object") return 0;

  if (agent === "claude") {
    const at = parseTimestamp(entry.at);
    const fresh = at > 0 ? now - at < SIX_HOURS_MS : true;
    if (fresh) {
      const vals = [];
      for (const k of ["five_hour", "seven_day"]) {
        const w = entry[k];
        if (!w || typeof w.utilization !== "number" || !Number.isFinite(w.utilization)) continue;
        const resetMs = parseTimestamp(w.resetsAt);
        if (resetMs > 0 && resetMs <= now) continue;
        vals.push(Math.max(0, w.utilization));
      }
      if (vals.length) return Math.max(...vals);
    }
  }

  let tokens5h = 0;
  if (Array.isArray(entry.recent)) {
    for (const item of pruneRecent(entry.recent, now)) {
      tokens5h += item.tokens;
    }
  } else {
    // Retrocompatibilità con vecchio quota.json privo di `recent`
    const today = new Date(now).toISOString().slice(0, 10);
    const at = parseTimestamp(entry.at);
    const within5h = at === 0 || (now - at < FIVE_HOURS_MS && at <= now + 60_000);
    if (entry.date === today && within5h && typeof entry.tokens === "number" && entry.tokens > 0) {
      tokens5h = entry.tokens;
    }
  }

  const budget = SOFT_5H_BUDGET[agent] ?? 1_500_000;
  return Math.max(0, tokens5h / budget);
}

/**
 * Sceglie il prossimo agente tra quelli consentiti e non bloccati.
 */
export function pickAgent(
  quota,
  {
    preferred = "auto",
    allowed = DEFAULT_FALLBACK_ORDER,
    fallbackOrder = DEFAULT_FALLBACK_ORDER,
    exclude = [],
    now = Date.now(),
  } = {},
) {
  const q = quota && typeof quota === "object" ? quota : {};
  const excludeSet = new Set(Array.isArray(exclude) ? exclude : []);
  const allowedList = Array.isArray(allowed) ? allowed : DEFAULT_FALLBACK_ORDER;
  const order = Array.isArray(fallbackOrder) && fallbackOrder.length ? fallbackOrder : DEFAULT_FALLBACK_ORDER;

  const candidates = [...new Set(allowedList)].filter((a) => !excludeSet.has(a));
  const scores = {};
  for (const a of candidates) {
    scores[a] = agentLoad(q[a], a, now);
  }

  if (candidates.length === 0) {
    return { agent: null, reason: "no_candidates", waitUntil: 0, scores };
  }

  if (preferred && preferred !== "auto" && candidates.includes(preferred) && !isBlocked(q[preferred], now)) {
    return { agent: preferred, reason: "preferred", waitUntil: 0, scores };
  }

  const available = candidates.filter((a) => !isBlocked(q[a], now));
  if (available.length === 0) {
    const waits = candidates.map((a) => blockedUntil(q[a], now)).filter((t) => t > now);
    const waitUntil = waits.length ? Math.min(...waits) : 0;
    return { agent: null, reason: "all_blocked", waitUntil, scores };
  }

  const orderIndex = (a) => {
    const idx = order.indexOf(a);
    return idx >= 0 ? idx : order.length + candidates.indexOf(a);
  };

  available.sort((a, b) => {
    const diff = scores[a] - scores[b];
    if (Math.abs(diff) > 1e-9) return diff;
    return orderIndex(a) - orderIndex(b);
  });

  const chosen = available[0];
  const reason = preferred && preferred !== "auto" && preferred !== chosen ? "fallback" : "least_used";
  return { agent: chosen, reason, waitUntil: 0, scores };
}
