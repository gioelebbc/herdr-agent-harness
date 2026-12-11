// Lettore di file in una tab: Markdown formattato (qualsiasi .md), piani (.agents/plans/*.md)
// con i bottoni per eseguirli o farli rivedere, CHANGELOG, e file di testo/codice in sola lettura.
// Si ricarica quando il file cambia. I link nel Markdown si aprono qui (file) o nel browser (web).
// Props: { file, folder? }   folder = progetto in cui aprire le chat (default: cartella del file)

import { View, div } from "gpui-kit";
import { v_flex, h_flex, TextView, Editor, EditorState } from "gpui-base";
import { readTextFile, theme, props, run, home, watchFolder, exec, settings, notify, appHome } from "herdr";

const AGENT_NAMES = { claude: "Claude", gemini: "Gemini" };
const STATUS_COLORS = { bozza: "dim", approvato: "ansi4", "in corso": "ansi3", fatto: "ansi2" };
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", cjs: "js", toml: "yaml", yml: "yaml", jsonc: "json", svelte: "html", vue: "html", sh: "bash", zsh: "bash" };
const baseName = (p) => (p ?? "").replace(/\/+$/, "").split("/").pop();
const dirName = (p) => (p ?? "").replace(/\/[^/]*$/, "");
const tilde = (p) => (p && p.startsWith(home() + "/") ? "~" + p.slice(home().length) : p);
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const isMarkdown = (p) => /\.(md|markdown|mdx)$/i.test(p ?? "");

// "# Piano: titolo" + righe "- Task: T-012" in testa → { title, meta, body }
function parsePlan(text, file) {
  const lines = (text ?? "").split("\n");
  let title = null, i = 0;
  const meta = {};
  while (i < lines.length && !lines[i].trim()) i++;
  const h = /^#\s+(.+)$/.exec(lines[i] ?? "");
  if (h) { title = h[1].replace(/^Piano:\s*/i, "").trim(); i++; }
  const start = i;
  for (; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim()) { if (Object.keys(meta).length) break; continue; }
    const m = /^[-*]\s+(Task|Agente|Data|Stato):\s*(.+)$/i.exec(l.trim());
    if (!m) break;
    meta[m[1].toLowerCase()] = m[2].trim();
  }
  const body = (Object.keys(meta).length ? lines.slice(i) : lines.slice(start)).join("\n").trim();
  if (!title) title = baseName(file).replace(/\.md$/, "").replace(/^\d{4}-\d{2}-\d{2}-/, "").replace(/-/g, " ");
  // Valori del template non compilati ("claude | gemini", "T-000") non contano.
  if (meta.agente?.includes("|")) delete meta.agente;
  if (meta.stato?.includes("|")) delete meta.stato;
  if (meta.task && (!/T-\d+/.test(meta.task) || meta.task === "T-000")) delete meta.task;
  if (meta.agente) meta.agente = meta.agente.toLowerCase();
  if (meta.stato) meta.stato = meta.stato.toLowerCase();
  return { title, meta, body };
}

// Percorso assoluto senza "." e "..".
function resolvePath(base, p) {
  const out = [];
  for (const s of (p.startsWith("/") ? p : `${base}/${p}`).split("/")) {
    if (!s || s === ".") continue;
    if (s === "..") out.pop(); else out.push(s);
  }
  return "/" + out.join("/");
}

// Apre un link di un testo Markdown: web nel browser, .md e testo in una tab di questo lettore,
// cartelle e file binari (xlsx, pdf, immagini) con l'app di sistema.
async function openLink(url, baseDir, folder, cx) {
  if (/^(https?|mailto):/i.test(url)) { cx.open_url(url); return; }
  if (url.startsWith("#")) return;
  let p = url.replace(/^file:\/\//i, "");
  try { p = decodeURIComponent(p); } catch {}
  p = p.replace(/#.*$/, "").replace(/:\d+(:\d+)?$/, "");
  if (p.startsWith("~/")) p = home() + p.slice(1);
  p = resolvePath(baseDir, p);
  const r = await exec("/bin/sh", ["-c", 'if [ -d "$1" ]; then echo dir; elif [ -f "$1" ]; then /usr/bin/file -b --mime-encoding "$1"; else echo missing; fi', "sh", p]).catch(() => null);
  const kind = (r?.stdout ?? "missing").trim();
  if (kind === "missing") { notify({ title: "File non trovato", body: tilde(p), level: "warning", timeout: 4000 }); return; }
  if (kind === "dir" || kind === "binary") { exec("/usr/bin/open", [p]); return; }
  run("tab.new", { name: baseName(p), mod: "plan-view", props: { file: p, folder } });
}

export default class PlanView extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.file = p.file;
    this.kind = /CHANGELOG\.md$/i.test(this.file ?? "") ? "changelog"
      : /\/\.agents\/plans\/[^/]+\.md$/.test(this.file ?? "") ? "plan"
      : isMarkdown(this.file) ? "markdown" : "code";
    this.folder = p.folder ?? (this.kind === "plan" ? this.file.replace(/\/\.agents\/plans\/[^/]+$/, "") : dirName(this.file));
    this.text = null;
    this.missing = false;
    this.binary = false;
    this.source = false; // Markdown: mostra il sorgente invece del testo formattato
    this.code = null;
    this.config = { agents: ["claude", "gemini"], defaultAgent: "claude" };
    cx.spawn(async (cx) => {
      try { const c = await readTextFile(`${this.folder}/.agents/config.json`); if (c) this.config = { ...this.config, ...JSON.parse(c) }; } catch {}
      for (;;) {
        await this.load();
        cx.notify();
        await watchFolder(dirName(this.file));
      }
    });
  }

  async load() {
    let text = null;
    try { text = await readTextFile(this.file); } catch {}
    this.missing = text === null;
    this.binary = Boolean(text?.includes("\0"));
    this.text = text;
    // Editor di sola lettura per il codice e per il Markdown in modalità "Sorgente":
    // va creato qui (non durante render), e rifatto a ogni ricarica del file.
    this.code?.release(); this.code = null;
    if (text !== null && !this.binary) {
      const t = theme();
      const name = baseName(this.file);
      const ext = isMarkdown(name) ? "markdown" : (name.includes(".") ? name.split(".").pop().toLowerCase() : "txt");
      this.code = EditorState.new({ language: LANG[ext] ?? ext, readonly: true,
        value: text.length > 400000 ? text.slice(0, 400000) + "\n… (file troncato)" : text,
        syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
    }
  }

  // Copia il file come testo formattato (HTML) + testo semplice: incollato in Teams/Outlook tiene la formattazione.
  copyRich() {
    const q = (x) => "'" + String(x).replace(/'/g, "'\\''") + "'";
    exec("/bin/zsh", ["-lc", `node ${q(appHome() + "/harness/copy-rich.mjs")} ${q(this.file)}`]).then((r) => {
      if (r.code !== 0) throw new Error((r.stdout + r.stderr).trim() || "copia non riuscita");
      notify({ title: "Copiato con la formattazione", body: "Incolla in Teams con ⌘V", level: "success", timeout: 2500 });
    }).catch((e) => notify({ title: "Non riesco a copiare", body: String(e?.message ?? e), level: "error" }));
  }

  rel(path) {
    return path?.startsWith(this.folder + "/") ? path.slice(this.folder.length + 1) : tilde(path);
  }

  openChat({ agent, mode, draft, name }) {
    run("tab.new", { name, mod: "agent-chat", props: { folder: this.folder, chat: newId(), agent, mode, draft } });
  }

  execute(agent) {
    const plan = parsePlan(this.text, this.file);
    const task = plan.meta.task?.match(/T-\d+/)?.[0];
    const draft = `Esegui il piano ${this.rel(this.file)}${task ? ` (task ${task})` : ""}.\n`
      + `Leggilo tutto prima di iniziare e segui i passi in ordine. Metti "Stato: in corso" nel piano, poi "fatto" alla fine. `
      + `Aggiorna .agents/TASKS.md e CHANGELOG.md come dice AGENTS.md. Se un passo non torna, fermati e chiedi.`;
    this.openChat({ agent, mode: "edits", draft, name: task ? `Chat ${task}` : "Chat piano" });
  }

  review(agent) {
    const draft = `Rivedi il piano ${this.rel(this.file)}: passi mancanti, rischi, cose che non tornano con il codice attuale. `
      + `Non modificare codice. Se serve, proponi le correzioni al piano.`;
    this.openChat({ agent, mode: "plan", draft, name: "Revisione piano" });
  }

  btn(id, t, label, onClick, opts = {}) {
    return div().id(id).px(10).py(4).rounded(6).text_size(12).flex_none()
      .bg(opts.primary ? t.solid : t.raised).text_color(opts.primary ? t.solid_foreground : t.foreground)
      .border_1().border_color(t.border).hover((s) => s.bg(opts.primary ? t.solid : t.hover))
      .on_click((_e, cx) => { onClick(cx); cx.notify(); })
      .child(label);
  }

  pill(id, t, text, color) {
    return div().id(id).px(7).py(1).rounded(8).text_size(11).bg(t.raised).text_color(color ?? t.foreground).child(text);
  }

  render() {
    const t = theme();
    const root = v_flex().id("plan-view").size_full().bg(t.background).text_color(t.foreground);
    if (this.text === null && !this.missing) return root.child(div().p(20).text_color(t.dim).child("Carico…"));
    if (this.missing || this.binary) {
      return root.child(v_flex().p(20).gap(8)
        .child(div().text_size(13).child(this.missing ? "File non trovato" : "File binario: nessuna anteprima"))
        .child(div().text_size(12).text_color(t.dim).child(tilde(this.file)))
        .when(this.binary, (el) => el.child(h_flex().child(this.btn("open-sys", t, "Apri con l'app predefinita", () => exec("/usr/bin/open", [this.file]))))));
    }

    const plan = this.kind === "changelog" ? { title: "Changelog", meta: {}, body: this.text.replace(/^#\s+Changelog\s*\n/i, "").trim() }
      : this.kind === "plan" ? parsePlan(this.text, this.file)
      : { title: baseName(this.file), meta: {}, body: this.text };
    const allowed = (this.config.agents ?? ["claude", "gemini"]).filter((a) => AGENT_NAMES[a]);
    const main = allowed.includes(plan.meta.agente) ? plan.meta.agente : (allowed.includes(this.config.defaultAgent) ? this.config.defaultAgent : allowed[0]);
    const other = allowed.find((a) => a !== main);
    const statusColor = t[STATUS_COLORS[plan.meta.stato] ?? "dim"] ?? t.dim;
    const showSource = this.kind === "code" || this.source;
    const big = this.kind === "plan";

    const header = v_flex().flex_none().px(24).pt(big ? 18 : 12).pb(big ? 14 : 10).gap(10).border_b_1().border_color(t.border).bg(t.chrome)
      .child(h_flex().gap(8).items_center()
        .child(v_flex().flex_1().min_w(0).gap(3)
          .child(div().text_size(big ? 17 : 14).text_color(t.foreground).truncate().child(plan.title))
          .child(div().text_size(11.5).text_color(t.dim).truncate().child(this.rel(this.file))))
        .when(this.kind !== "code", (el) => el.child(this.btn("copy-rich", t, "Copia per Teams", () => this.copyRich())))
        .when(this.kind !== "code", (el) => el.child(this.btn("toggle-src", t, this.source ? "Formattato" : "Sorgente", () => { this.source = !this.source; })))
        .child(this.btn("open-sys", t, "Apri con l'app", () => exec("/usr/bin/open", [this.file])))
        .child(this.btn("reveal", t, "Finder", () => exec("/usr/bin/open", ["-R", this.file]))))
      .when(Object.keys(plan.meta).length > 0, (el) => el.child(h_flex().gap(6).flex_wrap()
        .when(Boolean(plan.meta.task), (el) => el.child(this.pill("m-task", t, plan.meta.task)))
        .when(Boolean(plan.meta.agente), (el) => el.child(this.pill("m-agent", t, "● " + (AGENT_NAMES[plan.meta.agente] ?? plan.meta.agente))))
        .when(Boolean(plan.meta.stato), (el) => el.child(this.pill("m-stato", t, plan.meta.stato, statusColor)))
        .when(Boolean(plan.meta.data), (el) => el.child(this.pill("m-data", t, plan.meta.data, t.dim)))))
      .when(big && Boolean(main), (el) => el.child(h_flex().gap(6).flex_wrap().items_center()
        .child(this.btn("run-main", t, `Esegui con ${AGENT_NAMES[main]}`, () => this.execute(main), { primary: true }))
        .when(Boolean(other), (el) => el.child(this.btn("run-other", t, `Esegui con ${AGENT_NAMES[other]}`, () => this.execute(other))))
        .child(this.btn("review", t, other ? `Fai rivedere a ${AGENT_NAMES[other]}` : "Fai rivedere", () => this.review(other ?? main)))
        .child(div().text_size(11).text_color(t.dim).child("apre una chat con il messaggio pronto, non parte da sola"))));

    if (showSource && this.code) {
      const font = settings();
      return root.child(header).child(Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0));
    }
    const body = v_flex().id("plan-scroll").flex_1().min_h(0).overflow_y_scrollbar().px(24).py(18)
      .child(div().max_w(860).text_size(13.5).text_color(t.foreground)
        .child(TextView.markdown("plan-md", plan.body || "_Vuoto._").selectable(true)
          .on_link_click((url, cx) => { openLink(url, dirName(this.file), this.folder, cx); })));
    return root.child(header).child(body);
  }
}
