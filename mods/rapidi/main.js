// Comandi rapidi: stato dei servizi locali e un pulsante per avviarli.
// La logica sta in harness/servizi.mjs, la configurazione in rapidi.json.
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, appHome, theme, props, closeOverlay, notify, run, spaces } from "herdr";

const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const servizi = (...args) => exec("/bin/zsh", ["-lc", ["node", `${appHome()}/harness/servizi.mjs`, ...args].map(quote).join(" ")], { timeout: 60000 });
const when = (iso) => {
  if (!iso) return "";
  const d = new Date(iso), two = (n) => String(n).padStart(2, "0");
  const hour = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return d.toDateString() === new Date().toDateString() ? ` (si azzera alle ${hour})` : ` (si azzera il ${d.getDate()}/${d.getMonth() + 1} alle ${hour})`;
};
const pct = (n) => (n === null || n === undefined ? "–" : `${Math.round(n)}%`);

export default class Rapidi extends View {
  init(_props, cx) {
    this.focus = cx.focus_handle();
    this.focus.focus();
    this.busy = null;
    this.load(cx);
    cx.timer.every(30000, (cx) => { if (!this.busy) this.load(cx); });
  }

  load(cx) {
    cx.spawn(async (cx) => {
      try {
        const r = await servizi("status");
        if (r.code !== 0) throw new Error(r.stderr.trim() || "stato non letto");
        this.s = JSON.parse(r.stdout);
        this.error = null;
      } catch (e) { this.error = String(e?.message ?? e); }
      cx.notify();
    });
  }

  act(id, args, ok, cx, { close = false } = {}) {
    if (this.busy) return;
    this.busy = id;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await servizi(...args);
        if (r.code !== 0) throw new Error(r.stderr.trim() || "comando non riuscito");
        if (ok) notify({ title: ok, level: "success", timeout: 3500 });
        if (close) closeOverlay(props().overlay);
      } catch (e) { notify({ title: "Non riuscito", body: String(e?.message ?? e), level: "error" }); }
      this.busy = null;
      this.load(cx);
      cx.notify();
    });
  }

  // Programmi che restano accesi: in una scheda di Herdr, dove si vedono e si fermano.
  terminal(name, argv) {
    const folder = this.s.project;
    const space = spaces().find((x) => !x.machine && x.folder === folder);
    closeOverlay(props().overlay);
    if (space) { run("space.select", { id: space.id }); run("tab.new", { space: space.id, name, folder, argv }); }
    else run("space.new", { name: folder.split("/").pop(), folder, tab: name, argv });
  }

  button(id, t, label, onClick, primary = false) {
    const busy = this.busy === id;
    return h_flex().id(id).h(26).px(10).items_center().rounded(6).flex_none().text_size(11.5)
      .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .border_1().border_color(t.border).hover((s) => s.bg(primary ? t.accent : t.hover))
      .on_click((_e, cx) => onClick(cx)).child(busy ? "Attendi…" : label);
  }

  row(t, on, title, detail, ...buttons) {
    return h_flex().px(12).py(9).gap(10).items_center().rounded(8).bg(t.surface).border_1().border_color(t.border).flex_none()
      .child(div().size(8).rounded_full().flex_none().bg(on === null ? t.border : on ? t.done : t.blocked))
      .child(v_flex().flex_1().min_w(0)
        .child(div().text_size(13).text_color(t.foreground).child(title))
        .child(div().text_size(11.5).text_color(t.muted).child(detail)))
      .children(buttons.filter(Boolean));
  }

  rows(t) {
    const s = this.s, out = [];
    out.push(this.row(t, s.dashboard, "Dashboard di revisione",
      s.releasing ? "Rilascio in corso" : s.dashboard ? "Accesa" : "Spenta",
      s.dashboard && !s.releasing && this.button("dash-re", t, "Riavvia", (cx) => this.act("dash-re", ["dashboard-restart"], "Dashboard riavviata", cx)),
      this.button("dash", t, s.dashboard ? "Apri" : "Avvia e apri", (cx) => this.act("dash", ["dashboard-open"], null, cx, { close: true }), !s.dashboard)));
    out.push(this.row(t, s.loop, "Giro delle segnalazioni", s.loop ? "Parte da solo" : "Non installato",
      s.loop && this.button("loop", t, "Lancia adesso", (cx) => this.act("loop", ["loop-now"], "Giro avviato: ti avvisa una notifica del Mac", cx))));
    if (s.swap) {
      const a = s.swap.accounts.find((x) => x.active);
      out.push(this.row(t, s.swap.auto, "Claude Swap", s.swap.auto ? "Cambio automatico acceso" : "Cambio automatico spento",
        !s.swap.auto && this.button("swap-auto", t, "Avvia", () => this.terminal("Claude Swap", ["cswap", "auto"]), true),
        this.button("swap-tui", t, "Pannello", () => this.terminal("Account Claude", ["cswap", "tui"]))));
      for (const x of s.swap.accounts) out.push(h_flex().pl(30).pr(12).gap(10).h(30).items_center().flex_none()
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(x === a ? t.foreground : t.muted).child(`${x.name}${x.plan ? ` · ${x.plan}` : ""}`))
        .child(div().flex_none().text_size(11.5).text_color((x.h5 ?? 0) >= 80 || (x.d7 ?? 0) >= 80 ? t.blocked : t.dim).child(`5 ore ${pct(x.h5)} · 7 giorni ${pct(x.d7)}`))
        .child(x.active ? div().w(58).flex_none().text_size(11.5).text_color(t.done).child("In uso")
          : this.button(`swap-${x.number}`, t, "Usa", (cx) => this.act(`swap-${x.number}`, ["swap", String(x.number)], `Ora Claude usa ${x.name}`, cx))));
    }
    if (s.gemini) {
      const { h5, d7 } = s.gemini, full = Math.max(h5?.used ?? 0, d7?.used ?? 0) >= 100;
      out.push(this.row(t, !full, "Gemini", `Usato: 5 ore ${pct(h5?.used)}${when(h5?.reset)} · 7 giorni ${pct(d7?.used)}${when(d7?.reset)}`));
    }
    out.push(this.row(t, s.docker, "Docker", s.docker ? "Acceso" : "Spento: test e giro delle segnalazioni si fermano",
      !s.docker && this.button("docker", t, "Avvia", (cx) => this.act("docker", ["docker-start"], "Docker si sta avviando", cx), true)));
    if (s.dev) out.push(this.row(t, s.dev.up || null, "Ambiente di sviluppo", s.dev.up ? s.dev.url : "Spento",
      s.dev.up ? this.button("dev", t, "Apri", () => { exec("open", [s.dev.url]); closeOverlay(props().overlay); })
        : this.button("dev", t, "Avvia", () => this.terminal("Ambiente", s.dev.run))));
    return out;
  }

  render() {
    const t = theme();
    return v_flex().id("rapidi").size_full().p(16).gap(12).bg(t.popover).text_size(13)
      .track_focus(this.focus)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); } })
      .child(div().text_size(15).text_color(t.foreground).child("Comandi rapidi"))
      .when(Boolean(this.error), (el) => el.child(div().text_color(t.blocked).child(this.error)))
      .when(!this.s && !this.error, (el) => el.child(div().text_color(t.dim).child("Controllo i servizi…")))
      .when(Boolean(this.s), (el) => el.child(v_flex().id("rapidi-list").flex_1().min_h(0).gap(6).overflow_y_scrollbar().children(this.s ? this.rows(t) : [])));
  }
}
