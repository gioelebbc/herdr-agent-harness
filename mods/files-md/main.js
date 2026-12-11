// Copia di "files" di Herdr (harness): i .md si leggono formattati, con link cliccabili e
// "Apri" per il lettore in una tab (mod plan-view). In più: "+ Carica" e il trascinamento di file
// e cartelle dal Finder, che li copiano nel progetto (su una cartella dell'albero: dentro quella).
// Tasto destro su una riga: copia percorso / relativo, cita in chat (@), Finder, apri, rinomina, cestino.
// Il resto è come l'originale.
// A lazy file browser for the focused pane's folder, with bounded read-only previews.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, TextView, InputState, Input } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, window, props, run, notify, home, pickFiles, setShared } from "herdr";

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
const under = (root, path) => `${root.endsWith("/") ? root : root + "/"}${path}`;
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const PER_FOLDER = 500, TOTAL = 5000;
const isMarkdown = (p) => /\.(md|markdown|mdx)$/i.test(p ?? "");
const dirOf = (p) => p.replace(/\/[^/]*$/, "");
const resolvePath = (base, p) => {
  const out = [];
  for (const s of (p.startsWith("/") ? p : `${base}/${p}`).split("/")) { if (!s || s === ".") continue; if (s === "..") out.pop(); else out.push(s); }
  return "/" + out.join("/");
};
// Link nel Markdown: web nel browser, .md e testo nel lettore in una tab, il resto con l'app di sistema.
async function openLink(url, baseDir, cx) {
  if (/^(https?|mailto):/i.test(url)) { cx.open_url(url); return; }
  if (url.startsWith("#")) return;
  let p = url.replace(/^file:\/\//i, "");
  try { p = decodeURIComponent(p); } catch {}
  p = p.replace(/#.*$/, "").replace(/:\d+(:\d+)?$/, "");
  if (p.startsWith("~/")) p = home() + p.slice(1);
  p = resolvePath(baseDir, p);
  const r = await exec("/bin/sh", ["-c", 'if [ -d "$1" ]; then echo dir; elif [ -f "$1" ]; then /usr/bin/file -b --mime-encoding "$1"; else echo missing; fi', "sh", p]).catch(() => null);
  const kind = (r?.stdout ?? "missing").trim();
  if (kind === "missing") { notify({ title: "File non trovato", body: p, level: "warning", timeout: 4000 }); return; }
  if (kind === "dir" || kind === "binary") { exec("/usr/bin/open", [p]); return; }
  run("tab.new", { name: p.split("/").pop(), mod: "plan-view", props: { file: p } });
}

// Copia i file (o le cartelle) in dest senza sovrascrivere: se il nome c'è già diventa "nome 2.ext".
// Stampa i nomi creati; salta ciò che sta già in quella cartella o la cartella dentro sé stessa.
const COPY = 'dest="$1"; shift; for src in "$@"; do src=${src%/}; [ -e "$src" ] || continue; '
  + 'name=${src##*/}; if [ "${src%/*}" = "$dest" ]; then echo "$name" >&2; continue; fi; '
  + 'case "$dest/" in "$src"/*) echo "$name" >&2; continue;; esac; '
  + 'base=$name; ext=""; case "$name" in ?*.*) base=${name%.*}; ext=".${name##*.}";; esac; '
  + 'out="$dest/$name"; i=2; while [ -e "$out" ] || [ -L "$out" ]; do out="$dest/$base $i$ext"; i=$((i+1)); done; '
  + '/bin/cp -Rp "$src" "$out" && printf "%s\\n" "${out##*/}"; done';

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? under(root, path) : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const { cwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      if (this.context) {
        this.saved.set(this.context.key, { folders: this.folders, file: this.file });
        this.context.watch?.pending?.cancel();
      }
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on, dirtyAt: 0 }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.show(null); this.error = null; this.limited = false;
      this.openMenu(null);
      this.loading = false;
      if (saved?.file) this.show(saved.file, cx);
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) return;
    if (context.catchUp && !context.dirtyAt) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: visiting || context.catchUp,
      allowInactive: visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        this.watch(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        if (!this.current(context)) return;
        const marks = {};
        let covered = dirtyAtListing;
        if (top?.code === 0) {
          const root = top.stdout.trim();
          const scan = await repoStatus(root, on, request, cx, () => this.context === context);
          if (!scan || !this.current(context)) return;
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) context.catchUp = true;
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[under(root, entry.slice(3))] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        } else {
          context.watchAt = Date.now();
        }
        if (!this.current(context)) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.marks = marks; this.error = null;
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  show(path, cx) {
    this.code?.release(); this.code = null; this.file = path; this.fileError = null; this.mdText = null;
    if (!path || !cx) return;
    const context = this.context, root = this.root, on = this.on;
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(under(root, path), { on });
        if (this.file !== path || !this.current(context)) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        if (isMarkdown(path)) this.mdText = text.length > 400000 ? text.slice(0, 400000) + "\n\n… (file troncato)" : text;
        const t = theme(), ext = path.includes(".") ? path.split(".").pop() : "txt";
        this.code = EditorState.new({ language: LANG[ext] ?? ext, readonly: true,
          value: text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text,
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
      } catch { if (this.file === path && this.current(context)) this.fileError = "Cannot preview this file (binary, too large, or unreadable)"; }
      finally { cx.notify(); }
    });
  }

  rows(prefix, depth, out, t) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path), mark = this.marks[under(this.root, path)];
      out.push(h_flex().id(`file-${path}`).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => entry.dir ? this.toggle(path, cx) : this.show(path, cx))
        .on_drop((e, cx) => { cx.stop_propagation(); this.dropAt = Date.now(); this.upload(e.paths, entry.dir ? path : prefix, cx); })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.openMenu(this.menu?.path === path ? null : { path, dir: entry.dir }); cx.notify(); })
        .when(this.menu?.path === path, el => el.bg(t.hover))
        .child(entry.dir ? svg(`mods/files-md/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(svg(`mods/files-md/${entry.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().child(entry.name))
        .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark))));
      if (this.menu?.path === path) out.push(this.menuStrip(depth, t));
      if (entry.dir && open) this.rows(path, depth + 1, out, t);
    }
    return out;
  }

  // Copia nel progetto i file scelti o trascinati. dest: cartella relativa alla radice ("" = radice).
  upload(paths, dest, cx) {
    if (!paths?.length) return;
    if (this.on) { notify({ title: "Caricamento non disponibile", body: "Funziona solo con le cartelle di questo Mac.", level: "warning", timeout: 4000 }); return; }
    if (!this.root) return;
    const context = this.context, target = dest ? under(this.root, dest) : this.root;
    cx.spawn(async cx => {
      try {
        const r = await exec("/bin/sh", ["-c", COPY, "carica", target, ...paths]);
        const made = r.stdout.split("\n").filter(Boolean), skipped = r.stderr.split("\n").filter(Boolean);
        if (r.code !== 0 && !made.length) throw new Error(r.stderr || "copia non riuscita");
        const where = dest || this.root.split("/").pop();
        if (made.length) notify({ title: made.length === 1 ? `Copiato in ${where}` : `Copiati ${made.length} elementi in ${where}`,
          body: made.slice(0, 5).join(", ") + (made.length > 5 ? "…" : ""), timeout: 4000 });
        if (skipped.length) notify({ title: "Già in quella cartella", body: skipped.slice(0, 5).join(", "), level: "warning", timeout: 4000 });
        if (dest && !this.folders.has(dest) && this.current(context)) this.toggle(dest, cx);
        if (this.current(context)) { context.dirtyAt = Date.now() + 1; context.catchUp = true; this.refreshIfDue(cx); }
      } catch (e) { notify({ title: "Copia non riuscita", body: String(e?.message ?? e), level: "error", timeout: 6000 }); }
      finally { cx.notify(); }
    });
  }

  async chooseFiles(cx) {
    const paths = await pickFiles({ prompt: "Copia nel progetto", multiple: true }).catch(() => null);
    if (paths?.length) this.upload(paths, "", cx);
  }

  // ---- Menu del tasto destro (una striscia di azioni sotto la riga) ----
  openMenu(menu) {
    this.menu = menu;
    this.renameInput?.release(); this.renameInput = null; this.confirmTrash = false;
  }

  menuAction(action, cx) {
    const { path, dir } = this.menu, abs = under(this.root, path);
    const done = (title, body) => notify({ title, body, timeout: 2500 });
    if (action === "abs") { cx.write_to_clipboard(abs); done("Percorso copiato", abs); }
    else if (action === "rel") { cx.write_to_clipboard(path); done("Percorso relativo copiato", path); }
    else if (action === "chat") { setShared("agent-chat.mention", { path: abs, dir, at: Date.now(), done: false }); }
    else if (action === "finder") exec("/usr/bin/open", ["-R", abs]);
    else if (action === "open") exec("/usr/bin/open", [abs]);
    else if (action === "rename") {
      this.renameInput = InputState.new({ value: path.split("/").pop() });
      this.renameInput.on("submit", (_e, cx) => this.rename(cx));
      this.renameInput.focus();
      cx.notify();
      return;
    } else if (action === "trash") {
      if (!this.confirmTrash) { this.confirmTrash = true; cx.notify(); return; }
      const context = this.context;
      cx.spawn(async cx => {
        const r = await exec("/bin/sh", ["-c", 'if [ -x /usr/bin/trash ]; then /usr/bin/trash "$1"; else mv "$1" "$HOME/.Trash/"; fi', "cestino", abs]).catch(e => ({ code: 1, stderr: String(e) }));
        if (r.code === 0) done("Spostato nel Cestino", path); else notify({ title: "Non spostato nel Cestino", body: r.stderr, level: "error", timeout: 6000 });
        if (this.current(context)) { context.dirtyAt = Date.now() + 1; context.catchUp = true; this.refreshIfDue(cx); }
        cx.notify();
      });
    }
    this.openMenu(null);
    cx.notify();
  }

  rename(cx) {
    const name = this.renameInput?.value().trim(), { path } = this.menu ?? {};
    if (!path) return;
    if (!name || name.includes("/") || name === path.split("/").pop()) { this.openMenu(null); cx.notify(); return; }
    const from = under(this.root, path), parent = path.includes("/") ? dirOf(path) : "", to = parent ? under(this.root, `${parent}/${name}`) : under(this.root, name);
    const context = this.context;
    cx.spawn(async cx => {
      const r = await exec("/bin/sh", ["-c", 'if [ -e "$2" ] || [ -L "$2" ]; then echo "Esiste già un elemento con questo nome" >&2; exit 1; fi; mv "$1" "$2"', "rinomina", from, to]).catch(e => ({ code: 1, stderr: String(e) }));
      if (r.code !== 0) { notify({ title: "Non rinominato", body: r.stderr.trim(), level: "error", timeout: 5000 }); cx.notify(); return; }
      if (this.file === path) this.show(null);
      this.openMenu(null);
      if (this.current(context)) { context.dirtyAt = Date.now() + 1; context.catchUp = true; this.refreshIfDue(cx); }
      cx.notify();
    });
  }

  menuStrip(depth, t) {
    const { dir } = this.menu, btn = (id, label, danger) => div().id("fm-" + id).flex_none().px(7).py(2).rounded(5).text_size(11)
      .text_color(danger ? t.ansi1 : t.dim).border_1().border_color(danger ? t.ansi1 : t.border).cursor_pointer()
      .hover(st => st.bg(t.hover).text_color(danger ? t.ansi1 : t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); this.menuAction(id, cx); }).child(label);
    if (this.renameInput) return h_flex().id("files-menu").flex_none().pl(8 + depth * 18 + 19).pr(8).py(4).gap(6).items_center()
      .child(div().flex_1().min_w(0).child(Input.new(this.renameInput)))
      .child(div().id("fm-ok").flex_none().px(7).py(2).rounded(5).text_size(11).text_color(t.foreground).border_1().border_color(t.border).cursor_pointer()
        .on_click((_e, cx) => { cx.stop_propagation(); this.rename(cx); }).child("Rinomina"))
      .child(div().id("fm-cancel").flex_none().px(7).py(2).rounded(5).text_size(11).text_color(t.dim).cursor_pointer()
        .on_click((_e, cx) => { cx.stop_propagation(); this.openMenu(null); cx.notify(); }).child("Annulla"));
    return h_flex().id("files-menu").flex_none().flex_wrap().pl(8 + depth * 18 + 19).pr(8).py(4).gap(5).items_center()
      .child(btn("abs", "Copia percorso"))
      .child(btn("rel", "Copia relativo"))
      .child(btn("chat", "@ Cita in chat"))
      .child(btn("finder", "Mostra nel Finder"))
      .when(!dir, el => el.child(btn("open", "Apri con l'app")))
      .child(btn("rename", "Rinomina"))
      .child(btn("trash", this.confirmTrash ? "Sicuro? Clicca di nuovo" : "Sposta nel Cestino", true));
  }

  headBtn(id, t, label, onClick) {
    return div().id(id).flex_none().px(7).py(2).rounded(5).text_size(11).text_color(t.dim).border_1().border_color(t.border)
      .cursor_pointer().hover(st => st.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(); cx.notify(); }).child(label);
  }

  render(cx) {
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = theme();
    const font = this.code ? settings() : null;
    const bare = props()?.bare === true;
    return v_flex().id("files").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .on_drop((e, cx) => { if (Date.now() - (this.dropAt ?? 0) < 300) return; this.upload(e.paths, this.file?.includes("/") ? dirOf(this.file) : "", cx); })
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .when(Boolean(this.file), el => el.child(div().id("files-back").w(20).cursor_pointer().text_color(t.muted).on_click((_e, cx) => { this.show(null); cx.notify(); }).child("←")))
        .child((bare ? div().font_medium() : div().font_semibold()).child("Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(bare ? 12.5 : 12).text_color(t.dim).child(this.file ?? this.root?.split(/[\\/]/).pop() ?? ""))
        .when(!this.file && Boolean(this.root) && !this.on, el => el.child(this.headBtn("files-upload", t, "+ Carica", () => this.chooseFiles(cx))))
        .when(this.mdText !== null && Boolean(this.file), el => el.child(this.headBtn("files-src", t, this.mdSource ? "Formattato" : "Sorgente", () => { this.mdSource = !this.mdSource; })))
        .when(Boolean(this.file) && !this.on, el => el.child(this.headBtn("files-tab", t, "Apri", () => run("tab.new", { name: this.file.split("/").pop(), mod: "plan-view", props: { file: under(this.root, this.file) } })))))
      .when(!this.file, el => el.child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6).children(this.rows("", 0, [], t))
        .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))
        .when(Boolean(this.entries.get("")?.length) && !this.on, el => el.child(div().px(8).pt(10).pb(6).text_size(11).text_color(t.dim)
          .child("Trascina qui file o cartelle per copiarli nel progetto · tasto destro su un file: copia percorso, @ cita in chat, rinomina…")))))
      .when(Boolean(this.file), el => el.child(this.mdText !== null && !this.mdSource
        ? v_flex().id("files-md").flex_1().min_h(0).overflow_y_scrollbar().px(14).py(10).text_size(13)
          .child(TextView.markdown("files-md-text", this.mdText || "_Vuoto._").selectable(true)
            .on_link_click((url, cx) => { openLink(url, dirOf(under(this.root, this.file)), cx); }))
        : this.code
        ? Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0)
        : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…")));
  }
}
