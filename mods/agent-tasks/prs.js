// PR e CI del repo GitHub del progetto, letti con gh.
// La "CI completa" è quella che parte con un'etichetta (es. ci-completa su AI-Lab):
// presa da .agents/config.json "ciFullLabel", altrimenti cercata tra le etichette del repo.

import { exec } from "herdr";

let ghPath = null;
export async function gh(cwd, args, opts = {}) {
  if (!ghPath) {
    const r = await exec("/bin/zsh", ["-lc", "command -v gh"]).catch(() => null);
    ghPath = r?.code === 0 ? r.stdout.trim() : "gh";
  }
  return exec(ghPath, args, { cwd, timeout: 60000, ...opts }).catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
}

const FAIL = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);
const SKIP = new Set(["SKIPPED", "NEUTRAL"]);

// statusCheckRollup → { total, done, failed: [{name, url}], pending, state: ok|fail|pending|none }
export function summarizeChecks(rollup) {
  const byName = new Map();
  for (const c of rollup ?? []) byName.set(c.name ?? c.context, c); // l'ultima esecuzione vince
  const failed = [];
  let total = 0, done = 0, pending = 0;
  for (const [name, c] of byName) {
    const concl = c.conclusion ?? (c.__typename === "StatusContext" ? c.state : null);
    if (SKIP.has(concl)) continue;
    total++;
    const finished = c.__typename === "StatusContext" ? !["PENDING", "EXPECTED"].includes(c.state) : c.status === "COMPLETED";
    if (!finished) { pending++; continue; }
    done++;
    if (FAIL.has(concl)) failed.push({ name, url: c.detailsUrl ?? c.targetUrl ?? null });
  }
  const state = total === 0 ? "none" : failed.length ? "fail" : pending ? "pending" : "ok";
  return { total, done, failed, pending, state };
}

export function prState(pr, fullLabel) {
  const checks = summarizeChecks(pr.statusCheckRollup);
  const labels = (pr.labels ?? []).map((l) => l.name);
  const full = fullLabel ? labels.includes(fullLabel) : null; // null = il repo non ha una CI completa
  const review = { APPROVED: "approvata", CHANGES_REQUESTED: "modifiche richieste", REVIEW_REQUIRED: "review: attesa" }[pr.reviewDecision] ?? null;
  const conflicts = pr.mergeable === "CONFLICTING";
  const ready = !pr.isDraft && !conflicts && checks.state === "ok" && full !== false && pr.reviewDecision !== "CHANGES_REQUESTED" && pr.reviewDecision !== "REVIEW_REQUIRED";
  // Per gli avvisi: un solo stato riassuntivo.
  const overall = checks.state === "fail" ? "fail" : checks.state === "pending" ? "pending" : ready ? "ready" : checks.state;
  return { checks, full, review, conflicts, ready, overall };
}

const runIdOf = (url) => /\/actions\/runs\/(\d+)/.exec(url ?? "")?.[1] ?? null;

// Ultime righe del log dei job falliti (per il messaggio di "Correggi").
export async function failedLog(cwd, failed, lines = 60) {
  const ids = [...new Set(failed.map((f) => runIdOf(f.url)).filter(Boolean))].slice(0, 2);
  const out = [];
  for (const id of ids) {
    const r = await gh(cwd, ["run", "view", id, "--log-failed"], { timeout: 90000 });
    if (r.code !== 0) continue;
    const text = r.stdout.split("\n").map((l) => l.replace(/^[^\t]*\t[^\t]*\t\S+Z /, "")).filter((l) => l.trim());
    out.push(text.slice(-lines).join("\n"));
  }
  return out.join("\n\n");
}

export async function loadRepo(cwd, cfg = {}) {
  const view = await gh(cwd, ["repo", "view", "--json", "nameWithOwner,defaultBranchRef,url"]);
  if (view.code !== 0) return { error: (view.stderr || "").trim() || "gh non trova un repo GitHub qui" };
  const repo = JSON.parse(view.stdout);
  let fullLabel = cfg.ciFullLabel ?? null;
  if (fullLabel === null || fullLabel === undefined) {
    const l = await gh(cwd, ["label", "list", "--limit", "200", "--json", "name"]);
    const names = l.code === 0 ? JSON.parse(l.stdout).map((x) => x.name) : [];
    fullLabel = names.find((n) => /^ci[-_ ](completa|full)$/i.test(n)) ?? null;
  }
  const me = await gh(cwd, ["api", "user", "-q", ".login"]);
  return { name: repo.nameWithOwner, url: repo.url, base: repo.defaultBranchRef?.name ?? "main", fullLabel: fullLabel || null, me: me.code === 0 ? me.stdout.trim() : null };
}

const PR_FIELDS = "number,title,headRefName,isDraft,reviewDecision,labels,statusCheckRollup,updatedAt,url,author,mergeable";
export async function loadPrs(cwd, repo) {
  const r = await gh(cwd, ["pr", "list", "--state", "open", "--limit", "30", "--json", PR_FIELDS]);
  if (r.code !== 0) return { error: (r.stderr || "").trim() || "gh pr list non riuscito" };
  const prs = JSON.parse(r.stdout).map((pr) => ({ ...pr, st: prState(pr, repo.fullLabel), mine: pr.author?.login === repo.me }));
  prs.sort((a, b) => (b.mine - a.mine) || b.updatedAt.localeCompare(a.updatedAt));
  const runs = await gh(cwd, ["run", "list", "--branch", repo.base, "--limit", "1", "--json", "status,conclusion,updatedAt,workflowName,url"]);
  const baseRun = runs.code === 0 ? JSON.parse(runs.stdout)[0] ?? null : null;
  return { prs, baseRun };
}
