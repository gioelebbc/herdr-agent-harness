// Pannello Task: il kanban di .agents/TASKS.md del progetto attivo
// (cartella dello space mostrato), più le chat del progetto.
// Clic su un task: avvia una chat su quel task o spostalo di colonna.
// Il file resta la fonte: gli agenti lo aggiornano, il pannello si ricarica da solo.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, appHome, home, readTextFile, writeTextFile, theme, spaces, run, notify, nextCommand, watchFolder, playSound } from "herdr";
import { readdir } from "fs/promises";
import { gh, loadRepo, loadPrs, failedLog } from "./prs.js";

const SECTIONS = [
  { name: "Todo", color: "dim" },
  { name: "In corso", color: "ansi3" },
  { name: "In review", color: "ansi4" },
  { name: "Serve umano", color: "ansi1" },
  { name: "Fatto", color: "ansi2" },
];
const AGENT_NAMES = { claude: "Claude", codex: "Codex", gemini: "Gemini" };
const today = () => new Date().toISOString().slice(0, 10);
const baseName = (p) => (p ?? "").replace(/\/+$/, "").split("/").pop();
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const shellQuote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const ago = (ms) => {
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1 ? "ora" : m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}g`;
};

// Git: cartella principale del repo, e se folder è un worktree.
async function gitInfo(folder) {
  const r = await exec("git", ["-C", folder, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--abbrev-ref", "HEAD"]).catch(() => null);
  if (!r || r.code !== 0) return null;
  const [top, common, branch] = r.stdout.trim().split("\n");
  const main = common.endsWith("/.git") ? common.slice(0, -5) : top;
  return { top, main, branch, worktree: main !== top };
}
// Stessa cartella e stesso nome che usa il "New worktree" di Herdr, così il sidebar li annida sotto il repo.
async function worktreeRoot() {
  let dir = "~/.herdr/worktrees";
  try { dir = JSON.parse((await readTextFile(`${appHome()}/settings.json`)) ?? "{}")?.worktrees?.directory ?? dir; } catch {}
  if (dir === "~" || dir.startsWith("~/")) dir = home() + dir.slice(1);
  return dir.replace(/\/+$/, "");
}
const herdrSlug = (branch) => branch.normalize("NFC").replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "");
const textSlug = (s) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32);

function quotaBits(q) {
  const out = [];
  const c = q?.claude;
  if (c?.five_hour) out.push({ text: `Claude 5h ${Math.round(c.five_hour.utilization * 100)}%`, hot: c.five_hour.utilization >= 0.8 });
  if (c?.seven_day) out.push({ text: `7g ${Math.round(c.seven_day.utilization * 100)}%`, hot: c.seven_day.utilization >= 0.8 });
  const x = q?.codex;
  if (x && x.date === today() && x.tokens) out.push({ text: `Codex ${Math.round(x.tokens / 1000)}k`, hot: false });
  const g = q?.gemini;
  if (g && g.date === today()) out.push({ text: `Gemini ${Math.round(g.tokens / 1000)}k`, hot: false });
  return out;
}

// Piani: titolo dal "# ", dati dalle righe "- Task: / - Agente: / - Data: / - Stato:" in testa.
const STATUS_COLORS = { bozza: "dim", approvato: "ansi4", "in corso": "ansi3", fatto: "ansi2" };
function planInfo(text, file) {
  const lines = (text ?? "").split("\n");
  let title = null;
  const meta = {};
  for (const l of lines.slice(0, 15)) {
    const h = /^#\s+(.+)$/.exec(l);
    if (h && !title) { title = h[1].replace(/^Piano:\s*/i, "").trim(); continue; }
    const m = /^[-*]\s+(Task|Agente|Data|Stato):\s*(.+)$/i.exec(l.trim());
    if (m) meta[m[1].toLowerCase()] = m[2].trim();
  }
  for (const k of ["agente", "stato"]) if (meta[k]?.includes("|")) delete meta[k]; else if (meta[k]) meta[k] = meta[k].toLowerCase();
  const task = meta.task?.match(/T-\d+/)?.[0];
  return {
    title: title ?? baseName(file).replace(/\.md$/, "").replace(/^\d{4}-\d{2}-\d{2}-/, "").replace(/-/g, " "),
    task: task && task !== "T-000" ? task : null,
    agent: meta.agente ?? null,
    status: meta.stato ?? null,
    date: meta.data && /^\d{4}-\d{2}-\d{2}$/.test(meta.data) ? meta.data : /^(\d{4}-\d{2}-\d{2})-/.exec(baseName(file))?.[1] ?? null,
  };
}
// Voci sotto "## [Unreleased]" del CHANGELOG.
function unreleasedCount(text) {
  const lines = (text ?? "").split("\n");
  const start = lines.findIndex((l) => /^##\s+\[Unreleased\]/i.test(l));
  if (start < 0) return 0;
  let n = 0;
  for (let i = start + 1; i < lines.length && !/^##\s+\[/.test(lines[i]); i++) if (/^- \S/.test(lines[i])) n++;
  return n;
}
const shortDate = (d) => {
  const [, m, g] = d.split("-");
  return `${Number(g)} ${["gen", "feb", "mar", "apr", "mag", "giu", "lug", "ago", "set", "ott", "nov", "dic"][Number(m) - 1] ?? m}`;
};

// TASKS.md → { sections: {name: [task]}, lines }
function parse(text) {
  const lines = text.split("\n");
  const sections = Object.fromEntries(SECTIONS.map((s) => [s.name, []]));
  let cur = null, last = null;
  lines.forEach((line, i) => {
    const h = /^##\s+(.+?)\s*$/.exec(line);
    if (h) { cur = SECTIONS.find((s) => s.name.toLowerCase() === h[1].toLowerCase())?.name ?? null; last = null; return; }
    const m = /^- \[( |x|X)\]\s+(.*)$/.exec(line);
    if (m && cur) {
      const raw = m[2];
      const parts = raw.split(" · ");
      const id = /^(T-\d+)\s+/.exec(parts[0])?.[1] ?? null;
      last = {
        line: i, end: i, done: m[1] !== " ", raw, id,
        title: id ? parts[0].slice(id.length).trim() : parts[0],
        agent: /\(agente:\s*(\w+)\)/.exec(raw)?.[1] ?? null,
        plan: /piano:\s*(\S+)/.exec(raw)?.[1] ?? null,
        notes: [],
      };
      sections[cur].push(last);
      return;
    }
    if (last && /^\s{2,}\S/.test(line)) { last.end = i; last.notes.push(line.trim().replace(/^- /, "")); }
    else if (line.trim()) last = null;
  });
  return { sections, lines };
}

function nextTaskId(text) {
  const nums = [...text.matchAll(/T-(\d+)/g)].map((m) => Number(m[1]));
  return "T-" + String((nums.length ? Math.max(...nums) : 0) + 1).padStart(3, "0");
}

// Inserisce righe alla fine di una sezione (prima della sezione successiva).
function insertInSection(lines, section, newLines) {
  const start = lines.findIndex((l) => new RegExp(`^##\\s+${section}\\s*$`, "i").test(l));
  if (start < 0) return [...lines, "", `## ${section}`, "", ...newLines];
  let end = lines.findIndex((l, i) => i > start && /^##\s+/.test(l));
  if (end < 0) end = lines.length;
  let at = end;
  while (at > start + 1 && !lines[at - 1].trim()) at--;
  const out = [...lines];
  const pad = at === start + 1 ? [""] : [];
  out.splice(at, 0, ...pad, ...newLines);
  return out;
}

export default class AgentTasks extends View {
  init(_props, cx) {
    this.folder = null;
    this.data = null;
    this.text = null;
    this.chats = [];
    this.open = null;
    this.showDone = false;
    this.showChats = true;
    this.view = "tasks"; // "tasks" | "plans" | "prs"
    this.gh = { key: null, repo: null, prs: [], baseRun: null, error: null, at: 0, loading: false };
    this.prOpen = null;
    this.prBusy = null;
    this.prSeen = new Map(); // "repo#numero" -> stato CI già visto, per gli avvisi
    this.config = {};
    this.hist = { key: null, list: [], at: 0, loading: false };
    this.histOpen = null;
    this.histAll = false;
    this.search = InputState.new({ placeholder: "Cerca nelle sessioni…" });
    this.search.on("change", (_e, cx) => cx.notify());
    this.plans = [];
    this.changelog = null;
    this.showDonePlans = false;
    this.tick = 0;
    this.input = InputState.new({ placeholder: "Nuovo task… (Invio)" });
    this.input.on("submit", (_e, cx) => this.addTask(cx));

    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "new-chat") this.openChat({});
        else if (c === "refresh") await this.load();
        else if (c === "plans") this.view = this.view === "plans" ? "tasks" : "plans";
        else if (c === "history") { this.view = this.view === "history" ? "tasks" : "history"; this.loadHistory(cx); }
        else if (c === "setup") this.openSetup();
        else if (c === "prs") { this.view = this.view === "prs" ? "tasks" : "prs"; this.refreshPrs(cx, true); }
        else if (c === "worktree-first") { const t = this.data?.sections?.Todo?.[0]; if (t) this.startWorktree(t, cx); }
        cx.notify();
      }
    });
    cx.timer.every(1500, (cx) => {
      const f = this.currentFolder();
      if (f !== this.folder) { this.folder = f; this.open = null; this.watch(cx); return; }
      // I piani stanno anche nei worktree: nella vista Piani li ricontrollo ogni 3 secondi.
      if (this.view === "plans" && ++this.tick % 2 === 0) cx.spawn(async (cx) => { await this.loadPlans(); cx.notify(); });
      if (this.view === "history" && !this.hist.loading && (this.hist.key !== this.folder || Date.now() - this.hist.at > 20000)) this.loadHistory(cx);
      // PR e CI: ogni minuto con la vista PR aperta, ogni 2 minuti in background (per gli avvisi).
      if (this.git && !this.gh.loading && Date.now() - this.gh.at > (this.view === "prs" ? 60000 : 120000)) this.refreshPrs(cx);
    });
    this.folder = this.currentFolder();
    this.watch(cx);
  }

  currentFolder() {
    const s = spaces().find((s) => s.active && !s.machine);
    return s ? (s.folder || home()) : null;
  }

  watch(cx) {
    this.watcher?.cancel?.();
    this.watcher = null;
    const folder = this.folder;
    cx.spawn(async (cx) => {
      await this.load();
      cx.notify();
      if (!folder || this.text === null) return;
      for (;;) {
        this.watcher = watchFolder(`${this.board ?? folder}/.agents`);
        await this.watcher;
        if (this.folder !== folder) return;
        await this.load();
        cx.notify();
      }
    });
  }

  async load() {
    const folder = this.folder;
    if (!folder) { this.text = null; this.data = null; return; }
    this.git = await gitInfo(folder);
    this.board = this.git?.worktree ? this.git.main : folder;
    this.text = await readTextFile(`${this.board}/.agents/TASKS.md`);
    try { this.quota = JSON.parse((await readTextFile(`${appHome()}/data/agent-chat/quota.json`)) ?? "null"); } catch {}
    this.data = this.text === null ? null : parse(this.text);
    try { this.config = JSON.parse((await readTextFile(`${this.board}/.agents/config.json`)) ?? "{}"); } catch { this.config = {}; }
    this.chats = await this.loadChats(folder);
    await this.loadPlans();
  }

  // Piani di questo progetto e, dal repo principale, anche quelli dei suoi worktree.
  async loadPlans() {
    const folder = this.folder;
    if (!folder || this.text === null) { this.plans = []; this.changelog = null; return; }
    const places = [{ folder, branch: null }];
    if (this.git && !this.git.worktree) {
      const r = await exec("git", ["-C", this.git.main, "worktree", "list", "--porcelain"]).catch(() => null);
      for (const block of (r?.code === 0 ? r.stdout : "").split("\n\n")) {
        const path = /^worktree (.+)$/m.exec(block)?.[1];
        const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] ?? "detached";
        if (path && path !== this.git.main && path !== folder) places.push({ folder: path, branch });
      }
    }
    const out = [];
    for (const p of places) {
      let names = [];
      // fs/promises legge solo dentro la cartella di Herdr: per i progetti uso ls.
      const ls = await exec("/bin/ls", ["-1", `${p.folder}/.agents/plans`]).catch(() => null);
      if (!ls || ls.code !== 0) continue;
      names = ls.stdout.split("\n").filter(Boolean);
      // Un worktree nasce con i piani già nel repo: mostro solo quelli nuovi o cambiati nel suo branch.
      if (p.branch) p.changed = await this.changedPlans(p.folder);
      for (const n of names) {
        const name = typeof n === "string" ? n : n?.name;
        if (!name?.endsWith(".md") || name.startsWith("_")) continue;
        const file = `${p.folder}/.agents/plans/${name}`;
        const text = await readTextFile(file).catch(() => null);
        if (text === null) continue;
        if (p.changed && !p.changed.has(name)) continue;
        out.push({ file, name, folder: p.folder, branch: p.branch, ...planInfo(text, file) });
      }
    }
    out.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "") || b.name.localeCompare(a.name));
    if (this.folder !== folder) return;
    this.plans = out;
    const cl = await readTextFile(`${folder}/CHANGELOG.md`).catch(() => null);
    this.changelog = cl === null ? null : { file: `${folder}/CHANGELOG.md`, count: unreleasedCount(cl) };
  }

  async changedPlans(wt) {
    const out = new Set();
    const add = (txt) => { for (const l of (txt ?? "").split("\n")) { const m = /\.agents\/plans\/([^/]+\.md)"?$/.exec(l.trim()); if (m) out.add(m[1]); } };
    const base = await exec("git", ["-C", this.git.main, "rev-parse", "HEAD"]).catch(() => null);
    if (base?.code === 0) add((await exec("git", ["-C", wt, "diff", "--name-only", `${base.stdout.trim()}...HEAD`, "--", ".agents/plans"]).catch(() => null))?.stdout);
    add((await exec("git", ["-C", wt, "status", "--porcelain", "--untracked-files=all", "--", ".agents/plans"]).catch(() => null))?.stdout);
    return out;
  }

  openFile(file, folder, name) {
    const space = spaces().find((s) => s.active);
    run("tab.new", { space: space?.id, name, mod: "plan-view", props: { file, folder } });
  }

  // Sezione del task collegato a un piano: dal "- Task:" del piano o dal "piano:" del task.
  planTask(plan) {
    const all = SECTIONS.flatMap((s) => (this.data?.sections?.[s.name] ?? []).map((task) => ({ task, section: s })));
    return all.find((x) => plan.task && x.task.id === plan.task)
      ?? all.find((x) => x.task.plan && baseName(x.task.plan) === plan.name) ?? null;
  }

  async loadChats(folder) {
    const root = `${appHome()}/data/agent-chat`;
    let ids = [];
    try { ids = await readdir(root); } catch { return []; }
    const out = [];
    for (const id of ids) {
      const t = await readTextFile(`${root}/${id}/meta.json`).catch(() => null);
      if (!t) continue;
      try { const m = JSON.parse(t); if (m.folder === folder) out.push(m); } catch {}
    }
    return out.sort((a, b) => b.updated - a.updated).slice(0, 6);
  }

  async save(mutate) {
    const path = `${this.board ?? this.folder}/.agents/TASKS.md`;
    for (let attempt = 0; attempt < 3; attempt++) {
      const cur = await readTextFile(path);
      if (cur === null) return;
      const next = mutate(cur).replace(/\n{3,}/g, "\n\n");
      try { await writeTextFile(path, next, cur); break; } catch { /* cambiato da un agente nel frattempo: riprova */ }
    }
    await this.load();
  }

  addTask(cx) {
    const title = this.input.value().trim();
    if (!title || !this.data) return;
    this.input.set_value("");
    cx.spawn(async (cx) => {
      await this.save((cur) => insertInSection(cur.split("\n"), "Todo", [`- [ ] ${nextTaskId(cur)} ${title}`]).join("\n"));
      cx.notify();
    });
  }

  move(task, to, cx) {
    cx.spawn(async (cx) => {
      await this.save((cur) => {
        const lines = cur.split("\n");
        const block = lines.slice(task.line, task.end + 1);
        if (block[0]?.indexOf(task.raw) < 0) return cur; // il file è cambiato: non toccare
        let first = block[0];
        if (to === "Fatto") {
          first = first.replace(/^- \[ \]/, "- [x]");
          if (!first.includes(today())) first += ` · ${today()}`;
        } else first = first.replace(/^- \[(x|X)\]/, "- [ ]");
        const rest = [...lines.slice(0, task.line), ...lines.slice(task.end + 1)];
        return insertInSection(rest, to, [first, ...block.slice(1)]).join("\n");
      });
      this.open = null;
      cx.notify();
    });
  }

  openChat({ task = null, chat = null }) {
    const space = spaces().find((s) => s.active);
    if (chat) {
      run("tab.new", { space: space?.id, name: "Chat", mod: "agent-chat", props: { folder: chat.folder, chat: chat.id } });
      return;
    }
    const draft = task
      ? `Lavora al task ${task.id ?? ""} "${task.title}"${task.plan ? ` (piano: ${task.plan})` : ""}. Prima leggi il task e i file collegati, poi proponi un piano.`
      : "";
    run("tab.new", { space: space?.id, name: task?.id ? `Chat ${task.id}` : "Chat", mod: "agent-chat", props: { folder: this.folder, chat: newId(), draft } });
  }

  // Crea un worktree per il task (branch task/t-012-titolo), segna il task In corso
  // e apre una chat lì. La task list resta quella del repo principale.
  startWorktree(task, cx) {
    cx.spawn(async (cx) => {
      try {
        const git = this.git;
        if (!git) throw new Error("Questo progetto non è un repository git.");
        const branch = `task/${(task.id ?? "t").toLowerCase()}-${textSlug(task.title) || "lavoro"}`;
        const path = await this.ensureWorktree(branch);
        await this.save((cur) => {
          const d = parse(cur);
          const t = Object.values(d.sections).flat().find((x) => x.id && x.id === task.id) ?? null;
          if (!t) return cur;
          const lines = cur.split("\n");
          const block = lines.slice(t.line, t.end + 1);
          let first = block[0].replace(/^- \[(x|X)\]/, "- [ ]");
          if (!first.includes("branch:")) first += ` · branch: ${branch}`;
          const rest = [...lines.slice(0, t.line), ...lines.slice(t.end + 1)];
          return insertInSection(rest, "In corso", [first, ...block.slice(1)]).join("\n");
        });
        const draft = `Lavora al task ${task.id ?? ""} "${task.title}"${task.plan ? ` (piano: ${task.plan})` : ""}. Prima leggi il task e i file collegati, poi proponi un piano.`;
        this.openSpaceFor(path);
        run("tab.new", { name: `Chat ${task.id ?? ""}`.trim(), mod: "agent-chat", props: { folder: path, chat: newId(), draft } });
        notify({ title: `Worktree pronto per ${task.id ?? "il task"}`, body: `branch ${branch}`, level: "success", timeout: 5000 });
      } catch (e) {
        notify({ title: "Worktree non creato", body: String(e?.message ?? e), level: "error" });
      }
      this.open = null;
      cx.notify();
    });
  }

  // Cartella in cui è aperto il branch: un worktree esistente, il checkout principale,
  // o un nuovo worktree (dal remoto per il branch di una PR, da HEAD per un task).
  async ensureWorktree(branch, { fromRemote = false } = {}) {
    const git = this.git;
    const list = await exec("git", ["-C", git.main, "worktree", "list", "--porcelain"]);
    for (const block of (list.stdout ?? "").split("\n\n")) {
      const p = /^worktree (.+)$/m.exec(block)?.[1];
      if (p && /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] === branch) return p;
    }
    const path = `${await worktreeRoot()}/${baseName(git.main)}/${herdrSlug(branch)}`;
    const has = await exec("git", ["-C", git.main, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    let add;
    if (has.code === 0) add = ["worktree", "add", path, branch];
    else if (fromRemote) {
      const f = await exec("git", ["-C", git.main, "fetch", "origin", branch], { timeout: 600000 });
      if (f.code !== 0) throw new Error(f.stderr.trim() || "git fetch non riuscito");
      add = ["worktree", "add", "--track", "-b", branch, path, `origin/${branch}`];
    } else add = ["worktree", "add", "-b", branch, path, "HEAD"];
    const r = await exec("git", ["-C", git.main, ...add], { timeout: 600000 });
    if (r.code !== 0) throw new Error(r.stderr.trim() || "git worktree add non riuscito");
    return path;
  }

  openSetup() {
    const folder = this.git?.top ?? this.folder;
    if (!folder || folder === home()) return;
    const space = spaces().find((s) => s.active);
    run("tab.new", { space: space?.id, name: "Skill e MCP", mod: "agent-setup", props: { folder } });
  }

  openSpaceFor(path) {
    const s = spaces().find((x) => !x.machine && x.folder === path);
    if (s) run("space.select", { id: s.id });
    else run("space.new", { folder: path }); // senza nome: Herdr lo annida sotto il repo
  }

  allowedAgents() {
    return (this.config?.agents ?? ["claude", "gemini"]).filter((a) => AGENT_NAMES[a]);
  }
  pickAgent(pref) {
    const ok = this.allowedAgents();
    return ok.includes(pref) ? pref : ok.includes(this.config?.defaultAgent) ? this.config.defaultAgent : ok[0] ?? "claude";
  }

  // ---- PR e CI ----
  refreshPrs(cx, force = false) {
    const git = this.git;
    if (!git || this.gh.loading) return;
    if (this.gh.key !== git.main) this.gh = { key: git.main, repo: null, prs: [], baseRun: null, error: null, at: 0, loading: false };
    const st = this.gh;
    st.loading = true;
    st.at = Date.now();
    const folder = this.folder;
    cx.spawn(async (cx) => {
      try {
        if (!st.repo) {
          const r = await loadRepo(git.main, this.config);
          if (r.error) { st.error = r.error; return; }
          st.repo = r;
        }
        const res = await loadPrs(git.main, st.repo);
        if (res.error) { st.error = res.error; return; }
        st.error = null;
        st.prs = res.prs;
        st.baseRun = res.baseRun;
        const dirty = await exec("git", ["-C", folder, "status", "--porcelain"]).catch(() => null);
        st.dirty = dirty?.code === 0 ? dirty.stdout.split("\n").filter(Boolean).length : 0;
        const ahead = await exec("git", ["-C", folder, "rev-list", "--count", `origin/${st.repo.base}..HEAD`]).catch(() => null);
        st.ahead = ahead?.code === 0 ? Number(ahead.stdout.trim()) : null;
        this.notifyCi(st);
      } catch (e) {
        st.error = String(e?.message ?? e);
      } finally {
        st.loading = false;
        st.at = Date.now();
        cx.notify();
      }
    });
  }

  // Avviso quando cambia la CI di una delle mie PR (non al primo caricamento).
  notifyCi(st) {
    for (const pr of st.prs) {
      if (!pr.mine) continue;
      const k = `${st.repo.name}#${pr.number}`;
      const prev = this.prSeen.get(k), now = pr.st.overall;
      this.prSeen.set(k, now);
      if (prev === undefined || prev === now) continue;
      const repo = st.repo.name.split("/").pop();
      if (now === "fail") {
        playSound("blocked");
        notify({ title: `CI rossa su #${pr.number} · ${repo}`, body: `${pr.title} · ${pr.st.checks.failed.map((f) => f.name).slice(0, 2).join(", ")}`, level: "error", timeout: 10000 });
      } else if (now === "ready") {
        playSound("done");
        notify({ title: `#${pr.number} pronta per il merge · ${repo}`, body: pr.title, level: "success", timeout: 8000 });
      } else if (now === "ok" && prev === "pending") {
        playSound("done");
        notify({ title: `CI verde su #${pr.number} · ${repo}`, body: pr.st.full === false ? `${pr.title} · manca l'etichetta ${st.repo.fullLabel}` : pr.title, level: "success", timeout: 8000 });
      }
    }
  }

  fixPr(pr, cx) {
    this.prBusy = pr.number;
    cx.spawn(async (cx) => {
      try {
        const git = this.git;
        const here = git.branch === pr.headRefName;
        const folder = here ? this.folder : await this.ensureWorktree(pr.headRefName, { fromRemote: true });
        const failed = pr.st.checks.failed;
        const log = failed.length ? await failedLog(git.main, failed) : "";
        const draft = [
          `Correggi la PR #${pr.number} "${pr.title}" (branch ${pr.headRefName}).`,
          failed.length ? `Controlli CI falliti: ${failed.map((f) => f.name).join(", ")}.` : "",
          pr.st.conflicts ? `La PR ha conflitti con ${this.gh.repo?.base ?? "main"}: risolvili con un merge di origin/${this.gh.repo?.base ?? "main"}.` : "",
          "Prima git pull --ff-only. Riproduci l'errore in locale, correggi, rilancia lo stesso controllo finché passa. Commit piccoli in Conventional Commits. Non fare push: lo faccio io.",
          log ? "Ultime righe del log dei job falliti:\n```\n" + log + "\n```" : "",
        ].filter(Boolean).join("\n\n");
        if (!here) this.openSpaceFor(folder);
        run("tab.new", { name: `Fix #${pr.number}`, mod: "agent-chat", props: { folder, chat: newId(), agent: this.pickAgent("claude"), mode: "auto", draft } });
      } catch (e) {
        notify({ title: `Non riesco ad aprire il branch di #${pr.number}`, body: String(e?.message ?? e), level: "error" });
      } finally {
        this.prBusy = null;
        cx.notify();
      }
    });
  }

  reviewPr(pr, cx) {
    this.prBusy = pr.number;
    cx.spawn(async (cx) => {
      try {
        const diff = await gh(this.git.main, ["pr", "diff", String(pr.number)]);
        if (diff.code !== 0) throw new Error(diff.stderr.trim() || "gh pr diff non riuscito");
        // Il diff va nella cartella .git del progetto: leggibile dall'agente, mai committato.
        const gd = await exec("git", ["-C", this.folder, "rev-parse", "--absolute-git-dir"]);
        const file = `${gd.stdout.trim()}/herdr-pr-${pr.number}.diff`;
        await writeTextFile(file, diff.stdout, await readTextFile(file));
        const lines = diff.stdout.split("\n").length;
        const draft = `Rivedi la PR #${pr.number} "${pr.title}" (${pr.headRefName} → ${this.gh.repo?.base ?? "main"}). `
          + `Il diff è in ${file} (${lines} righe, da gh pr diff); apri i file toccati dove serve il contesto.\n\n`
          + `Cerca bug, casi limite, regole di AGENTS.md e CLAUDE.md non rispettate, test mancanti. `
          + `Scrivi la revisione qui, dal problema più grave, con file e riga. Non modificare file e non pubblicare nulla su GitHub.`;
        run("tab.new", { name: `Review #${pr.number}`, mod: "agent-chat", props: { folder: this.folder, chat: newId(), agent: this.pickAgent("gemini"), mode: "plan", draft } });
      } catch (e) {
        notify({ title: `Revisione di #${pr.number} non avviata`, body: String(e?.message ?? e), level: "error" });
      } finally {
        this.prBusy = null;
        cx.notify();
      }
    });
  }

  openPrChat(cx) {
    cx.spawn(async () => {
      const base = this.gh.repo?.base ?? "main";
      const branch = this.git.branch;
      const status = await exec("git", ["-C", this.folder, "status", "--short"]).catch(() => null);
      const log = await exec("git", ["-C", this.folder, "log", "--oneline", `origin/${base}..HEAD`]).catch(() => null);
      const cap = (txt, n) => { const l = (txt ?? "").split("\n").filter(Boolean); return l.length > n ? [...l.slice(0, n), `… altre ${l.length - n}`].join("\n") : l.join("\n"); };
      const draft = `Prepara una PR per il branch ${branch} verso ${base}.\n\n`
        + `Commit già sul branch:\n\`\`\`\n${cap(log?.stdout, 30) || "(nessuno)"}\n\`\`\`\n`
        + `Modifiche non committate:\n\`\`\`\n${cap(status?.stdout, 40) || "(nessuna)"}\n\`\`\`\n\n`
        + `Proponi: cosa committare e cosa lasciare fuori, i commit in Conventional Commits, titolo e descrizione della PR in italiano (cosa cambia, come si prova). `
        + `Fermati lì: committo, faccio push e creo la PR solo dopo il mio ok.`;
      run("tab.new", { name: "Nuova PR", mod: "agent-chat", props: { folder: this.folder, chat: newId(), agent: this.pickAgent(this.config?.defaultAgent ?? "claude"), mode: "plan", draft } });
    });
  }

  initHarness(cx) {
    cx.spawn(async (cx) => {
      const r = await exec("/bin/zsh", ["-lc", `node ${shellQuote(appHome() + "/harness/init-project.mjs")} ${shellQuote(this.folder)}`]);
      if (r.code !== 0) notify({ title: "Installazione non riuscita", body: r.stderr || r.stdout, level: "error" });
      else notify({ title: "Harness installato", body: "AGENTS.md, CLAUDE.md, CHANGELOG.md e .agents/ pronti", level: "success", timeout: 4000 });
      this.watch(cx);
      cx.notify();
    });
  }

  btn(id, t, label, onClick, opts = {}) {
    return div().id(id).px(opts.px ?? 7).py(3).rounded(5).text_size(opts.size ?? 11).flex_none()
      .bg(opts.bg ?? t.raised).text_color(opts.fg ?? t.foreground).border_1().border_color(t.border)
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); cx.notify(); })
      .child(label);
  }

  card(task, section, t) {
    const key = section + ":" + task.line;
    const open = this.open === key;
    const color = t[SECTIONS.find((s) => s.name === section).color] ?? t.dim;
    return v_flex().id("task-" + key).w_full().min_w(0).overflow_hidden().px(10).py(8).gap(6).rounded(8).flex_none()
      .bg(open ? t.selected : t.surface).border_1().border_color(open ? t.accent : t.border)
      .hover((s) => s.bg(open ? t.selected : t.hover))
      .on_click((_e, cx) => { this.open = open ? null : key; cx.notify(); })
      .child(h_flex().w_full().min_w(0).gap(6).items_start()
        .when(Boolean(task.id), (el) => el.child(div().pt(2).text_size(10.5).text_color(t.dim).flex_none().child(task.id)))
        .child(div().flex_1().min_w(0).text_size(12.5).text_color(task.done ? t.dim : t.foreground).child(task.title)))
      .when(Boolean(task.agent || task.plan), (el) => el.child(h_flex().w_full().min_w(0).gap(5).flex_wrap()
        .when(Boolean(task.agent), (el) => el.child(div().flex_none().px(6).py(1).rounded(8).text_size(10).text_color(t.foreground).bg(t.raised).child("● " + (AGENT_NAMES[task.agent] ?? task.agent))))
        .when(Boolean(task.plan), (el) => el.child(div().max_w_full().min_w(0).truncate().px(6).py(1).rounded(8).text_size(10).text_color(t.dim).bg(t.raised).child("piano: " + baseName(task.plan))))))
      .when(open && task.notes.length > 0, (el) => el.children(task.notes.map((n, i) => div().id(`n-${key}-${i}`).w_full().min_w(0).text_size(11).text_color(t.muted ?? t.dim).child("– " + n))))
      .when(open, (el) => el
        .child(h_flex().w_full().min_w(0).gap(5).flex_wrap()
          .child(this.btn("chat-" + key, t, "Chat su questo task", () => this.openChat({ task }), { bg: t.solid, fg: t.solid_foreground }))
          .when(Boolean(this.git) && !this.git?.worktree && section !== "Fatto", (el) => el.child(this.btn("wt-" + key, t, "Chat in worktree", (cx) => this.startWorktree(task, cx)))))
        .child(h_flex().w_full().min_w(0).gap(4).flex_wrap().items_center()
          .child(div().text_size(10.5).text_color(t.dim).child("Sposta in"))
          .children(SECTIONS.filter((s) => s.name !== section).map((s) =>
            this.btn(`mv-${key}-${s.name}`, t, s.name, (cx) => this.move(task, s.name, cx), { size: 10.5, px: 6 })))));
  }

  planRow(plan, i, t) {
    const link = this.planTask(plan);
    const status = plan.status ?? (link?.section.name === "Fatto" ? "fatto" : null);
    return v_flex().id("plan-" + i).w_full().min_w(0).overflow_hidden().px(10).py(8).gap(5).rounded(8).flex_none()
      .bg(t.surface).border_1().border_color(t.border).hover((s) => s.bg(t.hover))
      .on_click(() => this.openFile(plan.file, plan.folder, `Piano · ${plan.title}`.slice(0, 40)))
      .child(div().w_full().min_w(0).text_size(12.5).text_color(status === "fatto" ? t.dim : t.foreground).child(plan.title))
      .child(h_flex().gap(5).flex_wrap().items_center()
        .when(Boolean(link || plan.task), (el) => el.child(h_flex().gap(4).items_center().px(6).py(1).rounded(8).bg(t.raised)
          .when(Boolean(link), (el) => el.child(div().size(6).rounded_full().bg(t[link.section.color] ?? t.dim)))
          .child(div().text_size(10).text_color(t.foreground).child(link?.task.id ?? plan.task))))
        .when(Boolean(plan.agent), (el) => el.child(div().px(6).py(1).rounded(8).text_size(10).text_color(t.foreground).bg(t.raised).child("● " + (AGENT_NAMES[plan.agent] ?? plan.agent))))
        .when(Boolean(status), (el) => el.child(div().px(6).py(1).rounded(8).text_size(10).bg(t.raised).text_color(t[STATUS_COLORS[status] ?? "dim"] ?? t.dim).child(status)))
        .when(Boolean(plan.branch), (el) => el.child(div().px(6).py(1).rounded(8).text_size(10).text_color(t.dim).bg(t.raised).child("worktree " + plan.branch)))
        .child(div().flex_1())
        .when(Boolean(plan.date), (el) => el.child(div().text_size(10.5).text_color(t.dim).child(shortDate(plan.date)))));
  }

  plansBody(t) {
    const body = v_flex().id("plans-scroll").flex_1().min_h(0).px(12).py(10).gap(10).overflow_y_scrollbar();
    if (this.changelog) {
      const n = this.changelog.count;
      body.child(h_flex().id("changelog").px(10).py(8).gap(8).rounded(8).items_center().flex_none()
        .bg(t.surface).border_1().border_color(t.border).hover((s) => s.bg(t.hover))
        .on_click(() => this.openFile(this.changelog.file, this.folder, "Changelog"))
        .child(div().flex_1().text_size(12.5).text_color(t.foreground).child("Changelog"))
        .child(div().text_size(11).text_color(t.dim).child(n ? `${n} ${n === 1 ? "voce" : "voci"} da rilasciare` : "niente da rilasciare")));
    }
    const isDone = (p) => (p.status ?? (this.planTask(p)?.section.name === "Fatto" ? "fatto" : null)) === "fatto";
    const open = this.plans.filter((p) => !isDone(p));
    const done = this.plans.filter(isDone);
    if (!this.plans.length) {
      body.child(div().px(10).py(9).rounded(8).border_1().border_color(t.border).text_size(11.5).text_color(t.dim)
        .child("Nessun piano. Una chat in modalità Piano può salvarne uno con \"Salva in .agents/plans\"."));
    }
    if (open.length) {
      body.child(h_flex().gap(6).items_center().pt(4)
        .child(div().text_size(12).text_color(t.foreground).child("Aperti"))
        .child(div().text_size(11).text_color(t.dim).child(String(open.length))));
      open.forEach((p, i) => body.child(this.planRow(p, "o" + i, t)));
    }
    if (done.length) {
      body.child(h_flex().id("done-plans").gap(6).items_center().pt(4).on_click((_e, cx) => { this.showDonePlans = !this.showDonePlans; cx.notify(); })
        .child(div().text_size(12).text_color(t.foreground).child("Fatti"))
        .child(div().text_size(11).text_color(t.dim).child(String(done.length)))
        .child(div().flex_1()).child(div().text_size(11).text_color(t.dim).child(this.showDonePlans ? "▾" : "▸")));
      if (this.showDonePlans) done.forEach((p, i) => body.child(this.planRow(p, "d" + i, t)));
    }
    const footer = div().flex_none().px(12).py(10).border_t_1().border_color(t.border).text_size(10.5).text_color(t.dim)
      .child(this.git?.worktree
        ? "Piani di questo branch, da .agents/plans/. Clic per leggerlo ed eseguirlo."
        : "Da .agents/plans/, anche dei worktree aperti. Clic per leggerlo ed eseguirlo.");
    return v_flex().flex_1().min_h(0).child(body).child(footer);
  }

  // ---- Cronologia: sessioni Claude, Gemini e chat di questo progetto (anche dei suoi worktree) ----
  loadHistory(cx) {
    const folder = this.folder;
    if (!folder || this.hist.loading) return;
    if (this.hist.key !== folder) this.hist = { key: folder, list: [], at: 0, loading: false };
    const h = this.hist;
    h.loading = true;
    cx.spawn(async (cx) => {
      try {
        const folders = [folder];
        if (this.git) {
          folders.push(this.git.main);
          const r = await exec("git", ["-C", this.git.main, "worktree", "list", "--porcelain"]).catch(() => null);
          for (const m of (r?.stdout ?? "").matchAll(/^worktree (.+)$/gm)) folders.push(m[1]);
        }
        const script = `${appHome()}/harness/sessions.mjs`;
        const cmd = ["node", script, appHome(), ...new Set(folders)].map(shellQuote).join(" ");
        const r = await exec("/bin/zsh", ["-lc", cmd], { timeout: 60000 });
        if (r.code === 0) {
          h.list = JSON.parse(r.stdout || "[]");
          const dirs = [...new Set(h.list.map((x) => x.folder))];
          const ok = await exec("/bin/zsh", ["-c", 'for d in "$@"; do [ -d "$d" ] && echo "$d"; done', "-", ...dirs]).catch(() => null);
          const live = new Set((ok?.stdout ?? "").split("\n").filter(Boolean));
          for (const x of h.list) x.gone = !live.has(x.folder);
          h.error = null;
        } else h.error = (r.stderr || "").trim().split("\n").pop() || "lettura non riuscita";
      } catch (e) {
        h.error = String(e?.message ?? e);
      } finally {
        h.loading = false;
        h.at = Date.now();
        cx.notify();
      }
    });
  }

  resumeInChat(sess) {
    const space = spaces().find((s) => s.active);
    run("tab.new", { space: space?.id, name: (sess.title || "Sessione").slice(0, 28), mod: "agent-chat",
      props: { folder: sess.folder, chat: newId(), resume: { agent: sess.kind, session: sess.id, title: sess.title, from: sess.source } } });
  }

  resumeInTerminal(sess) {
    const space = spaces().find((s) => s.active);
    // Il comando dell'agente viene da programs.json (es. un wrapper per Gemini), con default claude / agy.
    readTextFile(`${appHome()}/programs.json`).catch(() => null).then((t) => {
      let base = sess.kind === "claude" ? ["claude"] : ["agy"];
      try { const r = JSON.parse(t ?? "{}").programs?.[sess.kind]?.run; if (r?.length) base = r; } catch {}
      const argv = [...base, ...(sess.kind === "claude" ? ["--resume", sess.id] : ["--conversation", sess.id])];
      run("tab.new", { space: space?.id, name: `${AGENT_NAMES[sess.kind]} · ${(sess.title || "").slice(0, 20)}`, folder: sess.folder, argv });
    });
  }

  histRow(x, t) {
    const key = x.kind + ":" + x.id;
    const open = this.histOpen === key;
    const who = x.kind === "chat" ? "Chat" : AGENT_NAMES[x.kind];
    const allowed = x.kind === "chat" || this.allowedAgents().includes(x.kind);
    const fresh = Date.now() - x.updated < 120000;
    const where = x.folder !== this.folder ? (x.folder === this.git?.main ? "repo principale" : `worktree ${baseName(x.folder)}`) : null;
    const meta = [who, x.kind === "chat" ? (x.agents ?? []).map((a) => AGENT_NAMES[a] ?? a).join(" + ") || null : x.source, ago(x.updated), x.branch && x.branch !== this.git?.branch ? x.branch : null, where]
      .filter(Boolean).join(" · ");
    const dot = { claude: t.ansi3, codex: t.ansi2, gemini: t.ansi5 ?? t.accent, chat: t.accent }[x.kind] ?? t.dim;
    return v_flex().id("h-" + key).px(10).py(7).gap(4).rounded(8).flex_none()
      .bg(open ? t.selected : t.surface).border_1().border_color(open ? t.accent : t.border)
      .hover((s) => s.bg(open ? t.selected : t.hover))
      .on_click((_e, cx) => { this.histOpen = open ? null : key; cx.notify(); })
      .child(h_flex().gap(7).items_center()
        .child(div().size(7).rounded_full().flex_none().bg(dot))
        .child(div().flex_1().min_w(0).text_size(12.5).text_color(t.foreground).child(x.title || "(senza titolo)")))
      .child(h_flex().gap(6).items_center().pl(14)
        .child(div().flex_1().min_w(0).text_size(10.5).text_color(t.dim).child(meta))
        .when(fresh, (el) => el.child(div().text_size(10).text_color(t.ansi2).flex_none().child("attiva ora"))))
      .when(open && Boolean(x.preview), (el) => el.child(div().pl(14).text_size(11).text_color(t.muted ?? t.dim).child("Ultimo messaggio: " + x.preview)))
      .when(open, (el) => {
        if (x.gone) return el.child(div().pl(14).text_size(11).text_color(t.dim).child("La cartella di questa sessione non esiste più (worktree rimosso?)."));
        if (!allowed) return el.child(div().pl(14).text_size(11).text_color(t.dim).child(`${who} non è tra gli agenti permessi in questo progetto (.agents/config.json).`));
        if (x.kind === "chat") return el.child(h_flex().pl(14).child(this.btn("ho-" + key, t, "Apri chat", () => this.openChat({ chat: x }), { bg: t.solid, fg: t.solid_foreground })));
        return el
          .when(fresh, (el) => el.child(div().pl(14).text_size(10.5).text_color(t.ansi3).child("Sembra ancora aperta altrove: riprenderla qui ne crea un secondo ramo.")))
          .child(h_flex().pl(14).gap(5).flex_wrap()
            .child(this.btn("hc-" + key, t, "Continua in chat", () => this.resumeInChat(x), { bg: t.solid, fg: t.solid_foreground }))
            .child(this.btn("ht-" + key, t, "Riprendi nel terminale", () => this.resumeInTerminal(x))));
      });
  }

  historyBody(t) {
    const h = this.hist;
    const q = this.search.value().trim().toLowerCase();
    const list = (h.key === this.folder ? h.list : []).filter((x) => !q || `${x.title} ${x.preview} ${x.branch ?? ""}`.toLowerCase().includes(q));
    const body = v_flex().id("hist-scroll").flex_1().min_h(0).px(12).py(10).gap(6).overflow_y_scrollbar();
    if (h.key !== this.folder || (!h.at && h.loading)) body.child(div().px(4).text_size(11.5).text_color(t.dim).child("Cerco le sessioni…"));
    else if (h.error && !h.list.length) body.child(div().px(4).text_size(11.5).text_color(t.dim).child("Non riesco a leggere le sessioni: " + h.error));
    else if (!list.length) body.child(div().px(10).py(9).rounded(8).border_1().border_color(t.border).text_size(11.5).text_color(t.dim)
      .child(q ? "Nessuna sessione trovata." : "Nessuna sessione per questo progetto."));
    const day = (ms) => {
      const d = new Date(ms), n = new Date();
      const diff = Math.floor((new Date(n.getFullYear(), n.getMonth(), n.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
      return diff <= 0 ? "Oggi" : diff === 1 ? "Ieri" : diff < 7 ? "Questa settimana" : diff < 31 ? "Questo mese" : "Prima";
    };
    const shown = this.histAll || q ? list : list.slice(0, 25);
    let lastDay = null;
    for (const x of shown) {
      const d = day(x.updated);
      if (d !== lastDay) { body.child(div().pt(lastDay ? 8 : 0).text_size(11.5).text_color(t.foreground).child(d)); lastDay = d; }
      body.child(this.histRow(x, t));
    }
    if (shown.length < list.length) body.child(h_flex().pt(4).child(this.btn("hist-all", t, `Mostra tutte (${list.length})`, () => { this.histAll = true; })));
    const search = div().flex_none().px(12).pt(10)
      .child(h_flex().h(30).px(8).items_center().rounded(7).border_1().border_color(t.border).bg(t.background)
        .child(Input.new(this.search).flex_1().h_full().text_size(12).text_color(t.foreground)));
    const footer = div().flex_none().px(12).py(8).border_t_1().border_color(t.border).text_size(10.5).text_color(t.dim)
      .child("Claude (terminale e app), Gemini (agy) e chat di Herdr di questo progetto e dei suoi worktree.");
    return v_flex().flex_1().min_h(0).child(search).child(body).child(footer);
  }

  prPill(id, t, text, color) {
    return div().id(id).px(6).py(1).rounded(8).text_size(10).bg(t.raised).text_color(color ?? t.dim).flex_none().child(text);
  }

  ciPills(pr, t) {
    const { checks, full } = pr.st;
    const name = full === null ? "CI" : full ? "CI completa" : "CI leggera";
    const text = checks.state === "ok" ? `${name} ✓` : checks.state === "fail" ? `${name} ✗ ${checks.failed.length}`
      : checks.state === "pending" ? `${name} ${checks.done}/${checks.total}` : `${name} —`;
    const color = { ok: t.ansi2, fail: t.ansi1, pending: t.ansi3 }[checks.state] ?? t.dim;
    const out = [this.prPill(`ci-${pr.number}`, t, text, color)];
    if (full === false) out.push(this.prPill(`full-${pr.number}`, t, "completa: manca"));
    if (pr.st.review) out.push(this.prPill(`rv-${pr.number}`, t, pr.st.review, pr.reviewDecision === "APPROVED" ? t.ansi2 : pr.reviewDecision === "CHANGES_REQUESTED" ? t.ansi1 : t.dim));
    if (pr.st.conflicts) out.push(this.prPill(`cf-${pr.number}`, t, "conflitti", t.ansi1));
    if (pr.isDraft) out.push(this.prPill(`dr-${pr.number}`, t, "bozza"));
    if (!pr.mine && pr.author?.login) out.push(this.prPill(`au-${pr.number}`, t, pr.author.login));
    return out;
  }

  prCard(pr, t) {
    const open = this.prOpen === pr.number;
    const busy = this.prBusy === pr.number;
    const failing = pr.st.checks.state === "fail" || pr.st.conflicts;
    return v_flex().id("pr-" + pr.number).px(10).py(8).gap(6).rounded(8).flex_none()
      .bg(open ? t.selected : t.surface).border_1().border_color(open ? t.accent : failing ? t.ansi1 : t.border)
      .hover((s) => s.bg(open ? t.selected : t.hover))
      .on_click((_e, cx) => { this.prOpen = open ? null : pr.number; cx.notify(); })
      .child(h_flex().gap(6).items_center()
        .child(div().text_size(10.5).text_color(t.dim).flex_none().child("#" + pr.number))
        .child(div().flex_1().min_w(0).text_size(12.5).text_color(t.foreground).child(pr.title))
        .child(div().text_size(10.5).text_color(t.dim).flex_none().child(ago(Date.parse(pr.updatedAt)))))
      .child(h_flex().gap(5).flex_wrap().children(this.ciPills(pr, t)))
      .when(pr.st.ready, (el) => el.child(div().text_size(11).text_color(t.ansi2).child("Pronta per il merge")))
      .when(pr.st.full === false && pr.st.checks.state === "ok" && !pr.isDraft, (el) => el.child(div().text_size(11).text_color(t.dim)
        .child(`Leggera verde. Prima del merge: etichetta ${this.gh.repo?.fullLabel}.`)))
      .when(open, (el) => el
        .child(div().text_size(10.5).text_color(t.dim).child(pr.headRefName))
        .children(pr.st.checks.failed.slice(0, 5).map((f, i) => div().id(`f-${pr.number}-${i}`).text_size(11).text_color(t.ansi1).child("✗ " + f.name)))
        .child(h_flex().gap(5).flex_wrap()
          .child(busy ? div().text_size(11).text_color(t.dim).child("Preparo la chat…") : div())
          .when(!busy && failing, (el) => el.child(this.btn("fix-" + pr.number, t, `Correggi con ${AGENT_NAMES[this.pickAgent("claude")]}`, (cx) => this.fixPr(pr, cx), { bg: t.solid, fg: t.solid_foreground })))
          .when(!busy, (el) => el.child(this.btn("rev-" + pr.number, t, `Rivedi con ${AGENT_NAMES[this.pickAgent("gemini")]}`, (cx) => this.reviewPr(pr, cx))))
          .child(this.btn("gh-" + pr.number, t, "GitHub ↗", () => { exec("open", [pr.url]); }))));
  }

  prsBody(t) {
    const st = this.gh;
    const body = v_flex().id("prs-scroll").flex_1().min_h(0).px(12).py(10).gap(10).overflow_y_scrollbar();
    const fresh = st.key === this.git?.main;
    if (!fresh || (!st.repo && !st.error)) {
      body.child(div().px(4).text_size(11.5).text_color(t.dim).child("Leggo le PR da GitHub…"));
    } else if (st.error && !st.prs.length) {
      body.child(v_flex().gap(8).px(10).py(9).rounded(8).border_1().border_color(t.border)
        .child(div().text_size(12).text_color(t.foreground).child("Non riesco a leggere le PR"))
        .child(div().text_size(11).text_color(t.dim).child(st.error.split("\n")[0].slice(0, 200)))
        .child(h_flex().child(this.btn("pr-retry", t, "Riprova", (cx) => this.refreshPrs(cx, true)))));
    } else {
      const base = st.repo.base;
      const branch = this.git.branch;
      if (branch && branch !== base && branch !== "HEAD") {
        const mine = st.prs.find((p) => p.headRefName === branch);
        const card = v_flex().px(10).py(8).gap(6).rounded(8).flex_none().bg(t.surface).border_1().border_color(t.border)
          .child(div().text_size(12.5).text_color(t.foreground).child(branch));
        if (mine) card.child(h_flex().gap(5).flex_wrap().items_center()
          .child(div().text_size(11).text_color(t.dim).child(`PR #${mine.number}`)).children(this.ciPills(mine, t)));
        else {
          const bits = [st.ahead ? `${st.ahead} commit da pubblicare` : null, st.dirty ? `${st.dirty} file non committati` : null].filter(Boolean);
          card.child(div().text_size(11).text_color(t.dim).child(["Nessuna PR", ...bits].join(" · ")))
            .child(h_flex().child(this.btn("pr-new", t, `Apri PR con ${AGENT_NAMES[this.pickAgent(this.config?.defaultAgent ?? "claude")]}`, (cx) => this.openPrChat(cx))));
        }
        body.child(div().text_size(12).text_color(t.foreground).child("Questo branch")).child(card);
      }
      body.child(h_flex().gap(6).items_center().pt(2)
        .child(div().text_size(12).text_color(t.foreground).child("Aperte"))
        .child(div().text_size(11).text_color(t.dim).child(String(st.prs.length))));
      if (!st.prs.length) body.child(div().px(10).py(9).rounded(8).border_1().border_color(t.border).text_size(11.5).text_color(t.dim).child("Nessuna PR aperta."));
      for (const pr of st.prs) body.child(this.prCard(pr, t));
      if (st.baseRun) {
        const r = st.baseRun;
        const state = r.status !== "completed" ? "pending" : r.conclusion === "success" ? "ok" : "fail";
        body.child(h_flex().id("base-run").gap(6).items_center().pt(2).on_click(() => { exec("open", [r.url]); })
          .child(this.prPill("base-ci", t, `${base} ${state === "ok" ? "✓" : state === "fail" ? "✗" : "…"}`, { ok: t.ansi2, fail: t.ansi1, pending: t.ansi3 }[state]))
          .child(div().text_size(11).text_color(t.dim).child(`ultima CI ${((a) => a === "ora" ? "ora" : a + " fa")(ago(Date.parse(r.updatedAt)))}`)));
      }
    }
    const footer = h_flex().flex_none().px(12).py(8).gap(8).items_center().border_t_1().border_color(t.border)
      .child(div().flex_1().text_size(10.5).text_color(t.dim).child(
        (st.repo ? st.repo.name : "GitHub") + (st.at && fresh ? ` · aggiornato ${ago(st.at)}` : "") + (st.loading ? " · aggiorno…" : "")))
      .child(this.btn("pr-refresh", t, "↻", (cx) => this.refreshPrs(cx, true), { px: 6 }));
    return v_flex().flex_1().min_h(0).child(body).child(footer);
  }

  render() {
    const t = theme();
    const folder = this.folder;
    const root = v_flex().id("agent-tasks").size_full().bg(t.chrome).text_size(12.5).border_l_1().border_color(t.border);
    if (!folder) return root.child(div().p(14).text_color(t.dim).child("Apri uno space per vedere i suoi task."));

    const header = v_flex().flex_none().px(14).pt(12).pb(10).gap(8).border_b_1().border_color(t.border)
      .child(h_flex().items_center().gap(8)
        .child(folder === home() || folder === "/" ? div().text_size(13).text_color(t.foreground).child("Task") : h_flex().flex_none().p(2).gap(2).rounded(7).bg(t.raised)
          .children([["tasks", "Task"], ["plans", "Piani"], ["prs", "PR"], ["history", "Cronologia"]].map(([key, label]) =>
            div().id("view-" + key).px(8).py(2).rounded(5).text_size(12)
              .bg(this.view === key ? t.background : t.raised).text_color(this.view === key ? t.foreground : t.dim)
              .hover((s) => s.text_color(t.foreground))
              .on_click((_e, cx) => {
                this.view = key;
                if (key === "plans") cx.spawn(async (cx) => { await this.loadPlans(); cx.notify(); });
                if (key === "prs" && Date.now() - this.gh.at > 15000) this.refreshPrs(cx);
                if (key === "history") this.loadHistory(cx);
                cx.notify();
              })
              .child(key === "plans" && this.plans.length ? `${label} ${this.plans.length}`
                : key === "prs" && this.gh.key === this.git?.main && this.gh.prs.length ? `${label} ${this.gh.prs.length}` : label))))
        .child(div().flex_1().min_w(0).text_size(11).text_color(t.dim).truncate().child(baseName(this.board ?? folder) + (this.git?.worktree ? ` · ${this.git.branch}` : "")))
        .child(this.btn("new-chat", t, "+ Chat", () => this.openChat({}), { bg: t.solid, fg: t.solid_foreground })))
      .child(h_flex().gap(8).items_center().text_size(10.5)
        .when(quotaBits(this.quota).length > 0, (el) => el.children(quotaBits(this.quota).map((b, i) => div().id("q" + i).text_color(b.hot ? t.blocked : t.dim).child(b.text))))
        .child(div().flex_1())
        .when(folder !== home() && folder !== "/", (el) => el.child(div().id("open-setup").text_color(t.dim).hover((s) => s.text_color(t.foreground))
          .on_click(() => this.openSetup()).child("Skill e MCP ›"))));

    if (this.view === "prs" && this.git) return root.child(header).child(this.prsBody(t));
    if (this.view === "history" && folder !== home() && folder !== "/") return root.child(header).child(this.historyBody(t));
    if (this.text === null && (folder === home() || folder === "/")) {
      return root.child(header).child(v_flex().p(14).gap(8)
        .child(div().text_size(12).text_color(t.foreground).child("Questo space è sulla cartella home, non su un progetto."))
        .child(div().text_size(11.5).text_color(t.dim).child("Apri un progetto con ⌘O per vedere i suoi task.")));
    }
    if (this.text === null) {
      return root.child(header).child(v_flex().p(14).gap(10)
        .child(div().text_size(12).text_color(t.foreground).child("Questo progetto non ha ancora i file condivisi tra agenti."))
        .child(div().text_size(11.5).text_color(t.dim).child("Installo AGENTS.md (regole comuni), CLAUDE.md (le importa), CHANGELOG.md, .agents/TASKS.md, .agents/plans/ e .agents/config.json. I file che esistono già non vengono sovrascritti."))
        .child(h_flex().child(this.btn("init", t, "Installa harness", (cx) => this.initHarness(cx), { bg: t.solid, fg: t.solid_foreground, px: 10 }))));
    }

    if (this.view === "plans") return root.child(header).child(this.plansBody(t));

    const { sections } = this.data ?? { sections: {} };
    const body = v_flex().id("tasks-scroll").flex_1().min_h(0).min_w(0).w_full().px(12).py(10).gap(14).overflow_y_scrollbar();

    if (this.chats.length) {
      body.child(v_flex().w_full().min_w(0).gap(4)
        .child(h_flex().id("chats-head").w_full().min_w(0).gap(6).items_center().on_click((_e, cx) => { this.showChats = !this.showChats; cx.notify(); })
          .child(div().text_size(11.5).text_color(t.foreground).child("Chat recenti"))
          .child(div().text_size(11).text_color(t.dim).child(String(this.chats.length)))
          .child(div().flex_1()).child(div().text_size(11).text_color(t.dim).child(this.showChats ? "▾" : "▸")))
        .when(this.showChats, (el) => el.children(this.chats.map((c) =>
          h_flex().id("chat-" + c.id).w_full().min_w(0).px(8).py(5).gap(6).rounded(6).items_center().hover((s) => s.bg(t.hover))
            .on_click(() => this.openChat({ chat: c }))
            .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.foreground).overflow_hidden().child(c.title))
            .child(div().flex_none().text_size(10.5).text_color(t.dim).child(ago(c.updated)))))));
    }

    for (const s of SECTIONS) {
      const list = sections[s.name] ?? [];
      const isDone = s.name === "Fatto";
      const shownList = isDone && !this.showDone ? list.slice(-3).reverse() : isDone ? [...list].reverse() : list;
      body.child(v_flex().w_full().min_w(0).gap(6)
        .child(h_flex().gap(6).items_center()
          .child(div().size(8).rounded_full().bg(t[s.color] ?? t.dim))
          .child(div().text_size(12).text_color(t.foreground).child(s.name))
          .child(div().text_size(11).text_color(t.dim).child(String(list.length)))
          .child(div().flex_1())
          .when(isDone && list.length > 3, (el) => el.child(this.btn("done-toggle", t, this.showDone ? "meno" : "tutti", () => { this.showDone = !this.showDone; }, { size: 10, px: 5 }))))
        .when(list.length === 0, (el) => el.child(div().px(10).py(7).rounded(8).border_1().border_color(t.border).text_size(11.5).text_color(t.dim).child("Nessun task")))
        .children(shownList.map((task) => this.card(task, s.name, t))));
    }

    const footer = v_flex().flex_none().px(12).py(10).gap(6).border_t_1().border_color(t.border)
      .child(h_flex().h(32).px(8).items_center().rounded(7).border_1().border_color(t.border).bg(t.background)
        .child(Input.new(this.input).flex_1().h_full().text_size(12).text_color(t.foreground)))
      .child(div().text_size(10.5).text_color(t.dim).child("Va in Todo con il prossimo ID. Fonte: .agents/TASKS.md"));

    return root.child(header).child(body).child(footer);
  }
}
