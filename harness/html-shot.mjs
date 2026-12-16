#!/usr/bin/env node
// Screenshot di una pagina HTML intera con Chrome headless, senza dipendenze (Chrome DevTools Protocol
// via WebSocket di Node). Serve al lettore di file (plan-view) per mostrare i file .html dentro Herdr.
// Uso: node html-shot.mjs <file.html | url> <out.png> [larghezza=1440] [mobile=0]
// Stampa {"width":…, "height":…} in pixel CSS. Esce con codice 1 e un messaggio se qualcosa va storto.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [input, out, widthArg = "1440", mobileArg = "0"] = process.argv.slice(2);
if (!input || !out) { console.error("uso: html-shot.mjs <file.html|url> <out.png> [larghezza] [mobile]"); process.exit(2); }
const width = Math.max(320, Math.min(3000, Number(widthArg) || 1440));
const mobile = mobileArg === "1";
const url = /^(https?|file):/i.test(input) ? input : pathToFileURL(path.resolve(input)).href;
const MAX_H = 16000; // pagine lunghissime: taglia qui

const CHROMES = [
  process.env.HTML_SHOT_CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
].filter(Boolean);
const chrome = CHROMES.find((p) => fs.existsSync(p));
if (!chrome) { console.error("Chrome non trovato (imposta HTML_SHOT_CHROME)"); process.exit(1); }

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "html-shot-"));
const proc = spawn(chrome, [
  "--headless=new", "--disable-gpu", "--hide-scrollbars", "--mute-audio", "--no-first-run",
  "--no-default-browser-check", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });

const cleanup = () => { try { proc.kill("SIGKILL"); } catch {} try { fs.rmSync(profile, { recursive: true, force: true }); } catch {} };
const fail = (msg) => { console.error(msg); cleanup(); process.exit(1); };
const timer = setTimeout(() => fail("tempo scaduto (30 s)"), 30000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// L'indirizzo DevTools: Chrome lo scrive su stderr ("DevTools listening on ws://…").
const wsUrl = await new Promise((resolve, reject) => {
  let buf = "";
  proc.stderr.on("data", (d) => { buf += d; const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf); if (m) resolve(m[1]); });
  proc.on("exit", () => reject(new Error("Chrome si è chiuso subito")));
}).catch((e) => fail(e.message));

const port = new URL(wsUrl).port;
const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = targets.find((t) => t.type === "page");
if (!page) fail("nessuna pagina in Chrome");

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error("connessione a Chrome fallita")); }).catch((e) => fail(e.message));
let seq = 0;
const pending = new Map();
const waiters = [];
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); }
  else if (m.method) for (const w of waiters.splice(0)) if (w.method === m.method) w.resolve(m.params); else waiters.push(w);
};
const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
const once = (method) => new Promise((resolve) => waiters.push({ method, resolve }));

try {
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width, height: mobile ? 844 : 900, deviceScaleFactor: 2, mobile });
  const loaded = once("Page.loadEventFired");
  await send("Page.navigate", { url });
  await Promise.race([loaded, sleep(15000)]);
  // Font web, animazioni d'ingresso e script che disegnano dopo il load.
  await send("Runtime.evaluate", { expression: "document.fonts ? document.fonts.ready.then(() => true) : true", awaitPromise: true }).catch(() => {});
  await sleep(700);
  const m = await send("Page.getLayoutMetrics");
  const size = m.cssContentSize ?? m.contentSize;
  const w = Math.ceil(Math.max(width, Math.min(size.width, 3000)));
  const h = Math.ceil(Math.min(Math.max(size.height, 200), MAX_H));
  const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width: w, height: h, scale: 1 } });
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, Buffer.from(shot.data, "base64"));
  console.log(JSON.stringify({ width: w, height: h, cut: size.height > MAX_H }));
} catch (e) {
  fail(String(e?.message ?? e));
}
clearTimeout(timer);
ws.close();
cleanup();
process.exit(0);
