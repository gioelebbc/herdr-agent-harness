// Chat con l'agente del progetto, senza terminale.
// Scegli Claude, Codex, Gemini o Auto, modalità di collaborazione e permessi (⇧Tab per cambiare).
// Ogni turno gira con harness/runner.mjs in background; la chat legge gli eventi
// da ~/.config/herdr-app/data/agent-chat/<id>/. Se cambi agente a metà chat, il
// nuovo agente riceve il riassunto di quello che è successo dopo il suo ultimo turno.
// Props: { folder, chat, agent?, mode?, collabMode?, role?, draft?, resume?: { agent, session, title, from } }

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, TextView, ScrollHandle, Popup } from "gpui-base";
import { exec, appHome, home, readTextFile, writeTextFile, pickFiles, theme, props, notify, run, nextCommand, panes, focused, playSound, shared, setShared, pickFolder } from "herdr";
import { mkdir } from "fs/promises";
import {
  DEFAULT_COMPACT_AT,
  DEFAULT_AGENT_NAMES,
  DEFAULT_CHAT_CONFIG,
  compactThreshold,
  isAutoCompactEnabled,
  mergeChatConfig,
  resolveChatSelection,
  patchHarnessJson,
  patchAutoCompactJson,
  formatQuotaStatus,
  activeSessions,
  latestContext,
  shouldAutoCompact,
  canCompact,
  buildContextFor,
  buildCompactPrompt,
} from "./compact.js";

const AGENTS = {
  claude: { name: "Claude", icon: () => image("icons/claude.svg").size(13) },
  codex: { name: "Codex", icon: () => image("icons/codex.svg").size(13) },
  gemini: { name: "Gemini", icon: () => svg("icons/gemini.svg").size(13).text_color("#8e75b2") },
};
const COLLAB_MODES = [
  { key: "single", name: "Singolo", short: "Singolo", hint: "Un agente (con auto-swap se attivo)" },
  { key: "discuss", name: "Confronto", short: "Confronto", hint: "Critica anonima fino al consenso; se non concordano, scegli tu" },
  { key: "review", name: "Builder + Reviewer", short: "Builder+Review", hint: "Uno implementa, un altro fa review del diff" },
];
// Effort dei modelli (nomi delle CLI → etichette).
const EFFORT_NAMES = { none: "nessuno", low: "basso", medium: "medio", high: "alto", xhigh: "molto alto", max: "max", ultra: "ultra" };
const shortDateTime = (ms) => {
  const d = new Date(ms);
  const p2 = (n) => String(n).padStart(2, "0");
  return `${d.getDate()}/${d.getMonth() + 1} alle ${p2(d.getHours())}:${p2(d.getMinutes())}`;
};
// Il blocco «DOMANDA PER L'UTENTE» della sintesi (lo mostra la card).
const withoutQuestionBlock = (text) => {
  const src = String(text ?? "");
  const idx = src.search(/^[#>*\s]*DOMANDA PER L['’]UTENTE\b/im);
  return idx < 0 ? src : src.slice(0, idx).trimEnd();
};
const MODEL_CATALOG_TTL = 24 * 60 * 60 * 1000; // l'elenco dei modelli si aggiorna una volta al giorno
const MODES = [
  { key: "plan", name: "Piano", hint: "legge ovunque e propone, non modifica", color: "ansi4" },
  { key: "edits", name: "Modifiche", hint: "legge e modifica file ovunque, niente comandi", color: "ansi3" },
  { key: "auto", name: "Auto", hint: "tutti i permessi: file, comandi, rete", color: "ansi1" },
];
const formatClock = (ms) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const autoIcon = (color) => div().text_size(12).text_color(color).child("✦");
const tilde = (p) => (p && p.startsWith(home() + "/") ? "~" + p.slice(home().length) : p);
const baseName = (p) => (p ?? "").replace(/\/+$/, "").split("/").pop();
const today = () => new Date().toISOString().slice(0, 10);
const slug = (s) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "piano";
const shellQuote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const expand = (p) => (p === "~" ? home() : p?.startsWith("~/") ? home() + p.slice(1) : p);
// Percorso assoluto senza "." e "..": per i repo relativi di .agents/config.json (es. "../mio-frontend").
const resolvePath = (base, p) => {
  const out = [];
  for (const s of (p.startsWith("/") ? p : `${base}/${p}`).split("/")) {
    if (!s || s === ".") continue;
    if (s === "..") out.pop(); else out.push(s);
  }
  return "/" + out.join("/");
};
// Link nei messaggi: web nel browser, .md e file di testo nel lettore (mod plan-view) in una tab,
// cartelle e file binari (xlsx, pdf, immagini) con l'app di sistema. Percorsi relativi = dal progetto.
async function openLink(url, baseDir, folder, cx) {
  if (/^(https?|mailto):/i.test(url)) { cx.open_url(url); return; }
  if (url.startsWith("#")) return;
  let p = url.replace(/^file:\/\//i, "");
  try { p = decodeURIComponent(p); } catch {}
  p = p.replace(/#.*$/, "").replace(/:\d+(:\d+)?$/, "");
  p = resolvePath(baseDir, expand(p));
  const r = await exec("/bin/sh", ["-c", 'if [ -d "$1" ]; then echo dir; elif [ -f "$1" ]; then /usr/bin/file -b --mime-encoding "$1"; else echo missing; fi', "sh", p]).catch(() => null);
  const kind = (r?.stdout ?? "missing").trim();
  if (kind === "missing") { notify({ title: "File non trovato", body: tilde(p), level: "warning", timeout: 4000 }); return; }
  if (kind === "dir" || kind === "binary") { exec("/usr/bin/open", [p]); return; }
  run("tab.new", { name: baseName(p), mod: "plan-view", props: { file: p, folder } });
}
// Repository collegati: personali in <herdr>/repos.json ({ "<progetto>": ["~/…"] }, percorsi di questo computer),
// condivisi col team in .agents/config.json "repos" (meglio relativi, es. "../mio-backend").
const REPOS_FILE = () => `${appHome()}/repos.json`;
const PANES = "agent-chat.panes"; // pane id -> chat id, per ritrovare la propria pane
// Sincronizzazione live delle preferenze tra più chat aperte.
const AUTO_COMPACT_SYNC = "agent-chat.autoCompact";
const ORCH_PREFS_SYNC = "agent-chat.orchPrefs";
// Stato UI per chat (agente, modalità, collaborazione, ruolo): sopravvive ai reload del mod.
const UI_STATE = "agent-chat.uiState";
// Menzioni @file. Il pannello Files chiede di citare un file scrivendo qui { path, at, done }.
const MENTION_REQ = "agent-chat.mention";
// Elenco dei file di una cartella: git (tracciati + nuovi, senza gli ignorati) o find senza le cartelle pesanti.
const MENTION_LIST = 'd="$1"; if git -C "$d" rev-parse --is-inside-work-tree >/dev/null 2>&1; then git -C "$d" ls-files -co --exclude-standard; '
  + 'else cd "$d" && find . \\( -name node_modules -o -name .git -o -name .venv -o -name dist -o -name build -o -name .next -o -name __pycache__ -o -name .pytest_cache -o -name .mypy_cache -o -name .cache -o -name target \\) -prune -o -type f -print | sed "s|^\\./||"; fi 2>/dev/null | head -20000';
const MENTION_RE = /(^|[\s(])@(?:"([^"]+)"|([^\s@"]+))/g;
const mentionItem = (root, rel, dir) => {
  const ins = root.prefix + rel;
  return { ins, abs: root.dir + "/" + rel.replace(/\/$/, ""), name: baseName(rel), lower: ins.toLowerCase(), dir };
};
const subseq = (q, s) => { let i = 0; for (const c of s) if (c === q[i] && ++i === q.length) return true; return !q.length; };
// Nome che inizia con la ricerca, poi nome che la contiene, poi percorso, poi lettere in ordine.
function matchMentions(list, query) {
  const q = query.toLowerCase(), out = [];
  for (const it of list) {
    const name = it.name.toLowerCase();
    const s = !q ? (it.ins.replace(/\/$/, "").includes("/") ? 2 : 1)
      : name.startsWith(q) ? 0 : name.includes(q) ? 1 : it.lower.includes(q) ? 2 : subseq(q, it.lower) ? 3 : -1;
    if (s >= 0) out.push([s, it]);
  }
  out.sort((a, b) => a[0] - b[0] || a[1].ins.length - b[1].ins.length || a[1].ins.localeCompare(b[1].ins));
  return out.slice(0, 8).map((x) => x[1]);
}

// Se folder è un worktree git, la task list condivisa vive nel checkout principale.
async function worktreeInfo(folder) {
  const r = await exec("git", ["-C", folder, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--abbrev-ref", "HEAD"]).catch(() => null);
  if (!r || r.code !== 0) return null;
  const [top, common, branch] = r.stdout.trim().split("\n");
  const main = common.endsWith("/.git") ? common.slice(0, -5) : null;
  return main && main !== top ? { main, top, branch } : null;
}

function quotaLine(q, now = Date.now()) {
  const bits = [];
  if (!q) return bits;
  for (const k of ["claude", "codex", "gemini"]) {
    const entry = q[k];
    if (!entry) continue;
    const st = formatQuotaStatus(q, k, now);
    if (st.blocked) {
      bits.push({ text: `${DEFAULT_AGENT_NAMES[k]} ${st.text}`, hot: true });
    } else if (k === "claude") {
      if (typeof entry.five_hour?.utilization === "number") {
        bits.push({ text: `Claude 5h ${Math.round(entry.five_hour.utilization * 100)}%`, hot: entry.five_hour.utilization >= 0.8 });
      }
      if (typeof entry.seven_day?.utilization === "number") {
        bits.push({ text: `7g ${Math.round(entry.seven_day.utilization * 100)}%`, hot: entry.seven_day.utilization >= 0.8 });
      }
    } else if (st.text !== "libero") {
      bits.push({ text: `${DEFAULT_AGENT_NAMES[k]} ${st.text}`, hot: st.hot });
    }
  }
  return bits;
}
const kTok = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

export default class AgentChat extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.folder = p.folder ?? home();
    this.chat = p.chat ?? (Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
    this.dir = `${appHome()}/data/agent-chat/${this.chat}`;
    this.config = { ...DEFAULT_CHAT_CONFIG, compactAt: { ...DEFAULT_COMPACT_AT } };
    const savedUi = this.readUiState();
    this.agent = savedUi?.agent ?? p.agent ?? null;
    this.mode = savedUi?.mode ?? p.mode ?? null;
    this.collabMode = savedUi?.collabMode ?? p.collabMode ?? null;
    this.collabAgents = null;
    this.openMenu = null; // "agent" | "collab" | "mode" | "role" | null
    this.role = savedUi && "role" in savedUi ? savedUi.role : p.role; // chiave della skill-ruolo (undefined = da ripristinare, null = nessuno)
    this.roles = []; // [{ key, name, file }] da .agents/skills/*/SKILL.md con "ruolo:" nel frontmatter
    this.events = [];
    this.live = "";
    this.running = false;
    this.runningCompact = false;
    this.runningCommand = "";
    this.hasHarness = true;
    this.input = TextareaState.new({ placeholder: "Scrivi all'agente…  (Invio invia · ⇧Invio a capo · ⇧Tab modalità · @ file · ! comando terminale)", value: p.draft ?? "" });
    this.input.set_auto_grow(2, 12);
    // Invio invia, ⇧Invio va a capo. La Textarea di Herdr fa il contrario (Invio = a capo, ⇧Invio e
    // ⌘Invio = "submit") e tiene per sé quei tasti: on_key_down della chat non li vede mai. Quindi:
    // 1) scorciatoie nostre più forti nel contesto "AgentChatComposer > Input" (vedi composer);
    // 2) riserva: se comunque Invio inserisce un a capo, change lo toglie e invia (plainEnter);
    // 3) "submit" con shift = a capo, senza = invia (⌘Invio).
    this.input.on("submit", (e, cx) => { if (e.shift) this.newline(); else this.enterKey(cx); cx.notify(); });
    this.input.on("paste_other", (_e, cx) => this.pasteImage(cx));
    this.attachments = []; // immagini da mandare col prossimo messaggio (percorsi assoluti in <chat>/allegati)
    // Coda: messaggi scritti mentre un agente lavora. Partono da soli a fine turno, in ordine;
    // "Invia ora" interrompe il turno e manda subito quel messaggio. Salvata in <chat>/queue.json.
    this.queue = []; // [{ id, text, images }]
    this.drainPending = false; // un turno è finito: alla prima occasione parte il prossimo in coda
    this.sendNowId = null; // messaggio da mandare appena il turno interrotto si chiude
    this.turnStartedAt = 0; // quando è partito l'ultimo turno lanciato da questa vista
    // Modello ed effort per agente: { claude: { model, name, effort, id }, ... } (id = quello passato alla CLI).
    this.models = savedUi?.models && typeof savedUi.models === "object" ? savedUi.models : {};
    this.reviewRoles = savedUi?.reviewRoles ?? null; // { builder, reviewer } per Builder + Reviewer
    this.catalog = null; // elenco modelli da data/agent-chat/models.json (harness/models.mjs)
    this.catalogLoading = false;
    this.expandedAgent = null; // provider aperto nel menu dei modelli
    this.lastShellDraft = (p.draft ?? "").trimStart().startsWith("!");
    this.input.on("change", (_e, cx) => {
      if (this.plainEnter(cx)) return;
      this.updateMention(cx);
      const isSh = this.input.value().trimStart().startsWith("!");
      if (isSh !== this.lastShellDraft) { this.lastShellDraft = isSh; cx.notify(); }
    });
    this.lastValue = this.input.value();
    const KEYS = Symbol.for("agent-chat.keys.v1");
    if (!globalThis[KEYS]) {
      try {
        cx.bind_keys([
          { keystroke: "enter", action: "agent_chat_enter", context: "AgentChatComposer > Input" },
          { keystroke: "shift-enter", action: "agent_chat_newline", context: "AgentChatComposer > Input" },
          { keystroke: "up", action: "agent_chat_up", context: "AgentChatComposer > Input" },
          { keystroke: "down", action: "agent_chat_down", context: "AgentChatComposer > Input" },
          { keystroke: "tab", action: "agent_chat_tab", context: "AgentChatComposer > Input" },
          { keystroke: "escape", action: "agent_chat_escape", context: "AgentChatComposer > Input" },
        ]);
        globalThis[KEYS] = true;
      } catch {}
    }
    this.mention = null; // { start, query, sel, items } mentre si scrive @…
    this.openedAt = Date.now();
    this.lastAutoCompactSync = this.openedAt;
    this.lastOrchSync = this.openedAt;
    this.input.focus();
    cx.timer.after(300, () => this.input.focus());
    this.scroll = ScrollHandle.new();
    this.lastCount = -1;
    this.scrollPending = 0;
    this.wasViewing = false;
    this.wt = null;
    this.repos = []; // [{ path, shared, ok }]
    this.sentRepos = null; // repo già comunicati all'agente in questa vista
    this.quota = null;
    this.myPane = null;
    this.dict = null; // dettatura: { status: starting|recording|transcribing, since }
    this.dictDir = `${appHome()}/data/dictation/${this.chat}`;

    cx.spawn(async (cx) => {
      let globalCfg = null;
      let projectCfg = null;
      try {
        const globalText = await readTextFile(`${appHome()}/harness.json`);
        if (globalText) globalCfg = JSON.parse(globalText);
      } catch {}
      try {
        const text = await readTextFile(`${this.folder}/.agents/config.json`);
        if (text) projectCfg = JSON.parse(text);
      } catch {}
      this.config = mergeChatConfig(this.config, globalCfg, projectCfg);
      this.wt = await worktreeInfo(this.folder);
      await this.loadRepos();
      this.hasHarness = (await readTextFile(`${this.folder}/.agents/TASKS.md`)) !== null
        || (this.wt && (await readTextFile(`${this.wt.main}/.agents/TASKS.md`)) !== null);
      const allowed = this.allowed();
      this.collabAgents = [...allowed];
      await this.loadRoles();
      await this.refresh();
      await this.loadQueue();
      this.loadCatalog(cx);
      const resolved = resolveChatSelection({
        props: p,
        savedUi: this.readUiState(),
        events: this.events,
        config: this.config,
        allowed,
      });
      this.agent = resolved.agent;
      this.mode = resolved.mode;
      this.collabMode = resolved.collabMode;
      this.role = resolved.role && this.roles.some((r) => r.key === resolved.role) ? resolved.role : null;
      if (this.events.length > 0 || this.readUiState()) this.saveUiState();
      // Ripresa di una sessione nata altrove (terminale, app Claude): la chat parte dalla sua sessione.
      if (p.resume?.session && AGENTS[p.resume.agent] && !this.events.some((e) => e.t === "session" && e.id === p.resume.session)) {
        await mkdir(this.dir, { recursive: true });
        const eventsPath = `${this.dir}/events.jsonl`;
        const cur = await readTextFile(eventsPath);
        const at = Date.now();
        const add = [
          { t: "session", id: p.resume.session, agent: p.resume.agent, at },
          { t: "resumed", agent: p.resume.agent, title: p.resume.title ?? "", from: p.resume.from ?? "terminale", at },
        ].map((e) => JSON.stringify(e) + "\n").join("");
        await writeTextFile(eventsPath, (cur ?? "") + add, cur);
        await this.writeMeta(p.resume.title || "Sessione ripresa");
        if (this.allowed().includes(p.resume.agent)) this.agent = p.resume.agent;
        await this.refresh();
      }
      // La bozza iniziale serve solo a una chat nuova: dopo un riavvio non deve ricomparire.
      if (p.draft && this.events.some((e) => e.t === "user") && this.input.value() === p.draft) this.input.set_value("");
      this.pinToBottom(cx);
      cx.notify();
    });
    // Comandi da palette/tastiera: herdr-app do agent-chat.send | agent-chat.mode | agent-chat.stop
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "send") this.send(cx);
        else if (c === "mode") this.cycleMode();
        else if (c === "stop") this.stop(cx);
        else if (c === "focus") this.input.focus();
        else if (c === "dictate") this.toggleDictation(cx);
        else if (c === "compact") this.compact(cx);
        else if (c === "toggle-auto-compact") this.toggleAutoCompact(cx);
        cx.notify();
      }
    });
    this.claimPane();
    this.wasViewing = this.viewing();
    cx.timer.every(1500, () => this.claimPane());
    cx.timer.every(250, (cx) => {
      if (!this.myPane) this.claimPane();
      const v = this.viewing();
      if (v && !this.wasViewing) {
        this.wasViewing = true;
        this.pinToBottom(cx);
      } else if (!v) {
        this.wasViewing = false;
      }
      if (this.dict && !this.dictPolling) this.pollDictation(cx);
      this.takeMentionRequest(cx);
      this.drainQueue(cx);
      this.syncAutoCompact(cx);
      this.syncOrchPrefs(cx);
    });
    cx.timer.every(450, (cx) => {
      if (!this.running || this.refreshing) return;
      cx.spawn(async (cx) => { await this.refresh(cx); cx.notify(); });
    });
  }

  readUiState() {
    const map = shared(UI_STATE);
    return map && typeof map === "object" ? (map[this.chat] ?? null) : null;
  }

  saveUiState() {
    const prev = shared(UI_STATE);
    const map = prev && typeof prev === "object" ? { ...prev } : {};
    const entry = {
      agent: this.agent ?? null,
      mode: this.mode ?? null,
      collabMode: this.collabMode ?? null,
      models: this.models ?? {},
      reviewRoles: this.reviewRoles ?? null,
      at: Date.now(),
    };
    if (this.role !== undefined) entry.role = this.role;
    map[this.chat] = entry;
    const entries = Object.entries(map);
    if (entries.length > 60) {
      entries.sort((a, b) => (b[1]?.at ?? 0) - (a[1]?.at ?? 0));
      setShared(UI_STATE, Object.fromEntries(entries.slice(0, 60)));
    } else {
      setShared(UI_STATE, map);
    }
  }

  // Ritrova la pane di questa chat (le pane dei mod non espongono le props).
  claimPane() {
    const map = { ...(shared(PANES) ?? {}) };
    const mine = panes().filter((p) => p.mod === "agent-chat");
    const live = new Set(mine.map((p) => p.pane));
    let changed = false;
    for (const id of Object.keys(map)) if (!live.has(id)) { delete map[id]; changed = true; }
    let pane = Object.keys(map).find((id) => map[id] === this.chat) ?? null;
    if (!pane) {
      const free = mine.filter((p) => !map[p.pane]);
      if (free.length === 1) { pane = free[0].pane; map[pane] = this.chat; changed = true; }
    }
    if (changed) setShared(PANES, map);
    this.myPane = pane;
  }

  viewing() {
    const f = focused();
    return Boolean(this.myPane && f && f.pane === this.myPane);
  }

  // Porta la chat fino alla sentinella in fondo su più frame: i blocchi Markdown misurano
  // la loro altezza dopo il primo layout, così tornando da un'altra tab si apre sempre in fondo.
  pinToBottom(cx) {
    this.scrollPending = Math.max(this.scrollPending ?? 0, 2);
    if (cx) {
      cx.notify();
      cx.timer.after(80, (cx) => { this.scrollPending = Math.max(this.scrollPending ?? 0, 1); cx.notify(); });
      cx.timer.after(220, (cx) => { this.scrollPending = Math.max(this.scrollPending ?? 0, 1); cx.notify(); });
    }
  }

  // Fine turno: avviso + suono (solo se non stai già guardando), e auto-compact se superata la soglia.
  finished(cx) {
    const last = [...this.events].reverse();
    const done = last.find((e) => e.t === "done");
    if (!done) return;
    // Coda: solo per la fine del turno lanciato qui (non per un "done" vecchio letto mentre il nuovo
    // turno sta partendo). Un turno interrotto con Stop non fa partire la coda, "Invia ora" sì.
    if (this.queue.length && (done.at ?? 0) >= this.turnStartedAt && (!done.stopped || this.sendNowId)) this.drainPending = true;
    if (done.agent === "shell") {
      if (!this.viewing()) {
        const sh = last.find((e) => e.t === "shell");
        notify({
          title: done.stopped ? `Terminale interrotto · ${baseName(this.wt ? this.wt.main : this.folder)}` : !done.ok ? `Terminale: uscita ${sh?.code ?? 1} · ${baseName(this.wt ? this.wt.main : this.folder)}` : `Terminale: fatto · ${baseName(this.wt ? this.wt.main : this.folder)}`,
          body: sh?.command ? `$ ${sh.command}`.slice(0, 140) : "",
          level: !done.ok ? "error" : "success",
          timeout: 8000,
          action: this.myPane ? { name: "pane.focus", args: { pane: this.myPane } } : undefined,
        });
      }
      return;
    }
    const who = AGENTS[done.agent]?.name ?? done.agent;
    if (done.compact) {
      if (!done.ok && !done.stopped) {
        playSound("blocked");
        notify({ title: `${who}: compattazione non riuscita`, body: "La sessione precedente è rimasta attiva.", level: "warning", timeout: 8000 });
      }
      return;
    }
    const plan = last.slice(0, last.indexOf(done) + 50).find((e) => e.t === "plan" && e.at >= (this.runningSince ?? 0) - 1000);
    const text = last.find((e) => e.t === "text");
    const error = last.find((e) => e.t === "error" && e.at >= (this.runningSince ?? 0) - 1000);
    const blocked = Boolean(plan) || !done.ok || Boolean(done.reviewPending) || Boolean(done.question);
    playSound(blocked ? "blocked" : "done");
    if (!this.viewing()) {
      notify({
        title: done.stopped ? `${who} interrotto · ${baseName(this.wt ? this.wt.main : this.folder)}` : !done.ok ? `${who}: errore · ${baseName(this.wt ? this.wt.main : this.folder)}` : plan ? `${who} ha un piano da approvare · ${baseName(this.wt ? this.wt.main : this.folder)}` : done.reviewPending ? `${who}: restano correzioni della review · ${baseName(this.wt ? this.wt.main : this.folder)}` : done.question ? `Confronto: serve una tua scelta · ${baseName(this.wt ? this.wt.main : this.folder)}` : `${who} ha finito · ${baseName(this.wt ? this.wt.main : this.folder)}`,
        body: ((done.question ? last.find((x) => x.t === "question")?.question : null) ?? (error && !done.ok ? error.text : text?.text) ?? "").replace(/[#*`>]/g, "").split("\n").find((l) => l.trim())?.slice(0, 140) ?? "",
        level: !done.ok ? "error" : plan || done.reviewPending || done.question ? "warning" : "success",
        timeout: 12000,
        action: this.myPane ? { name: "pane.focus", args: { pane: this.myPane } } : undefined,
      });
    }
    if (cx && done.ok && !done.stopped && shouldAutoCompact(this.events, done.agent, this.config)) {
      this.compact(cx, { auto: true, agent: done.agent });
    }
  }

  // ---- Modelli ed effort ----
  loadCatalog(cx, force = false) {
    const path = `${appHome()}/data/agent-chat/models.json`;
    cx.spawn(async (cx) => {
      let cat = null;
      try { cat = JSON.parse((await readTextFile(path)) ?? "null"); } catch {}
      if (cat) { this.catalog = cat; cx.notify(); }
      if ((!force && cat && Date.now() - (cat.at ?? 0) < MODEL_CATALOG_TTL) || this.catalogLoading) return;
      this.catalogLoading = true;
      cx.notify();
      try {
        await exec("/bin/zsh", ["-lc", `node ${shellQuote(appHome() + "/harness/models.mjs")} ${shellQuote(path)}`]);
        this.catalog = JSON.parse((await readTextFile(path)) ?? "null") ?? this.catalog;
      } catch {}
      this.catalogLoading = false;
      cx.notify();
    });
  }

  modelList(agent) {
    return Array.isArray(this.catalog?.[agent]) ? this.catalog[agent] : [];
  }

  modelEntry(agent) {
    const id = this.models[agent]?.model;
    return id ? (this.modelList(agent).find((m) => m.id === id) ?? null) : null;
  }

  // Id da passare alla CLI: per Gemini la variante con l'effort nel nome.
  modelSpecFor(entry, effort) {
    const v = entry.variants;
    const id = v ? (v[effort] ?? v.high ?? v.default ?? Object.values(v)[0]) : entry.id;
    return { model: entry.id, name: entry.name, effort: effort ?? null, id };
  }

  pickModel(agent, entry) {
    const prev = this.models[agent] ?? {};
    const effort = entry && prev.effort && (entry.efforts ?? []).includes(prev.effort) ? prev.effort : null;
    this.models = { ...this.models, [agent]: entry ? this.modelSpecFor(entry, effort) : null };
    this.saveUiState();
  }

  pickEffort(agent, effort) {
    const entry = this.modelEntry(agent);
    if (!entry) return;
    this.models = { ...this.models, [agent]: this.modelSpecFor(entry, effort) };
    this.saveUiState();
  }

  modelLabel(agent) {
    if (agent === "auto") return "Auto";
    const spec = this.models[agent];
    if (!spec?.model) return AGENTS[agent]?.name ?? agent;
    const name = this.modelEntry(agent)?.name ?? spec.name ?? spec.model;
    return spec.effort ? `${name} · ${EFFORT_NAMES[spec.effort] ?? spec.effort}` : name;
  }

  // Etichetta dei menu: dice sempre quale modello, anche quando è quello della CLI.
  triggerLabel(agent) {
    if (agent === "auto") return "Auto";
    return this.models[agent]?.model ? this.modelLabel(agent) : `${AGENTS[agent]?.name ?? agent} · predefinito`;
  }

  // Per il runner (--models): solo gli agenti con un modello scelto.
  modelSpecs() {
    const out = {};
    for (const a of Object.keys(AGENTS)) {
      const spec = this.models[a];
      if (!spec?.model) continue;
      const entry = this.modelEntry(a);
      const cur = entry ? this.modelSpecFor(entry, spec.effort) : spec;
      if (!cur.id) continue;
      out[a] = { model: cur.id, ...(cur.effort && a !== "gemini" ? { effort: cur.effort } : {}) };
    }
    return out;
  }

  // Builder + Reviewer: due agenti diversi tra quelli che partecipano.
  resolvedReviewRoles() {
    const pool = this.activeCollabAgents();
    let builder = this.reviewRoles?.builder;
    if (!pool.includes(builder)) builder = pool.includes(this.agent) ? this.agent : pool[0];
    let reviewer = this.reviewRoles?.reviewer;
    if (!pool.includes(reviewer) || reviewer === builder) reviewer = pool.find((a) => a !== builder) ?? null;
    return { builder, reviewer };
  }

  // Scelta di un'opzione dalla card: la risposta va, da sola, all'agente che ha fatto la sintesi.
  answerQuestion(q, k, cx) {
    const o = q.options?.[k];
    if (!o || this.running) return;
    const text = `Scelgo l'opzione ${k + 1}: ${o.text}. Prosegui su questa base.`;
    this.send(cx, { text, images: [], agent: AGENTS[q.agent] ? q.agent : this.agent, collab: "single" });
  }

  // ---- Coda dei messaggi ----
  async loadQueue() {
    try {
      const q = JSON.parse((await readTextFile(`${this.dir}/queue.json`)) ?? "[]");
      this.queue = Array.isArray(q) ? q.filter((m) => m && typeof m.text === "string") : [];
    } catch { this.queue = []; }
  }

  saveQueue() {
    const path = `${this.dir}/queue.json`;
    const body = JSON.stringify(this.queue, null, 2);
    mkdir(this.dir, { recursive: true })
      .then(() => readTextFile(path))
      .then((cur) => writeTextFile(path, body, cur))
      .catch(() => {});
  }

  enqueue(text, images) {
    this.queue.push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), text, images });
    this.saveQueue();
  }

  removeQueued(id) {
    this.queue = this.queue.filter((m) => m.id !== id);
    if (this.sendNowId === id) this.sendNowId = null;
    this.saveQueue();
  }

  // Rimette il messaggio nella casella per correggerlo (in fondo a quello che stai già scrivendo).
  editQueued(id) {
    const m = this.queue.find((x) => x.id === id);
    if (!m) return;
    this.removeQueued(id);
    const cur = this.input.value();
    this.input.set_value(cur.trim() ? `${cur.replace(/\s*$/, "\n")}${m.text}` : m.text);
    this.attachments = [...this.attachments, ...(m.images ?? []).filter((p) => !this.attachments.includes(p))];
    this.input.focus();
  }

  // "Invia ora": se un agente lavora lo interrompe e il messaggio parte appena il turno si chiude.
  sendNow(id, cx) {
    if (!this.queue.some((m) => m.id === id)) return;
    if (!this.running) { this.dispatchQueued(id, cx); return; }
    this.sendNowId = id;
    this.stop(cx);
  }

  drainQueue(cx) {
    if (!this.drainPending || this.running || this.refreshing) return;
    this.drainPending = false;
    const id = this.sendNowId ?? this.queue[0]?.id;
    this.sendNowId = null;
    if (id) this.dispatchQueued(id, cx);
  }

  dispatchQueued(id, cx) {
    const m = this.queue.find((x) => x.id === id);
    if (!m || this.running) return;
    this.removeQueued(id);
    const images = m.images ?? [];
    if (!images.length && m.text.startsWith("!")) {
      const cmd = m.text.slice(1).trim();
      if (cmd) this.runShell(cmd, cx, { fromQueue: true });
      return;
    }
    this.send(cx, { text: m.text, images });
  }

  allowed() {
    const a = (this.config.agents ?? []).filter((k) => AGENTS[k]);
    return a.length ? a : ["claude"];
  }

  async refresh(cx = null) {
    this.refreshing = true;
    try {
      const text = (await readTextFile(`${this.dir}/events.jsonl`)) ?? "";
      const events = [];
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try { events.push(JSON.parse(line)); } catch {}
      }
      this.events = events;
      this.live = (await readTextFile(`${this.dir}/live.txt`)) ?? "";
      const lastStart = events.map((e) => e.t).lastIndexOf("start");
      const lastDone = events.map((e) => e.t).lastIndexOf("done");
      const pid = await readTextFile(`${this.dir}/run.pid`);
      this.running = lastStart > lastDone && pid !== null;
      if (lastStart > lastDone && pid === null) this.running = false;
      const wasRunning = this.wasRunning;
      this.wasRunning = this.running;
      let activeAgent = this.running ? events[lastStart].agent : null;
      if (this.running) {
        for (let k = events.length - 1; k > lastStart; k--) {
          if (events[k].t === "handoff" && events[k].to) { activeAgent = events[k].to; break; }
          if (events[k].agent && AGENTS[events[k].agent]) { activeAgent = events[k].agent; break; }
        }
      }
      this.runningAgent = activeAgent;
      this.runningCompact = this.running ? Boolean(events[lastStart].compact) : false;
      this.runningCommand = this.running && events[lastStart]?.mode === "shell" ? (events[lastStart].command ?? "") : "";
      this.runningSince = this.running ? events[lastStart].at : this.runningSince;
      try { this.quota = JSON.parse((await readTextFile(`${appHome()}/data/agent-chat/quota.json`)) ?? "null"); } catch {}
      if (wasRunning && !this.running) this.finished(cx);
    } finally {
      this.refreshing = false;
    }
  }

  sessions() {
    return activeSessions(this.events);
  }

  compactTarget(preferred = null) {
    if (preferred && AGENTS[preferred]) return preferred;
    if (this.agent && AGENTS[this.agent]) return this.agent;
    for (let i = this.events.length - 1; i >= 0; i--) {
      const a = this.events[i].agent;
      if (a && AGENTS[a]) return a;
    }
    return this.allowed()[0];
  }

  activeCollabAgents() {
    const allowed = this.allowed();
    const picked = (this.collabAgents ?? allowed).filter((a) => allowed.includes(a));
    return picked.length >= 2 ? picked : allowed;
  }

  // Quello che l'agente non ha visto: riassunto di compattazione e messaggi dopo il suo ultimo turno.
  contextFor(agent) {
    return buildContextFor(this.events, agent, DEFAULT_AGENT_NAMES);
  }

  // Compatta il contesto dell'agente corrente (manuale o automatico): chiede un handoff
  // strutturato in modalità Piano, azzera la sessione e riparte pulito dal turno successivo.
  compact(cx, { auto = false, agent = null } = {}) {
    if (this.running) return;
    this.openMenu = null;
    const target = this.compactTarget(agent);
    if (!canCompact(this.events, target)) {
      if (!auto) notify({ title: "Niente da compattare", body: "La sessione è già vuota o appena compattata.", level: "info", timeout: 3500 });
      return;
    }
    this.running = true;
    this.runningAgent = target;
    this.runningCompact = true;
    this.runningSince = Date.now();
    this.turnStartedAt = this.runningSince;
    this.wasRunning = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await mkdir(this.dir, { recursive: true });
        const session = this.sessions()[target];
        const prevContext = latestContext(this.events, target);
        const prompt = buildCompactPrompt(this.events, target, Boolean(session), DEFAULT_AGENT_NAMES);
        const promptPath = `${this.dir}/prompt.txt`;
        await writeTextFile(promptPath, prompt, await readTextFile(promptPath));
        const runner = `${appHome()}/harness/runner.mjs`;
        const argv = [
          runner,
          "--agent", target,
          "--mode", "plan",
          "--compact", "1",
          "--auto", auto ? "1" : "0",
          "--prev-context", String(prevContext || 0),
          "--cwd", this.folder,
          "--dir", this.dir,
          "--prompt-file", promptPath,
        ];
        if (session) argv.push("--session", session);
        const r = await exec("/bin/zsh", ["-lc", `nohup node ${argv.map(shellQuote).join(" ")} >${shellQuote(this.dir + "/runner.log")} 2>&1 &`], { cwd: this.folder });
        if (r.code !== 0) throw new Error(r.stderr || "avvio compattazione non riuscito");
      } catch (e) {
        this.running = false;
        this.runningCompact = false;
        notify({ title: "Compattazione non avviata", body: String(e?.message ?? e), level: "error" });
      }
      await new Promise((r) => cx.timer.after(400, r));
      await this.refresh(cx);
      cx.notify();
    });
  }

  async runShell(command, cx, { fromQueue = false } = {}) {
    if (!command || this.running) return;
    this.openMenu = null;
    if (!fromQueue) {
      this.input.set_value("");
      this.lastShellDraft = false;
    }
    this.running = true;
    this.runningAgent = "shell";
    this.runningCommand = command;
    this.runningSince = Date.now();
    this.turnStartedAt = this.runningSince;
    this.wasRunning = true;
    this.pinToBottom(cx);
    cx.spawn(async (cx) => {
      try {
        await mkdir(this.dir, { recursive: true });
        const cmdPath = `${this.dir}/cmd.txt`;
        await writeTextFile(cmdPath, command, await readTextFile(cmdPath));
        await this.writeMeta(`$ ${command}`);
        const script = `${appHome()}/harness/shell-run.mjs`;
        const argv = [script, "--cwd", this.folder, "--dir", this.dir, "--cmd-file", cmdPath];
        const r = await exec("/bin/zsh", ["-lc", `nohup node ${argv.map(shellQuote).join(" ")} >${shellQuote(this.dir + "/runner.log")} 2>&1 &`], { cwd: this.folder });
        if (r.code !== 0) throw new Error(r.stderr || "avvio comando non riuscito");
      } catch (e) {
        this.running = false;
        this.runningAgent = null;
        this.runningCommand = "";
        notify({ title: "Comando non partito", body: String(e?.message ?? e), level: "error" });
      }
      await new Promise((r) => cx.timer.after(200, r));
      await this.refresh(cx);
      this.pinToBottom(cx);
      cx.notify();
    });
  }

  // queued = messaggio preso dalla coda: non tocca la casella né gli allegati che stai preparando.
  async send(cx, queued = null) {
    const images = queued ? (queued.images ?? []) : this.attachments.slice();
    const text = queued ? queued.text : (this.input.value().trim() || (images.length ? "Guarda l'immagine allegata." : ""));
    if (!text) return;
    if (this.running) {
      if (queued) return;
      // Un agente sta lavorando: il messaggio va in coda e parte da solo a fine turno.
      this.enqueue(text, images);
      this.attachments = [];
      this.input.set_value("");
      this.lastShellDraft = false;
      this.mention = null;
      cx.notify();
      return;
    }
    if (!images.length && text.startsWith("!")) {
      const cmd = text.slice(1).trim();
      if (!cmd) return;
      return this.runShell(cmd, cx, { fromQueue: Boolean(queued) });
    }
    this.openMenu = null;
    if (!queued) this.attachments = [];
    const allowed = this.allowed();
    const agent = queued?.agent ?? this.agent;
    const mode = this.mode;
    const collabMode = queued?.collab ?? (allowed.length >= 2 && this.collabMode ? this.collabMode : "single");
    const collabAgents = collabMode !== "single" ? this.activeCollabAgents() : [];
    const role = this.roles.find((r) => r.key === this.role) ?? null;
    const modelSpecs = this.modelSpecs();
    const reviewRoles = collabMode === "review" ? this.resolvedReviewRoles() : null;
    const modelLabel = reviewRoles?.reviewer
      ? `${this.modelLabel(reviewRoles.builder)} → ${this.modelLabel(reviewRoles.reviewer)}`
      : collabMode === "discuss"
        ? collabAgents.map((a) => this.modelLabel(a)).join(" · ")
        : agent && agent !== "auto" ? this.modelLabel(agent) : null;
    this.saveUiState();
    if (!queued) {
      this.input.set_value("");
      this.lastShellDraft = false;
    }
    this.running = true;
    this.runningAgent = agent;
    this.runningCommand = "";
    this.runningSince = Date.now();
    this.turnStartedAt = this.runningSince;
    this.wasRunning = true;
    this.pinToBottom(cx);
    cx.spawn(async (cx) => {
      try {
        await mkdir(this.dir, { recursive: true });
        const context = this.contextFor(collabMode === "single" ? agent : "auto");
        const session = collabMode === "single" && agent !== "auto" ? this.sessions()[agent] : null;
        await this.loadRepos();
        const repoDirs = this.repos.filter((r) => r.ok).map((r) => r.path);
        const repoKey = repoDirs.join("\n");
        const repoNote = repoDirs.length && (!session || this.sentRepos !== repoKey)
          ? `Repository collegati a questo progetto: ${repoDirs.join(", ")}. Puoi leggerli e, fuori dalla modalità Piano, modificarli direttamente: non clonarli di nuovo. Task list, piani e CHANGELOG restano quelli di ${this.projectRoot()}.\n\n`
          : "";
        const wtNote = this.wt && !session
          ? `Nota: lavori nel worktree ${this.wt.top} (branch ${this.wt.branch}). La task list condivisa è ${this.wt.main}/.agents/TASKS.md: aggiorna lo stato del task lì, non nel worktree. Le regole comuni sono in ${this.wt.main}/AGENTS.md (leggile se nel worktree mancano). Piani in .agents/plans/ e voci di CHANGELOG.md invece vanno nel worktree: fanno parte del branch.\n\n`
          : "";
        const cited = await this.mentionedPaths(text);
        let request = cited.length ? `${text}\n\n(File e cartelle citati con @, percorsi completi: ${cited.join(", ")})` : text;
        if (images.length) request += `\n\n(Immagini allegate dall'utente: aprile con lo strumento di lettura dei file prima di rispondere: ${images.join(", ")})`;
        const roleNote = role
          ? `Ruolo per questa richiesta: «${role.name}». Prima di rispondere leggi e segui ${role.file} (vale insieme ad AGENTS.md e CLAUDE.md, che restano prioritari).\n\n`
          : "";
        const prompt = roleNote + repoNote + wtNote + (context
          ? `Contesto: ecco il riassunto o i messaggi precedenti di questa chat che non sono nella sessione corrente:\n\n${context}\n\n---\n\nNuova richiesta dell'utente:\n${request}`
          : request);
        const eventsPath = `${this.dir}/events.jsonl`;
        const cur = await readTextFile(eventsPath);
        await writeTextFile(eventsPath, (cur ?? "") + JSON.stringify({
          t: "user",
          text,
          agent,
          mode,
          ...(collabMode !== "single" ? { collab: collabMode, collabAgents } : {}),
          role: role?.key ?? null,
          ...(modelLabel ? { modelLabel } : {}),
          ...(images.length ? { images } : {}),
          at: Date.now(),
        }) + "\n", cur);
        const promptPath = `${this.dir}/prompt.txt`;
        await writeTextFile(promptPath, prompt, await readTextFile(promptPath));
        await this.writeMeta(text);
        const runner = `${appHome()}/harness/runner.mjs`;
        const fallbackOrder = Array.isArray(this.config.fallbackOrder) && this.config.fallbackOrder.length
          ? this.config.fallbackOrder
          : DEFAULT_CHAT_CONFIG.fallbackOrder;
        const argv = [
          runner,
          "--agent", agent,
          "--mode", mode,
          "--collab", collabMode,
          "--allowed", allowed.join(","),
          "--fallback-order", fallbackOrder.join(","),
          "--auto-swap", this.config.autoSwap ? "1" : "0",
          "--wait-reset", this.config.waitReset ? "1" : "0",
          "--cwd", this.folder,
          "--dir", this.dir,
          "--prompt-file", promptPath,
        ];
        if (collabMode !== "single" && collabAgents.length) argv.push("--collab-agents", collabAgents.join(","));
        if (Object.keys(modelSpecs).length) argv.push("--models", JSON.stringify(modelSpecs));
        if (reviewRoles?.builder && reviewRoles?.reviewer) argv.push("--builder", reviewRoles.builder, "--reviewer", reviewRoles.reviewer);
        if (session) argv.push("--session", session);
        // Il runner accetta un solo --add-dir con le cartelle separate da a capo.
        const addDirs = [...(this.wt ? [this.wt.main] : []), ...repoDirs, ...(images.length ? [`${this.dir}/allegati`] : [])];
        if (addDirs.length) argv.push("--add-dir", addDirs.join("\n"));
        if (images.length) argv.push("--images", images.join("\n"));
        const r = await exec("/bin/zsh", ["-lc", `nohup node ${argv.map(shellQuote).join(" ")} >${shellQuote(this.dir + "/runner.log")} 2>&1 &`], { cwd: this.folder });
        if (r.code !== 0) throw new Error(r.stderr || "avvio non riuscito");
        this.sentRepos = repoKey;
      } catch (e) {
        this.running = false;
        notify({ title: "La chat non è partita", body: String(e?.message ?? e), level: "error" });
      }
      await new Promise((r) => cx.timer.after(400, r));
      await this.refresh();
      cx.notify();
    });
  }

  async writeMeta(firstText) {
    const path = `${this.dir}/meta.json`;
    const cur = await readTextFile(path);
    let meta = {};
    try { meta = cur ? JSON.parse(cur) : {}; } catch {}
    meta = { id: this.chat, folder: this.folder, title: meta.title ?? firstText.split("\n")[0].slice(0, 70), created: meta.created ?? Date.now(), updated: Date.now() };
    await writeTextFile(path, JSON.stringify(meta, null, 2), cur);
  }

  stop(cx) {
    cx.spawn(async (cx) => {
      await exec("/bin/sh", ["-c", `[ -f ${shellQuote(this.dir + "/run.pid")} ] && kill "$(cat ${shellQuote(this.dir + "/run.pid")})"`]);
      await new Promise((r) => cx.timer.after(600, r));
      await this.refresh();
      cx.notify();
    });
  }

  savePlan(text, cx) {
    cx.spawn(async () => {
      const firstUser = this.events.find((e) => e.t === "user")?.text ?? "piano";
      const base = `${this.folder}/.agents/plans/${today()}-${slug(firstUser.split("\n")[0])}`;
      try {
        // mkdir di fs/promises scrive solo dentro la cartella di Herdr: per i progetti uso il comando.
        const made = await exec("/bin/mkdir", ["-p", `${this.folder}/.agents/plans`]);
        if (made.code !== 0) throw new Error(made.stderr.trim() || "cartella .agents/plans non creata");
        let path = `${base}.md`;
        for (let n = 2; (await readTextFile(path)) !== null; n++) path = `${base}-${n}.md`;
        await writeTextFile(path, text.trim() + "\n", null);
        notify({ title: "Piano salvato", body: tilde(path).replace(tilde(this.folder) + "/", ""), level: "success", timeout: 4000 });
      } catch (e) {
        notify({ title: "Non riesco a salvare il piano", body: String(e?.message ?? e), level: "error" });
      }
    });
  }

  initHarness(cx) {
    cx.spawn(async (cx) => {
      const r = await exec("/bin/zsh", ["-lc", `node ${shellQuote(appHome() + "/harness/init-project.mjs")} ${shellQuote(this.folder)}`]);
      if (r.code === 0) {
        this.hasHarness = true;
        notify({ title: "Harness installato", body: "AGENTS.md, CLAUDE.md, CHANGELOG.md e .agents/ pronti", level: "success", timeout: 4000 });
      } else notify({ title: "Installazione non riuscita", body: r.stderr || r.stdout, level: "error" });
      cx.notify();
    });
  }

  cycleMode() {
    const i = MODES.findIndex((m) => m.key === this.mode);
    this.mode = MODES[(i + 1) % MODES.length].key;
    this.saveUiState();
  }

  pill(id, t, label, active, color, onClick, enabled = true, icon = null) {
    return h_flex().id(id).h(24).px(9).gap(5).items_center().rounded(12).flex_none().text_size(11.5)
      .bg(active ? color : t.raised).text_color(active ? "#ffffff" : enabled ? t.foreground : t.dim)
      .border_1().border_color(active ? color : t.border)
      .when(enabled, (el) => el.hover((s) => s.bg(active ? color : t.hover)).on_click((_e, cx) => { onClick(cx); cx.notify(); }))
      .when(Boolean(icon), (el) => el.child(icon))
      .child(label);
  }

  message(e, i, t) {
    const who = e.agent === "auto" ? "Auto" : (AGENTS[e.agent]?.name ?? e.agent);
    if (e.t === "user") {
      const mode = MODES.find((m) => m.key === e.mode);
      const collab = e.collab && e.collab !== "single" ? (COLLAB_MODES.find((c) => c.key === e.collab)?.short ?? e.collab) : null;
      return v_flex().id("m" + i).items_end().gap(3).pl(60).child(
        v_flex().px(12).py(8).rounded(10).bg(t.selected).text_color(t.foreground).text_size(13)
          .when((e.images ?? []).length > 0, (el) => el.child(h_flex().gap(6).flex_wrap().pb(4).children(e.images.map((p, k) => this.thumb("ui" + i + "-" + k, p, t, 120)))))
          .child(this.md("u" + i, e.text)))
        .child(div().text_size(10.5).text_color(t.dim).child(`a ${e.modelLabel ?? who}${collab ? " · " + collab : ""} · ${mode?.name ?? e.mode}${e.role ? " · " + (this.roles.find((r) => r.key === e.role)?.name ?? e.role) : ""}`));
    }
    if (e.t === "text") {
      return v_flex().id("m" + i).gap(4).pr(30)
        .child(h_flex().gap(6).items_center().text_size(11).text_color(t.dim).child(AGENTS[e.agent]?.icon() ?? div()).child(who))
        .child(div().text_size(13).text_color(t.foreground).child(this.md("t" + i, e.stripQuestion ? withoutQuestionBlock(e.text) : e.text)))
        .child(h_flex().gap(6)
          .child(this.smallButton("cp" + i, t, "Copia per Teams", (cx) => this.copyRich(e.text, cx)))
          .when(Boolean(e.last), (el) => el.child(this.smallButton("sp" + i, t, "Salva come piano", (cx) => this.savePlan(e.text, cx)))));
    }
    if (e.t === "tools") {
      const open = this.expanded?.has(i);
      const lastTool = e.list[e.list.length - 1];
      const line = (x, k) => h_flex().id(`tl${i}-${k}`).gap(6).items_center().text_size(11).text_color(t.dim).overflow_hidden()
        .child(div().flex_none().child(x.name)).child(div().overflow_hidden().child(x.detail ?? ""));
      return v_flex().id("m" + i).gap(3).px(8).py(5).rounded(6).bg(t.surface)
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.expanded ??= new Set(); open ? this.expanded.delete(i) : this.expanded.add(i); cx.notify(); })
        .child(h_flex().gap(6).items_center().text_size(11).text_color(t.dim).overflow_hidden()
          .child(div().flex_none().child(`${open ? "▾" : "▸"} ${e.list.length} ${e.list.length === 1 ? "azione" : "azioni"}`))
          .when(!open, (el) => el.child(div().overflow_hidden().child(`· ${lastTool.name} ${lastTool.detail ?? ""}`))))
        .when(open, (el) => el.children(e.list.map(line)));
    }
    if (e.t === "plan") {
      return v_flex().id("m" + i).gap(6).p(12).rounded(10).border_1().border_color(t[MODES[0].color] ?? t.accent).bg(t.surface)
        .child(h_flex().gap(6).items_center().text_size(11.5).text_color(t.foreground)
          .child(AGENTS[e.agent]?.icon() ?? div()).child(`Piano proposto da ${who}`).child(div().flex_1())
          .child(this.smallButton("pc" + i, t, "Copia per Teams", (cx) => this.copyRich(e.text, cx)))
          .child(this.smallButton("pp" + i, t, "Salva in .agents/plans", (cx) => this.savePlan(e.text, cx)))
          .child(this.smallButton("pa" + i, t, "Approva ed esegui (Auto)", (cx) => { this.mode = "auto"; this.saveUiState(); this.input.set_value("Il piano va bene: procedi con l'implementazione e aggiorna TASKS.md e CHANGELOG.md."); this.send(cx); })))
        .child(div().text_size(12.5).text_color(t.foreground).child(this.md("p" + i, e.text)));
    }
    if (e.t === "tool") {
      return h_flex().id("m" + i).gap(6).items_center().text_size(11).text_color(t.dim).overflow_hidden()
        .child(div().flex_none().child("⚙ " + e.name)).child(div().overflow_hidden().child(e.detail ?? ""));
    }
    if (e.t === "error") {
      return div().id("m" + i).px(10).py(6).rounded(8).bg(t.surface).text_size(12).text_color(t.blocked).child(this.md("e" + i, e.text));
    }
    if (e.t === "resumed") {
      return v_flex().id("m" + i).gap(4).px(12).py(9).rounded(8).bg(t.surface).border_1().border_color(t.border)
        .child(h_flex().gap(6).items_center().text_size(11.5).text_color(t.foreground)
          .child(AGENTS[e.agent]?.icon() ?? div()).child(`Sessione di ${who} ripresa (${e.from})`))
        .when(Boolean(e.title), (el) => el.child(div().text_size(12).text_color(t.dim).child(e.title)))
        .child(div().text_size(11).text_color(t.dim).child(`${who} ricorda tutta la conversazione: scrivi da dove ripartire. Se cambi agente, l'altro vede solo i messaggi di questa chat.`));
    }
    if (e.t === "compact") {
      const open = this.expanded?.has(i);
      const kind = e.auto ? "automatica" : "manuale";
      const from = e.prevContext ? ` · da ${kTok(e.prevContext)} token` : "";
      return v_flex().id("m" + i).gap(5).px(10).py(7).rounded(8).bg(t.surface).border_1().border_color(t.border)
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.expanded ??= new Set(); open ? this.expanded.delete(i) : this.expanded.add(i); cx.notify(); })
        .child(h_flex().gap(6).items_center().text_size(11).text_color(t.dim)
          .child(`${open ? "▾" : "▸"} Contesto di ${who} compattato (${kind}${from}) · nuova sessione`))
        .when(open, (el) => el.child(div().text_size(12).text_color(t.foreground).child(this.md("cm" + i, e.summary ?? ""))));
    }
    if (e.t === "handoff") {
      const fromName = AGENTS[e.from]?.name ?? e.from ?? "Agente";
      const toName = AGENTS[e.to]?.name ?? e.to;
      const waitUntil = typeof e.blockedUntil === "number" && e.blockedUntil > 0 ? formatClock(e.blockedUntil) : null;
      if (!e.to) {
        return h_flex().id("m" + i).gap(8).px(10).py(6).items_center().rounded(8).bg(t.surface).border_1().border_color(t.ansi3 ?? t.border)
          .text_size(11.5).text_color(t.foreground)
          .child(div().flex_none().text_color(t.ansi3 ?? t.accent).child("⏳"))
          .child(div().flex_1().child(
            `Tutti gli agenti al limite${waitUntil ? ` · attendo reset fino alle ${waitUntil}` : ""}${e.reason ? ` (${e.reason})` : ""}`,
          ));
      }
      return h_flex().id("m" + i).gap(6).px(10).py(6).items_center().rounded(8).bg(t.surface).border_1().border_color(t.border)
        .text_size(11.5).text_color(t.foreground)
        .child(AGENTS[e.from]?.icon() ?? div())
        .child(div().flex_none().child(fromName))
        .child(div().flex_none().text_color(t.accent).child("→"))
        .child(AGENTS[e.to]?.icon() ?? div())
        .child(div().flex_none().child(toName))
        .when(Boolean(e.reason || waitUntil), (el) => el.child(
          div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(
            [e.reason, waitUntil ? `cooldown fino alle ${waitUntil}` : null].filter(Boolean).join(" · "),
          ),
        ));
    }
    if (e.t === "question") {
      const to = AGENTS[e.agent]?.name ?? e.agent;
      const options = Array.isArray(e.options) ? e.options : [];
      const canAnswer = !e.answered && !this.running;
      return v_flex().id("m" + i).gap(8).p(12).rounded(10).border_1().border_color(e.answered ? t.border : (t.working ?? t.accent)).bg(t.surface)
        .child(div().text_size(11).text_color(t.dim).child(e.answered ? "Domanda degli agenti · hai già risposto" : "Gli agenti non hanno deciso: scegli tu"))
        .child(div().text_size(13).text_color(t.foreground).child(e.question ?? ""))
        .child(v_flex().gap(5).children(options.map((o, k) => h_flex().id(`qo${i}-${k}`).gap(8).px(10).py(6).items_center().rounded(7)
          .border_1().border_color(t.border).bg(t.raised)
          .when(canAnswer, (el) => el.cursor_pointer().hover((st) => st.bg(t.hover))
            .on_click((_e, cx) => { cx.stop_propagation(); this.answerQuestion(e, k, cx); cx.notify(); }))
          .child(div().flex_none().text_size(11).text_color(t.accent).child(String(k + 1)))
          .child(div().flex_1().min_w(0).text_size(12.5).text_color(e.answered ? t.dim : t.foreground).child(o.text ?? ""))
          .when(Boolean(o.by), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(o.by))))))
        .when(!e.answered, (el) => el.child(h_flex().gap(8).items_center()
          .child(this.smallButton("qa" + i, t, "Rispondo io", (cx) => { this.input.set_value(`Sulla domanda «${e.question}»: `); this.input.focus(); cx.notify(); }))
          .child(div().text_size(10.5).text_color(t.dim).child(`Con un'opzione risponde ${to} da solo e prosegue`))));
    }
    if (e.t === "collab") {
      const fallbackLabel = [
        e.mode === "discuss" ? "Confronto" : e.mode === "review" ? "Builder + Reviewer" : e.mode,
        e.phase,
        e.round ? `Round ${e.round}` : null,
      ].filter(Boolean).join(" · ") || "Collaborazione";
      const label = e.label || fallbackLabel;
      const participants = Array.isArray(e.agents) && e.agents.length
        ? e.agents.map((a) => AGENTS[a]?.name ?? a).join(" · ")
        : null;
      return h_flex().id("m" + i).gap(8).py(2).items_center().text_size(10.5).text_color(t.dim)
        .child(div().h(1).flex_1().bg(t.border))
        .child(h_flex().gap(6).px(8).py(2).items_center().rounded(10).bg(t.surface).border_1().border_color(t.border)
          .child(div().text_color(t.foreground).child(label))
          .when(Boolean(participants), (el) => el.child(div().text_color(t.dim).child(`· ${participants}`))))
        .child(div().h(1).flex_1().bg(t.border));
    }
    if (e.t === "shell") {
      const out = String(e.output ?? "");
      const lines = out ? out.split("\n") : [];
      const longOut = lines.length > 16;
      const defaultOpen = !longOut || e.code !== 0 || Boolean(e.stopped);
      const toggled = this.expanded?.has(i);
      const open = defaultOpen ? !toggled : Boolean(toggled);
      const ok = !e.stopped && (e.code ?? 0) === 0;
      const badge = e.stopped ? `interrotto · ${e.secs ?? 0}s` : ok ? `✓ ok · ${e.secs ?? 0}s` : `✗ uscita ${e.code} · ${e.secs ?? 0}s`;
      const shownOut = open ? out : [...lines.slice(0, 8), `… (${lines.length - 8} altre righe, clicca Espandi)`].join("\n");
      const safeFence = shownOut.includes("```") ? "~~~~" : "```";
      return v_flex().id("m" + i).gap(6).p(10).rounded(8).bg(t.surface).border_1().border_color(ok ? t.border : t.blocked)
        .child(h_flex().gap(8).items_center().text_size(11.5)
          .child(div().flex_none().text_color(t.ansi6 ?? t.accent).child("❯_"))
          .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(e.command ?? ""))
          .child(div().flex_none().text_size(10.5).text_color(ok ? (t.ansi2 ?? t.dim) : t.blocked).child(badge))
          .when(longOut, (el) => el.child(this.smallButton("sh-exp-" + i, t, open ? "Riduci" : `Espandi (${lines.length} righe)`, (cx) => {
            this.expanded ??= new Set();
            toggled ? this.expanded.delete(i) : this.expanded.add(i);
            cx.notify();
          })))
          .when(Boolean(out), (el) => el.child(this.smallButton("sh-cp-" + i, t, "Copia", (cx) => this.copyPlain(out, cx)))))
        .child(out
          ? div().text_size(12).text_color(t.foreground).child(this.md("sh-" + i, `${safeFence}text\n${shownOut}\n${safeFence}`))
          : div().text_size(11.5).text_color(t.dim).child("(nessun output)"));
    }
    if (e.t === "done") {
      if ((e.compact && e.ok) || e.agent === "shell") return null;
      const bits = [e.ok ? (e.reviewPending ? "fatto · restano correzioni della review" : "fatto") : e.stopped ? "interrotto" : "finito con errori", `${e.secs ?? 0}s`];
      if (e.tokens) bits.push(`${Math.round(e.tokens / 100) / 10}k token`);
      return h_flex().id("m" + i).gap(8).items_center().text_size(10.5).text_color(t.dim)
        .child(div().h(1).flex_1().bg(t.border)).child(`${who} · ${bits.join(" · ")}`).child(div().h(1).flex_1().bg(t.border));
    }
    return null;
  }

  // Cartella del progetto principale (anche da un worktree): è la chiave dei repo collegati.
  projectRoot() { return this.wt ? this.wt.main : this.folder; }

  // ---- Immagini: ⌘V di uno screenshot, trascinamento dal Finder o "+ Immagine" ----
  // Copiate in <chat>/allegati (dentro la cartella di Herdr, così image() le mostra) e passate
  // all'agente come percorsi da leggere; la cartella va in --add-dir per i permessi.
  thumb(id, abs, t, size) {
    const rel = abs.startsWith(appHome() + "/") ? abs.slice(appHome().length + 1) : abs;
    return div().id(id).rounded(6).overflow_hidden().border_1().border_color(t.border).bg(t.raised).cursor_pointer()
      .on_click(() => exec("/usr/bin/open", [abs]))
      .child(image(rel).size(size));
  }
  addFiles(paths, cx) {
    if (!paths?.length) return;
    const isImg = (p) => /\.(png|jpe?g|gif|webp|heic|heif|tiff?|bmp)$/i.test(p);
    const others = paths.filter((p) => !isImg(p));
    if (others.length) { const cur = this.input.value(); this.input.set_value((cur ? cur.replace(/\s*$/, " ") : "") + others.join(" ") + " "); }
    const imgs = paths.filter(isImg);
    if (!imgs.length) { cx.notify(); return; }
    cx.spawn(async (cx) => {
      // png/jpg/gif/webp copiate così come sono; heic, tiff e bmp convertite in png (gli agenti non le leggono).
      const script = 'd="$1"; shift; mkdir -p "$d"; n=0; for s in "$@"; do n=$((n+1)); b=$(date +%s)-$$-$n; e=$(printf "%s" "${s##*.}" | tr A-Z a-z); case "$e" in png|jpg|jpeg|gif|webp) cp "$s" "$d/$b.$e" && echo "$d/$b.$e";; *) /usr/bin/sips -s format png "$s" --out "$d/$b.png" >/dev/null 2>&1 && echo "$d/$b.png";; esac; done; true';
      const r = await exec("/bin/sh", ["-c", script, "allega", `${this.dir}/allegati`, ...imgs]).catch((e) => ({ stdout: "", stderr: String(e) }));
      const got = (r.stdout ?? "").split("\n").filter(Boolean);
      if (got.length < imgs.length) notify({ title: "Immagine non allegata", body: `${imgs.length - got.length} file non letti come immagine.`, level: "warning", timeout: 4000 });
      this.attachments = [...this.attachments, ...got];
      cx.notify();
    });
  }
  pasteImage(cx) {
    cx.spawn(async (cx) => {
      const out = `${this.dir}/allegati/${Date.now()}-incollata.png`;
      // Appunti → PNG (anche se l'app ha copiato TIFF, es. Anteprima). Se gli appunti hanno file copiati dal Finder, li allega.
      const jxa = `ObjC.import("AppKit");
function run(argv) {
  const pb = $.NSPasteboard.generalPasteboard;
  const urls = pb.readObjectsForClassesOptions($([$.NSURL]), $({ NSPasteboardURLReadingFileURLsOnlyKey: true }));
  if (urls && urls.count > 0) { const a = []; for (let i = 0; i < urls.count; i++) a.push(urls.objectAtIndex(i).path.js); return "files\\n" + a.join("\\n"); }
  let d = pb.dataForType($.NSPasteboardTypePNG);
  if (!d || d.isNil()) { const t = pb.dataForType($.NSPasteboardTypeTIFF); if (t && !t.isNil()) d = $.NSBitmapImageRep.imageRepWithData(t).representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({})); }
  if (!d || d.isNil()) return "none";
  $.NSFileManager.defaultManager.createDirectoryAtPathWithIntermediateDirectoriesAttributesError($(argv[0]).stringByDeletingLastPathComponent, true, $(), $());
  return d.writeToFileAtomically($(argv[0]), true) ? "ok" : "fail";
}`;
      const r = await exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", jxa, out]).catch(() => null);
      const res = (r?.stdout ?? "").trim();
      if (res === "ok") this.attachments = [...this.attachments, out];
      else if (res.startsWith("files\n")) return this.addFiles(res.split("\n").slice(1).filter(Boolean), cx);
      cx.notify();
    });
  }
  pickImages(cx) {
    cx.spawn(async (cx) => {
      const paths = await pickFiles({ prompt: "Allega", multiple: true }).catch(() => null);
      if (paths?.length) this.addFiles(paths, cx);
    });
  }

  // Ruoli: skill del progetto con "ruolo: <Nome>" nel frontmatter (condivise da Claude e Gemini).
  async loadRoles() {
    const script = 'for f in "$1"/.agents/skills/*/SKILL.md; do [ -f "$f" ] || continue; r=$(awk \'NR==1&&/^---/{f=1;next} f&&/^---/{exit} f&&/^ruolo:/{sub(/^ruolo:[ \\t]*/,"");print;exit}\' "$f"); [ -n "$r" ] && printf "%s\\t%s\\t%s\\n" "$(basename "$(dirname "$f")")" "$r" "$f"; done; true';
    const r = await exec("/bin/sh", ["-c", script, "ruoli", this.projectRoot()]).catch(() => null);
    this.roles = (r?.stdout ?? "").split("\n").filter(Boolean).map((l) => { const [key, name, file] = l.split("\t"); return { key, name, file }; });
  }

  async readReposFile() {
    const text = await readTextFile(REPOS_FILE()).catch(() => null);
    let data = {};
    try { data = JSON.parse(text ?? "{}") ?? {}; } catch {}
    return { text, data };
  }

  async loadRepos() {
    const base = this.projectRoot();
    const shared = (Array.isArray(this.config.repos) ? this.config.repos : []).map((p) => resolvePath(base, expand(String(p))));
    const { data } = await this.readReposFile();
    const mine = (data[tilde(base)] ?? []).map((p) => expand(String(p)));
    const seen = new Set([base]);
    const list = [...shared.map((path) => ({ path, shared: true })), ...mine.map((path) => ({ path, shared: false }))]
      .filter((r) => !seen.has(r.path) && seen.add(r.path));
    let exists = new Set();
    if (list.length) {
      const r = await exec("/bin/sh", ["-c", 'for d in "$@"; do [ -d "$d" ] && printf "%s\\n" "$d"; done', "sh", ...list.map((r) => r.path)]).catch(() => null);
      exists = new Set((r?.stdout ?? "").split("\n").filter(Boolean));
    }
    this.repos = list.map((r) => ({ ...r, ok: exists.has(r.path) }));
  }

  addRepo(cx) {
    cx.spawn(async (cx) => {
      const folder = await pickFolder({ prompt: "Collega" });
      if (!folder) return;
      const base = this.projectRoot();
      if (folder === base || this.repos.some((r) => r.path === folder)) {
        notify({ title: "Già collegato", body: tilde(folder), level: "info", timeout: 2500 });
        return;
      }
      try {
        const { text, data } = await this.readReposFile();
        const key = tilde(base);
        data[key] = [...(data[key] ?? []), tilde(folder)];
        await writeTextFile(REPOS_FILE(), JSON.stringify(data, null, 2) + "\n", text);
        await this.loadRepos();
        notify({ title: `Collegato ${baseName(folder)}`, body: "Gli agenti lo vedono dal prossimo messaggio.", level: "success", timeout: 3000 });
      } catch (e) {
        notify({ title: "Non riesco a salvare repos.json", body: String(e?.message ?? e), level: "error" });
      }
      cx.notify();
    });
  }

  removeRepo(path, cx) {
    cx.spawn(async (cx) => {
      try {
        const { text, data } = await this.readReposFile();
        const key = tilde(this.projectRoot());
        data[key] = (data[key] ?? []).filter((p) => expand(String(p)) !== path);
        if (!data[key].length) delete data[key];
        await writeTextFile(REPOS_FILE(), JSON.stringify(data, null, 2) + "\n", text);
        await this.loadRepos();
      } catch (e) {
        notify({ title: "Non riesco a salvare repos.json", body: String(e?.message ?? e), level: "error" });
      }
      cx.notify();
    });
  }

  repoChip(r, i, t) {
    return h_flex().id("repo-" + i).flex_none().gap(4).items_center().px(6).py(1).rounded(5)
      .bg(t.surface).border_1().border_color(r.ok ? t.border : t.blocked)
      .text_size(10.5).text_color(r.ok ? t.foreground : t.blocked)
      .child(div().child((r.ok ? "" : "manca · ") + baseName(r.path) + (r.shared ? " · team" : "")))
      .when(!r.shared, (el) => el.child(div().id("repo-x-" + i).px(2).rounded(3).text_color(t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { cx.stop_propagation(); this.removeRepo(r.path, cx); })
        .child("×")));
  }

  copyPlain(text, cx) {
    cx.spawn(async () => {
      try {
        const file = `${this.dir}/copia.txt`;
        await writeTextFile(file, text, await readTextFile(file));
        const r = await exec("/bin/sh", ["-c", `pbcopy < ${shellQuote(file)}`]);
        if (r.code !== 0) throw new Error((r.stderr || "pbcopy non riuscito").trim());
        notify({ title: "Output copiato", body: "Pronto da incollare con ⌘V", level: "success", timeout: 2200 });
      } catch (e) {
        notify({ title: "Non riesco a copiare", body: String(e?.message ?? e), level: "error" });
      }
    });
  }

  // Copia il Markdown come testo formattato (HTML) + testo semplice: incollato in Teams/Outlook tiene la formattazione.
  copyRich(text, cx) {
    cx.spawn(async () => {
      try {
        const file = `${this.dir}/copia.md`;
        await writeTextFile(file, text, await readTextFile(file));
        const r = await exec("/bin/zsh", ["-lc", `node ${shellQuote(appHome() + "/harness/copy-rich.mjs")} ${shellQuote(file)}`]);
        if (r.code !== 0) throw new Error((r.stdout + r.stderr).trim() || "copia non riuscita");
        notify({ title: "Copiato con la formattazione", body: "Incolla in Teams con ⌘V", level: "success", timeout: 2500 });
      } catch (e) {
        notify({ title: "Non riesco a copiare", body: String(e?.message ?? e), level: "error" });
      }
    });
  }

  md(id, text) {
    return TextView.markdown(id, text).selectable(true)
      .on_link_click((url, cx) => { openLink(url, this.folder, this.projectRoot(), cx); });
  }

  // ---- Menzioni @file: elenco dei file del progetto e dei repo collegati ----
  async loadFileIndex(force) {
    const roots = [{ dir: this.folder, prefix: "" }, ...this.repos.filter((r) => r.ok).map((r) => ({ dir: r.path, prefix: baseName(r.path) + "/" }))];
    const key = roots.map((r) => r.dir).join("\n");
    if (!force && this.fileIndex?.key === key && Date.now() - this.fileIndex.at < 30000) return;
    if (this.fileIndexLoading) return;
    this.fileIndexLoading = true;
    try {
      const list = [];
      for (const r of roots) {
        const out = await exec("/bin/sh", ["-c", MENTION_LIST, "elenco", r.dir]).catch(() => null);
        const files = (out?.stdout ?? "").split("\n").filter(Boolean), dirs = new Set();
        for (const f of files) {
          for (let i = f.lastIndexOf("/"); i > 0; ) { const d = f.slice(0, i); if (dirs.has(d)) break; dirs.add(d); i = d.lastIndexOf("/"); }
        }
        for (const d of dirs) list.push(mentionItem(r, d + "/", true));
        for (const f of files) list.push(mentionItem(r, f, false));
      }
      this.fileIndex = { key, at: Date.now(), list };
    } finally { this.fileIndexLoading = false; }
  }

  updateMention(cx) {
    const v = this.input.value(), r = this.input.selected_range();
    const m = r.start === r.end ? v.slice(0, r.start).match(/(^|[\s(])@([^\s@"]*)$/) : null;
    if (!m) { if (this.mention) { this.mention = null; cx.notify(); } return; }
    const query = m[2], prev = this.mention;
    this.mention = { start: r.start - query.length - 1, query, sel: prev?.query === query ? prev.sel : 0,
      items: this.fileIndex ? matchMentions(this.fileIndex.list, query) : [] };
    if (!this.fileIndex || Date.now() - this.fileIndex.at > 30000) {
      cx.spawn(async (cx) => {
        await this.loadRepos();
        await this.loadFileIndex();
        if (this.mention) this.mention.items = matchMentions(this.fileIndex?.list ?? [], this.mention.query);
        cx.notify();
      });
    }
    cx.notify();
  }

  // Invio: con l'elenco @ aperto inserisce il file, altrimenti invia.
  enterKey(cx) {
    if (this.mention?.items.length) this.acceptMention(this.mention.items[this.mention.sel], cx);
    else this.send(cx);
  }

  newline() {
    const v = this.input.value(), r = this.input.selected_range();
    this.ownValue = v.slice(0, r.start) + "\n" + v.slice(r.end);
    this.input.replace("\n");
  }

  // Frecce, Tab, Esc: chiude prima eventuali menu aperti, poi l'elenco @, altrimenti torna alla Textarea.
  mentionAction(key, cx) {
    if (key === "escape" && this.openMenu) {
      this.openMenu = null;
      cx.stop_propagation();
      cx.notify();
      return;
    }
    if (!this.mention || (!this.mention.items.length && key !== "escape")) { cx.propagate(); return; }
    this.mentionKey({ key, modifiers: {} }, cx);
  }

  // Riserva: un solo "\n" appena inserito al cursore, non da noi, è un Invio semplice: lo tolgo e invio.
  plainEnter(cx) {
    const v = this.input.value(), prev = this.lastValue ?? "";
    this.lastValue = v;
    if (this.ownValue !== undefined && this.ownValue !== null) {
      const own = this.ownValue === v;
      this.ownValue = null;
      if (own) return false;
    }
    const r = this.input.selected_range();
    if (v.length !== prev.length + 1 || r.start !== r.end || v[r.start - 1] !== "\n" || v.slice(0, r.start - 1) + v.slice(r.start) !== prev) return false;
    this.ownValue = prev;
    this.lastValue = prev;
    this.input.set_value(prev);
    this.input.set_selected_range({ start: r.start - 1, end: r.start - 1 });
    this.enterKey(cx);
    cx.notify();
    return true;
  }

  // Tasti mentre l'elenco è aperto: frecce, Invio/Tab inseriscono, Esc chiude. true = gestito.
  mentionKey(e, cx) {
    const m = this.mention, n = m.items.length, mods = e.modifiers;
    if (e.key === "escape") { this.mention = null; }
    else if (!n || mods.platform || mods.control || mods.alt) return false;
    else if (e.key === "down") m.sel = (m.sel + 1) % n;
    else if (e.key === "up") m.sel = (m.sel - 1 + n) % n;
    else if ((e.key === "enter" || e.key === "tab") && !mods.shift) this.acceptMention(m.items[m.sel], cx);
    else return false;
    cx.stop_propagation();
    cx.notify();
    return true;
  }

  acceptMention(item, cx) {
    const m = this.mention;
    if (!m || !item) return;
    const end = this.input.selected_range().end;
    const ins = /\s/.test(item.ins) ? `@"${item.ins}"` : "@" + item.ins;
    this.input.set_selected_range({ start: m.start, end });
    this.input.replace(ins + (item.dir && !ins.endsWith('"') ? "" : " "));
    this.mention = null;
    this.input.focus();
    if (item.dir) this.updateMention(cx); // su una cartella l'elenco continua dentro di lei
    cx.notify();
  }

  mentionList(t) {
    const m = this.mention;
    const box = v_flex().id("mention-list").rounded(8).border_1().border_color(t.border).bg(t.surface).py(4);
    if (!m.items.length) return box.child(div().px(10).py(5).text_size(12).text_color(t.dim)
      .child(!this.fileIndex ? "Cerco i file del progetto…" : `Nessun file trovato per "${m.query}"`));
    return box
      .children(m.items.map((it, i) => h_flex().id("mn-" + i).px(10).py(4).gap(10).items_center().cursor_pointer()
        .when(i === m.sel, (el) => el.bg(t.selected ?? t.hover))
        .hover((st) => st.bg(t.hover))
        .on_click((_e, cx) => { this.acceptMention(it, cx); })
        .child(div().flex_none().text_size(12.5).text_color(t.foreground).child(it.name + (it.dir ? "/" : "")))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(it.ins.replace(/\/$/, "").replace(/\/?[^/]*$/, "")))))
      .child(div().px(10).pt(3).text_size(10.5).text_color(t.dim).child("↑↓ scegli · Invio o Tab inserisce · Esc chiude"));
  }

  // Percorsi completi dei file citati con @ nel messaggio (solo quelli che esistono).
  async mentionedPaths(text) {
    const found = [];
    for (const m of text.matchAll(MENTION_RE)) {
      const raw = m[2] ?? m[3].replace(/[.,;:!?)\]]+$/, "");
      const hit = this.fileIndex?.list.find((it) => it.ins === raw || it.ins === raw + "/");
      const p = hit ? hit.abs : resolvePath(this.folder, expand(raw));
      if (!found.includes(p)) found.push(p);
    }
    if (!found.length) return [];
    const r = await exec("/bin/sh", ["-c", 'for p in "$@"; do [ -e "$p" ] && printf "%s\\n" "$p"; done; true', "esiste", ...found]).catch(() => null);
    return (r?.stdout ?? "").split("\n").filter(Boolean);
  }

  // Il pannello Files ha chiesto "Cita in chat": il testo va in fondo alla bozza della chat di questo progetto.
  takeMentionRequest(cx) {
    const req = shared(MENTION_REQ);
    if (!req || req.done || req.at < this.openedAt || Date.now() - req.at > 10000) return;
    const roots = [this.folder, this.projectRoot(), ...this.repos.filter((r) => r.ok).map((r) => r.path)];
    const root = roots.find((d) => req.path === d || req.path.startsWith(d + "/"));
    if (!root) return;
    setShared(MENTION_REQ, { ...req, done: true });
    const rel = req.path.slice(root.length + 1);
    const repo = this.repos.find((r) => r.path === root);
    const ins = (repo ? baseName(root) + "/" : "") + (rel || ".") + (req.dir ? "/" : "");
    const token = /\s/.test(ins) ? `@"${ins}"` : "@" + ins;
    const cur = this.input.value();
    this.input.set_selected_range({ start: cur.length, end: cur.length });
    this.input.replace((cur && !/\s$/.test(cur) ? " " : "") + token + " ");
    this.input.focus();
    notify({ title: "Citato nella chat", body: token, timeout: 2500 });
    cx.notify();
  }

  // Messaggi in coda sopra la casella: partono da soli a fine turno, in ordine.
  queueList(t) {
    return v_flex().gap(4).children(this.queue.map((m, k) => {
      const first = m.text.split("\n").find((l) => l.trim()) ?? "";
      const waiting = this.sendNowId === m.id;
      return h_flex().id("q" + m.id).gap(8).items_center().px(10).py(5).rounded(7).bg(t.surface).border_1().border_color(t.border)
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child(waiting ? "parte subito" : k === 0 ? "in coda" : `in coda ${k + 1}`))
        .child(div().flex_1().min_w(0).text_size(12).text_color(t.foreground).truncate()
          .child(first + (m.text.includes("\n") ? " …" : "") + (m.images?.length ? ` · ${m.images.length} immagin${m.images.length === 1 ? "e" : "i"}` : "")))
        .child(this.smallButton("qe" + m.id, t, "Modifica", (cx) => { this.editQueued(m.id); cx.notify(); }))
        .child(this.smallButton("qx" + m.id, t, "Togli", (cx) => { this.removeQueued(m.id); cx.notify(); }))
        .when(!waiting, (el) => el.child(this.pill("qs" + m.id, t, "Invia ora", true, t.accent, (cx) => this.sendNow(m.id, cx))));
    }));
  }

  smallButton(id, t, label, onClick) {
    return div().id(id).px(7).py(2).rounded(5).text_size(10.5).text_color(t.dim).border_1().border_color(t.border)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(label);
  }

  // ---- Menu dropdown della composer bar (Agente · Collaborazione · Permessi · Ruolo) ----
  toggleMenu(key, cx) {
    const next = this.openMenu === key ? null : key;
    this.openMenu = next;
    if (next === "agent") {
      cx.spawn(async (cx) => {
        try {
          const raw = await readTextFile(`${appHome()}/data/agent-chat/quota.json`);
          if (raw) { this.quota = JSON.parse(raw); cx.notify(); }
        } catch {}
      });
    }
  }

  toggleOrchPref(key, cx) {
    const next = !this.config[key];
    this.config = { ...this.config, [key]: next };
    const at = Date.now();
    this.lastOrchSync = at;
    setShared(ORCH_PREFS_SYNC, {
      autoSwap: Boolean(this.config.autoSwap),
      waitReset: Boolean(this.config.waitReset),
      at,
    });
    cx.spawn(async () => {
      try {
        const path = `${appHome()}/harness.json`;
        const cur = await readTextFile(path);
        await writeTextFile(path, patchHarnessJson(cur, { [key]: next }), cur);
      } catch (e) {
        notify({ title: "Non riesco a salvare harness.json", body: String(e?.message ?? e), level: "error" });
      }
    });
  }

  syncOrchPrefs(cx) {
    const s = shared(ORCH_PREFS_SYNC);
    if (!s || !s.at || s.at <= this.lastOrchSync) return;
    this.lastOrchSync = s.at;
    let changed = false;
    if (typeof s.autoSwap === "boolean" && this.config.autoSwap !== s.autoSwap) {
      this.config = { ...this.config, autoSwap: s.autoSwap };
      changed = true;
    }
    if (typeof s.waitReset === "boolean" && this.config.waitReset !== s.waitReset) {
      this.config = { ...this.config, waitReset: s.waitReset };
      changed = true;
    }
    if (changed) cx.notify();
  }

  toggleCollabAgent(key) {
    const allowed = this.allowed();
    const cur = this.activeCollabAgents();
    if (cur.includes(key)) {
      if (cur.length <= 2) return;
      this.collabAgents = cur.filter((a) => a !== key);
    } else if (allowed.includes(key)) {
      this.collabAgents = allowed.filter((a) => cur.includes(a) || a === key);
    }
  }

  dropdownTrigger(id, t, { label, icon = null, dotColor = null, badgeColor = null, borderColor = null, open = false, enabled = true, onToggle }) {
    return h_flex().id(id).h(24).px(8).gap(5).items_center().rounded(6).flex_none().text_size(11.5)
      .bg(open ? t.selected : t.raised)
      .text_color(enabled ? t.foreground : t.dim)
      .border_1().border_color(open ? t.accent : (borderColor ?? t.border))
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(open ? t.selected : t.hover))
        .on_click((_e, cx) => { cx.stop_propagation(); onToggle(cx); cx.notify(); }))
      .when(Boolean(dotColor), (el) => el.child(div().w(7).h(7).rounded(4).flex_none().bg(dotColor)))
      .when(Boolean(icon), (el) => el.child(icon))
      .child(div().flex_none().child(label))
      .when(Boolean(badgeColor), (el) => el.child(div().w(5).h(5).rounded(3).flex_none().bg(badgeColor)))
      .child(div().flex_none().text_size(10).text_color(t.dim).child(open ? "▴" : "▾"));
  }

  dropdownPanel(id, t, width, children) {
    return v_flex().pb(6).child(
      v_flex().id(id).w(width).py(4).rounded(8).bg(t.surface).border_1().border_color(t.border).shadow_lg()
        .on_click((_e, cx) => { cx.stop_propagation(); })
        .children(children),
    );
  }

  menuItem(id, t, { left = null, title, subtitle = null, right = null, rightColor = null, active = false, enabled = true, onClick }) {
    return h_flex().id(id).px(10).py(5).gap(7).items_center()
      .when(active, (el) => el.bg(t.selected))
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); cx.notify(); }))
      .when(Boolean(left), (el) => el.child(left))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().text_size(12).text_color(enabled ? t.foreground : t.dim).truncate().child(title))
        .when(Boolean(subtitle), (el) => el.child(div().text_size(10.5).text_color(t.dim).truncate().child(subtitle))))
      .when(Boolean(right), (el) => el.child(div().flex_none().text_size(10.5).text_color(rightColor ?? t.dim).child(right)));
  }

  agentDropdown(t, allowed) {
    const open = this.openMenu === "agent";
    const isAuto = this.agent === "auto";
    const activeAgent = AGENTS[this.agent];
    const label = isAuto ? "Auto" : this.triggerLabel(this.agent ?? "claude");
    const icon = isAuto ? autoIcon(t.accent) : (activeAgent?.icon() ?? null);
    const trigger = this.dropdownTrigger("dd-agent", t, {
      label,
      icon,
      badgeColor: this.config.autoSwap && allowed.length >= 2 ? t.working : null,
      open,
      enabled: !this.running,
      onToggle: (cx) => this.toggleMenu("agent", cx),
    });
    const now = Date.now();
    const checkMark = (on) => div().w(12).flex_none().text_size(11).text_color(on ? t.accent : t.dim).child(on ? "✓" : "");
    const rows = [
      this.menuItem("ag-opt-auto", t, {
        left: h_flex().gap(5).items_center().flex_none().child(checkMark(isAuto)).child(autoIcon(t.accent)),
        title: "Auto (meno carico)",
        subtitle: "Sceglie l'agente più libero",
        active: isAuto,
        onClick: () => { this.agent = "auto"; this.openMenu = null; this.saveUiState(); },
      }),
      ...this.modelMenuRows("ag", t, { selected: this.agent, onAgent: (k) => { this.agent = k; this.saveUiState(); } }),
      div().h(1).my(4).bg(t.border),
      this.menuItem("ag-pref-swap", t, {
        left: checkMark(Boolean(this.config.autoSwap)),
        title: "Auto-swap su rate limit",
        subtitle: "Passa a un altro agente se bloccato",
        onClick: (cx) => this.toggleOrchPref("autoSwap", cx),
      }),
      this.menuItem("ag-pref-wait", t, {
        left: checkMark(Boolean(this.config.waitReset)),
        title: "Attendi reset se tutti pieni",
        subtitle: "Aspetta il reset invece di fermarsi",
        onClick: (cx) => this.toggleOrchPref("waitReset", cx),
      }),
    ];
    rows.push(this.menuItem("ag-models-refresh", t, {
      left: checkMark(false),
      title: this.catalogLoading ? "Aggiorno l'elenco modelli…" : "Aggiorna elenco modelli",
      subtitle: this.catalog?.at ? `letto il ${shortDateTime(this.catalog.at)}` : null,
      enabled: !this.catalogLoading,
      onClick: (cx) => this.loadCatalog(cx, true),
    }));
    if (allowed.length < Object.keys(AGENTS).length) {
      rows.push(div().px(10).pt(3).text_size(10).text_color(t.dim).child("Agenti limitati da .agents/config.json"));
    }
    return Popup.new("pop-agent", trigger).anchor("bottom_left")
      .when(open, (el) => el.content(this.dropdownPanel("menu-agent", t, 300, rows)));
  }

  // Provider come righe che si aprono: dentro i modelli e, sotto, l'effort del modello scelto.
  modelMenuRows(prefix, t, { selected, exclude = [], onAgent }) {
    const now = Date.now();
    const check = (on) => div().w(12).flex_none().text_size(11).text_color(on ? t.accent : t.dim).child(on ? "✓" : "");
    const rows = [];
    for (const k of this.allowed()) {
      if (exclude.includes(k)) continue;
      const a = AGENTS[k];
      const q = formatQuotaStatus(this.quota, k, now);
      const exp = this.expandedAgent === k;
      const chosen = this.models[k]?.model ? this.modelLabel(k) : "Modello predefinito";
      rows.push(this.menuItem(`${prefix}-ag-${k}`, t, {
        left: h_flex().gap(5).items_center().flex_none().child(check(selected === k)).child(a.icon()),
        title: a.name,
        subtitle: chosen,
        right: `${q.text ? q.text + "  " : ""}${exp ? "▴" : "▾"}`,
        rightColor: q.blocked || q.hot ? t.blocked : t.dim,
        active: selected === k,
        onClick: () => { onAgent(k); this.expandedAgent = exp ? null : k; },
      }));
      if (!exp) continue;
      const list = this.modelList(k);
      const cur = this.models[k]?.model ?? null;
      const modelRows = [
        this.menuItem(`${prefix}-md-${k}-def`, t, {
          left: div().w(24).flex_none().flex().justify_end().child(check(!cur)),
          title: "Predefinito",
          subtitle: "quello impostato nella CLI",
          onClick: () => { this.pickModel(k, null); onAgent(k); },
        }),
        ...list.map((m, j) => this.menuItem(`${prefix}-md-${k}-${j}`, t, {
          left: div().w(24).flex_none().flex().justify_end().child(check(cur === m.id)),
          title: m.name,
          onClick: () => { this.pickModel(k, m); onAgent(k); },
        })),
      ];
      rows.push(v_flex().id(`${prefix}-ml-${k}`).max_h(240).overflow_y_scrollbar().children(modelRows));
      if (!list.length) {
        rows.push(div().px(34).py(3).text_size(10.5).text_color(t.dim)
          .child(this.catalogLoading ? "Carico l'elenco…" : "Elenco non disponibile: prova «Aggiorna elenco modelli»"));
      }
      const entry = this.modelEntry(k);
      if (entry?.efforts?.length) rows.push(this.effortRow(`${prefix}-ef-${k}`, t, k, entry));
    }
    return rows;
  }

  effortRow(id, t, agent, entry) {
    const cur = this.models[agent]?.effort ?? null;
    const chip = (key, label, on) => div().id(`${id}-${key}`).px(6).py(2).rounded(5).text_size(10.5)
      .bg(on ? t.accent : t.raised).text_color(on ? "#ffffff" : t.foreground)
      .border_1().border_color(on ? t.accent : t.border)
      .cursor_pointer().hover((st) => st.bg(on ? t.accent : t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); this.pickEffort(agent, key === "def" ? null : key); cx.notify(); })
      .child(label);
    return h_flex().pl(34).pr(10).py(5).gap(4).items_center().flex_wrap()
      .child(div().text_size(10.5).text_color(t.dim).pr(2).child("Effort"))
      .child(chip("def", "predefinito", !cur))
      .children(entry.efforts.map((e) => chip(e, EFFORT_NAMES[e] ?? e, cur === e)));
  }

  // Builder + Reviewer: chi implementa e chi rivede, ognuno con il suo modello.
  reviewRolesRow(t) {
    const { builder, reviewer } = this.resolvedReviewRoles();
    if (!builder || !reviewer) return div();
    return h_flex().gap(6).items_center().flex_wrap()
      .child(div().text_size(10.5).text_color(t.dim).child("Builder"))
      .child(this.reviewRoleDropdown("builder", t, builder, reviewer))
      .child(div().text_size(10.5).text_color(t.dim).child("→  Reviewer"))
      .child(this.reviewRoleDropdown("reviewer", t, reviewer, builder))
      .child(div().text_size(10.5).text_color(t.dim).pl(4).child("fino a 2 giri di review"));
  }

  // Confronto: chi partecipa, ognuno col suo modello, e come funziona.
  discussRow(t) {
    const agents = this.activeCollabAgents();
    const parts = [div().text_size(10.5).text_color(t.dim).child("Confronto tra")];
    agents.forEach((a, i) => {
      if (i > 0) parts.push(div().text_size(10.5).text_color(t.dim).child("e"));
      parts.push(this.discussModelDropdown(a, t, agents));
    });
    return h_flex().gap(6).items_center().flex_wrap().children(parts).child(div().text_size(10.5).text_color(t.dim).pl(4)
      .child("critica anonima fino al consenso (max 3 round) · se non concordano, scegli tu"));
  }

  discussModelDropdown(agent, t, agents) {
    const key = "dm-" + agent;
    const open = this.openMenu === key;
    const trigger = this.dropdownTrigger("dd-" + key, t, {
      label: this.triggerLabel(agent),
      icon: AGENTS[agent]?.icon() ?? null,
      open,
      enabled: !this.running,
      onToggle: (cx) => { this.expandedAgent = agent; this.toggleMenu(key, cx); },
    });
    const rows = this.modelMenuRows(key, t, {
      selected: agent,
      exclude: Object.keys(AGENTS).filter((k) => k !== agent),
      onAgent: () => { this.expandedAgent = agent; },
    });
    return Popup.new("pop-" + key, trigger).anchor("bottom_left")
      .when(open, (el) => el.content(this.dropdownPanel("menu-" + key, t, 300, rows)));
  }

  reviewRoleDropdown(role, t, current, other) {
    const key = "rr-" + role;
    const open = this.openMenu === key;
    const trigger = this.dropdownTrigger("dd-" + key, t, {
      label: this.triggerLabel(current),
      icon: AGENTS[current]?.icon() ?? null,
      open,
      enabled: !this.running,
      onToggle: (cx) => { this.expandedAgent = current; this.toggleMenu(key, cx); },
    });
    const rows = this.modelMenuRows(key, t, {
      selected: current,
      exclude: [other],
      onAgent: (k) => { this.reviewRoles = { ...this.resolvedReviewRoles(), [role]: k }; this.saveUiState(); },
    });
    return Popup.new("pop-" + key, trigger).anchor("bottom_left")
      .when(open, (el) => el.content(this.dropdownPanel("menu-" + key, t, 300, rows)));
  }

  collabDropdown(t, allowed) {
    const open = this.openMenu === "collab";
    const curKey = allowed.length >= 2 && this.collabMode ? this.collabMode : "single";
    const cur = COLLAB_MODES.find((c) => c.key === curKey) ?? COLLAB_MODES[0];
    const activeSet = this.activeCollabAgents();
    const label = curKey === "single" ? cur.short : `${cur.short} (${activeSet.length})`;
    const trigger = this.dropdownTrigger("dd-collab", t, {
      label,
      borderColor: curKey !== "single" ? t.accent : null,
      open,
      enabled: !this.running,
      onToggle: (cx) => this.toggleMenu("collab", cx),
    });
    const checkMark = (on) => div().w(12).flex_none().text_size(11).text_color(on ? t.accent : t.dim).child(on ? "✓" : "");
    const rows = COLLAB_MODES.map((c) => {
      const enabled = c.key === "single" || allowed.length >= 2;
      return this.menuItem("cl-opt-" + c.key, t, {
        left: checkMark(curKey === c.key),
        title: c.name,
        subtitle: enabled ? c.hint : "Servono almeno 2 agenti abilitati",
        active: curKey === c.key,
        enabled,
        onClick: () => {
          this.collabMode = c.key;
          if (c.key !== "single" && (!this.collabAgents || this.collabAgents.length < 2)) {
            this.collabAgents = [...allowed];
          }
          this.openMenu = null;
          this.saveUiState();
        },
      });
    });
    if (curKey !== "single" && allowed.length >= 2) {
      rows.push(div().h(1).my(4).bg(t.border));
      rows.push(div().px(10).py(2).text_size(10).text_color(t.dim).child("Agenti partecipanti (min. 2)"));
      for (const k of allowed) {
        const included = activeSet.includes(k);
        const canUncheck = !included || activeSet.length > 2;
        rows.push(this.menuItem("cl-ag-" + k, t, {
          left: h_flex().gap(5).items_center().flex_none()
            .child(div().w(12).flex_none().text_size(11).text_color(included ? t.accent : t.dim).child(included ? "✓" : "○"))
            .child(AGENTS[k].icon()),
          title: AGENTS[k].name,
          enabled: canUncheck,
          onClick: () => this.toggleCollabAgent(k),
        }));
      }
    }
    return Popup.new("pop-collab", trigger).anchor("bottom_left")
      .when(open, (el) => el.content(this.dropdownPanel("menu-collab", t, 280, rows)));
  }

  modeDropdown(t, mode) {
    const open = this.openMenu === "mode";
    const modeColor = t[mode.color] ?? t.accent;
    const trigger = this.dropdownTrigger("dd-mode", t, {
      label: mode.name,
      dotColor: modeColor,
      borderColor: modeColor,
      open,
      enabled: true,
      onToggle: (cx) => this.toggleMenu("mode", cx),
    });
    const checkMark = (on) => div().w(12).flex_none().text_size(11).text_color(on ? t.accent : t.dim).child(on ? "✓" : "");
    const rows = [
      ...MODES.map((m) => this.menuItem("md-opt-" + m.key, t, {
        left: h_flex().gap(5).items_center().flex_none()
          .child(checkMark(this.mode === m.key))
          .child(div().w(7).h(7).rounded(4).flex_none().bg(t[m.color] ?? t.accent)),
        title: m.name,
        subtitle: m.hint,
        active: this.mode === m.key,
        onClick: () => { this.mode = m.key; this.openMenu = null; this.saveUiState(); },
      })),
      div().h(1).my(4).bg(t.border),
      div().px(10).py(2).text_size(10).text_color(t.dim).child("⇧Tab cambia modalità rapidamente"),
    ];
    return Popup.new("pop-mode", trigger).anchor("bottom_left")
      .when(open, (el) => el.content(this.dropdownPanel("menu-mode", t, 265, rows)));
  }

  roleDropdown(t) {
    const open = this.openMenu === "role";
    const active = this.roles.find((r) => r.key === this.role) ?? null;
    const trigger = this.dropdownTrigger("dd-role", t, {
      label: `Ruolo: ${active ? active.name : "Generale"}`,
      borderColor: active ? t.accent : null,
      open,
      enabled: !this.running,
      onToggle: (cx) => this.toggleMenu("role", cx),
    });
    const checkMark = (on) => div().w(12).flex_none().text_size(11).text_color(on ? t.accent : t.dim).child(on ? "✓" : "");
    const rows = [
      this.menuItem("rl-opt-none", t, {
        left: checkMark(!this.role),
        title: "Generale",
        active: !this.role,
        onClick: () => { this.role = null; this.openMenu = null; this.saveUiState(); },
      }),
      ...this.roles.map((r) => this.menuItem("rl-opt-" + r.key, t, {
        left: checkMark(this.role === r.key),
        title: r.name,
        active: this.role === r.key,
        onClick: () => { this.role = r.key; this.openMenu = null; this.saveUiState(); },
      })),
    ];
    return Popup.new("pop-role", trigger).anchor("bottom_left")
      .when(open, (el) => el.content(this.dropdownPanel("menu-role", t, 210, rows)));
  }

  render() {
    const t = theme();
    const allowed = this.allowed();
    // Raggruppa le azioni consecutive; "Salva come piano" solo sull'ultima risposta del turno.
    const shown = [];
    for (const e of this.events) {
      if (e.t === "tool") {
        const prev = shown[shown.length - 1];
        if (prev?.t === "tools") prev.list.push(e);
        else shown.push({ t: "tools", agent: e.agent, list: [e] });
      } else if (["user", "text", "plan", "compact", "error", "done", "resumed", "handoff", "collab", "shell", "question"].includes(e.t)) {
        if (e.t === "done" && !e.compact) for (let k = shown.length - 1; k >= 0 && shown[k].t !== "user"; k--) if (shown[k].t === "text") { shown[k] = { ...shown[k], last: true }; break; }
        // La domanda finale del Confronto diventa una card: dal testo della sintesi tolgo il blocco.
        if (e.t === "question") for (let k = shown.length - 1; k >= 0 && shown[k].t !== "user"; k--) if (shown[k].t === "text") { shown[k] = { ...shown[k], stripQuestion: true }; break; }
        shown.push(e);
      }
    }
    for (let k = shown.length - 1, answered = false; k >= 0; k--) {
      if (shown[k].t === "user") answered = true;
      else if (shown[k].t === "question") shown[k] = { ...shown[k], answered };
    }
    const items = shown.map((e, i) => this.message(e, i, t)).filter(Boolean);
    if (this.running) {
      const secs = Math.max(0, Math.round((Date.now() - (this.runningSince ?? Date.now())) / 1000));
      if (this.runningAgent === "shell") {
        const liveOut = this.live.trimEnd();
        const safeFence = liveOut.includes("```") ? "~~~~" : "```";
        items.push(v_flex().id("live").gap(6).p(10).rounded(8).bg(t.surface).border_1().border_color(t.ansi6 ?? t.accent)
          .child(h_flex().gap(6).items_center().text_size(11.5).text_color(t.working)
            .child(div().flex_none().text_color(t.ansi6 ?? t.accent).child("❯_"))
            .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(this.runningCommand || "comando in corso…"))
            .child(div().flex_none().text_size(10.5).text_color(t.dim).child(`in esecuzione · ${secs}s`)))
          .when(Boolean(liveOut), (el) => el.child(div().text_size(12).text_color(t.foreground).child(this.md("live-sh", `${safeFence}text\n${liveOut}\n${safeFence}`)))));
      } else {
        const runName = AGENTS[this.runningAgent]?.name ?? (this.runningAgent === "auto" ? "Auto" : (this.runningAgent ?? "Agente"));
        const runIcon = AGENTS[this.runningAgent]?.icon() ?? (this.runningAgent === "auto" ? autoIcon(t.working) : div());
        items.push(v_flex().id("live").gap(4).pr(30)
          .child(h_flex().gap(6).items_center().text_size(11).text_color(t.working)
            .child(runIcon)
            .child(`${this.runningCompact ? "Compatto il contesto di " : ""}${runName}${this.runningCompact ? "" : " sta lavorando"} · ${secs}s`))
          .when(Boolean(this.live.trim()), (el) => el.child(div().text_size(13).text_color(t.foreground).child(this.md("live-md", this.live)))));
      }
    }
    const empty = !shown.length && !this.running;
    // Sentinella 1px in fondo: scroll_to_item su questa porta SEMPRE al fondo vero anche con messaggi lunghi.
    if (!empty) items.push(div().id("chat-bottom").h(1).flex_none());
    const nearBottom = () => {
      try {
        const cs = this.scroll.content_size();
        const vs = this.scroll.viewport_size();
        const off = this.scroll.offset();
        if (!cs?.height || !vs?.height) return true;
        return off.y + vs.height >= cs.height - 120;
      } catch { return true; }
    };
    if (items.length) {
      const countChanged = items.length !== this.lastCount;
      if (countChanged) this.lastCount = items.length;
      if (this.scrollPending > 0) {
        this.scrollPending -= 1;
        this.scroll.scroll_to_item(items.length - 1);
      } else if (countChanged || (this.running && nearBottom())) {
        this.scroll.scroll_to_item(items.length - 1);
      }
    }
    // set_value (dettatura, invio, bozza) non manda "change": plainEnter confronta col testo all'ultimo disegno.
    this.lastValue = this.input.value();
    const isShellDraft = this.lastValue.trimStart().startsWith("!");
    const mode = MODES.find((m) => m.key === (this.mode ?? this.config.defaultMode)) ?? MODES[MODES.length - 1];

    return v_flex().id("agent-chat").size_full().bg(t.background).text_size(13)
      .on_click((_e, cx) => { if (this.openMenu) { this.openMenu = null; cx.notify(); } })
      .on_drop((e, cx) => this.addFiles(e.paths, cx))
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.openMenu) { this.openMenu = null; cx.stop_propagation(); cx.notify(); return; }
        if (this.mention && this.mentionKey(e, cx)) return;
        if (e.key === "tab" && e.modifiers.shift) { this.cycleMode(); cx.stop_propagation(); cx.notify(); }
        else if (e.key === "enter" && e.modifiers.platform) { this.send(cx); cx.stop_propagation(); }
        else if (e.key === "escape" && this.dict?.status === "recording") { this.cancelDictation(); cx.stop_propagation(); cx.notify(); }
        else if (e.key === "escape" && this.running) { this.stop(cx); cx.stop_propagation(); }
        else if (e.key === "m" && e.modifiers.platform && e.modifiers.shift) { this.toggleDictation(cx); cx.stop_propagation(); }
      })
      // Intestazione
      .child(h_flex().h(40).flex_none().px(14).gap(8).items_center().border_b_1().border_color(t.border).bg(t.chrome)
        .child(div().flex_none().text_size(13).text_color(t.foreground).child(baseName(this.folder)))
        .children(this.repos.map((r, i) => this.repoChip(r, i, t)))
        .child(this.smallButton("add-repo", t, "+ Repo", (cx) => this.addRepo(cx)))
        .child(div().min_w(0).text_size(11).text_color(t.dim).truncate().child(this.events.find((e) => e.t === "user")?.text.split("\n")[0].slice(0, 60) ?? this.events.find((e) => e.t === "resumed")?.title?.slice(0, 60) ?? "Nuova chat"))
        .child(div().flex_1())
        .child(this.smallButton("new-chat", t, "+ Nuova chat", () => run("tab.new", { name: "Chat", mod: "agent-chat", props: { folder: this.folder, chat: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), agent: this.agent, collabMode: this.collabMode, role: this.role } })))
        .child(this.smallButton("toggle-tasks", t, "Task", () => run("layout.toggle", { id: "tasks" }))))
      // Banner harness mancante
      .when(!this.hasHarness && this.folder !== home() && this.folder !== "/", (el) => el.child(h_flex().flex_none().mx(14).mt(10).px(12).py(8).gap(10).items_center().rounded(8).bg(t.surface).border_1().border_color(t.border)
        .child(div().flex_1().text_size(12).text_color(t.foreground).child("Questo progetto non ha ancora i file condivisi (AGENTS.md, task, changelog, piani)."))
        .child(this.pill("init-h", t, "Installa harness", true, t.accent, (cx) => this.initHarness(cx)))))
      // Messaggi
      .child(v_flex().id("chat-scroll").flex_1().min_h(0).px(18).py(14).gap(12).overflow_y_scrollbar().track_scroll(this.scroll)
        .on_click((_e, cx) => { if (this.openMenu) { this.openMenu = null; cx.notify(); } })
        .when(empty, (el) => el.child(v_flex().gap(6).pt(40).items_center().text_color(t.dim)
          .child(div().text_size(15).text_color(t.foreground).child("Su cosa lavoriamo?"))
          .child(div().text_size(12).child("⇧Tab cambia modalità (Piano · Modifiche · Auto) · ! esegue comandi nel terminale."))
          .child(div().text_size(12).child(`Progetto: ${tilde(this.folder)}`))
          .child(div().text_size(12).child(this.repos.length
            ? `Repository collegati: ${this.repos.map((r) => baseName(r.path)).join(", ")}`
            : "Altri repository (es. frontend e backend): \"+ Repo\" in alto."))))
        .children(items))
      // Composer
      .child(v_flex().flex_none().px(14).pt(8).pb(12).gap(8).border_t_1().border_color(t.border).bg(t.chrome)
        .when(Boolean(this.mention), (el) => el.child(this.mentionList(t)))
        .when(this.queue.length > 0, (el) => el.child(this.queueList(t)))
        .when(this.attachments.length > 0, (el) => el.child(h_flex().gap(8).flex_wrap().items_end()
          .children(this.attachments.map((p, k) => v_flex().gap(2).items_center()
            .child(this.thumb("at" + k, p, t, 64))
            .child(div().id("atx" + k).text_size(10.5).text_color(t.dim).hover((s) => s.text_color(t.foreground))
              .on_click((_e, cx) => { this.attachments = this.attachments.filter((x) => x !== p); cx.notify(); }).child("Togli"))))))
        .child(div().rounded(8).border_1().border_color(isShellDraft ? (t.ansi6 ?? t.accent) : (t[mode.color] ?? t.accent)).bg(t.background).px(4).py(2)
          .key_context("AgentChatComposer")
          .on_action("agent_chat_enter", (_e, cx) => { this.enterKey(cx); cx.notify(); })
          .on_action("agent_chat_newline", (_e, cx) => { this.newline(); cx.notify(); })
          .on_action("agent_chat_up", (_e, cx) => this.mentionAction("up", cx))
          .on_action("agent_chat_down", (_e, cx) => this.mentionAction("down", cx))
          .on_action("agent_chat_tab", (_e, cx) => this.mentionAction("tab", cx))
          .on_action("agent_chat_escape", (_e, cx) => this.mentionAction("escape", cx))
          .child(Textarea.new(this.input).w_full().text_size(13).text_color(t.foreground)))
        .child(h_flex().gap(6).items_center()
          .child(this.agentDropdown(t, allowed))
          .child(this.collabDropdown(t, allowed))
          .child(this.modeDropdown(t, mode))
          .when(this.roles.length > 0, (el) => el.child(this.roleDropdown(t)))
          .child(div().flex_1().min_w(0).text_size(10.5).text_color(isShellDraft ? (t.ansi6 ?? t.accent) : t.dim).pl(4).truncate().child(this.running ? "Sta lavorando: Invio mette il messaggio in coda" : isShellDraft ? `Terminale · esegue in ${baseName(this.folder)} (0 token · output nel contesto)` : mode.hint))
          .child(this.pill("img", t, "+ Immagine", false, t.accent, (cx) => this.pickImages(cx)))
          .child(this.dictPill(t))
          .child(this.running
            ? this.pill("stop", t, "Stop (Esc)", true, t.blocked, (cx) => this.stop(cx))
            : this.pill("send", t, isShellDraft ? "Esegui ↵" : "Invia ↵", true, isShellDraft ? (t.ansi6 ?? t.accent) : t.accent, (cx) => this.send(cx))))
        .when(this.collabMode === "review" && allowed.length >= 2, (el) => el.child(this.reviewRolesRow(t)))
        .when(this.collabMode === "discuss" && allowed.length >= 2, (el) => el.child(this.discussRow(t)))
        .child(this.statusRow(t)));
  }

  // ---- Dettatura locale (harness/dictate.mjs: ffmpeg + whisper.cpp, niente esce dal computer) ----
  toggleDictation(cx) {
    if (!this.dict) return this.startDictation(cx);
    if (this.dict.status === "recording") return this.flagDictation("stop");
  }
  cancelDictation() { if (this.dict?.status === "recording") this.flagDictation("cancel"); }
  flagDictation(name) {
    const path = `${this.dictDir}/${name}`;
    readTextFile(path).then((cur) => writeTextFile(path, "1", cur)).catch(() => {});
  }
  startDictation(cx) {
    this.dict = { status: "starting", since: Date.now() };
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await mkdir(this.dictDir, { recursive: true });
        const statePath = `${this.dictDir}/state.json`;
        await writeTextFile(statePath, JSON.stringify({ status: "starting", at: Date.now() }), await readTextFile(statePath));
        const script = `${appHome()}/harness/dictate.mjs`;
        const r = await exec("/bin/zsh", ["-lc", `nohup node ${shellQuote(script)} record ${shellQuote(this.dictDir)} >/dev/null 2>&1 &`]);
        if (r.code !== 0) throw new Error(r.stderr || "avvio non riuscito");
      } catch (e) {
        this.dict = null;
        notify({ title: "Dettatura non partita", body: String(e?.message ?? e), level: "error" });
      }
      cx.notify();
    });
  }
  pollDictation(cx) {
    this.dictPolling = true;
    cx.spawn(async (cx) => {
      try {
        const s = JSON.parse((await readTextFile(`${this.dictDir}/state.json`)) ?? "{}");
        if (s.status === "recording" || s.status === "transcribing") this.dict = { ...this.dict, status: s.status, since: s.since ?? this.dict.since };
        else if (s.status === "done") {
          this.dict = null;
          const cur = this.input.value();
          if (s.text) this.input.set_value(cur.trim() ? cur.replace(/\s*$/, " ") + s.text : s.text);
          else notify({ title: "Non ho sentito niente", body: "La registrazione era vuota o silenziosa.", level: "warning", timeout: 4000 });
          this.input.focus();
        } else if (s.status === "cancelled") this.dict = null;
        else if (s.status === "error") {
          this.dict = null;
          const missing = /whisper-cli|modello/i.test(s.error ?? "");
          notify({ title: "Dettatura non riuscita", body: (s.error ?? "") + (missing ? " · vedi il README dell'harness, sezione Dettatura" : ""), level: "error", timeout: 10000 });
        } else if (this.dict.status === "starting" && Date.now() - this.dict.since > 8000) {
          this.dict = null;
          notify({ title: "Dettatura non partita", body: "Il registratore non ha risposto.", level: "error" });
        }
      } catch {}
      this.dictPolling = false;
      cx.notify();
    });
  }
  dictPill(t) {
    const d = this.dict;
    if (!d) return this.pill("dict", t, "Detta ⌘⇧M", false, t.accent, (cx) => this.toggleDictation(cx));
    if (d.status === "recording") {
      const secs = Math.max(0, Math.round((Date.now() - (d.since ?? Date.now())) / 1000));
      return this.pill("dict", t, `● ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")} · Fine`, true, t.blocked, (cx) => this.toggleDictation(cx));
    }
    return this.pill("dict", t, d.status === "transcribing" ? "Trascrivo…" : "Avvio…", false, t.accent, () => {}, false);
  }

  // Attiva o disattiva l'auto-compact dal dial nella barra di stato e salva la scelta in harness.json.
  toggleAutoCompact(cx) {
    const target = this.compactTarget();
    const next = !isAutoCompactEnabled(this.config, target);
    this.config = { ...this.config, autoCompact: next };
    if (next && compactThreshold(this.config, target) === 0) {
      const prev = this.config.compactAt;
      const map = prev && typeof prev === "object" ? { ...prev } : { ...DEFAULT_COMPACT_AT };
      map[target] = DEFAULT_COMPACT_AT[target] ?? 120000;
      this.config.compactAt = map;
    }
    const at = Date.now();
    this.lastAutoCompactSync = at;
    setShared(AUTO_COMPACT_SYNC, { value: next, at });
    cx.spawn(async () => {
      try {
        const path = `${appHome()}/harness.json`;
        const cur = await readTextFile(path);
        await writeTextFile(path, patchAutoCompactJson(cur, next), cur);
      } catch (e) {
        notify({ title: "Non riesco a salvare harness.json", body: String(e?.message ?? e), level: "error" });
      }
    });
  }

  syncAutoCompact(cx) {
    const s = shared(AUTO_COMPACT_SYNC);
    if (!s || typeof s.value !== "boolean" || !s.at || s.at <= this.lastAutoCompactSync) return;
    this.lastAutoCompactSync = s.at;
    if (this.config.autoCompact !== s.value) {
      this.config = { ...this.config, autoCompact: s.value };
      cx.notify();
    }
  }

  autoCompactDial(t) {
    const on = isAutoCompactEnabled(this.config, this.compactTarget());
    return h_flex().id("auto-compact-dial").gap(5).items_center().flex_none().cursor_pointer()
      .px(5).py(1).rounded(5)
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); this.toggleAutoCompact(cx); cx.notify(); })
      .child(div().text_size(10.5).text_color(on ? t.foreground : t.dim).child("Auto-compact"))
      .child(h_flex().w(24).h(13).px(2).items_center().rounded(7).flex_none()
        .bg(on ? t.accent : t.raised)
        .border_1().border_color(on ? t.accent : t.border)
        .when(on, (el) => el.justify_end())
        .when(!on, (el) => el.justify_start())
        .child(div().w(8).h(8).rounded(4).bg(on ? "#ffffff" : t.dim)));
  }

  // Branch del worktree · contesto della chat (con soglia auto-compact, dial e pulsante Compatta) · quote Claude / Codex / Gemini
  statusRow(t) {
    const bits = [];
    if (this.wt) bits.push({ text: `worktree · ${this.wt.branch}`, hot: false });
    const target = this.compactTarget();
    const ctx = latestContext(this.events, target);
    const limit = compactThreshold(this.config, target);
    if (ctx) {
      const cap = limit ? ` / ${kTok(limit)}` : "";
      bits.push({ text: `contesto ${AGENTS[target]?.name ?? ""} ${kTok(ctx)}${cap}`, hot: Boolean(limit && ctx >= limit * 0.8) });
    }
    bits.push(...quotaLine(this.quota));
    const showCompact = !this.running && canCompact(this.events, target);
    const row = h_flex().gap(8).items_center().text_size(10.5).overflow_hidden();
    bits.forEach((b, i) => row.child(div().flex_none().text_color(b.hot ? t.blocked : t.dim).child((i ? "· " : "") + b.text)));
    row.child(div().flex_1());
    row.child(this.autoCompactDial(t));
    if (showCompact) {
      row.child(this.smallButton("compact-btn", t, "Compatta", (cx) => this.compact(cx)));
    }
    return row;
  }
}
