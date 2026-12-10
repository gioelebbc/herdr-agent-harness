#!/usr/bin/env node
// Skill e MCP condivisi tra Claude e Gemini, dentro il progetto.
//
//   Skill: fonte unica .agents/skills/<nome>/SKILL.md (Gemini la legge da lì),
//          per Claude un link .claude/skills/<nome> -> ../../.agents/skills/<nome>.
//   MCP:   fonte unica .agents/mcp.json (formato di Claude), copiata in
//          .mcp.json (Claude) e .agents/plugins/progetto/mcp_config.json (Gemini, plugin di progetto).
//   Le configurazioni globali (~/.claude, ~/.gemini/config) si leggono soltanto: valgono in tutti i progetti.
//
// Uso:
//   node agents-setup.mjs scan <cartella>
//   node agents-setup.mjs share-skill <cartella> <nome> claude|gemini
//   node agents-setup.mjs import-skill <cartella> <percorso-skill>
//   node agents-setup.mjs sync-mcp <cartella>
//   node agents-setup.mjs add-mcp <cartella> <nome> <comando-o-url> [argomenti...]
//   node agents-setup.mjs remove-mcp <cartella> <nome>
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const [cmd, folderArg, ...rest] = process.argv.slice(2);
const folder = folderArg ? fs.realpathSync(folderArg) : null;
const HOME = os.homedir();
const P = (...p) => path.join(folder, ...p);
const readJson = (f, fallback = null) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return fallback; } };
const writeJson = (f, data) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(data, null, 2) + "\n"); };
const out = (x) => process.stdout.write(JSON.stringify(x));
const fail = (msg) => { process.stderr.write(msg + "\n"); process.exit(1); };

// --- skill ---
function skillInfo(dir) {
  const text = (() => { try { return fs.readFileSync(path.join(dir, "SKILL.md"), "utf8"); } catch { return null; } })();
  if (text === null) return null;
  const fm = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
  const get = (k) => {
    const m = new RegExp(`^${k}:[ \\t]*(.*)$`, "m").exec(fm);
    if (!m) return null;
    let v = m[1].trim();
    if (/^[>|][-+]?$/.test(v) || v === "") { // valore su più righe (YAML > o |)
      const after = fm.slice(m.index + m[0].length + 1).split("\n");
      const lines = [];
      for (const l of after) { if (/^\s+\S/.test(l)) lines.push(l.trim()); else if (l.trim()) break; }
      v = lines.join(" ");
    }
    return v.replace(/^["']|["']$/g, "") || null;
  };
  return { name: get("name"), description: get("description") };
}
const listDirs = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => e.name); } catch { return []; } };

function scanSkills() {
  const names = new Set([...listDirs(P(".agents/skills")), ...listDirs(P(".claude/skills"))]);
  const skills = [];
  for (const name of [...names].sort()) {
    const g = P(".agents/skills", name), c = P(".claude/skills", name);
    const gInfo = skillInfo(g);
    let claude = null; // "link" (alla fonte condivisa) | "dir" (solo Claude) | "broken" | "other-link"
    try {
      const st = fs.lstatSync(c);
      if (st.isSymbolicLink()) {
        const target = path.resolve(path.dirname(c), fs.readlinkSync(c));
        claude = !fs.existsSync(target) ? "broken" : fs.realpathSync(target) === (fs.existsSync(g) ? fs.realpathSync(g) : null) ? "link" : "other-link";
      } else if (st.isDirectory()) claude = "dir";
    } catch {}
    const info = gInfo ?? skillInfo(c) ?? {};
    skills.push({ name, description: info.description ?? "", gemini: Boolean(gInfo), claude });
  }
  return skills;
}

function shareSkill(name, to) {
  const g = P(".agents/skills", name), c = P(".claude/skills", name);
  if (to === "claude") {
    if (!skillInfo(g)) fail(`Non trovo .agents/skills/${name}/SKILL.md`);
    try { const st = fs.lstatSync(c); if (st.isSymbolicLink()) fs.unlinkSync(c); else fail(`.claude/skills/${name} esiste già come cartella: spostala prima.`); } catch (e) { if (e.code !== "ENOENT") throw e; }
    fs.mkdirSync(P(".claude/skills"), { recursive: true });
    fs.symlinkSync(path.join("..", "..", ".agents", "skills", name), c);
  } else if (to === "gemini") {
    // Skill solo di Claude: la sposto nella fonte condivisa e lascio a Claude un link.
    const st = fs.lstatSync(c);
    if (!st.isDirectory() || st.isSymbolicLink()) fail(`.claude/skills/${name} non è una cartella`);
    if (fs.existsSync(g)) fail(`.agents/skills/${name} esiste già`);
    fs.mkdirSync(P(".agents/skills"), { recursive: true });
    fs.renameSync(c, g);
    fs.symlinkSync(path.join("..", "..", ".agents", "skills", name), c);
  } else fail("destinazione: claude o gemini");
}

// Copia una skill globale (o di un altro progetto) nella fonte condivisa del progetto, e la collega per Claude.
function importSkill(src) {
  const real = fs.realpathSync(src);
  if (!skillInfo(real)) fail("Non è una skill (manca SKILL.md)");
  const name = path.basename(real);
  const g = P(".agents/skills", name);
  if (fs.existsSync(g)) fail(`.agents/skills/${name} esiste già`);
  fs.mkdirSync(P(".agents/skills"), { recursive: true });
  fs.cpSync(real, g, { recursive: true, dereference: true });
  if (!fs.existsSync(P(".claude/skills", name))) shareSkill(name, "claude");
  return name;
}

// --- MCP ---
const SOURCE = () => P(".agents/mcp.json");
const CLAUDE = () => P(".mcp.json");
const GEMINI = () => P(".agents/plugins/progetto/mcp_config.json");
const servers = (f) => readJson(f, {})?.mcpServers ?? {};
// Formato comune (quello di Claude) <-> formato di Gemini.
const toGemini = (s) => (s.url || s.type === "http" || s.type === "sse")
  ? Object.fromEntries(Object.entries({ url: s.url, headers: s.headers }).filter(([, v]) => v !== undefined))
  : Object.fromEntries(Object.entries({ command: s.command, args: s.args, env: s.env }).filter(([, v]) => v !== undefined));
const fromGemini = (s) => (s.url || s.serverUrl)
  ? Object.fromEntries(Object.entries({ type: "http", url: s.url ?? s.serverUrl, headers: s.headers }).filter(([, v]) => v !== undefined))
  : Object.fromEntries(Object.entries({ command: s.command, args: s.args, env: s.env }).filter(([, v]) => v !== undefined));
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const describe = (s) => s.url ? s.url : [s.command, ...(s.args ?? [])].join(" ");

function scanMcp() {
  const src = servers(SOURCE()), cl = servers(CLAUDE()), ge = servers(GEMINI());
  const names = [...new Set([...Object.keys(src), ...Object.keys(cl), ...Object.keys(ge)])].sort();
  return names.map((name) => {
    const s = src[name] ?? cl[name] ?? (ge[name] ? fromGemini(ge[name]) : null);
    return {
      name, what: describe(s), kind: s.url ? "http" : "stdio",
      source: Boolean(src[name]),
      claude: !cl[name] ? null : same(cl[name], s) ? "ok" : "diverso",
      gemini: !ge[name] ? null : same(ge[name], toGemini(s)) ? "ok" : "diverso",
      env: Object.keys(s.env ?? {}),
    };
  });
}

// Unione: la fonte vince, poi .mcp.json, poi il plugin di Gemini. Poi riscrive tutti e tre.
function syncMcp() {
  const src = servers(SOURCE()), cl = servers(CLAUDE()), ge = servers(GEMINI());
  const merged = {};
  for (const [k, v] of Object.entries(ge)) merged[k] = fromGemini(v);
  for (const [k, v] of Object.entries(cl)) merged[k] = v;
  for (const [k, v] of Object.entries(src)) merged[k] = v;
  writeAll(merged);
}
function writeAll(merged) {
  writeJson(SOURCE(), { mcpServers: merged });
  const claudeFile = readJson(CLAUDE(), {}) ?? {};
  writeJson(CLAUDE(), { ...claudeFile, mcpServers: merged });
  if (!fs.existsSync(P(".agents/plugins/progetto/plugin.json"))) writeJson(P(".agents/plugins/progetto/plugin.json"), { name: "progetto" });
  writeJson(GEMINI(), { mcpServers: Object.fromEntries(Object.entries(merged).map(([k, v]) => [k, toGemini(v)])) });
}

// --- globali (solo lettura) ---
function scanGlobal() {
  const claudeSkills = listDirs(path.join(HOME, ".claude/skills")).filter((n) => skillInfo(path.join(HOME, ".claude/skills", n)))
    .map((n) => ({ name: n, path: path.join(HOME, ".claude/skills", n) }));
  const settings = readJson(path.join(HOME, ".claude/settings.json"), {}) ?? {};
  const claudeJson = readJson(path.join(HOME, ".claude.json"), {}) ?? {};
  const claudeLocal = Object.keys(claudeJson.projects?.[folder]?.mcpServers ?? {});
  const geminiSkills = listDirs(path.join(HOME, ".gemini/config/skills")).filter((n) => skillInfo(path.join(HOME, ".gemini/config/skills", n)))
    .map((n) => ({ name: n, path: path.join(HOME, ".gemini/config/skills", n) }));
  const gcfg = readJson(path.join(HOME, ".gemini/config/config.json"), {}) ?? {};
  return {
    claude: {
      skills: claudeSkills,
      plugins: Object.entries(settings.enabledPlugins ?? {}).filter(([, on]) => on).map(([k]) => k.split("@")[0]),
      mcp: Object.keys(claudeJson.mcpServers ?? {}),
      mcpLocal: claudeLocal, // MCP "local" di Claude per questa cartella: solo tuoi, non nel repo
    },
    gemini: {
      skills: geminiSkills,
      plugins: Object.entries(gcfg.plugins ?? {}).filter(([, v]) => v?.enabled !== false).map(([k]) => k),
      mcp: Object.keys(servers(path.join(HOME, ".gemini/config/mcp_config.json"))),
    },
  };
}

// Regole condivise: il blocco harness di AGENTS.md è uguale a quello del template?
function rulesState() {
  const tpl = (() => { try { return fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "template/AGENTS.block.md"), "utf8").trim(); } catch { return null; } })();
  const agents = (() => { try { return fs.readFileSync(P("AGENTS.md"), "utf8"); } catch { return null; } })();
  if (agents === null) return "missing";
  const block = /<!-- harness:start[\s\S]*?<!-- harness:end -->/.exec(agents)?.[0]?.trim();
  if (!block) return "missing";
  return tpl && block !== tpl ? "outdated" : "ok";
}

switch (cmd) {
  case "scan": out({ folder, skills: scanSkills(), mcp: scanMcp(), global: scanGlobal(), rules: rulesState(), config: readJson(P(".agents/config.json"), {}) }); break;
  case "share-skill": shareSkill(rest[0], rest[1]); out({ ok: true }); break;
  case "import-skill": out({ ok: true, name: importSkill(rest[0]) }); break;
  case "sync-mcp": syncMcp(); out({ ok: true }); break;
  case "add-mcp": {
    const [name, target, ...args] = rest;
    if (!/^[A-Za-z0-9_.-]+$/.test(name ?? "")) fail("Nome non valido: lettere, numeri, - _ .");
    if (!target) fail("Manca il comando o l'URL");
    const merged = { ...servers(SOURCE()) };
    merged[name] = /^https?:\/\//.test(target) ? { type: "http", url: target } : { command: target, args };
    syncMcp(); // prima allinea quello che c'è già
    writeAll({ ...servers(SOURCE()), [name]: merged[name] });
    out({ ok: true });
    break;
  }
  case "remove-mcp": {
    syncMcp();
    const merged = { ...servers(SOURCE()) };
    delete merged[rest[0]];
    writeAll(merged);
    out({ ok: true });
    break;
  }
  default: fail("comando sconosciuto: " + cmd);
}
