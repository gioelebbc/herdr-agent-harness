// Vista di un piano (.agents/plans/*.md) o del CHANGELOG.md, in una tab.
// Markdown formattato, dati del piano in testa (task, agente, stato) e i bottoni
// per eseguirlo o farlo rivedere in una chat. Si ricarica quando il file cambia.
// Props: { file, folder }   folder = progetto in cui aprire la chat

import { View, div } from "gpui-kit";
import { v_flex, h_flex, TextView } from "gpui-base";
import { readTextFile, theme, props, run, home, watchFolder } from "herdr";

const AGENT_NAMES = { claude: "Claude", gemini: "Gemini" };
const STATUS_COLORS = { bozza: "dim", approvato: "ansi4", "in corso": "ansi3", fatto: "ansi2" };
const baseName = (p) => (p ?? "").replace(/\/+$/, "").split("/").pop();
const dirName = (p) => (p ?? "").replace(/\/[^/]*$/, "");
const tilde = (p) => (p && p.startsWith(home() + "/") ? "~" + p.slice(home().length) : p);
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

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

export default class PlanView extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.file = p.file;
    this.isChangelog = /CHANGELOG\.md$/i.test(this.file ?? "");
    this.folder = p.folder ?? (this.isChangelog ? dirName(this.file) : this.file?.replace(/\/\.agents\/plans\/[^/]+$/, ""));
    this.text = null;
    this.missing = false;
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
    this.text = await readTextFile(this.file);
    this.missing = this.text === null;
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
    if (this.missing) {
      return root.child(v_flex().p(20).gap(6)
        .child(div().text_size(13).child("File non trovato"))
        .child(div().text_size(12).text_color(t.dim).child(tilde(this.file))));
    }

    const plan = this.isChangelog ? { title: "Changelog", meta: {}, body: this.text.replace(/^#\s+Changelog\s*\n/i, "").trim() } : parsePlan(this.text, this.file);
    const allowed = (this.config.agents ?? ["claude", "gemini"]).filter((a) => AGENT_NAMES[a]);
    const main = allowed.includes(plan.meta.agente) ? plan.meta.agente : (allowed.includes(this.config.defaultAgent) ? this.config.defaultAgent : allowed[0]);
    const other = allowed.find((a) => a !== main);
    const statusColor = t[STATUS_COLORS[plan.meta.stato] ?? "dim"] ?? t.dim;

    const header = v_flex().flex_none().px(24).pt(18).pb(14).gap(10).border_b_1().border_color(t.border).bg(t.chrome)
      .child(v_flex().gap(3)
        .child(div().text_size(17).text_color(t.foreground).child(plan.title))
        .child(div().text_size(11.5).text_color(t.dim).child(this.rel(this.file))))
      .when(Object.keys(plan.meta).length > 0, (el) => el.child(h_flex().gap(6).flex_wrap()
        .when(Boolean(plan.meta.task), (el) => el.child(this.pill("m-task", t, plan.meta.task)))
        .when(Boolean(plan.meta.agente), (el) => el.child(this.pill("m-agent", t, "● " + (AGENT_NAMES[plan.meta.agente] ?? plan.meta.agente))))
        .when(Boolean(plan.meta.stato), (el) => el.child(this.pill("m-stato", t, plan.meta.stato, statusColor)))
        .when(Boolean(plan.meta.data), (el) => el.child(this.pill("m-data", t, plan.meta.data, t.dim)))))
      .when(!this.isChangelog && Boolean(main), (el) => el.child(h_flex().gap(6).flex_wrap().items_center()
        .child(this.btn("run-main", t, `Esegui con ${AGENT_NAMES[main]}`, () => this.execute(main), { primary: true }))
        .when(Boolean(other), (el) => el.child(this.btn("run-other", t, `Esegui con ${AGENT_NAMES[other]}`, () => this.execute(other))))
        .child(this.btn("review", t, other ? `Fai rivedere a ${AGENT_NAMES[other]}` : "Fai rivedere", () => this.review(other ?? main)))
        .child(div().text_size(11).text_color(t.dim).child("apre una chat con il messaggio pronto, non parte da sola"))));

    const body = v_flex().id("plan-scroll").flex_1().min_h(0).overflow_y_scrollbar().px(24).py(18)
      .child(div().max_w(820).text_size(13.5).text_color(t.foreground)
        .child(TextView.markdown("plan-md", plan.body || "_Vuoto._").selectable(true)));

    return root.child(header).child(body);
  }
}
