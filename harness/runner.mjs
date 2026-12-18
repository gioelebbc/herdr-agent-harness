#!/usr/bin/env node
// Orchestratore multi-agente per Herdr (Claude Code, OpenAI Codex, Gemini/agy).
// Supporta:
//   - turno singolo (retrocompatibile al 100% con tutti i flag legacy)
//   - selezione automatica dell'agente meno carico (--agent auto)
//   - auto-swap trasparente su rate limit con handoff tramite state.md (--auto-swap 1)
//   - attesa reset se tutti gli agenti sono in cooldown (--wait-reset 1)
//   - collaborazione Confronto (--collab discuss: Round 1 parallelo, Round 2 critica, Sintesi)
//   - collaborazione Builder + Reviewer (--collab review: build + review sul git diff)
//
// In <dir>:
//   events.jsonl  una riga JSON per evento
//   live.txt      testo in streaming del turno attivo
//   state.md      memoria condivisa deterministica (aggiornata da handoff.mjs)
//   run.pid       pid di questo processo finché gira
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  SUPPORTED_AGENTS,
  AGENT_NAMES,
  buildInvocation,
  createParser,
  detectRateLimit,
  cleanModelSpec,
} from "./providers.mjs";
import {
  DEFAULT_FALLBACK_ORDER,
  readQuota,
  recordUsage,
  markRateLimited,
  isBlocked,
  blockedUntil,
  pickAgent,
} from "./quota.mjs";
import {
  gitDiffSnapshot,
  updateLedger,
  readState,
  buildHandoffPrompt,
  buildDiscussRound1Prompt,
  buildDiscussRound2Prompt,
  buildDiscussSynthesisPrompt,
  parseAgreement,
  parseChange,
  parseUserQuestion,
  buildReviewerPrompt,
  buildFixPrompt,
} from "./handoff.mjs";

const MAX_WAIT_RESET_MS = 2 * 60 * 60 * 1000; // 2 ore

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok.startsWith("--")) continue;
    const key = tok.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[key] = next;
      i++;
    } else {
      out[key] = "1";
    }
  }
  return out;
}

const boolFlag = (v, def = false) => {
  if (v === undefined || v === null || v === "") return def;
  return v === "1" || v === "true" || v === "yes";
};

function parseAgentList(raw, fallback) {
  if (!raw) return [...fallback];
  const parsed = String(raw)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => SUPPORTED_AGENTS.includes(s));
  const unique = [...new Set(parsed)];
  return unique.length ? unique : [...fallback];
}

const clip = (s, n = 2000) => {
  s = String(s ?? "").trim();
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
};

const args = parseArgs(process.argv);
const requestedAgent = (args.agent ?? "claude").toLowerCase();
const dir = args.dir;
const initialSession = args.session || null;
const isCompact = boolFlag(args.compact, false);
const isAutoCompact = boolFlag(args.auto, false);
const prevContext = Number(args["prev-context"] || 0) || 0;
const mode = isCompact ? "plan" : (args.mode ?? "plan");
const cwd = fs.realpathSync(args.cwd);
const originalPrompt = fs.readFileSync(args["prompt-file"], "utf8");
const collab = isCompact ? "single" : (args.collab ?? "single").toLowerCase();
const autoSwap = boolFlag(args["auto-swap"], false);
const waitReset = boolFlag(args["wait-reset"], false);
const maxReviewRounds = Math.max(1, Number(args["max-review-rounds"] || 2) || 2);
// Confronto: round 1 + round di critica finché non sono d'accordo, al massimo questo numero in tutto.
const maxDiscussRounds = Math.min(5, Math.max(2, Number(args["max-discuss-rounds"] || 3) || 3));
const addDirs = (args["add-dir"] ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
const images = (args.images ?? "").split("\n").map((s) => s.trim()).filter(Boolean);

const fallbackOrder = parseAgentList(args["fallback-order"], DEFAULT_FALLBACK_ORDER);
const defaultAllowed =
  requestedAgent !== "auto" && !autoSwap && collab === "single"
    ? (SUPPORTED_AGENTS.includes(requestedAgent) ? [requestedAgent] : [...SUPPORTED_AGENTS])
    : [...SUPPORTED_AGENTS];
const allowed = parseAgentList(args.allowed, defaultAllowed);
const collabAgents = parseAgentList(args["collab-agents"], allowed);
// Modello ed effort per agente scelti nella chat: {"claude":{"model":"opus","effort":"high"},...}
const agentModels = (() => {
  try {
    const raw = JSON.parse(args.models || "{}");
    return Object.fromEntries(SUPPORTED_AGENTS.map((a) => [a, cleanModelSpec(raw?.[a])]));
  } catch {
    return {};
  }
})();
// Builder + Reviewer scelti nella chat (devono essere due agenti diversi).
const requestedBuilder = SUPPORTED_AGENTS.includes(args.builder) ? args.builder : null;
const requestedReviewer = SUPPORTED_AGENTS.includes(args.reviewer) ? args.reviewer : null;

const eventsPath = path.join(dir, "events.jsonl");
const livePath = path.join(dir, "live.txt");
const pidPath = path.join(dir, "run.pid");
const noAutoPath = path.join(path.dirname(dir), "gemini-no-auto");
const quotaPath = process.env.HERDR_QUOTA_PATH || path.join(path.dirname(dir), "quota.json");
const started = Date.now();

const programs = (() => {
  try {
    return (
      JSON.parse(
        fs.readFileSync(
          path.join(path.dirname(path.dirname(new URL(import.meta.url).pathname)), "programs.json"),
          "utf8"
        )
      ).programs ?? {}
    );
  } catch {
    return {};
  }
})();

function emit(e, agentOverride) {
  const rec = { ...e, at: e.at ?? Date.now() };
  if (agentOverride !== undefined && agentOverride !== null) rec.agent = agentOverride;
  fs.appendFileSync(eventsPath, JSON.stringify(rec) + "\n");
}

function readEvents() {
  try {
    const raw = fs.readFileSync(eventsPath, "utf8");
    const out = [];
    for (const line of raw.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      try {
        out.push(JSON.parse(t));
      } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

function activeSessionFor(events, agent) {
  let sid = null;
  for (const e of events) {
    if (e.agent !== agent) continue;
    if (e.t === "session" && e.id) sid = e.id;
    else if (e.t === "compact") sid = null;
  }
  return sid;
}

function writeLive(text) {
  try {
    fs.writeFileSync(livePath, text);
  } catch {}
}

// Gestione pulita dei processi figli attivi e degli sleep interrompibili
const activeChildren = new Set();
let stopping = false;
let cancelSleep = null;

function stopAll() {
  stopping = true;
  if (cancelSleep) {
    const fn = cancelSleep;
    cancelSleep = null;
    fn();
  }
  for (const child of activeChildren) {
    try {
      if (!child.killed) child.kill("SIGTERM");
    } catch {}
    setTimeout(() => {
      try {
        if (!child.killed) child.kill("SIGKILL");
      } catch {}
    }, 3000).unref();
  }
}
process.on("SIGTERM", stopAll);
process.on("SIGINT", stopAll);

function sleepInterruptible(ms) {
  if (ms <= 0 || stopping) return Promise.resolve(!stopping);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cancelSleep = null;
      resolve(!stopping);
    }, ms);
    cancelSleep = () => {
      clearTimeout(timer);
      resolve(false);
    };
  });
}

function feedParser(parser, line) {
  if (!parser) return;
  let m = line;
  if (typeof line === "string") {
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
  }
  if (typeof parser === "function") return parser(m);
  if (typeof parser.feed === "function") return parser.feed(m);
  if (typeof parser.push === "function") return parser.push(m);
  if (typeof parser.parseLine === "function") return parser.parseLine(m);
  if (typeof parser.onLine === "function") return parser.onLine(m);
}

function finishParser(parser) {
  if (!parser || typeof parser !== "object") return;
  if (typeof parser.flush === "function") parser.flush();
  else if (typeof parser.end === "function") parser.end();
  else if (typeof parser.close === "function") parser.close();
}

/**
 * Esegue una singola invocazione di un provider (claude / codex / gemini).
 * Gestisce streaming, parsing JSONL, aggiornamento quota, rilevamento rate limit e stdin.
 */
function runProviderTurn({
  agent,
  mode: runMode,
  prompt,
  session = null,
  phase = null,
  suppressSession = false,
  suppressTextEmit = false,
  isLiveOwner = true,
  onLiveUpdate = null,
}) {
  return new Promise((resolve) => {
    let inv;
    try {
      inv = buildInvocation({
        agent,
        mode: runMode,
        prompt,
        session,
        cwd,
        rawCwd: args.cwd,
        addDirs,
        images,
        programs,
        noAutoPath,
        ...(agentModels[agent] ?? {}),
      });
    } catch (err) {
      resolve({
        agent,
        ok: false,
        stopped: false,
        text: "",
        tools: [],
        tokens: 0,
        context: 0,
        sessionId: session,
        rateLimited: false,
        rateLimit: null,
        errors: [err.message || `Impossibile configurare ${agent}`],
        stderr: "",
        code: 1,
      });
      return;
    }

    const { cmd, argv, stdin } = inv;
    const child = spawn(cmd, argv, {
      cwd,
      env: process.env,
      stdio: [stdin != null ? "pipe" : "ignore", "pipe", "pipe"],
    });
    activeChildren.add(child);

    if (stdin != null && child.stdin) {
      child.stdin.on("error", () => {});
      try {
        child.stdin.write(stdin);
        child.stdin.end();
      } catch {}
    }

    let liveText = "";
    let liveTimer = null;
    const clearLiveTimer = () => {
      if (liveTimer) {
        clearTimeout(liveTimer);
        liveTimer = null;
      }
    };
    const scheduleLive = (text) => {
      liveText = text;
      if (onLiveUpdate) {
        onLiveUpdate(agent, liveText);
        return;
      }
      if (!isLiveOwner) return;
      if (!liveTimer) {
        liveTimer = setTimeout(() => {
          liveTimer = null;
          writeLive(liveText);
        }, 120);
      }
    };

    const textChunks = [];
    const tools = [];
    const errors = [];
    let sessionId = session;
    let lastContext = 0;
    let totalTokens = 0;
    let rateLimit = null;
    let doneResult = null;
    let stderr = "";
    let stdoutBuf = "";
    let settled = false;

    const commitText = (explicitText) => {
      const candidate =
        explicitText !== undefined && explicitText !== null && String(explicitText).trim()
          ? String(explicitText).trim()
          : liveText.trim();
      liveText = "";
      clearLiveTimer();
      if (isLiveOwner) writeLive("");
      if (onLiveUpdate) onLiveUpdate(agent, "");
      if (candidate) {
        textChunks.push(candidate);
        if (!suppressTextEmit && !isCompact) {
          emit({ t: "text", text: candidate, ...(phase ? { phase } : {}) }, agent);
        }
      }
    };

    const noteRateLimit = (info, fallbackText = "") => {
      if (!info) return;
      if (info.windows) {
        try {
          recordUsage(quotaPath, agent, { windows: info.windows });
        } catch {}
      }
      const isLimited =
        info.limited === true ||
        (info.limited === undefined && !info.windows) ||
        info.status === "rejected";
      if (isLimited) {
        rateLimit = {
          resetsAt: info.resetsAt || rateLimit?.resetsAt || 0,
          reason: info.reason || fallbackText || rateLimit?.reason || "rate limit",
        };
      }
    };

    const hooks = {
      cwd,
      rawCwd: args.cwd,
      mode: runMode,
      isCompact,
      onSession(a, b) {
        const id = typeof a === "object" && a !== null ? (a.id ?? a.sessionId ?? a.session_id) : a;
        const model = typeof a === "object" && a !== null ? a.model : b;
        if (id) sessionId = id;
        if (!suppressSession && !isCompact && id) {
          emit({ t: "session", id, ...(model ? { model } : {}) }, agent);
        }
      },
      onTextDelta(a) {
        const delta =
          typeof a === "object" && a !== null ? (a.delta ?? a.text ?? "") : String(a ?? "");
        if (delta) scheduleLive(liveText + delta);
      },
      onTextDone(a) {
        const text =
          typeof a === "object" && a !== null ? (a.text ?? "") : a !== undefined ? String(a) : "";
        commitText(text);
      },
      onTool(a, b) {
        const name = typeof a === "object" && a !== null ? (a.name ?? "tool") : String(a ?? "tool");
        const detail = typeof a === "object" && a !== null ? (a.detail ?? "") : String(b ?? "");
        const rec = { name, detail, agent, at: Date.now() };
        tools.push(rec);
        emit({ t: "tool", name, detail, ...(phase ? { phase } : {}) }, agent);
      },
      onPlan(a) {
        const text = typeof a === "object" && a !== null ? (a.text ?? "") : String(a ?? "");
        if (text && !isCompact) {
          emit({ t: "plan", text, ...(phase ? { phase } : {}) }, agent);
        }
      },
      onRateLimit(info) {
        noteRateLimit(info);
      },
      onUsage(info) {
        if (!info || typeof info !== "object") return;
        const ctx = info.context ?? info.contextTokens ?? 0;
        if (ctx > 0) lastContext = Math.max(lastContext, ctx);
        const toks = info.tokens ?? info.totalTokens ?? info.total_tokens ?? 0;
        if (toks > 0) totalTokens = Math.max(totalTokens, toks);
        if (info.windows) {
          try {
            recordUsage(quotaPath, agent, { windows: info.windows });
          } catch {}
        }
      },
      onError(a) {
        const text =
          typeof a === "object" && a !== null
            ? (a.text ?? a.message ?? a.error ?? "")
            : String(a ?? "");
        const clipped = clip(text, 2000);
        if (clipped) errors.push(clipped);
        const rl = detectRateLimit(agent, clipped, typeof a === "object" ? a : undefined);
        if (rl?.limited) noteRateLimit(rl, clipped);
      },
      onDone(info) {
        commitText();
        doneResult = info && typeof info === "object" ? info : { ok: Boolean(info) };
        if (doneResult.tokens > 0) totalTokens = Math.max(totalTokens, doneResult.tokens);
        if (doneResult.context > 0) lastContext = Math.max(lastContext, doneResult.context);
      },
    };

    const parser = createParser(agent, hooks, { cwd, mode: runMode, isCompact });

    const finalize = (code, signal, spawnErr = null) => {
      if (settled) return;
      settled = true;
      activeChildren.delete(child);
      clearLiveTimer();

      if (stdoutBuf.trim()) {
        try {
          feedParser(parser, stdoutBuf.trim());
        } catch {}
        stdoutBuf = "";
      }
      try {
        finishParser(parser);
      } catch {}
      commitText();

      if (spawnErr) {
        errors.push(`Non riesco ad avviare ${cmd}: ${spawnErr.message}`);
      }

      const stopped = Boolean(signal) || stopping;
      const ok =
        !spawnErr &&
        !stopped &&
        (doneResult ? doneResult.ok !== false : code === 0);

      if (!ok && !stopped && !errors.length) {
        const msg = clip(stderr || `${cmd} è uscito con codice ${code}`, 2000);
        if (msg) errors.push(msg);
      }

      // Verifica rate limit anche su errori / stderr se non già rilevato dal parser
      if (!rateLimit && !stopped) {
        const combined = [...errors, stderr].filter(Boolean).join("\n");
        if (combined) {
          const rl = detectRateLimit(agent, combined);
          if (rl?.limited) noteRateLimit(rl, combined);
        }
      }

      // Aggiorna quota.json
      try {
        if (rateLimit) {
          markRateLimited(quotaPath, agent, {
            resetsAt: rateLimit.resetsAt || undefined,
            reason: rateLimit.reason,
          });
        } else if (!stopped && (totalTokens > 0 || (ok && agent !== "claude"))) {
          recordUsage(quotaPath, agent, { tokens: totalTokens });
        }
      } catch {}

      resolve({
        agent,
        ok: ok && !rateLimit,
        stopped,
        text: textChunks.join("\n\n").trim(),
        tools,
        tokens: totalTokens,
        context: lastContext,
        sessionId,
        rateLimited: Boolean(rateLimit),
        rateLimit,
        errors,
        stderr,
        code,
      });
    };

    child.stdout.on("data", (d) => {
      stdoutBuf += d.toString("utf8");
      let i;
      while ((i = stdoutBuf.indexOf("\n")) >= 0) {
        const line = stdoutBuf.slice(0, i).trim();
        stdoutBuf = stdoutBuf.slice(i + 1);
        if (!line) continue;
        try {
          feedParser(parser, line);
        } catch (err) {
          errors.push("runner: " + err.message);
        }
      }
    });

    child.stderr.on("data", (d) => {
      stderr = (stderr + d.toString("utf8")).slice(-4000);
      if (agent === "gemini" && /--mode auto is not available/.test(stderr)) {
        try {
          fs.writeFileSync(noAutoPath, "");
        } catch {}
      }
    });

    child.on("error", (err) => finalize(1, null, err));
    child.on("close", (code, signal) => finalize(code, signal));
  });
}

/**
 * Esegue un turno su un agente con eventuale proactive cooldown switch,
 * auto-swap su rate limit (aggiornando state.md + handoff prompt) e attesa reset.
 */
async function runWithAutoSwap({
  initialAgent,
  allowedAgents,
  runMode,
  prompt,
  originalRequest,
  session = null,
  phase = null,
  allowSwap = autoSwap,
  allowWait = waitReset,
  suppressSession = false,
  emitInitialStart = false,
}) {
  const tried = new Set();
  let currentAgent = initialAgent;
  let currentPrompt = prompt;
  let currentSession = session;
  let startEmitted = !emitInitialStart;
  let totalTokens = 0;

  // Controllo proattivo del cooldown prima di partire
  const initialQuota = readQuota(quotaPath);
  if (currentAgent === "auto") {
    const picked = pickAgent(initialQuota, {
      preferred: null,
      allowed: allowedAgents,
      fallbackOrder,
    });
    if (picked.agent) {
      currentAgent = picked.agent;
      currentSession = activeSessionFor(readEvents(), currentAgent);
    } else if (
      allowWait &&
      picked.waitUntil &&
      picked.waitUntil - Date.now() <= MAX_WAIT_RESET_MS
    ) {
      if (!startEmitted) {
        emit({ t: "start", mode: runMode }, allowedAgents[0]);
        startEmitted = true;
      }
      emit({
        t: "handoff",
        from: null,
        to: null,
        reason: "Tutti gli agenti al limite: attendo il reset",
        blockedUntil: picked.waitUntil,
      });
      const woke = await sleepInterruptible(Math.max(0, picked.waitUntil - Date.now()) + 200);
      if (!woke || stopping) {
        emit({ t: "error", text: "Interrotto." }, allowedAgents[0]);
        return { ok: false, stopped: true, agent: allowedAgents[0], text: "", tokens: 0, context: 0 };
      }
      const afterWait = pickAgent(readQuota(quotaPath), {
        preferred: null,
        allowed: allowedAgents,
        fallbackOrder,
      });
      currentAgent = afterWait.agent || allowedAgents[0];
      currentSession = activeSessionFor(readEvents(), currentAgent);
    } else {
      const fallback = allowedAgents[0] ?? "claude";
      if (!startEmitted) {
        emit({ t: "start", mode: runMode }, fallback);
        startEmitted = true;
      }
      emit({ t: "error", text: "Tutti gli agenti ammessi sono in cooldown per rate limit." }, fallback);
      return { ok: false, stopped: false, agent: fallback, text: "", tokens: 0, context: 0 };
    }
  } else if (allowSwap && isBlocked(initialQuota[currentAgent], Date.now())) {
    const prevAgent = currentAgent;
    const blUntil = blockedUntil(initialQuota[prevAgent], Date.now());
    const next = pickAgent(initialQuota, {
      preferred: null,
      allowed: allowedAgents,
      fallbackOrder,
      exclude: [prevAgent],
    });
    if (!startEmitted) {
      emit({ t: "start", mode: runMode }, next.agent || prevAgent);
      startEmitted = true;
    }
    if (next.agent) {
      emit({
        t: "handoff",
        from: prevAgent,
        to: next.agent,
        reason: "cooldown attivo",
        blockedUntil: blUntil,
      });
      const events = readEvents();
      const hasHistory = events.some((e) => e.t === "text" || e.t === "plan" || e.t === "compact");
      if (hasHistory) {
        updateLedger({ dir, cwd, events, agentNames: AGENT_NAMES });
        currentPrompt = buildHandoffPrompt({
          dir,
          cwd,
          events,
          fromAgent: prevAgent,
          toAgent: next.agent,
          originalRequest,
          reason: "cooldown attivo",
          interruptedTools: [],
          agentNames: AGENT_NAMES,
        });
      }
      currentAgent = next.agent;
      currentSession = activeSessionFor(events, currentAgent);
    }
  }

  if (!startEmitted) {
    emit({ t: "start", mode: runMode }, currentAgent);
    startEmitted = true;
  }

  while (true) {
    const res = await runProviderTurn({
      agent: currentAgent,
      mode: runMode,
      prompt: currentPrompt,
      session: currentSession,
      phase,
      suppressSession,
    });
    totalTokens += res.tokens || 0;

    if (res.stopped || stopping) {
      emit({ t: "error", text: "Interrotto." }, currentAgent);
      return { ...res, tokens: totalTokens };
    }

    if (res.rateLimited) {
      tried.add(currentAgent);
      const q = readQuota(quotaPath);
      const blUntil = res.rateLimit?.resetsAt || blockedUntil(q[currentAgent], Date.now()) || 0;
      const reason = res.rateLimit?.reason || "rate limit";
      const events = readEvents();
      updateLedger({
        dir,
        cwd,
        events,
        agentNames: AGENT_NAMES,
        interruptedTools: res.tools,
      });

      if (allowSwap) {
        const next = pickAgent(q, {
          preferred: null,
          allowed: allowedAgents,
          fallbackOrder,
          exclude: [...tried],
        });
        if (next.agent) {
          emit({
            t: "handoff",
            from: currentAgent,
            to: next.agent,
            reason,
            blockedUntil: blUntil,
          });
          currentPrompt = buildHandoffPrompt({
            dir,
            cwd,
            events,
            fromAgent: currentAgent,
            toAgent: next.agent,
            originalRequest,
            reason,
            interruptedTools: res.tools,
            agentNames: AGENT_NAMES,
          });
          currentAgent = next.agent;
          currentSession = activeSessionFor(events, currentAgent);
          continue;
        }

        // Tutti gli agenti ammessi sono bloccati: eventualmente attendi reset
        if (allowWait) {
          const waitCheck = pickAgent(q, {
            preferred: null,
            allowed: allowedAgents,
            fallbackOrder,
            exclude: [],
          });
          const waitUntil = waitCheck.waitUntil || blUntil;
          const waitMs = waitUntil ? waitUntil - Date.now() : 0;
          if (waitUntil && waitMs > 0 && waitMs <= MAX_WAIT_RESET_MS) {
            emit({
              t: "handoff",
              from: currentAgent,
              to: null,
              reason: "Tutti gli agenti al limite: attendo il reset",
              blockedUntil: waitUntil,
            });
            const woke = await sleepInterruptible(waitMs + 250);
            if (!woke || stopping) {
              emit({ t: "error", text: "Interrotto." }, currentAgent);
              return { ...res, ok: false, stopped: true, tokens: totalTokens };
            }
            tried.clear();
            const qAfter = readQuota(quotaPath);
            const picked = pickAgent(qAfter, {
              preferred: null,
              allowed: allowedAgents,
              fallbackOrder,
            });
            const nextAgent = picked.agent || allowedAgents[0] || currentAgent;
            currentPrompt = buildHandoffPrompt({
              dir,
              cwd,
              events: readEvents(),
              fromAgent: currentAgent,
              toAgent: nextAgent,
              originalRequest,
              reason: "ripresa dopo attesa reset",
              interruptedTools: res.tools,
              agentNames: AGENT_NAMES,
            });
            currentAgent = nextAgent;
            currentSession = activeSessionFor(readEvents(), currentAgent);
            continue;
          }
        }
      }

      emit({ t: "error", text: res.errors[0] || reason }, currentAgent);
      return { ...res, ok: false, tokens: totalTokens };
    }

    if (!res.ok && res.errors.length) {
      for (const errText of res.errors) emit({ t: "error", text: errText }, currentAgent);
    }
    return { ...res, tokens: totalTokens };
  }
}

async function runCompactMode() {
  let agent = requestedAgent;
  if (agent === "auto") {
    const picked = pickAgent(readQuota(quotaPath), { allowed, fallbackOrder });
    agent = picked.agent || allowed[0] || "claude";
  }
  if (!SUPPORTED_AGENTS.includes(agent)) {
    emit({ t: "error", text: `Agente sconosciuto: ${agent}` }, agent);
    return 1;
  }

  emit({ t: "start", mode: "plan", compact: true, auto: isAutoCompact }, agent);
  const res = await runProviderTurn({
    agent,
    mode: "plan",
    prompt: originalPrompt,
    session: initialSession,
    suppressSession: true,
    suppressTextEmit: true,
  });

  const secs = Math.round((Date.now() - started) / 1000);
  if (res.stopped || stopping) {
    emit({ t: "error", text: "Interrotto." }, agent);
    emit({ t: "done", secs, ok: false, stopped: true, compact: true, auto: isAutoCompact }, agent);
    return 0;
  }
  if (!res.ok && res.errors.length) {
    for (const errText of res.errors) emit({ t: "error", text: errText }, agent);
  }
  const summary = res.text.trim();
  if (res.ok && summary) {
    emit(
      {
        t: "compact",
        summary,
        prevContext: prevContext || res.context || undefined,
        auto: isAutoCompact,
      },
      agent
    );
    updateLedger({ dir, cwd, events: readEvents(), agentNames: AGENT_NAMES });
    emit(
      {
        t: "done",
        secs,
        ok: true,
        tokens: res.tokens || undefined,
        context: res.context || undefined,
        compact: true,
        auto: isAutoCompact,
      },
      agent
    );
  } else {
    if (res.ok && !summary) {
      emit({ t: "error", text: "Compattazione non riuscita: l'agente non ha restituito un riassunto." }, agent);
    }
    emit({ t: "done", secs, ok: false, compact: true, auto: isAutoCompact }, agent);
  }
  return 0;
}

async function runSingleMode(agentOverride = null) {
  const startAgent = agentOverride || requestedAgent;
  if (startAgent !== "auto" && !SUPPORTED_AGENTS.includes(startAgent)) {
    emit({ t: "error", text: `Agente sconosciuto: ${startAgent}` }, startAgent);
    return 1;
  }

  const res = await runWithAutoSwap({
    initialAgent: startAgent,
    allowedAgents: allowed,
    runMode: mode,
    prompt: originalPrompt,
    originalRequest: originalPrompt,
    session: startAgent === requestedAgent && startAgent !== "auto" ? initialSession : null,
    allowSwap: autoSwap,
    allowWait: waitReset,
    emitInitialStart: true,
  });

  updateLedger({ dir, cwd, events: readEvents(), agentNames: AGENT_NAMES });
  const secs = Math.round((Date.now() - started) / 1000);
  emit(
    {
      t: "done",
      secs,
      ok: Boolean(res.ok),
      ...(res.tokens ? { tokens: res.tokens } : {}),
      ...(res.context ? { context: res.context } : {}),
      ...(res.stopped ? { stopped: true } : {}),
    },
    res.agent
  );
  return 0;
}

async function runDiscussMode() {
  const quota = readQuota(quotaPath);
  const pool = collabAgents.filter((a) => allowed.includes(a));
  const unblocked = pool.filter((a) => !isBlocked(quota[a], Date.now()));
  const participants = unblocked;

  if (participants.length < 2) {
    return runSingleMode(participants[0] ?? null);
  }

  const primary = participants.includes(requestedAgent) ? requestedAgent : participants[0];
  emit({ t: "start", mode: "plan", collab: "discuss" }, primary);

  const state = readState(dir) || updateLedger({ dir, cwd, events: readEvents(), agentNames: AGENT_NAMES });
  let totalTokens = 0;

  // Helper per aggiornare live.txt in modo leggibile durante i round paralleli
  const parallelLive = new Map();
  let parallelTimer = null;
  const flushParallelLive = () => {
    parallelTimer = null;
    const lines = [];
    for (const [ag, txt] of parallelLive.entries()) {
      const snippet = clip(txt.replace(/\s+/g, " "), 160);
      if (snippet) lines.push(`[${AGENT_NAMES[ag] ?? ag}] ${snippet}`);
    }
    writeLive(lines.join("\n"));
  };
  const onParallelLive = (ag, txt) => {
    if (txt) parallelLive.set(ag, txt);
    else parallelLive.delete(ag);
    if (!parallelTimer) parallelTimer = setTimeout(flushParallelLive, 150);
  };
  const clearParallelLive = () => {
    if (parallelTimer) {
      clearTimeout(parallelTimer);
      parallelTimer = null;
    }
    parallelLive.clear();
    writeLive("");
  };

  // --- Round 1: analisi indipendente parallela ---
  emit({
    t: "collab",
    mode: "discuss",
    phase: "round1",
    round: 1,
    agents: participants,
    label: "Confronto · Round 1 (analisi parallela)",
  });
  const r1Prompt = buildDiscussRound1Prompt(originalPrompt, state);
  const r1Results = await Promise.all(
    participants.map((ag) =>
      runProviderTurn({
        agent: ag,
        mode: "plan",
        prompt: r1Prompt,
        session: null,
        phase: "round1",
        suppressSession: true,
        isLiveOwner: false,
        onLiveUpdate: onParallelLive,
      })
    )
  );
  clearParallelLive();

  if (stopping) {
    emit({ t: "error", text: "Interrotto." }, primary);
    emit({ t: "done", secs: Math.round((Date.now() - started) / 1000), ok: false, stopped: true }, primary);
    return 0;
  }

  const round1Map = {};
  const survivors = [];
  for (const r of r1Results) {
    totalTokens += r.tokens || 0;
    if (r.ok && r.text) {
      round1Map[r.agent] = r.text;
      survivors.push(r.agent);
    } else if (r.errors.length) {
      emit({ t: "error", text: `${AGENT_NAMES[r.agent] ?? r.agent}: ${r.errors[0]}` }, r.agent);
    }
  }

  if (!survivors.length) {
    emit({ t: "error", text: "Nessun agente è riuscito a completare il Round 1 del confronto." }, primary);
    updateLedger({ dir, cwd, events: readEvents(), agentNames: AGENT_NAMES });
    emit({ t: "done", secs: Math.round((Date.now() - started) / 1000), ok: false }, primary);
    return 0;
  }

  // --- Round 2+: critica anonima, finché sono d'accordo o fino a maxDiscussRounds ---
  const latestMap = { ...round1Map };
  let lastCritiqueMap = {};
  let consensus = null;
  let lastRound = 1;
  let roundLimit = maxDiscussRounds;
  let challenge = false; // il round in corso è la sfida a un accordo arrivato subito
  let challenged = false;
  let caved = [];
  const shuffle = (arr) => {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };
  for (let round = 2; round <= roundLimit && survivors.length >= 2; round++) {
    // Lettere mescolate a ogni round: nessuno può riconoscere «la Risposta A» del giro prima.
    const letters = {};
    const prompts = {};
    for (const ag of survivors) {
      const others = shuffle(survivors.filter((a) => a !== ag && latestMap[a]));
      letters[ag] = Object.fromEntries(others.map((a, i) => ["ABCDEFGH"[i] ?? String(i + 1), a]));
      prompts[ag] = buildDiscussRound2Prompt(
        originalPrompt,
        ag,
        latestMap[ag],
        others.map((a) => ({ agent: a, text: latestMap[a] })),
        AGENT_NAMES,
        round,
        { challenge }
      );
    }
    emit({
      t: "collab",
      mode: "discuss",
      phase: "round" + round,
      round,
      agents: survivors,
      letters,
      ...(challenge ? { challenge: true } : {}),
      label: challenge
        ? `Confronto · Round ${round} (sfida: d'accordo subito, cercano cosa non regge)`
        : round === 2
          ? `Confronto · Round ${round} (critica anonima)`
          : `Confronto · Round ${round} (ancora in disaccordo: altro giro di critica)`,
    });
    const results = await Promise.all(
      survivors.map((ag) =>
        runProviderTurn({
          agent: ag,
          mode: "plan",
          prompt: prompts[ag],
          session: null,
          phase: "round" + round,
          suppressSession: true,
          isLiveOwner: false,
          onLiveUpdate: onParallelLive,
        })
      )
    );
    clearParallelLive();

    if (stopping) {
      emit({ t: "error", text: "Interrotto." }, primary);
      emit({ t: "done", secs: Math.round((Date.now() - started) / 1000), ok: false, stopped: true }, primary);
      return 0;
    }

    const roundMap = {};
    const votes = [];
    caved = [];
    for (const r of results) {
      totalTokens += r.tokens || 0;
      if (r.ok && r.text) {
        roundMap[r.agent] = r.text;
        latestMap[r.agent] = r.text;
        let vote = parseAgreement(r.text);
        // Ha cambiato idea senza dire perché: è un cedimento, non un accordo.
        const change = parseChange(r.text);
        if (vote === true && change.changed === true && !change.reason) {
          vote = false;
          caved.push(r.agent);
        }
        votes.push(vote);
      }
    }
    if (!Object.keys(roundMap).length) break;
    lastCritiqueMap = roundMap;
    lastRound = round;
    if (challenge) challenged = true;
    challenge = false;
    // Senza la riga ACCORDO non sappiamo: non è un disaccordo dichiarato, quindi non forza un altro giro.
    consensus = votes.every((v) => v !== false);
    if (consensus) {
      // D'accordo al primo giro di critica: un round di sfida prima di chiudere.
      if (round === 2 && !challenged && votes.some((v) => v === true)) {
        challenge = true;
        roundLimit = Math.max(roundLimit, round + 1);
        continue;
      }
      break;
    }
  }
  const round2Map = lastCritiqueMap;

  // --- Round 3: sintesi finale ---
  const qNow = readQuota(quotaPath);
  let synthAgent =
    requestedAgent !== "auto" && survivors.includes(requestedAgent) && !isBlocked(qNow[requestedAgent], Date.now())
      ? requestedAgent
      : pickAgent(qNow, { allowed: survivors, fallbackOrder }).agent || survivors[0];

  const outcome = lastRound < 2
    ? ""
    : consensus
      ? challenged
        ? ` (d'accordo anche dopo la sfida, ${lastRound} round)`
        : ` (d'accordo dopo ${lastRound} round)`
      : ` (ancora in disaccordo dopo ${lastRound} round)`;
  emit({
    t: "collab",
    mode: "discuss",
    phase: "synthesis",
    round: lastRound + 1,
    agents: [synthAgent],
    label: `Confronto · Sintesi finale${outcome}`,
  });

  const synthPrompt = buildDiscussSynthesisPrompt(originalPrompt, round1Map, round2Map, AGENT_NAMES, {
    consensus: lastRound < 2 ? null : consensus,
    rounds: lastRound,
    challenged,
    caved,
  });
  const synthRes = await runWithAutoSwap({
    initialAgent: synthAgent,
    allowedAgents: allowed,
    runMode: "plan",
    prompt: synthPrompt,
    originalRequest: synthPrompt,
    session: null,
    phase: "synthesis",
    allowSwap: autoSwap,
    allowWait: waitReset,
    suppressSession: true,
    emitInitialStart: false,
  });
  totalTokens += synthRes.tokens || 0;

  // Scelta che spetta all'utente: la chat la mostra come card con le opzioni.
  const question = synthRes.ok ? parseUserQuestion(synthRes.text) : null;
  if (question) emit({ t: "question", question: question.question, options: question.options }, synthRes.agent);

  updateLedger({ dir, cwd, events: readEvents(), agentNames: AGENT_NAMES });
  const secs = Math.round((Date.now() - started) / 1000);
  emit(
    {
      t: "done",
      secs,
      ok: Boolean(synthRes.ok),
      ...(question ? { question: true } : {}),
      ...(totalTokens ? { tokens: totalTokens } : {}),
      ...(synthRes.stopped ? { stopped: true } : {}),
    },
    synthRes.agent
  );
  return 0;
}

function isReviewApproved(text) {
  const firstNonEmpty = String(text ?? "")
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  if (!firstNonEmpty) return false;
  return /^[*`#>\-\s]*APPROVED\b/i.test(firstNonEmpty);
}

async function runReviewMode() {
  const quota = readQuota(quotaPath);
  const pool = collabAgents.filter((a) => allowed.includes(a));
  const candidates = pool.length ? pool : allowed;

  let builder;
  const preferredBuilder = requestedBuilder ?? requestedAgent;
  if (
    preferredBuilder !== "auto" &&
    candidates.includes(preferredBuilder) &&
    (!autoSwap || !isBlocked(quota[preferredBuilder], Date.now()))
  ) {
    builder = preferredBuilder;
  } else if (
    requestedAgent !== "auto" &&
    candidates.includes(requestedAgent) &&
    (!autoSwap || !isBlocked(quota[requestedAgent], Date.now()))
  ) {
    builder = requestedAgent;
  } else {
    builder = pickAgent(quota, { allowed: candidates, fallbackOrder }).agent || candidates[0];
  }

  let reviewer =
    requestedReviewer && requestedReviewer !== builder && candidates.includes(requestedReviewer) &&
    !isBlocked(quota[requestedReviewer], Date.now())
      ? requestedReviewer
      : pickAgent(quota, { allowed: candidates, fallbackOrder, exclude: [builder] }).agent;
  if (!reviewer) {
    // Nessun secondo agente disponibile: ripiega sul singolo con una nota chiara
    emit(
      {
        t: "collab",
        mode: "review",
        phase: "build",
        round: 1,
        agents: [builder],
        label: "Builder + Reviewer · Nessun secondo agente disponibile, procedo in singolo",
      }
    );
    return runSingleMode();
  }

  emit({ t: "start", mode, collab: "review" }, builder);

  let currentPrompt = originalPrompt;
  let builderSession = requestedAgent === builder ? initialSession : null;
  let totalTokens = 0;
  // Ultima review ricevuta: se a fine giri chiede ancora correzioni, il turno chiude con un avviso.
  let lastReview = null;

  for (let round = 1; round <= maxReviewRounds; round++) {
    emit({
      t: "collab",
      mode: "review",
      phase: "build",
      round,
      agents: [builder],
      label:
        round === 1
          ? `Builder + Reviewer · Implementazione (${AGENT_NAMES[builder] ?? builder})`
          : `Builder + Reviewer · Correzioni round ${round} (${AGENT_NAMES[builder] ?? builder})`,
    });

    const buildRes = await runWithAutoSwap({
      initialAgent: builder,
      allowedAgents: allowed,
      runMode: mode,
      prompt: currentPrompt,
      originalRequest: currentPrompt,
      session: builderSession,
      phase: "build",
      allowSwap: autoSwap,
      allowWait: waitReset,
      emitInitialStart: false,
    });
    totalTokens += buildRes.tokens || 0;
    if (buildRes.agent) builder = buildRes.agent;
    if (buildRes.sessionId) builderSession = buildRes.sessionId;

    if (buildRes.stopped || stopping || !buildRes.ok) {
      updateLedger({ dir, cwd, events: readEvents(), agentNames: AGENT_NAMES });
      emit(
        {
          t: "done",
          secs: Math.round((Date.now() - started) / 1000),
          ok: false,
          ...(totalTokens ? { tokens: totalTokens } : {}),
          ...(buildRes.stopped ? { stopped: true } : {}),
        },
        builder
      );
      return 0;
    }

    // Se il builder ha fatto swap ed è diventato uguale al reviewer, ricalcola il reviewer
    const qAfterBuild = readQuota(quotaPath);
    if (reviewer === builder || isBlocked(qAfterBuild[reviewer], Date.now())) {
      reviewer = pickAgent(qAfterBuild, { allowed: candidates, fallbackOrder, exclude: [builder] }).agent;
    }
    if (!reviewer) {
      break;
    }

    emit({
      t: "collab",
      mode: "review",
      phase: "review",
      round,
      agents: [reviewer],
      label: `Builder + Reviewer · Review round ${round} (${AGENT_NAMES[reviewer] ?? reviewer})`,
    });

    const gitDiff = gitDiffSnapshot(cwd);
    const reviewPrompt = buildReviewerPrompt(
      originalPrompt,
      builder,
      buildRes.text,
      gitDiff,
      AGENT_NAMES
    );

    const reviewerCandidates = candidates.filter((a) => a !== builder);
    const reviewRes = await runWithAutoSwap({
      initialAgent: reviewer,
      allowedAgents: reviewerCandidates.length ? reviewerCandidates : allowed,
      runMode: "plan",
      prompt: reviewPrompt,
      originalRequest: reviewPrompt,
      session: null,
      phase: "review",
      allowSwap: autoSwap,
      allowWait: false,
      suppressSession: true,
      emitInitialStart: false,
    });
    totalTokens += reviewRes.tokens || 0;
    if (reviewRes.agent) reviewer = reviewRes.agent;

    if (reviewRes.stopped || stopping) {
      updateLedger({ dir, cwd, events: readEvents(), agentNames: AGENT_NAMES });
      emit(
        {
          t: "done",
          secs: Math.round((Date.now() - started) / 1000),
          ok: false,
          stopped: true,
          ...(totalTokens ? { tokens: totalTokens } : {}),
        },
        builder
      );
      return 0;
    }

    const approved = reviewRes.ok && isReviewApproved(reviewRes.text);
    lastReview = { ok: reviewRes.ok, approved, agent: reviewer, round };
    if (!reviewRes.ok || approved || round >= maxReviewRounds) {
      break;
    }

    currentPrompt = buildFixPrompt(originalPrompt, reviewer, reviewRes.text, AGENT_NAMES);
  }

  // Limite di giri raggiunto con la review che chiede ancora correzioni: lo si dice chiaramente,
  // invece di chiudere il turno come se fosse tutto a posto.
  const reviewPending = Boolean(lastReview?.ok && !lastReview.approved);
  if (reviewPending) {
    const reviewerName = AGENT_NAMES[lastReview.agent] ?? lastReview.agent;
    emit({
      t: "collab",
      mode: "review",
      phase: "pending",
      round: lastReview.round,
      agents: [lastReview.agent],
      label: `⚠ Builder + Reviewer · Limite di ${maxReviewRounds} giri raggiunto: restano correzioni aperte di ${reviewerName}. Scrivi «sistema» per continuare`,
    });
  }

  updateLedger({ dir, cwd, events: readEvents(), agentNames: AGENT_NAMES });
  emit(
    {
      t: "done",
      secs: Math.round((Date.now() - started) / 1000),
      ok: true,
      // Il builder non ha ancora letto l'ultima review: compact.js la include nel suo prossimo contesto.
      collab: "review",
      ...(reviewPending ? { reviewPending: true } : {}),
      ...(totalTokens ? { tokens: totalTokens } : {}),
    },
    builder
  );
  return 0;
}

async function main() {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(pidPath, String(process.pid));
  writeLive("");

  let exitCode = 0;
  try {
    if (isCompact) {
      exitCode = await runCompactMode();
    } else if (collab === "discuss") {
      exitCode = await runDiscussMode();
    } else if (collab === "review") {
      exitCode = await runReviewMode();
    } else {
      exitCode = await runSingleMode();
    }
  } catch (err) {
    emit({ t: "error", text: `runner: ${err.message}` }, requestedAgent === "auto" ? allowed[0] : requestedAgent);
    emit({ t: "done", secs: Math.round((Date.now() - started) / 1000), ok: false }, requestedAgent === "auto" ? allowed[0] : requestedAgent);
    exitCode = 1;
  } finally {
    writeLive("");
    try {
      fs.unlinkSync(pidPath);
    } catch {}
  }
  process.exit(exitCode);
}

main();
