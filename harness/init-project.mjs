#!/usr/bin/env node
// Installa (o aggiorna) l'harness condiviso in un progetto.
// Uso: node init-project.mjs <cartella-progetto>
// Crea solo i file mancanti. In AGENTS.md aggiorna soltanto il blocco
// <!-- harness:start --> … <!-- harness:end -->; il resto del file resta tuo.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const tpl = path.join(here, "template");
const dir = path.resolve(process.argv[2] ?? ".");
const out = { project: dir, created: [], updated: [], kept: [] };

if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
  console.log(JSON.stringify({ error: `Cartella non trovata: ${dir}` }));
  process.exit(1);
}

const read = (p) => fs.readFileSync(p, "utf8");
const rel = (p) => path.relative(dir, p);
function write(p, text, kind) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  out[kind].push(rel(p));
}
function copyIfMissing(name) {
  const dest = path.join(dir, name);
  if (fs.existsSync(dest)) return out.kept.push(name);
  write(dest, read(path.join(tpl, name)), "created");
}

// AGENTS.md: blocco gestito + intestazione solo se il file è nuovo.
const block = read(path.join(tpl, "AGENTS.block.md")).trim();
const agentsPath = path.join(dir, "AGENTS.md");
const START = "<!-- harness:start", END = "<!-- harness:end -->";
if (!fs.existsSync(agentsPath)) {
  const header = read(path.join(tpl, "AGENTS.header.md")).replace("{{PROJECT}}", path.basename(dir));
  write(agentsPath, header + block + "\n", "created");
} else {
  const cur = read(agentsPath);
  const s = cur.indexOf(START), e = cur.indexOf(END);
  let next;
  if (s >= 0 && e > s) next = cur.slice(0, s) + block + cur.slice(e + END.length);
  else next = cur.replace(/\s*$/, "\n\n") + block + "\n";
  if (next !== cur) write(agentsPath, next, "updated");
  else out.kept.push("AGENTS.md");
}

// CLAUDE.md: importa AGENTS.md, così Claude legge le stesse regole.
const claudePath = path.join(dir, "CLAUDE.md");
if (!fs.existsSync(claudePath)) copyIfMissing("CLAUDE.md");
else {
  const cur = read(claudePath);
  if (/^@AGENTS\.md\s*$/m.test(cur)) out.kept.push("CLAUDE.md");
  else write(claudePath, cur.replace(/\s*$/, "\n\n") + "<!-- Regole condivise con gli altri agenti -->\n@AGENTS.md\n", "updated");
}

for (const name of ["CHANGELOG.md", ".agents/TASKS.md", ".agents/plans/_template.md", ".agents/config.json"]) copyIfMissing(name);

console.log(JSON.stringify(out));
