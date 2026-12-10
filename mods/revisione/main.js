// Revisione: a che punto sono le richieste di request-loop, e apre la sua dashboard.
// Solo lettura: provare, accettare e rilasciare si fa nella dashboard.
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, appHome, theme, props, closeOverlay, notify } from "herdr";

const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const servizi = (...args) => exec("/bin/zsh", ["-lc", ["node", `${appHome()}/harness/servizi.mjs`, ...args].map(quote).join(" ")], { timeout: 60000 });
const LABELS = { in_review: "Da provare", accepted: "Accettata, da rilasciare", awaiting_platform: "Aspetta una tua decisione", in_progress: "In lavorazione", triaged: "Pronta da sviluppare", submitted: "Nuova" };

export default class Revisione extends View {
  init(_props, cx) {
    this.focus = cx.focus_handle();
    this.focus.focus();
    this.load(cx);
  }

  load(cx) {
    this.data = null;
    this.error = null;
    cx.spawn(async (cx) => {
      try {
        const r = await servizi("review");
        if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() || "loopctl review non riuscito");
        this.data = JSON.parse(r.stdout);
      } catch (e) { this.error = String(e?.message ?? e); }
      cx.notify();
    });
  }

  // Se la dashboard è spenta la accende, poi la apre.
  openDashboard(cx) {
    cx.spawn(async () => {
      try {
        const r = await servizi("dashboard-open");
        if (r.code !== 0) throw new Error(r.stderr.trim());
        closeOverlay(props().overlay);
      } catch (e) { notify({ title: "Dashboard non aperta", body: String(e?.message ?? e), level: "error" }); }
    });
  }

  button(id, t, label, onClick, primary = false) {
    return h_flex().id(id).h(28).px(12).items_center().rounded(6).flex_none().text_size(12)
      .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .border_1().border_color(t.border).hover((s) => s.bg(primary ? t.accent : t.hover))
      .on_click((_e, cx) => onClick(cx)).child(label);
  }

  render() {
    const t = theme();
    const items = this.data?.items ?? [];
    const waiting = this.data?.awaiting_platform ?? 0;
    let body;
    if (this.error) body = div().text_color(t.blocked).child(this.error);
    else if (!this.data) body = div().text_color(t.dim).child("Carico le richieste…");
    else if (!items.length) body = div().text_color(t.dim).child("Nessuna richiesta da provare o da rilasciare.");
    else body = v_flex().id("revisione-list").flex_1().min_h(0).gap(6).overflow_y_scrollbar().children(items.map((x) =>
      h_flex().px(10).py(8).gap(10).items_center().rounded(8).bg(t.raised).flex_none()
        .child(div().w(44).flex_none().text_color(t.dim).child(`R-${x.number}`))
        .child(div().flex_1().min_w(0).text_color(t.foreground).child(x.public_title || "Senza titolo"))
        .child(div().flex_none().text_size(11.5).text_color(x.status === "in_review" ? t.blocked : t.muted).child(LABELS[x.status] ?? x.status))));
    return v_flex().id("revisione").size_full().p(16).gap(12).bg(t.popover).text_size(13)
      .track_focus(this.focus)
      .on_key_down((e, cx) => {
        if (e.key === "enter") this.openDashboard(cx);
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.stop_propagation();
      })
      .child(h_flex().items_center()
        .child(div().flex_1().text_size(15).text_color(t.foreground).child("Revisione"))
        .child(div().text_size(11).text_color(t.dim).child("Invio apre la dashboard · Esc")))
      .child(body)
      .when(waiting > 0, (el) => el.child(div().text_color(t.muted).child(`${waiting} in attesa di una decisione sulla piattaforma.`)))
      .when(Boolean(this.error) || !items.length, (el) => el.child(div().flex_1()))
      .child(h_flex().gap(8).flex_none()
        .child(this.button("open", t, "Apri dashboard", (cx) => this.openDashboard(cx), true))
        .child(this.button("reload", t, "Aggiorna", (cx) => { this.load(cx); cx.notify(); })));
  }
}
