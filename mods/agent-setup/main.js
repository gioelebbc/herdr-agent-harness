// Skill e MCP del progetto, condivisi tra Claude e Gemini (harness/agents-setup.mjs).
// Mostra cosa vede ciascun agente, condivide una skill con l'altro, allinea gli MCP,
// e elenca le configurazioni globali (solo tue, valgono ovunque: qui si leggono e basta).
// Props: { folder }

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, appHome, home, theme, props, run, notify } from "herdr";

const AGENT_NAMES = { claude: "Claude", gemini: "Gemini" };
const shellQuote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const baseName = (p) => (p ?? "").replace(/\/+$/, "").split("/").pop();
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

async function setup(...args) {
  const cmd = ["node", `${appHome()}/harness/agents-setup.mjs`, ...args].map(shellQuote).join(" ");
  const r = await exec("/bin/zsh", ["-lc", cmd], { timeout: 60000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || "errore").trim().split("\n").pop());
  return JSON.parse(r.stdout || "{}");
}

export default class AgentSetup extends View {
  init(_props, cx) {
    this.folder = props()?.folder ?? home();
    this.data = null;
    this.error = null;
    this.busy = null;
    this.mcpName = InputState.new({ placeholder: "nome (es. github)" });
    this.mcpTarget = InputState.new({ placeholder: "comando o URL (es. npx -y @modelcontextprotocol/server-github)" });
    this.mcpTarget.on("submit", (_e, cx) => this.addMcp(cx));
    this.load(cx);
    cx.timer.every(5000, (cx) => { if (!this.busy) this.load(cx); });
  }

  load(cx) {
    cx.spawn(async (cx) => {
      try { this.data = await setup("scan", this.folder); this.error = null; }
      catch (e) { this.error = String(e?.message ?? e); }
      cx.notify();
    });
  }

  act(label, args, cx, done) {
    this.busy = label;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await setup(...args);
        done?.(r);
      } catch (e) {
        notify({ title: `${label}: non riuscito`, body: String(e?.message ?? e), level: "error" });
      }
      this.busy = null;
      try { this.data = await setup("scan", this.folder); } catch {}
      cx.notify();
    });
  }

  addMcp(cx) {
    const name = this.mcpName.value().trim();
    const target = this.mcpTarget.value().trim();
    if (!name || !target) { notify({ title: "Servono nome e comando (o URL)", level: "warning", timeout: 4000 }); return; }
    // Divide il comando in parole, rispettando le virgolette semplici e doppie.
    const parts = [...target.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
    this.act("Aggiunta MCP", ["add-mcp", this.folder, name, ...parts], cx, () => {
      this.mcpName.set_value(""); this.mcpTarget.set_value("");
      notify({ title: `MCP "${name}" aggiunto`, body: "Claude e Gemini lo vedono dal prossimo messaggio. Usa variabili d'ambiente per le chiavi.", level: "success", timeout: 5000 });
    });
  }

  newSkillChat() {
    const agent = this.allowed()[0] ?? "claude";
    const draft = "Crea una skill condivisa per questo progetto che serve a: <descrivi cosa deve fare e quando usarla>.\n\n"
      + "Mettila in .agents/skills/<nome>/SKILL.md con il frontmatter (name, description: quando usarla), "
      + "poi crea il link per Claude: .claude/skills/<nome> → ../../.agents/skills/<nome>. Niente segreti nel file.";
    run("tab.new", { name: "Nuova skill", mod: "agent-chat", props: { folder: this.folder, chat: newId(), agent, mode: "edits", draft } });
  }

  updateRules(cx) {
    this.busy = "Regole";
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await exec("/bin/zsh", ["-lc", `node ${shellQuote(appHome() + "/harness/init-project.mjs")} ${shellQuote(this.folder)}`]);
      if (r.code === 0) notify({ title: "Regole condivise aggiornate", body: "AGENTS.md: blocco harness aggiornato (le tue regole fuori dal blocco restano).", level: "success", timeout: 5000 });
      else notify({ title: "Aggiornamento non riuscito", body: r.stderr || r.stdout, level: "error" });
      this.busy = null;
      try { this.data = await setup("scan", this.folder); } catch {}
      cx.notify();
    });
  }

  allowed() {
    const a = (this.data?.config?.agents ?? ["claude", "gemini"]).filter((x) => AGENT_NAMES[x]);
    return a.length ? a : ["claude", "gemini"];
  }

  btn(id, t, label, onClick, opts = {}) {
    return div().id(id).px(opts.px ?? 9).py(3).rounded(6).text_size(opts.size ?? 11.5).flex_none()
      .bg(opts.primary ? t.solid : t.raised).text_color(opts.primary ? t.solid_foreground : t.foreground)
      .border_1().border_color(t.border).hover((s) => s.bg(opts.primary ? t.solid : t.hover))
      .on_click((_e, cx) => { if (!this.busy) onClick(cx); cx.notify(); })
      .child(label);
  }

  pill(id, t, text, color, bg) {
    return div().id(id).px(7).py(1).rounded(8).text_size(10.5).flex_none().bg(bg ?? t.raised).text_color(color ?? t.dim).child(text);
  }

  agentPill(id, t, agent, state) {
    const allowed = this.allowed().includes(agent);
    const ok = state === "ok" || state === true || state === "link";
    const text = `${AGENT_NAMES[agent]} ${ok ? "✓" : state === "diverso" ? "≠" : state === "broken" ? "link rotto" : "—"}`;
    const color = !allowed ? t.dim : ok ? t.ansi2 : state === "diverso" || state === "broken" ? t.ansi3 : t.dim;
    return this.pill(id, t, allowed ? text : `${AGENT_NAMES[agent]}: non permesso`, color);
  }

  section(t, title, subtitle, right) {
    return h_flex().gap(10).items_end().pt(18).pb(8)
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().text_size(14).text_color(t.foreground).child(title))
        .when(Boolean(subtitle), (el) => el.child(div().text_size(11.5).text_color(t.dim).child(subtitle))))
      .when(Boolean(right), (el) => el.child(right));
  }

  row(id, t, left, right) {
    return h_flex().id(id).px(12).py(9).gap(10).items_center().rounded(8).bg(t.surface).border_1().border_color(t.border)
      .child(v_flex().flex_1().min_w(0).gap(3).child(left))
      .child(h_flex().gap(6).items_center().flex_none().child(right));
  }

  skillsSection(t) {
    const skills = this.data.skills;
    const box = v_flex().gap(6);
    box.child(this.section(t, "Skill del progetto", ".agents/skills/ — Gemini le legge da qui, Claude tramite link in .claude/skills/",
      this.btn("new-skill", t, "+ Nuova skill", () => this.newSkillChat())));
    if (!skills.length) box.child(div().px(12).py(9).rounded(8).border_1().border_color(t.border).text_size(12).text_color(t.dim)
      .child("Nessuna skill nel progetto. Creane una, o copia qui sotto una delle tue skill globali."));
    for (const s of skills) {
      const action =
        s.claude === "dir" ? this.btn("sg-" + s.name, t, "Condividi con Gemini", (cx) => this.act("Condivisione", ["share-skill", this.folder, s.name, "gemini"], cx), { primary: true })
        : s.gemini && s.claude !== "link" ? this.btn("sc-" + s.name, t, s.claude === "broken" ? "Ripara link per Claude" : "Condividi con Claude", (cx) => this.act("Condivisione", ["share-skill", this.folder, s.name, "claude"], cx), { primary: true })
        : div();
      box.child(this.row("sk-" + s.name, t,
        v_flex().gap(2)
          .child(div().text_size(12.5).text_color(t.foreground).child(s.name))
          .when(Boolean(s.description), (el) => el.child(div().text_size(11).text_color(t.dim).child(s.description.length > 180 ? s.description.slice(0, 179) + "…" : s.description))),
        h_flex().gap(6).items_center()
          .child(this.agentPill(`skc-${s.name}`, t, "claude", s.claude === "dir" ? true : s.claude))
          .child(this.agentPill(`skg-${s.name}`, t, "gemini", s.gemini))
          .child(action)));
    }
    return box;
  }

  mcpSection(t) {
    const list = this.data.mcp;
    const outOfSync = list.some((m) => !m.source || m.claude !== "ok" || m.gemini !== "ok");
    const box = v_flex().gap(6);
    box.child(this.section(t, "MCP del progetto", "fonte .agents/mcp.json → .mcp.json (Claude) e .agents/plugins/progetto (Gemini)",
      outOfSync ? this.btn("sync", t, "Allinea", (cx) => this.act("Allineamento", ["sync-mcp", this.folder], cx), { primary: true }) : null));
    if (!list.length) box.child(div().px(12).py(9).rounded(8).border_1().border_color(t.border).text_size(12).text_color(t.dim)
      .child("Nessun server MCP nel progetto."));
    for (const m of list) {
      box.child(this.row("mcp-" + m.name, t,
        v_flex().gap(2)
          .child(h_flex().gap(6).items_center().child(div().text_size(12.5).text_color(t.foreground).child(m.name)).child(this.pill(`k-${m.name}`, t, m.kind)))
          .child(div().text_size(11).text_color(t.dim).truncate().child(m.what))
          .when(m.env.length > 0, (el) => el.child(div().text_size(10.5).text_color(t.dim).child("variabili: " + m.env.join(", ")))),
        h_flex().gap(6).items_center()
          .child(this.agentPill(`mc-${m.name}`, t, "claude", m.claude))
          .child(this.agentPill(`mg-${m.name}`, t, "gemini", m.gemini))
          .child(this.btn("rm-" + m.name, t, "Rimuovi", (cx) => this.act("Rimozione MCP", ["remove-mcp", this.folder, m.name], cx), { size: 10.5, px: 6 }))));
    }
    box.child(h_flex().gap(6).items_center().pt(4)
      .child(h_flex().w(170).h(30).px(8).items_center().rounded(7).border_1().border_color(t.border).bg(t.background)
        .child(Input.new(this.mcpName).flex_1().h_full().text_size(12).text_color(t.foreground)))
      .child(h_flex().flex_1().h(30).px(8).items_center().rounded(7).border_1().border_color(t.border).bg(t.background)
        .child(Input.new(this.mcpTarget).flex_1().h_full().text_size(12).text_color(t.foreground)))
      .child(this.btn("add-mcp", t, "Aggiungi", (cx) => this.addMcp(cx))));
    box.child(div().text_size(10.5).text_color(t.dim).child("Le chiavi non vanno qui (il file è nel repository): usa variabili d'ambiente. Fuori dalla modalità Piano le chat possono usare questi server senza chiedere."));
    return box;
  }

  globalSection(t) {
    const g = this.data.global;
    const col = (agent, x) => {
      const box = v_flex().flex_1().min_w(0).gap(6).p(12).rounded(8).bg(t.surface).border_1().border_color(t.border)
        .child(div().text_size(12.5).text_color(t.foreground).child(AGENT_NAMES[agent]));
      const line = (label, items) => box.child(h_flex().gap(6).items_start()
        .child(div().w(70).flex_none().text_size(11).text_color(t.dim).child(label))
        .child(div().flex_1().min_w(0).text_size(11.5).text_color(items.length ? t.foreground : t.dim).child(items.length ? items.join(", ") : "nessuno")));
      line("Plugin", x.plugins);
      line("MCP", x.mcp);
      if (x.mcpLocal?.length) line("MCP locali", x.mcpLocal);
      box.child(div().text_size(11).text_color(t.dim).child(x.skills.length ? "Skill" : "Skill: nessuna"));
      for (const s of x.skills) {
        const inProject = this.data.skills.some((p) => p.name === s.name);
        box.child(h_flex().id(`gs-${agent}-${s.name}`).gap(6).items_center().pl(8)
          .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.foreground).child(s.name))
          .child(inProject ? this.pill(`gsp-${agent}-${s.name}`, t, "già nel progetto")
            : this.btn(`gsi-${agent}-${s.name}`, t, "Copia nel progetto", (cx) => this.act("Copia skill", ["import-skill", this.folder, s.path], cx), { size: 10.5, px: 6 })));
      }
      return box;
    };
    return v_flex().gap(6)
      .child(this.section(t, "Solo tuoi (globali)", "Valgono in tutti i progetti, anche in quelli con vincoli del cliente: qui li leggo soltanto. Una skill copiata nel progetto diventa condivisa tra i due agenti.", null))
      .child(h_flex().gap(10).items_start().child(col("claude", g.claude)).child(col("gemini", g.gemini)));
  }

  render() {
    const t = theme();
    const root = v_flex().id("agent-setup").size_full().bg(t.background).text_color(t.foreground);
    const header = h_flex().flex_none().px(24).py(14).gap(10).items_center().border_b_1().border_color(t.border).bg(t.chrome)
      .child(v_flex().flex_1().gap(2)
        .child(div().text_size(16).child(`Skill e MCP · ${baseName(this.folder)}`))
        .child(div().text_size(11.5).text_color(t.dim).child("Cosa vedono Claude e Gemini in questo progetto. Tutto sta nel repository, niente nelle configurazioni globali.")))
      .when(Boolean(this.busy), (el) => el.child(div().text_size(11.5).text_color(t.dim).child(`${this.busy}…`)))
      .child(this.btn("refresh", t, "↻", (cx) => this.load(cx), { px: 7 }));
    if (!this.data) return root.child(header).child(div().p(24).text_size(12).text_color(t.dim).child(this.error ? "Non riesco a leggere il progetto: " + this.error : "Leggo il progetto…"));

    const body = v_flex().id("setup-scroll").flex_1().min_h(0).px(24).pb(24).overflow_y_scrollbar();
    const inner = v_flex().max_w(920);
    if (this.data.rules !== "ok") {
      inner.child(h_flex().mt(16).px(12).py(10).gap(10).items_center().rounded(8).bg(t.surface).border_1().border_color(t.ansi3)
        .child(div().flex_1().min_w(0).text_size(12).text_color(t.foreground).child(this.data.rules === "missing"
          ? "Il progetto non ha ancora le regole condivise (AGENTS.md). Installale per dire agli agenti dove stanno skill e MCP."
          : "Le regole condivise in AGENTS.md sono di una versione precedente: manca la parte su skill e MCP."))
        .child(this.btn("rules", t, this.data.rules === "missing" ? "Installa harness" : "Aggiorna regole", (cx) => this.updateRules(cx), { primary: true })));
    }
    inner.child(this.skillsSection(t)).child(this.mcpSection(t)).child(this.globalSection(t));
    return root.child(header).child(body.child(inner));
  }
}
