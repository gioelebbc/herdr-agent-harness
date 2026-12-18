#!/usr/bin/env node
// Elenco dei modelli per la chat: Claude (alias fissi), Gemini (`agy models`), Codex (`codex debug models`).
// Uso: node models.mjs <file.json>  → scrive { at, claude: [...], gemini: [...], codex: [...] }
// Ogni modello: { id, name, efforts: [livelli], variants?: { livello: id } }.
// Per Gemini l'effort fa parte del nome (gemini-4-neon-high): un modello = una famiglia con le sue varianti.

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const CLAUDE_MODELS = [
  { id: "fable", name: "Fable", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "opus", name: "Opus", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "sonnet", name: "Sonnet", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "haiku", name: "Haiku", efforts: [] },
];

const EFFORT_ORDER = ["none", "low", "medium", "high", "xhigh", "max", "ultra"];
const byEffort = (a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b);

// Righe "id<TAB>Nome (Livello)" di `agy models`.
export function parseAgyModels(text) {
  const families = new Map();
  for (const line of String(text ?? "").split("\n")) {
    const m = line.match(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s+(.+?)\s*$/);
    if (!m || !/^gemini/i.test(m[1])) continue;
    const [, id, label] = m;
    const lv = label.match(/^(.*?)\s*\((none|low|medium|high|xhigh|max)\)\s*$/i);
    const name = lv ? lv[1].trim() : label.trim();
    if (!/^gemini/i.test(name)) continue; // es. "Orchestrator": non è un modello da scegliere
    const effort = lv ? lv[2].toLowerCase() : null;
    if (!families.has(name)) families.set(name, { id: name, name, efforts: [], variants: {} });
    const f = families.get(name);
    if (effort) {
      if (!f.variants[effort]) { f.variants[effort] = id; f.efforts.push(effort); }
    } else {
      f.variants.default = id;
    }
  }
  return [...families.values()].map((f) => ({ ...f, efforts: f.efforts.sort(byEffort) }));
}

// JSON di `codex debug models`: solo quelli visibili nel selettore di Codex.
export function parseCodexModels(text) {
  let data;
  try { data = JSON.parse(String(text ?? "")); } catch { return []; }
  const list = Array.isArray(data) ? data : (data?.models ?? []);
  return list
    .filter((m) => m && (m.slug || m.id) && (m.visibility ?? "list") === "list")
    .map((m) => ({
      id: m.slug ?? m.id,
      name: m.display_name ?? m.slug ?? m.id,
      efforts: (m.supported_reasoning_levels ?? [])
        .map((x) => (typeof x === "string" ? x : x?.effort))
        .filter((e) => EFFORT_ORDER.includes(e))
        .sort(byEffort),
    }));
}

// Id da passare alla CLI per un modello e un effort (Gemini: la variante giusta).
export function resolveModelId(entry, effort) {
  if (!entry) return null;
  if (!entry.variants) return entry.id;
  const v = entry.variants;
  return v[effort] ?? v.high ?? v.default ?? Object.values(v)[0] ?? null;
}

function run(cmd, argv, { timeoutMs = 45000 } = {}) {
  return new Promise((resolve) => {
    let out = "";
    let child;
    try {
      child = spawn(cmd, argv, { stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      resolve("");
      return;
    }
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", () => { clearTimeout(timer); resolve(""); });
    child.on("close", () => { clearTimeout(timer); resolve(out); });
  });
}

function programRun(home, key, fallback) {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(home, "programs.json"), "utf8"));
    const r = p?.programs?.[key]?.run;
    if (Array.isArray(r) && r.length) return r;
  } catch {}
  return [fallback];
}

async function main() {
  const out = process.argv[2];
  if (!out) {
    console.error("uso: node models.mjs <file.json>");
    process.exit(2);
  }
  const home = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const [gCmd, ...gPre] = programRun(home, "gemini", "agy");
  const [cCmd, ...cPre] = programRun(home, "codex", "codex");
  const [geminiText, codexText] = await Promise.all([
    run(gCmd, [...gPre, "models"]),
    run(cCmd, [...cPre, "debug", "models"]),
  ]);
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(out, "utf8")); } catch {}
  const gemini = parseAgyModels(geminiText);
  const codex = parseCodexModels(codexText);
  const data = {
    at: Date.now(),
    claude: CLAUDE_MODELS,
    // Se una CLI non risponde tengo l'elenco di prima.
    gemini: gemini.length ? gemini : (prev.gemini ?? []),
    codex: codex.length ? codex : (prev.codex ?? []),
  };
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(data, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  main().catch((e) => {
    console.error(e?.message ?? e);
    process.exit(1);
  });
}
