#!/usr/bin/env node
// Copia un testo Markdown negli appunti come testo formattato (HTML) + testo semplice,
// così incollato in Teams, Outlook, Word o Google Docs tiene titoli, grassetti, elenchi,
// tabelle e blocchi di codice. I link a file locali diventano testo (chi riceve non li può aprire).
//
// Uso: node copy-rich.mjs <file.md>        (oppure: node copy-rich.mjs --html <file.md> per stampare l'HTML)
// macOS: appunti via NSPasteboard (osascript JXA). Altrove: solo testo semplice.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Testo in linea: codice, link, grassetto, corsivo, barrato.
function inline(text) {
  const codes = [];
  let s = text.replace(/`([^`]+)`/g, (_m, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  s = esc(s);
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_m, alt) => alt); // immagini: solo il testo alternativo
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, (_m, label, url) =>
    /^(https?|mailto):/i.test(url) ? `<a href="${url}">${label}</a>` : label);
  s = s.replace(/&lt;(https?:\/\/[^\s&]+)&gt;/g, (_m, u) => `<a href="${u}">${u}</a>`);
  s = s.replace(/\*\*(.+?)\*\*|__(.+?)__/g, (_m, a, b) => `<strong>${a ?? b}</strong>`);
  s = s.replace(/(^|[^*\w])\*(?!\s)(.+?)\*(?!\w)/g, "$1<em>$2</em>").replace(/(^|[^_\w])_(?!\s)(.+?)_(?!\w)/g, "$1<em>$2</em>");
  s = s.replace(/~~(.+?)~~/g, "<s>$1</s>");
  return s.replace(/\u0000(\d+)\u0000/g, (_m, i) => `<code style="font-family:Menlo,Consolas,monospace;background:#f2f2f2;padding:1px 4px;border-radius:3px">${esc(codes[+i])}</code>`);
}

const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const FENCE = /^\s*(```+|~~~+)\s*([\w+-]*)/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const cells = (l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

export function toHtml(md) {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let i = 0;
  const para = [];
  const flush = () => { if (para.length) { out.push(`<p>${inline(para.join(" "))}</p>`); para.length = 0; } };

  while (i < lines.length) {
    const line = lines[i];
    const fence = FENCE.exec(line);
    if (fence) {
      flush();
      const close = fence[1][0];
      const body = [];
      for (i++; i < lines.length && !new RegExp(`^\\s*${close === "`" ? "```" : "~~~"}`).test(lines[i]); i++) body.push(lines[i]);
      i++;
      out.push(`<pre style="font-family:Menlo,Consolas,monospace;background:#f2f2f2;padding:8px;border-radius:4px"><code>${esc(body.join("\n"))}</code></pre>`);
      continue;
    }
    if (!line.trim()) { flush(); i++; continue; }
    const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) { flush(); out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); i++; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); out.push("<hr>"); i++; continue; }
    if (line.includes("|") && TABLE_SEP.test(lines[i + 1] ?? "")) {
      flush();
      const td = "border:1px solid #bbb;padding:4px 8px;text-align:left";
      const head = cells(line).map((c) => `<th style="${td};background:#f2f2f2">${inline(c)}</th>`).join("");
      const rows = [];
      for (i += 2; i < lines.length && lines[i].includes("|") && lines[i].trim(); i++) rows.push(`<tr>${cells(lines[i]).map((c) => `<td style="${td}">${inline(c)}</td>`).join("")}</tr>`);
      out.push(`<table style="border-collapse:collapse"><thead><tr>${head}</tr></thead><tbody>${rows.join("")}</tbody></table>`);
      continue;
    }
    if (/^\s*>/.test(line)) {
      flush();
      const q = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) q.push(lines[i].replace(/^\s*>\s?/, ""));
      out.push(`<blockquote style="border-left:3px solid #bbb;margin:0;padding-left:10px">${toHtml(q.join("\n"))}</blockquote>`);
      continue;
    }
    if (LIST.test(line)) {
      flush();
      const stack = []; // { indent, tag }
      let liOpen = [];
      for (; i < lines.length; i++) {
        const l = lines[i];
        const m = LIST.exec(l);
        if (!m) {
          if (!l.trim()) { if (LIST.test(lines[i + 1] ?? "") || /^\s{2,}\S/.test(lines[i + 1] ?? "")) continue; break; }
          if (/^\s{2,}\S/.test(l) && stack.length) { out.push(" " + inline(l.trim())); continue; } // seguito della voce
          break;
        }
        const indent = m[1].replace(/\t/g, "    ").length;
        const tag = /\d/.test(m[2]) ? "ol" : "ul";
        while (stack.length && indent < stack[stack.length - 1].indent) { out.push("</li>"); out.push(`</${stack.pop().tag}>`); liOpen.pop(); }
        const top = stack[stack.length - 1];
        if (!top || indent > top.indent) { stack.push({ indent, tag }); liOpen.push(false); out.push(`<${tag}>`); }
        else if (top.tag !== tag) { out.push("</li>", `</${stack.pop().tag}>`); stack.push({ indent, tag }); out.push(`<${tag}>`); liOpen[liOpen.length - 1] = false; }
        if (liOpen[liOpen.length - 1]) out.push("</li>");
        const task = /^\[([ xX])\]\s+(.*)$/.exec(m[3]);
        out.push(`<li>${task ? (task[1] === " " ? "☐ " : "☑ ") + inline(task[2]) : inline(m[3])}`);
        liOpen[liOpen.length - 1] = true;
      }
      while (stack.length) { out.push("</li>"); out.push(`</${stack.pop().tag}>`); }
      continue;
    }
    para.push(line.trim());
    i++;
  }
  flush();
  return out.join("\n");
}

// Testo semplice per chi incolla dove l'HTML non c'è: il Markdown senza i link a file locali.
const plain = (md) => md.replace(/\[([^\]]+)\]\((?!https?:|mailto:)[^)]+\)/g, "$1");

function copyMac(html, text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-copy-"));
  const h = path.join(dir, "c.html"), t = path.join(dir, "c.txt");
  fs.writeFileSync(h, `<meta charset="utf-8"><div style="font-family:-apple-system,'Segoe UI',sans-serif;font-size:14px">${html}</div>`);
  fs.writeFileSync(t, text);
  const jxa = `function run(argv) {
    ObjC.import("AppKit");
    const read = (p) => $.NSString.stringWithContentsOfFileEncodingError(p, $.NSUTF8StringEncoding, null);
    const pb = $.NSPasteboard.generalPasteboard;
    pb.clearContents;
    pb.setStringForType(read(argv[0]), "public.html");
    pb.setStringForType(read(argv[1]), "public.utf8-plain-text");
    return "ok";
  }`;
  const r = spawnSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", jxa, h, t], { encoding: "utf8" });
  fs.rmSync(dir, { recursive: true, force: true });
  if (r.status !== 0) throw new Error(r.stderr || "osascript non riuscito");
}

const args = process.argv.slice(2);
const onlyHtml = args[0] === "--html";
const file = onlyHtml ? args[1] : args[0];
if (!file) { console.error("Uso: node copy-rich.mjs [--html] <file.md>"); process.exit(1); }
const md = fs.readFileSync(file, "utf8");
const html = toHtml(md);
if (onlyHtml) { process.stdout.write(html + "\n"); process.exit(0); }
try {
  if (process.platform === "darwin") copyMac(html, plain(md));
  else spawnSync(process.platform === "win32" ? "clip" : "xclip", process.platform === "win32" ? [] : ["-selection", "clipboard"], { input: plain(md) });
  console.log(JSON.stringify({ ok: true, rich: process.platform === "darwin" }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String(e.message ?? e) }));
  process.exit(1);
}
