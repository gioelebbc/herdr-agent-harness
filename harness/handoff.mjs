// Memoria condivisa esterna (state.md) e costruttori di prompt per handoff,
// confronto multi-agente (discuss) e ciclo Builder + Reviewer (review).
// Zero dipendenze esterne: solo moduli nativi Node.js.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const DEFAULT_AGENT_NAMES = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
};

const MAX_STATE_BYTES = 12000;
const GIT_TIMEOUT_MS = 3000;

function clipText(text, maxChars) {
  const s = String(text ?? "").trim();
  if (!s) return "";
  if (s.length <= maxChars) return s;
  return s.slice(0, Math.max(0, maxChars - 1)).trimEnd() + "…";
}

function agentLabel(agent, agentNames = DEFAULT_AGENT_NAMES) {
  if (!agent) return "Agente";
  return agentNames?.[agent] ?? DEFAULT_AGENT_NAMES[agent] ?? String(agent);
}

function readEventsFromDir(dir) {
  if (!dir) return [];
  const p = path.join(dir, "events.jsonl");
  try {
    const raw = fs.readFileSync(p, "utf8");
    const out = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        out.push(JSON.parse(trimmed));
      } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

function runGit(cwd, args, timeout = GIT_TIMEOUT_MS) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/**
 * Raccoglie stato sintetico del repository git in `cwd` (timeout 3s).
 * Restituisce `{ ok: false }` se `cwd` non è un repo git o git fallisce.
 */
export function gitSnapshot(cwd) {
  if (!cwd) return { ok: false, branch: "", status: "", diffStat: "" };
  try {
    const inside = runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
    if (inside !== "true") return { ok: false, branch: "", status: "", diffStat: "" };
    let branch = "";
    try {
      branch = runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    } catch {
      branch = "(nessun commit)";
    }
    let status = "";
    try {
      status = runGit(cwd, ["status", "--short"]);
    } catch {}
    let diffStat = "";
    try {
      diffStat = runGit(cwd, ["diff", "--stat"]);
    } catch {}
    return { ok: true, branch, status, diffStat };
  } catch {
    return { ok: false, branch: "", status: "", diffStat: "" };
  }
}

/**
 * Restituisce il diff completo (working tree + staged + file non tracciati)
 * troncato in sicurezza per il prompt di code review.
 */
export function gitDiffSnapshot(cwd, maxChars = 18000) {
  if (!cwd) return "";
  try {
    const inside = runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
    if (inside !== "true") return "";
    const parts = [];
    let status = "";
    try {
      status = runGit(cwd, ["status", "--short"]);
    } catch {}
    if (status) parts.push(`### git status --short\n\`\`\`\n${clipText(status, 2000)}\n\`\`\``);

    let staged = "";
    try {
      staged = runGit(cwd, ["diff", "--cached"]);
    } catch {}
    if (staged) parts.push(`### git diff --cached\n\`\`\`diff\n${clipText(staged, Math.floor(maxChars / 2))}\n\`\`\``);

    let unstaged = "";
    try {
      unstaged = runGit(cwd, ["diff"]);
    } catch {}
    if (unstaged) parts.push(`### git diff\n\`\`\`diff\n${clipText(unstaged, Math.floor(maxChars / 2))}\n\`\`\``);

    const combined = parts.join("\n\n");
    return clipText(combined, maxChars);
  } catch {
    return "";
  }
}

function isChecklistTool(name) {
  return /^(update_steps|todowrite|todo_write|todo)$/i.test(String(name ?? ""));
}

function formatToolEntry(t, agentNames) {
  const who = t.agent ? `[${agentLabel(t.agent, agentNames)}] ` : "";
  const name = t.name || "tool";
  const detail = t.detail ? `: ${clipText(t.detail, 180)}` : "";
  return `- ${who}\`${name}\`${detail}`;
}

/**
 * Scrive deterministicamente `<dir>/state.md` (<= ~12KB) a partire dagli eventi
 * della conversazione e dallo stato git corrente.
 */
export function updateLedger({
  dir,
  cwd,
  events,
  agentNames = DEFAULT_AGENT_NAMES,
  interruptedTools = [],
} = {}) {
  const list = Array.isArray(events) ? events : readEventsFromDir(dir);
  const names = { ...DEFAULT_AGENT_NAMES, ...(agentNames ?? {}) };

  // 1. Ultimo riassunto semantico (compact)
  let latestCompact = null;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.t === "compact" && list[i].summary) {
      latestCompact = list[i];
      break;
    }
  }

  // 2. Ultimo piano (plan) e ultima checklist (update_steps / TodoWrite)
  let latestPlan = null;
  let latestChecklist = null;
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i];
    if (!latestPlan && e?.t === "plan" && e.text) latestPlan = e;
    if (!latestChecklist && e?.t === "tool" && isChecklistTool(e.name) && e.detail) latestChecklist = e;
    if (latestPlan && latestChecklist) break;
  }

  // 3. Dialogo recente (ultimi 6 turni user/text/shell)
  const dialogueEvents = list
    .filter((e) =>
      ((e?.t === "user" || e?.t === "text") && String(e.text ?? "").trim())
      || (e?.t === "shell" && String(e.command ?? "").trim()),
    )
    .slice(-6);

  // 4. Azioni / tool recenti + rilevazione turno interrotto
  let lastStartIdx = -1;
  let lastDoneIdx = -1;
  for (let i = 0; i < list.length; i++) {
    if (list[i]?.t === "start") lastStartIdx = i;
    if (list[i]?.t === "done") lastDoneIdx = i;
  }
  const hasOpenTurn = lastStartIdx > lastDoneIdx;
  const openTurnTools = hasOpenTurn
    ? list.slice(lastStartIdx + 1).filter((e) => e?.t === "tool")
    : [];
  const recentTools = list.filter((e) => e?.t === "tool").slice(-10);

  // Unisci eventuali interruptedTools passati esplicitamente con quelli del turno aperto
  const interruptedList = [...openTurnTools];
  for (const t of interruptedTools ?? []) {
    if (!t) continue;
    const dup = interruptedList.some((x) => x.name === t.name && x.detail === t.detail && x.at === t.at);
    if (!dup) interruptedList.push(t);
  }

  // 5. Snapshot git live
  const git = gitSnapshot(cwd);

  const sections = [];
  sections.push("# Stato condiviso della conversazione");

  if (latestCompact) {
    sections.push(
      `## Ultimo riassunto (${agentLabel(latestCompact.agent, names)})\n${clipText(latestCompact.summary, 2800)}`
    );
  }

  if (latestPlan || latestChecklist) {
    const planParts = [];
    if (latestPlan) {
      planParts.push(`### Piano (${agentLabel(latestPlan.agent, names)})\n${clipText(latestPlan.text, 2200)}`);
    }
    if (latestChecklist) {
      planParts.push(`### Checklist (${latestChecklist.name})\n${clipText(latestChecklist.detail, 600)}`);
    }
    sections.push(`## Piano e avanzamento\n${planParts.join("\n\n")}`);
  }

  if (dialogueEvents.length) {
    const lines = dialogueEvents.map((e) => {
      if (e.t === "shell") {
        const status = e.stopped ? "interrotto" : `uscita ${e.code ?? 0}`;
        return `### Terminale utente\n\`$ ${e.command}\` (${status})\n\`\`\`\n${clipText(e.output || "(nessun output)", 600)}\n\`\`\``;
      }
      const who = e.t === "user"
        ? "Utente"
        : `${agentLabel(e.agent, names)}${e.phase ? ` (${e.phase})` : ""}`;
      return `### ${who}\n${clipText(e.text, 750)}`;
    });
    sections.push(`## Dialogo recente\n${lines.join("\n\n")}`);
  }

  if (interruptedList.length) {
    const lines = interruptedList.slice(-10).map((t) => formatToolEntry(t, names));
    sections.push(`## Azioni del turno interrotto\n${lines.join("\n")}`);
  } else if (recentTools.length) {
    const lines = recentTools.map((t) => formatToolEntry(t, names));
    sections.push(`## Azioni recenti\n${lines.join("\n")}`);
  }

  if (git.ok) {
    const gitLines = [`- Branch: \`${git.branch || "HEAD"}\``];
    if (git.status) {
      gitLines.push(`- File modificati (\`git status --short\`):\n\`\`\`\n${clipText(git.status, 1400)}\n\`\`\``);
    } else {
      gitLines.push("- Working tree pulito.");
    }
    if (git.diffStat) {
      gitLines.push(`- Statistiche diff (\`git diff --stat\`):\n\`\`\`\n${clipText(git.diffStat, 1000)}\n\`\`\``);
    }
    sections.push(`## Stato del repository (git)\n${gitLines.join("\n")}`);
  }

  let md = sections.join("\n\n") + "\n";
  if (Buffer.byteLength(md, "utf8") > MAX_STATE_BYTES) {
    // Taglio deterministico mantenendo intestazione e fine troncata pulita
    let cut = MAX_STATE_BYTES - 64;
    while (Buffer.byteLength(md.slice(0, cut), "utf8") > MAX_STATE_BYTES - 64 && cut > 0) {
      cut -= 128;
    }
    md = md.slice(0, Math.max(0, cut)).trimEnd() + "\n\n_(stato troncato per limite dimensione)_\n";
  }

  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    const statePath = path.join(dir, "state.md");
    const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, md, "utf8");
    fs.renameSync(tmpPath, statePath);
  }
  return md;
}

/**
 * Legge `<dir>/state.md` se presente, altrimenti stringa vuota.
 */
export function readState(dir) {
  if (!dir) return "";
  try {
    return fs.readFileSync(path.join(dir, "state.md"), "utf8");
  } catch {
    return "";
  }
}

/**
 * Costruisce il prompt di passaggio di consegne quando un agente si ferma
 * (tipicamente per rate limit) e un altro agente subentra.
 */
export function buildHandoffPrompt({
  dir,
  cwd,
  events,
  fromAgent,
  toAgent,
  originalRequest,
  reason,
  interruptedTools = [],
  agentNames = DEFAULT_AGENT_NAMES,
} = {}) {
  const names = { ...DEFAULT_AGENT_NAMES, ...(agentNames ?? {}) };
  const fromName = agentLabel(fromAgent, names);
  const toName = agentLabel(toAgent, names);

  let state = readState(dir);
  if (!state && (dir || Array.isArray(events))) {
    state = updateLedger({ dir, cwd, events, agentNames: names, interruptedTools });
  }

  const parts = [
    `Sei ${toName}. Stai subentrando a ${fromName}, che si è interrotto prima di completare il turno.`,
    reason ? `Motivo dell'interruzione: ${reason}.` : "Motivo dell'interruzione: limite di utilizzo raggiunto.",
    "",
    "Istruzioni per il passaggio di consegne:",
    `1. Verifica prima lo stato reale sul disco: ${fromName} potrebbe aver già completato parte del lavoro o lasciato modifiche parziali.`,
    "2. Non rifare lavoro già svolto e corretto; riparti esattamente da dove si è fermato.",
    "3. Completa la richiesta originale dell'utente qui sotto e riporta in italiano cosa hai verificato e fatto.",
  ];

  if (Array.isArray(interruptedTools) && interruptedTools.length) {
    const toolLines = interruptedTools.slice(-10).map((t) => formatToolEntry(t, names));
    parts.push("", `## Ultime azioni eseguite da ${fromName} prima dell'interruzione`, ...toolLines);
  }

  if (state) {
    parts.push("", "---", "", state.trim());
  } else if (cwd) {
    const git = gitSnapshot(cwd);
    if (git.ok) {
      parts.push(
        "",
        "## Stato git corrente",
        `Branch: ${git.branch}`,
        git.status ? `\`\`\`\n${clipText(git.status, 1500)}\n\`\`\`` : "Working tree pulito.",
        git.diffStat ? `\`\`\`\n${clipText(git.diffStat, 1000)}\n\`\`\`` : ""
      );
    }
  }

  parts.push("", "---", "", "## Richiesta originale dell'utente", String(originalRequest ?? "").trim());
  return parts.filter((x) => x !== null && x !== undefined).join("\n").trim();
}

function normalizeEntries(input) {
  if (!input) return [];
  if (input instanceof Map) return [...input.entries()];
  if (Array.isArray(input)) {
    return input.map((item) => [item?.agent ?? "agente", item?.text ?? item?.answer ?? String(item ?? "")]);
  }
  if (typeof input === "object") return Object.entries(input);
  return [];
}

/**
 * Round 1 di Confronto: analisi indipendente (modalità sola lettura / piano).
 */
export function buildDiscussRound1Prompt(request, state = "") {
  const parts = [
    "Stai partecipando al Round 1 (analisi indipendente) di un confronto tra più agenti AI.",
    "Lavora in sola lettura: NON modificare file e NON eseguire azioni distruttive.",
    "",
    "Fornisci in italiano una risposta chiara, concreta e strutturata con:",
    "1. Proposta concreta (approccio consigliato e file/componenti coinvolti).",
    "2. Rischi principali e casi limite.",
    "3. Trade-off rispetto alle alternative plausibili.",
    "Sii diretto e pragmatico: niente preamboli inutili.",
    "Chiudi con una riga esatta: `POSIZIONE: <la tua scelta principale in una frase>`.",
  ];
  if (state && String(state).trim()) {
    parts.push("", "## Contesto condiviso corrente", clipText(state, 5000));
  }
  parts.push("", "## Richiesta", String(request ?? "").trim());
  return parts.join("\n");
}

const LETTERS = "ABCDEFGH";

/**
 * Round 2+ di Confronto: critica anonima. Le risposte degli altri arrivano come «Risposta A, B…»
 * senza nome, così si giudicano gli argomenti e non chi li ha scritti. Ognuno aggiorna la propria
 * posizione e dichiara se ora è d'accordo con gli altri (ACCORDO: SI/NO).
 */
export function buildDiscussRound2Prompt(
  request,
  ownAgent,
  ownAnswer,
  otherAnswers,
  agentNames = DEFAULT_AGENT_NAMES,
  round = 2,
  { challenge = false } = {}
) {
  // L'ordine delle risposte altrui è quello ricevuto: il runner lo mescola a ogni round.
  const others = normalizeEntries(otherAnswers).filter(([a, text]) => a !== ownAgent && String(text ?? "").trim());

  const intro = challenge
    ? [
        `Partecipi al Round ${round} (sfida al consenso) di un confronto tra più agenti AI.`,
        "Lavora in sola lettura.",
        "",
        "Nel round precedente vi siete trovati tutti d'accordo subito. Un accordo così rapido va messo alla prova:",
        "prima di confermarlo, cerca cosa lo farebbe crollare.",
        "Qui sotto trovi la tua ultima risposta e quelle degli altri partecipanti, anonime (Risposta A, B…). Rispondi in italiano con:",
        "1. Cosa rompe la soluzione condivisa: lo scenario, il vincolo o il dato che la farebbe fallire.",
        "2. Cosa avete mancato tutti: un rischio o un'alternativa seria che nessuna risposta (nemmeno la tua) ha considerato.",
        "3. Verdetto: l'accordo regge? Se sì, perché; se no, cosa cambi.",
        "Regola: non confermare per cortesia. Se non trovi un punto debole reale, dillo e conferma.",
      ]
    : [
        `Partecipi al Round ${round} (critica anonima) di un confronto tra più agenti AI.`,
        "Lavora in sola lettura.",
        "",
        "Qui sotto trovi la tua ultima risposta e quelle degli altri partecipanti, anonime (Risposta A, B…).",
        "Giudica gli argomenti, non chi li ha scritti. Rispondi in italiano con:",
        "1. Critica: per ogni risposta (citala per lettera) punti ciechi, assunzioni sbagliate, rischi mancanti.",
        "2. Classifica: ordina le risposte altrui dalla più solida alla meno solida, con un motivo ciascuna.",
        "3. Cosa avete mancato tutti: un rischio o un'alternativa che nessuna risposta (nemmeno la tua) ha considerato.",
        "4. Posizione aggiornata: cosa tieni, cosa cambi della tua proposta e perché.",
        "Regola: NIENTE convenevoli e NIENTE conferme generiche. Vai dritto ai nodi critici.",
      ];

  const parts = [
    ...intro,
    "",
    "Chiudi con queste righe esatte, in quest'ordine:",
    "`POSIZIONE: <la tua scelta principale aggiornata, in una frase>`",
    "`CAMBIATO: NO` se la tua posizione è la stessa del round prima, altrimenti `CAMBIATO: SI — <l'argomento o il fatto preciso che ti ha convinto>`. Cambiare idea senza un motivo preciso non conta come accordo.",
    "Solo se resti in disaccordo: `PROVA: <cosa dimostrerebbe chi ha ragione: un test, una misura, un dato>`.",
    "`ACCORDO: SI` se sulle decisioni principali ora coincidi nella sostanza con gli altri, altrimenti `ACCORDO: NO`.",
    "",
    "## Richiesta originale",
    String(request ?? "").trim(),
    "",
    "## La tua ultima risposta",
    clipText(ownAnswer, 4000),
    "",
    "## Risposte degli altri partecipanti (anonime)",
  ];

  others.forEach(([, text], i) => {
    parts.push(`### Risposta ${LETTERS[i] ?? i + 1}\n${clipText(text, 4000)}`);
  });

  return parts.join("\n\n");
}

/**
 * Sintesi finale di Confronto: unisce il consenso e, se resta una scelta che spetta all'utente,
 * chiude con il blocco «DOMANDA PER L'UTENTE» (la chat lo mostra come card con le opzioni).
 */
export function buildDiscussSynthesisPrompt(
  request,
  round1Map,
  round2Map,
  agentNames = DEFAULT_AGENT_NAMES,
  { consensus = null, rounds = 2, challenged = false, caved = [] } = {}
) {
  const names = { ...DEFAULT_AGENT_NAMES, ...(agentNames ?? {}) };
  const r1 = normalizeEntries(round1Map).filter(([, t]) => String(t ?? "").trim());
  const r2 = normalizeEntries(round2Map).filter(([, t]) => String(t ?? "").trim());

  const parts = [
    "Sei incaricato della SINTESI FINALE di questo confronto multi-agente.",
    "Produci in italiano un piano finale chiaro, coerente e subito eseguibile che:",
    "1. Riassuma i punti di consenso emersi.",
    "2. Risolva esplicitamente ogni disaccordo motivando la scelta adottata. Per ogni disaccordo che resta, scrivi",
    "   cosa dimostrerebbe chi ha ragione (un test, una misura, un dato) e il modo più rapido per verificarlo.",
    "3. Elenchi i passi operativi concreti, i rischi mitigati e i criteri di verifica.",
    "Sii conciso e azionabile.",
    "",
    "Se resta un disaccordo che cambia il risultato, o una scelta che dipende da preferenze o vincoli che",
    "solo l'utente conosce, NON decidere a caso: chiudi la risposta con questo blocco, esattamente così",
    "(da 2 a 4 opzioni, una riga ciascuna):",
    "",
    "DOMANDA PER L'UTENTE",
    "Domanda: <la domanda, in una frase>",
    "1. <opzione> — <chi la sostiene>",
    "2. <opzione> — <chi la sostiene>",
    "",
    "Se invece la scelta è chiara, non aggiungere il blocco.",
    "",
    consensus === true
      ? `Esito dei giri: gli agenti hanno dichiarato di essere d'accordo dopo ${rounds} round.`
      : consensus === false
        ? `Esito dei giri: dopo ${rounds} round gli agenti sono ancora in disaccordo.`
        : "",
    challenged ? "Prima della sintesi l'accordo è stato messo alla prova con un round di sfida: dai peso ai punti deboli emersi lì." : "",
    caved.length
      ? `Attenzione: ${caved.map((a) => agentLabel(a, names)).join(", ")} ha dichiarato accordo cambiando posizione senza un motivo preciso. Non considerarlo un vero accordo.`
      : "",
    "",
    "## Richiesta originale",
    String(request ?? "").trim(),
    "",
    "## Round 1 — Analisi indipendenti",
  ];

  for (const [agent, text] of r1) {
    parts.push(`### ${agentLabel(agent, names)}\n${clipText(text, 3500)}`);
  }

  if (r2.length) {
    parts.push("", "## Ultimo round — Critiche e posizioni aggiornate");
    for (const [agent, text] of r2) {
      parts.push(`### ${agentLabel(agent, names)}\n${clipText(text, 3000)}`);
    }
  }

  return parts.join("\n\n");
}

/** `ACCORDO: SI|NO` nell'ultima riga che lo contiene: true, false o null se manca. */
export function parseAgreement(text) {
  const all = [...String(text ?? "").matchAll(/ACCORDO\s*\**\s*[:：]\s*\**\s*(S[IÌ]|NO)(?![A-Za-z])/gi)];
  if (!all.length) return null;
  return !/^NO$/i.test(all[all.length - 1][1]);
}

/** `CAMBIATO: SI — motivo | NO` (ultima riga): { changed: true|false|null, reason }. */
export function parseChange(text) {
  const all = [...String(text ?? "").matchAll(/CAMBIATO\s*\**\s*[:：]\s*\**\s*(S[IÌ]|NO)(?![A-Za-z])[^\S\n]*\**[^\S\n]*(?:[—–:,-][^\S\n]*)?([^\n]*)/gi)];
  if (!all.length) return { changed: null, reason: "" };
  const last = all[all.length - 1];
  const reason = last[2].replace(/\*+/g, "").replace(/`/g, "").trim();
  return { changed: !/^NO$/i.test(last[1]), reason: /^<.*>$/.test(reason) ? "" : reason };
}

/** Blocco «DOMANDA PER L'UTENTE» in fondo alla sintesi → { question, options: [{ text, by }] } o null. */
export function parseUserQuestion(text) {
  const src = String(text ?? "");
  const idx = src.search(/^[#>*\s]*DOMANDA PER L['’]UTENTE\b/im);
  if (idx < 0) return null;
  const lines = src.slice(idx).split("\n").slice(1).map((l) => l.trim()).filter(Boolean);
  let question = "";
  const options = [];
  for (const l of lines) {
    const q = l.match(/^\**\s*Domanda\s*\**\s*[:：]\s*\**\s*(.+?)\s*$/i);
    if (q && !question) { question = q[1].replace(/\*+$/, "").trim(); continue; }
    const o = l.match(/^(?:\d+[.)]|[-*])\s+(.+)$/);
    if (!o) continue;
    const [opt, by] = o[1].split(/\s+[—–]\s+|\s+-\s+(?=[^-]*$)/);
    options.push({ text: opt.replace(/\*\*/g, "").trim(), by: (by ?? "").replace(/\*\*/g, "").trim() });
    if (options.length >= 4) break;
  }
  if (!question || options.length < 2) return null;
  return { question, options };
}

/**
 * Prompt per il Reviewer nella modalità Builder + Reviewer (sola lettura).
 */
export function buildReviewerPrompt(
  request,
  builderAgent,
  builderSummary,
  gitDiff,
  agentNames = DEFAULT_AGENT_NAMES
) {
  const names = { ...DEFAULT_AGENT_NAMES, ...(agentNames ?? {}) };
  const builderName = agentLabel(builderAgent, names);

  const parts = [
    `Sei il Reviewer (in sola lettura) per il lavoro appena svolto da ${builderName}.`,
    "Esamina la richiesta originale, il riepilogo del builder e il diff git qui sotto (puoi leggere i file nel repo se serve verificare dettagli).",
    "",
    "FORMATO OBBLIGATORIO DELLA RISPOSTA:",
    "- La PRIMA riga deve iniziare ESATTAMENTE con `APPROVED` oppure `CHANGES_REQUESTED`.",
    "- Se scrivi `CHANGES_REQUESTED`, elenca solo problemi concreti (bug, regressioni, requisiti mancanti, rischi di sicurezza o test mancanti) come lista numerata `1. ...`, indicando file e correzione attesa. Niente nitpick puramente stilistici.",
    "- Se scrivi `APPROVED`, conferma brevemente l'esito e segnala eventuali note opzionali non bloccanti.",
    "",
    "## Richiesta originale",
    String(request ?? "").trim(),
    "",
    `## Riepilogo di ${builderName}`,
    clipText(builderSummary || "(nessun riepilogo testuale)", 4000),
    "",
    "## Diff git corrente",
    gitDiff && String(gitDiff).trim()
      ? clipText(gitDiff, 16000)
      : "_(nessuna modifica rilevata nel diff git)_",
  ];

  return parts.join("\n");
}

/**
 * Prompt di correzione inviato al Builder dopo un `CHANGES_REQUESTED` del Reviewer.
 */
export function buildFixPrompt(
  request,
  reviewerAgent,
  reviewFeedback,
  agentNames = DEFAULT_AGENT_NAMES
) {
  const names = { ...DEFAULT_AGENT_NAMES, ...(agentNames ?? {}) };
  const reviewerName = agentLabel(reviewerAgent, names);

  return [
    `Il Reviewer (${reviewerName}) ha richiesto alcune correzioni sul tuo lavoro precedente.`,
    "Affronta in modo mirato e completo i punti elencati qui sotto, verifica che tutto funzioni e riassumi in italiano cosa hai sistemato.",
    "",
    "## Richiesta originale",
    String(request ?? "").trim(),
    "",
    `## Feedback di ${reviewerName}`,
    clipText(reviewFeedback, 6000),
  ].join("\n");
}
