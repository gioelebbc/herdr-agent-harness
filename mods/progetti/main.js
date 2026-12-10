// Progetti: scegli un progetto e aprilo in una chat, o in un terminale con Claude Code o Gemini.
// I comandi degli agenti vengono da programs.json ("claude" e "gemini" -> "run").
// Elenco: ~/.config/herdr-app/progetti.json ("roots" = cartelle da scansionare,
// "projects" = cartelle singole). Scrivi per filtrare, ↑/↓, Invio = Claude,
// Shift+Invio = Gemini, Cmd+Invio = entrambi, Esc chiude.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, home, appHome, readTextFile, writeTextFile, pickFolder, spaces, run, theme, props, closeOverlay, shared, setShared, notify } from "herdr";

const RECENT = "progetti.recent";
// Comandi di default; programs.json li sovrascrive (es. un wrapper per Gemini su Vertex).
let CLAUDE = ["claude"];
let GEMINI = ["agy"];
readTextFile(`${appHome()}/programs.json`).then((t) => {
  try { const p = JSON.parse(t ?? "{}").programs ?? {}; if (p.claude?.run?.length) CLAUDE = p.claude.run; if (p.gemini?.run?.length) GEMINI = p.gemini.run; } catch {}
}).catch(() => {});

const expand = (p) => (p.startsWith("~/") ? home() + p.slice(1) : p === "~" ? home() : p);
const tilde = (p) => (p.startsWith(home() + "/") ? "~" + p.slice(home().length) : p);
const baseName = (p) => p.replace(/\/+$/, "").split("/").pop();

export default class Progetti extends View {
  init(_props, cx) {
    this.filter = "";
    this.at = 0;
    this.items = [];
    this.loading = true;
    this.error = null;
    this.input = InputState.new({ placeholder: "Cerca un progetto…" });
    this.input.on("change", (_e, cx) => { this.filter = this.input.value(); this.at = 0; cx.notify(); });
    this.input.on("submit", () => this.launch(this.rows()[this.at], "chat"));
    this.input.focus();
    cx.timer.after(400, () => this.input.focus());
    this.load(cx);
  }

  configPath() { return appHome() + "/progetti.json"; }

  async readConfig() {
    const text = await readTextFile(this.configPath());
    if (!text) return { text: null, config: { roots: [], projects: [] } };
    return { text, config: JSON.parse(text) };
  }

  load(cx) {
    cx.spawn(async (cx) => {
      try {
        this.stage = "leggo progetti.json"; cx.notify();
        const { config } = await this.readConfig();
        this.stage = "scansiono le cartelle"; cx.notify();
        const roots = (config.roots ?? []).map(expand);
        const singles = (config.projects ?? []).map(expand);
        let found = [];
        if (roots.length) {
          const script = 'for d in "$@"; do for x in "$d"/*/; do [ -d "$x" ] && printf "%s\\n" "${x%/}"; done; done';
          const r = await exec("/bin/sh", ["-c", script, "sh", ...roots], { timeout: 15000 });
          found = r.stdout.split("\n").filter(Boolean);
        }
        const seen = new Set();
        this.items = [...singles, ...found]
          .filter((p) => !seen.has(p) && seen.add(p))
          .map((path) => ({ path, name: baseName(path), agents: ["claude", "gemini"], harness: false }));
        this.error = null;
        // Per ogni progetto: harness installato? Quali agenti permette (.agents/config.json)?
        await Promise.all(this.items.map(async (it) => {
          it.harness = (await readTextFile(`${it.path}/.agents/TASKS.md`).catch(() => null)) !== null;
          const cfg = await readTextFile(`${it.path}/.agents/config.json`).catch(() => null);
          try { if (cfg) it.agents = JSON.parse(cfg).agents ?? it.agents; } catch {}
        }));
      } catch (e) {
        this.error = "progetti.json non valido: " + (e?.message ?? e);
      }
      this.loading = false;
      cx.notify();
    });
  }

  rows() {
    const recent = shared(RECENT) ?? {};
    const q = this.filter.trim().toLowerCase();
    return this.items
      .filter((it) => !q || it.name.toLowerCase().includes(q) || it.path.toLowerCase().includes(q))
      .sort((a, b) => (recent[b.path] ?? 0) - (recent[a.path] ?? 0) || a.name.localeCompare(b.name));
  }

  spaceFor(path) { return spaces().find((s) => !s.machine && s.folder === path); }

  close() { closeOverlay(props().overlay); }

  launch(item, mode) {
    if (!item) return;
    setShared(RECENT, { ...(shared(RECENT) ?? {}), [item.path]: Date.now() });
    this.close();
    const space = this.spaceFor(item.path);
    const first = mode === "gemini" ? GEMINI : CLAUDE;
    const firstName = mode === "gemini" ? "Gemini" : "Claude";
    if (mode === "chat") {
      if (space) run("space.select", { id: space.id });
      else run("space.new", { name: item.name, folder: item.path });
      run("tab.new", { name: "Chat", mod: "agent-chat", props: { folder: item.path, chat: Date.now().toString(36) + Math.random().toString(36).slice(2, 6) } });
      return;
    }
    if (mode === "open") {
      if (space) run("space.select", { id: space.id });
      else run("space.new", { name: item.name, folder: item.path });
      return;
    }
    if (space) {
      run("space.select", { id: space.id });
      run("tab.new", { space: space.id, name: mode === "both" ? "Claude + Gemini" : firstName, folder: item.path, argv: first });
    } else {
      run("space.new", { name: item.name, folder: item.path, tab: mode === "both" ? "Claude + Gemini" : firstName, argv: first });
    }
    if (mode === "both") run("terminal.open", { argv: GEMINI, folder: item.path, place: "right" });
  }

  addFolder(cx) {
    cx.spawn(async (cx) => {
      const folder = await pickFolder({ prompt: "Aggiungi" });
      if (!folder) return;
      try {
        const { text, config } = await this.readConfig();
        const projects = config.projects ?? [];
        if (!projects.map(expand).includes(folder)) projects.push(tilde(folder));
        await writeTextFile(this.configPath(), JSON.stringify({ ...config, projects }, null, 2) + "\n", text);
        notify({ title: "Progetto aggiunto", body: tilde(folder), level: "success", timeout: 3000 });
      } catch (e) {
        notify({ title: "Non riesco a salvare progetti.json", body: String(e?.message ?? e), level: "error" });
      }
      this.load(cx);
    });
  }

  button(id, t, label, icon, onClick, primary = false) {
    return h_flex().id(id).h(26).px(9).gap(6).items_center().rounded(6).flex_none()
      .text_size(11.5)
      .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .border_1().border_color(t.border)
      .hover((s) => s.bg(primary ? t.accent : t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .when(Boolean(icon), (el) => el.child(icon))
      .child(label);
  }

  render() {
    const t = theme();
    const rows = this.rows();
    if (this.at >= rows.length) this.at = Math.max(0, rows.length - 1);
    const claudeIcon = () => image("icons/claude.svg").size(13);
    const geminiIcon = () => svg("icons/gemini.svg").size(13).text_color("#8e75b2");

    const row = (it, i) => {
      const sel = i === this.at;
      const open = this.spaceFor(it.path);
      return h_flex().id("row-" + i).h(46).px(10).gap(10).items_center().rounded(8).flex_none()
        .bg(sel ? t.selected : "#00000000")
        .hover((s) => s.bg(sel ? t.selected : t.hover))
        .on_click(() => { this.at = i; this.launch(it, "chat"); })
        .child(div().size(8).rounded_full().flex_none().bg(open ? t.done : t.border))
        .child(v_flex().flex_1().overflow_hidden()
          .child(h_flex().gap(6).items_center()
            .child(div().text_size(13).text_color(t.foreground).child(it.name))
            .when(it.harness, (el) => el.child(div().px(5).rounded(4).text_size(9.5).text_color(t.dim).border_1().border_color(t.border).child("harness")))
            .when(it.agents.length < 2, (el) => el.child(div().px(5).rounded(4).text_size(9.5).text_color(t.blocked).border_1().border_color(t.border).child("solo " + it.agents.join(", ")))))
          .child(div().text_size(11).text_color(t.dim).child(tilde(it.path) + (open ? "  ·  aperto" : ""))))
        .child(this.button("ch-" + i, t, "Chat", null, () => this.launch(it, "chat"), sel))
        .when(it.agents.includes("claude"), (el) => el.child(this.button("c-" + i, t, "Claude", claudeIcon(), () => this.launch(it, "claude"))))
        .when(it.agents.includes("gemini"), (el) => el.child(this.button("g-" + i, t, "Gemini", geminiIcon(), () => this.launch(it, "gemini"))))
        .when(Boolean(open), (el) => el.child(this.button("o-" + i, t, "Vai", null, () => this.launch(it, "open"))));
    };

    let body;
    if (this.loading) body = div().p(12).text_color(t.dim).child("Carico i progetti… (" + (this.stage ?? "avvio") + ")");
    else if (this.error) body = div().p(12).text_color(t.blocked).child(this.error);
    else if (!rows.length) body = div().p(12).text_color(t.dim).child(this.filter ? "Nessun progetto trovato." : "Nessun progetto: usa “Aggiungi cartella”.");
    else body = v_flex().id("progetti-list").flex_1().min_h(0).gap(2).overflow_y_scrollbar().children(rows.map(row));

    return v_flex().id("progetti").size_full().p(16).gap(10).bg(t.popover).text_size(13)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "escape") return this.close();
        if (k === "down") this.at = Math.min(rows.length - 1, this.at + 1);
        else if (k === "up") this.at = Math.max(0, this.at - 1);
        else if (k === "enter" && e.modifiers.shift) this.launch(rows[this.at], "claude");
        else if (k === "enter" && e.modifiers.platform) this.launch(rows[this.at], "gemini");
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().text_size(15).text_color(t.foreground).child("Progetti"))
        .child(div().text_size(11).text_color(t.dim).child("Invio chat · ⇧Invio terminale Claude · ⌘Invio terminale Gemini · Esc")))
      .child(h_flex().h(36).flex_none().px(10).gap(8).items_center().rounded(9).border_1().border_color(t.accent).bg(t.background)
        .child(svg("mods/workspace-chrome/search.svg").size(15).text_color(t.dim))
        .child(Input.new(this.input).flex_1().h_full().text_size(12.8).text_color(t.foreground)))
      .child(body)
      .child(div().h(1).bg(t.border).flex_none())
      .child(h_flex().gap(8).items_center().flex_none()
        .child(this.button("add", t, "+ Aggiungi cartella…", null, (cx) => this.addFolder(cx)))
        .child(div().flex_1())
        .child(div().text_size(11).text_color(t.dim).child(`Claude: ${CLAUDE.join(" ")} · Gemini: ${GEMINI.join(" ")}`)));
  }
}
