#!/usr/bin/env node
// Stato e avvio dei servizi locali usati dai mod "rapidi" e "revisione".
// Configurazione: rapidi.json accanto a harness/ (vedi examples/rapidi.json).
//
// Uso: node servizi.mjs status
//      node servizi.mjs review              richieste di request-loop (JSON di loopctl)
//      node servizi.mjs dashboard-open      la accende se è spenta, poi la apre
//      node servizi.mjs dashboard-restart   rifiutato durante un rilascio
//      node servizi.mjs loop-now            un giro di request-loop adesso
//      node servizi.mjs docker-start
//      node servizi.mjs swap <numero>       passa a un account di Claude Swap
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const home = os.homedir();
const expand = (p) => (p?.startsWith("~/") ? path.join(home, p.slice(2)) : p);
const cfgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "rapidi.json");
const fail = (msg) => { process.stderr.write(msg + "\n"); process.exit(1); };
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")); } catch (e) { fail(`rapidi.json mancante o non valido: ${e.message}`); }
for (const k of ["project", "loopctl", "dashboardApp"]) cfg[k] = expand(cfg[k]);

const sh = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 25000, ...opts });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? r.error?.message ?? "").trim() };
};
const must = (r, msg) => { if (!r.ok) fail(`${msg}${r.err ? `: ${r.err.split("\n").pop()}` : ""}`); return r; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const knock = (port, host) => new Promise((resolve) => {
  const s = net.connect({ port, host });
  const end = (v) => { s.destroy(); resolve(v); };
  s.setTimeout(1000, () => end(false));
  s.once("connect", () => end(true)).once("error", () => end(false));
});
const portUp = async (port) => (await knock(port, "127.0.0.1")) || (await knock(port, "::1"));

const domain = `gui/${process.getuid()}`;
const loaded = (label) => sh("launchctl", ["print", `${domain}/${label}`]).ok;
const releasing = () => sh("pgrep", ["-f", "loopctl\\.py release"]).ok;
const loopctl = (...args) => sh("python3", [cfg.loopctl, ...args], { cwd: cfg.project });

function swapStatus() {
  const r = sh("cswap", ["list", "--json"]);
  let data;
  try { data = JSON.parse(r.out); } catch { return null; }
  return {
    auto: sh("pgrep", ["-f", "cswap auto"]).ok,
    // Niente email: alias oppure numero.
    accounts: (data.accounts ?? []).map((a) => {
      const u = a.usage ?? a.lastGoodUsage ?? {};
      return { number: a.number, name: a.alias || `Account ${a.number}`, active: a.active, plan: a.plan?.label ?? null, h5: u.fiveHour?.pct ?? null, d7: u.sevenDay?.pct ?? null };
    }),
  };
}

// Consumo di Gemini in percentuale, come per Claude (agy dà quanto resta).
function geminiUsage() {
  const r = sh("agy", ["usage", "--json"], { timeout: 12000 });
  try {
    const g = JSON.parse(r.out).command.data.groups.find((x) => /gemini/i.test(x.name));
    const of = (w) => {
      const b = g.buckets.find((x) => x.window === w);
      return b ? { used: Math.round((1 - b.remaining_fraction) * 100), reset: b.reset_time ?? null } : null;
    };
    return { h5: of("5h"), d7: of("weekly") };
  } catch { return null; }
}

async function dashboardUp(restart = false) {
  if (!restart && (await portUp(cfg.dashboardPort))) return;
  if (loaded(cfg.dashboardLabel)) must(sh("launchctl", ["kickstart", ...(restart ? ["-k"] : []), `${domain}/${cfg.dashboardLabel}`]), "La dashboard non parte");
  else {
    const plist = path.join(home, "Library/LaunchAgents", `${cfg.dashboardLabel}.plist`);
    if (!fs.existsSync(plist)) fail("La dashboard non è installata: lancia «loopctl install» nel progetto.");
    must(sh("launchctl", ["bootstrap", domain, plist]), "La dashboard non parte");
  }
  for (let i = 0; i < 30; i++) { await sleep(500); if (await portUp(cfg.dashboardPort)) return; }
  fail("La dashboard non risponde: guarda ~/Library/Logs/request-loop/dashboard.log");
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === "status") {
  const url = cfg.dev?.url ? new URL(cfg.dev.url) : null;
  const [dashboard, dev] = await Promise.all([portUp(cfg.dashboardPort), url ? portUp(Number(url.port || 80)) : false]);
  console.log(JSON.stringify({
    project: cfg.project, dashboard, releasing: releasing(), loop: loaded(cfg.nightlyLabel),
    docker: sh("docker", ["info", "--format", "ok"], { timeout: 6000 }).ok,
    dev: cfg.dev ? { ...cfg.dev, up: dev } : null, swap: swapStatus(), gemini: geminiUsage(),
  }));
} else if (cmd === "review") {
  console.log(must(loopctl("review"), "Richieste non lette").out);
} else if (cmd === "dashboard-open") {
  await dashboardUp();
  if (cfg.dashboardApp && fs.existsSync(cfg.dashboardApp)) must(sh("open", [cfg.dashboardApp]), "Dashboard non aperta");
  else must(sh("open", [must(loopctl("dashboard", "--url"), "Link della dashboard non letto").out]), "Dashboard non aperta");
} else if (cmd === "dashboard-restart") {
  if (releasing()) fail("C'è un rilascio in corso: riavviare la dashboard lo interromperebbe.");
  await dashboardUp(true);
} else if (cmd === "loop-now") {
  if (!loaded(cfg.nightlyLabel)) fail("Il giro automatico non è installato: lancia «loopctl install» nel progetto.");
  must(sh("launchctl", ["kickstart", `${domain}/${cfg.nightlyLabel}`]), "Il giro non parte");
} else if (cmd === "docker-start") {
  must(sh("open", ["-a", "Docker"]), "Docker non parte");
} else if (cmd === "swap") {
  if (!/^\d+$/.test(arg ?? "")) fail("Serve il numero dell'account.");
  must(sh("cswap", ["switch", arg]), "Cambio di account non riuscito");
} else fail("Comando sconosciuto.");
