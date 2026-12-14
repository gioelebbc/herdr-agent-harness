// Chat con l'agente del progetto, senza terminale.
// Scegli Claude o Gemini e la modalità (Piano / Modifiche / Auto, ⇧Tab per cambiare).
// Ogni turno gira con harness/runner.mjs in background; la chat legge gli eventi
// da ~/.config/herdr-app/data/agent-chat/<id>/. Se cambi agente a metà chat, il
// nuovo agente riceve il riassunto di quello che è successo dopo il suo ultimo turno.
// Props: { folder, chat, agent?, mode?, draft?, resume?: { agent, session, title, from } }

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, TextView, ScrollHandle } from "gpui-base";
import { exec, appHome, home, readTextFile, writeTextFile, theme, props, notify, run, nextCommand, panes, focused, playSound, shared, setShared, pickFolder } from "herdr";
import { mkdir } from "fs/promises";
import {
  DEFAULT_COMPACT_AT,
  compactThreshold,
  isAutoCompactEnabled,
  mergeChatConfig,
  patchAutoCompactJson,
  activeSessions,
  latestContext,
  shouldAutoCompact,
  canCompact,
  buildContextFor,
  buildCompactPrompt,
} from "./compact.js";

const AGENTS = {
  claude: { name: "Claude", icon: () => image("icons/claude.svg").size(13) },
  gemini: { name: "Gemini", icon: () => svg("icons/gemini.svg").size(13).text_color("#8e75b2") },
};
const MODES = [
  { key: "plan", name: "Piano", hint: "legge ovunque e propone, non modifica", color: "ansi4" },
  { key: "edits", name: "Modifiche", hint: "legge e modifica file ovunque, niente comandi", color: "ansi3" },
  { key: "auto", name: "Auto", hint: "tutti i permessi: file, comandi, rete", color: "ansi1" },
];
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
// Sincronizzazione live del dial auto-compact tra più chat aperte.
const AUTO_COMPACT_SYNC = "agent-chat.autoCompact";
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

function quotaLine(q) {
  const bits = [];
  const c = q?.claude;
  if (c?.five_hour) bits.push({ text: `Claude 5h ${Math.round(c.five_hour.utilization * 100)}%`, hot: c.five_hour.utilization >= 0.8 });
  if (c?.seven_day) bits.push({ text: `7g ${Math.round(c.seven_day.utilization * 100)}%`, hot: c.seven_day.utilization >= 0.8 });
  const g = q?.gemini;
  if (g && g.date === today()) bits.push({ text: `Gemini oggi ${Math.round(g.tokens / 1000)}k tok`, hot: false });
  return bits;
}
const kTok = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

export default class AgentChat extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.folder = p.folder ?? home();
    this.chat = p.chat ?? (Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
    this.dir = `${appHome()}/data/agent-chat/${this.chat}`;
    this.config = { agents: ["claude", "gemini"], defaultAgent: "claude", defaultMode: "plan", autoCompact: true, compactAt: { ...DEFAULT_COMPACT_AT } };
    this.agent = p.agent ?? null;
    this.mode = p.mode ?? null;
    this.events = [];
    this.live = "";
    this.running = false;
    this.runningCompact = false;
    this.hasHarness = true;
    this.input = TextareaState.new({ placeholder: "Scrivi all'agente…  (Invio invia · ⇧Invio a capo · ⇧Tab cambia modalità · @ cita un file)", value: p.draft ?? "" });
    this.input.set_auto_grow(2, 12);
    // Invio invia, ⇧Invio va a capo. La Textarea di Herdr fa il contrario (Invio = a capo, ⇧Invio e
    // ⌘Invio = "submit") e tiene per sé quei tasti: on_key_down della chat non li vede mai. Quindi:
    // 1) scorciatoie nostre più forti nel contesto "AgentChatComposer > Input" (vedi composer);
    // 2) riserva: se comunque Invio inserisce un a capo, change lo toglie e invia (plainEnter);
    // 3) "submit" con shift = a capo, senza = invia (⌘Invio).
    this.input.on("submit", (e, cx) => { if (e.shift) this.newline(); else this.enterKey(cx); cx.notify(); });
    this.input.on("change", (_e, cx) => { if (!this.plainEnter(cx)) this.updateMention(cx); });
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
    this.input.focus();
    cx.timer.after(300, () => this.input.focus());
    this.scroll = ScrollHandle.new();
    this.lastCount = -1;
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
      if (!this.agent || !allowed.includes(this.agent)) this.agent = allowed.includes(this.config.defaultAgent) ? this.config.defaultAgent : allowed[0];
      if (!this.mode) this.mode = this.config.defaultMode ?? "plan";
      await this.refresh();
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
    cx.timer.every(1500, () => this.claimPane());
    cx.timer.every(250, (cx) => { if (this.dict && !this.dictPolling) this.pollDictation(cx); this.takeMentionRequest(cx); this.syncAutoCompact(cx); });
    cx.timer.every(450, (cx) => {
      if (!this.running || this.refreshing) return;
      cx.spawn(async (cx) => { await this.refresh(cx); cx.notify(); });
    });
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

  // Fine turno: avviso + suono (solo se non stai già guardando), e auto-compact se superata la soglia.
  finished(cx) {
    const last = [...this.events].reverse();
    const done = last.find((e) => e.t === "done");
    if (!done) return;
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
    const blocked = Boolean(plan) || !done.ok;
    playSound(blocked ? "blocked" : "done");
    if (!this.viewing()) {
      notify({
        title: done.stopped ? `${who} interrotto · ${baseName(this.wt ? this.wt.main : this.folder)}` : !done.ok ? `${who}: errore · ${baseName(this.wt ? this.wt.main : this.folder)}` : plan ? `${who} ha un piano da approvare · ${baseName(this.wt ? this.wt.main : this.folder)}` : `${who} ha finito · ${baseName(this.wt ? this.wt.main : this.folder)}`,
        body: ((error && !done.ok ? error.text : text?.text) ?? "").replace(/[#*`>]/g, "").split("\n").find((l) => l.trim())?.slice(0, 140) ?? "",
        level: !done.ok ? "error" : plan ? "warning" : "success",
        timeout: 12000,
        action: this.myPane ? { name: "pane.focus", args: { pane: this.myPane } } : undefined,
      });
    }
    if (cx && done.ok && !done.stopped && shouldAutoCompact(this.events, done.agent, this.config)) {
      this.compact(cx, { auto: true, agent: done.agent });
    }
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
      this.runningAgent = this.running ? events[lastStart].agent : null;
      this.runningCompact = this.running ? Boolean(events[lastStart].compact) : false;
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

  // Quello che l'agente non ha visto: riassunto di compattazione e messaggi dopo il suo ultimo turno.
  contextFor(agent) {
    return buildContextFor(this.events, agent, { claude: "Claude", gemini: "Gemini" });
  }

  // Compatta il contesto dell'agente corrente (manuale o automatico): chiede un handoff
  // strutturato in modalità Piano, azzera la sessione e riparte pulito dal turno successivo.
  compact(cx, { auto = false, agent = null } = {}) {
    if (this.running) return;
    const target = agent ?? this.agent;
    if (!canCompact(this.events, target)) {
      if (!auto) notify({ title: "Niente da compattare", body: "La sessione è già vuota o appena compattata.", level: "info", timeout: 3500 });
      return;
    }
    this.running = true;
    this.runningAgent = target;
    this.runningCompact = true;
    this.runningSince = Date.now();
    this.wasRunning = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await mkdir(this.dir, { recursive: true });
        const session = this.sessions()[target];
        const prevContext = latestContext(this.events, target);
        const prompt = buildCompactPrompt(this.events, target, Boolean(session), { claude: "Claude", gemini: "Gemini" });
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

  async send(cx) {
    const text = this.input.value().trim();
    if (!text || this.running) return;
    const agent = this.agent, mode = this.mode;
    this.input.set_value("");
    this.running = true;
    this.runningAgent = agent;
    this.runningSince = Date.now();
    this.wasRunning = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await mkdir(this.dir, { recursive: true });
        const context = this.contextFor(agent);
        const session = this.sessions()[agent];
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
        const request = cited.length ? `${text}\n\n(File e cartelle citati con @, percorsi completi: ${cited.join(", ")})` : text;
        const prompt = repoNote + wtNote + (context
          ? `Contesto: ecco il riassunto o i messaggi precedenti di questa chat che non sono nella sessione corrente:\n\n${context}\n\n---\n\nNuova richiesta dell'utente:\n${request}`
          : request);
        const eventsPath = `${this.dir}/events.jsonl`;
        const cur = await readTextFile(eventsPath);
        await writeTextFile(eventsPath, (cur ?? "") + JSON.stringify({ t: "user", text, agent, mode, at: Date.now() }) + "\n", cur);
        const promptPath = `${this.dir}/prompt.txt`;
        await writeTextFile(promptPath, prompt, await readTextFile(promptPath));
        await this.writeMeta(text);
        const runner = `${appHome()}/harness/runner.mjs`;
        const argv = [runner, "--agent", agent, "--mode", mode, "--cwd", this.folder, "--dir", this.dir, "--prompt-file", promptPath];
        if (session) argv.push("--session", session);
        // Il runner accetta un solo --add-dir con le cartelle separate da a capo.
        const addDirs = [...(this.wt ? [this.wt.main] : []), ...repoDirs];
        if (addDirs.length) argv.push("--add-dir", addDirs.join("\n"));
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
    const who = AGENTS[e.agent]?.name ?? e.agent;
    if (e.t === "user") {
      const mode = MODES.find((m) => m.key === e.mode);
      return v_flex().id("m" + i).items_end().gap(3).pl(60).child(
        v_flex().px(12).py(8).rounded(10).bg(t.selected).text_color(t.foreground).text_size(13)
          .child(this.md("u" + i, e.text)))
        .child(div().text_size(10.5).text_color(t.dim).child(`a ${who} · ${mode?.name ?? e.mode}`));
    }
    if (e.t === "text") {
      return v_flex().id("m" + i).gap(4).pr(30)
        .child(h_flex().gap(6).items_center().text_size(11).text_color(t.dim).child(AGENTS[e.agent]?.icon() ?? div()).child(who))
        .child(div().text_size(13).text_color(t.foreground).child(this.md("t" + i, e.text)))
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
          .child(this.smallButton("pa" + i, t, "Approva ed esegui (Auto)", (cx) => { this.mode = "auto"; this.input.set_value("Il piano va bene: procedi con l'implementazione e aggiorna TASKS.md e CHANGELOG.md."); this.send(cx); })))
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
    if (e.t === "done") {
      if (e.compact && e.ok) return null;
      const bits = [e.ok ? "fatto" : e.stopped ? "interrotto" : "finito con errori", `${e.secs ?? 0}s`];
      if (e.tokens) bits.push(`${Math.round(e.tokens / 100) / 10}k token`);
      return h_flex().id("m" + i).gap(8).items_center().text_size(10.5).text_color(t.dim)
        .child(div().h(1).flex_1().bg(t.border)).child(`${who} · ${bits.join(" · ")}`).child(div().h(1).flex_1().bg(t.border));
    }
    return null;
  }

  // Cartella del progetto principale (anche da un worktree): è la chiave dei repo collegati.
  projectRoot() { return this.wt ? this.wt.main : this.folder; }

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
        notify({ title: `Collegato ${baseName(folder)}`, body: "Claude e Gemini lo vedono dal prossimo messaggio.", level: "success", timeout: 3000 });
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

  // Frecce, Tab, Esc: servono all'elenco @ se è aperto, altrimenti tornano alla Textarea.
  mentionAction(key, cx) {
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

  smallButton(id, t, label, onClick) {
    return div().id(id).px(7).py(2).rounded(5).text_size(10.5).text_color(t.dim).border_1().border_color(t.border)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(label);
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
      } else if (["user", "text", "plan", "compact", "error", "done", "resumed"].includes(e.t)) {
        if (e.t === "done" && !e.compact) for (let k = shown.length - 1; k >= 0 && shown[k].t !== "user"; k--) if (shown[k].t === "text") { shown[k] = { ...shown[k], last: true }; break; }
        shown.push(e);
      }
    }
    const items = shown.map((e, i) => this.message(e, i, t)).filter(Boolean);
    if (this.running) {
      const secs = Math.max(0, Math.round((Date.now() - (this.runningSince ?? Date.now())) / 1000));
      items.push(v_flex().id("live").gap(4).pr(30)
        .child(h_flex().gap(6).items_center().text_size(11).text_color(t.working)
          .child(AGENTS[this.runningAgent]?.icon() ?? div())
          .child(`${this.runningCompact ? "Compatto il contesto di " : ""}${AGENTS[this.runningAgent]?.name ?? ""}${this.runningCompact ? "" : " sta lavorando"} · ${secs}s`))
        .when(Boolean(this.live.trim()), (el) => el.child(div().text_size(13).text_color(t.foreground).child(this.md("live-md", this.live)))));
    }
    if (items.length !== this.lastCount || this.running) {
      this.lastCount = items.length;
      if (items.length) this.scroll.scroll_to_item(items.length - 1);
    }
    // set_value (dettatura, invio, bozza) non manda "change": plainEnter confronta col testo all'ultimo disegno.
    this.lastValue = this.input.value();
    const mode = MODES.find((m) => m.key === this.mode) ?? MODES[0];
    const empty = !shown.length && !this.running;

    return v_flex().id("agent-chat").size_full().bg(t.background).text_size(13)
      .on_key_down((e, cx) => {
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
        .child(this.smallButton("new-chat", t, "+ Nuova chat", () => run("tab.new", { name: "Chat", mod: "agent-chat", props: { folder: this.folder, chat: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), agent: this.agent, mode: this.mode } })))
        .child(this.smallButton("toggle-tasks", t, "Task", () => run("layout.toggle", { id: "tasks" }))))
      // Banner harness mancante
      .when(!this.hasHarness && this.folder !== home() && this.folder !== "/", (el) => el.child(h_flex().flex_none().mx(14).mt(10).px(12).py(8).gap(10).items_center().rounded(8).bg(t.surface).border_1().border_color(t.border)
        .child(div().flex_1().text_size(12).text_color(t.foreground).child("Questo progetto non ha ancora i file condivisi (AGENTS.md, task, changelog, piani)."))
        .child(this.pill("init-h", t, "Installa harness", true, t.accent, (cx) => this.initHarness(cx)))))
      // Messaggi
      .child(v_flex().id("chat-scroll").flex_1().min_h(0).px(18).py(14).gap(12).overflow_y_scrollbar().track_scroll(this.scroll)
        .when(empty, (el) => el.child(v_flex().gap(6).pt(40).items_center().text_color(t.dim)
          .child(div().text_size(15).text_color(t.foreground).child("Su cosa lavoriamo?"))
          .child(div().text_size(12).child("Parti in Piano per farti proporre un piano, poi passa ad Auto per eseguirlo."))
          .child(div().text_size(12).child(`Progetto: ${tilde(this.folder)}`))
          .child(div().text_size(12).child(this.repos.length
            ? `Repository collegati: ${this.repos.map((r) => baseName(r.path)).join(", ")}`
            : "Altri repository (es. frontend e backend): \"+ Repo\" in alto."))))
        .children(items))
      // Composer
      .child(v_flex().flex_none().px(14).pt(8).pb(12).gap(8).border_t_1().border_color(t.border).bg(t.chrome)
        .when(Boolean(this.mention), (el) => el.child(this.mentionList(t)))
        .child(div().rounded(8).border_1().border_color(t[mode.color] ?? t.accent).bg(t.background).px(4).py(2)
          .key_context("AgentChatComposer")
          .on_action("agent_chat_enter", (_e, cx) => { this.enterKey(cx); cx.notify(); })
          .on_action("agent_chat_newline", (_e, cx) => { this.newline(); cx.notify(); })
          .on_action("agent_chat_up", (_e, cx) => this.mentionAction("up", cx))
          .on_action("agent_chat_down", (_e, cx) => this.mentionAction("down", cx))
          .on_action("agent_chat_tab", (_e, cx) => this.mentionAction("tab", cx))
          .on_action("agent_chat_escape", (_e, cx) => this.mentionAction("escape", cx))
          .child(Textarea.new(this.input).w_full().text_size(13).text_color(t.foreground)))
        .child(h_flex().gap(6).items_center()
          .children(Object.entries(AGENTS).map(([k, a]) => this.pill("ag-" + k, t, a.name, this.agent === k, t.accent, () => { this.agent = k; }, allowed.includes(k) && !this.running, a.icon())))
          .child(div().w(10))
          .children(MODES.map((m) => this.pill("md-" + m.key, t, m.name, this.mode === m.key, t[m.color] ?? t.accent, () => { this.mode = m.key; })))
          .child(div().flex_1().text_size(10.5).text_color(t.dim).pl(6).overflow_hidden().child(mode.hint + (allowed.length < 2 ? " · agenti limitati da .agents/config.json" : "")))
          .child(this.dictPill(t))
          .child(this.running
            ? this.pill("stop", t, "Stop (Esc)", true, t.blocked, (cx) => this.stop(cx))
            : this.pill("send", t, "Invia ↵", true, t.accent, (cx) => this.send(cx))))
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
    const next = !isAutoCompactEnabled(this.config, this.agent);
    this.config = { ...this.config, autoCompact: next };
    if (next && compactThreshold(this.config, this.agent) === 0) {
      const prev = this.config.compactAt;
      const map = prev && typeof prev === "object" ? { ...prev } : { ...DEFAULT_COMPACT_AT };
      map[this.agent] = DEFAULT_COMPACT_AT[this.agent] ?? 120000;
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
    const on = isAutoCompactEnabled(this.config, this.agent);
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

  // Branch del worktree · contesto della chat (con soglia auto-compact, dial e pulsante Compatta) · quota Claude · token Gemini di oggi
  statusRow(t) {
    const bits = [];
    if (this.wt) bits.push({ text: `worktree · ${this.wt.branch}`, hot: false });
    const ctx = latestContext(this.events, this.agent);
    const limit = compactThreshold(this.config, this.agent);
    if (ctx) {
      const cap = limit ? ` / ${kTok(limit)}` : "";
      bits.push({ text: `contesto ${AGENTS[this.agent]?.name ?? ""} ${kTok(ctx)}${cap}`, hot: Boolean(limit && ctx >= limit * 0.8) });
    }
    bits.push(...quotaLine(this.quota));
    const showCompact = !this.running && canCompact(this.events, this.agent);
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
