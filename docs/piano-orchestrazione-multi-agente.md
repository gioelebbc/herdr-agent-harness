# Piano Unico: Orchestrazione Multi-Agente (Claude · Codex · Gemini)

## Obiettivo
Sostituire il workflow `claude-swap` (due abbonamenti Claude) con un orchestratore unificato tra **Herdr (`herdr-agent-harness`)** e **`request-loop`** che permetta di:
1. Usare **Claude Code**, **OpenAI Codex** e **Gemini (`agy`)** in modo intercambiabile.
2. **Scegliere automaticamente l'agente col limite più basso** (`auto`) e fare **auto-swap su rate limit** senza supervisione (con opzione `waitReset` se tutti sono al limite).
3. **Preservare il contesto** nei passaggi tra agenti tramite memoria condivisa esterna (`state.md` + ledger `events.jsonl` + stato git).
4. **Far collaborare più agenti insieme** in due modalità strutturate: **Confronto** (analisi parallela + critica incrociata + sintesi) e **Builder + Reviewer** (implementazione + review incrociata sul `git diff`).
5. **Mantenere la UI di Herdr pulita** usando **menu dropdown** (Agente, Modalità lavoro, Permessi, Ruolo) invece di aggiungere nuove file di pulsanti.
6. **Garantire `request-loop` / Dashboard Revisione di Riabilio con Strada A**:
   - Dashboard (`dashboard.py`) e rilascio (`release.py`) restano 100% deterministici (zero AI).
   - **Triage** resta vincolato a **solo Claude** (rispetto dell'informativa segnalazioni di Riabilio).
   - **Build & Verify** usano il registro quote condiviso (`quota.json`) per scegliere il modello più scarico tra Claude, Codex e Gemini (con fallback su rate limit), lavorando solo sul brief tecnico senza mai leggere testi/screenshot crudi delle segnalazioni.

---

## Contratti Condivisi tra i 4 Workstream

### 1. Registro Quote Condiviso (`~/.config/herdr-app/data/agent-chat/quota.json`)
Retrocompatibile con il formato attuale di Herdr; letto e aggiornato atomicamente sia da `harness/quota.mjs` (Node) sia da `request-loop/scripts/quota.py` (Python):

```json
{
  "claude": {
    "at": 1765900000000,
    "five_hour": { "utilization": 0.42, "resetsAt": "2026-12-16T21:00:00Z", "status": "allowed" },
    "seven_day": { "utilization": 0.18, "resetsAt": "2026-12-22T00:00:00Z", "status": "allowed" },
    "blockedUntil": 0,
    "lastError": null,
    "recent": [{ "at": 1765900000000, "tokens": 12000 }]
  },
  "codex": {
    "at": 1765900000000,
    "date": "2026-12-16",
    "tokens": 45000,
    "turns": 3,
    "blockedUntil": 0,
    "lastError": null,
    "recent": [{ "at": 1765900000000, "tokens": 15000 }]
  },
  "gemini": {
    "at": 1765900000000,
    "date": "2026-12-16",
    "tokens": 80000,
    "turns": 4,
    "blockedUntil": 0,
    "lastError": null,
    "recent": [{ "at": 1765900000000, "tokens": 20000 }]
  }
}
```

**Scoring `least-used` (`pickAgent`)**:
- Filtra su `allowed` (policy del progetto / fase).
- Esclude chi ha `blockedUntil > now` (o Claude `five_hour.status === "rejected"` / `utilization >= 0.99` con `resetsAt > now`).
- Carico normalizzato `[0..1]`:
  - `claude`: se `five_hour`/`seven_day` freschi (<6h), `max(five_hour.utilization, seven_day.utilization)`; altrimenti `tokensUltima5h / 1_000_000`.
  - `codex`: `tokensUltima5h / 1_500_000`.
  - `gemini`: `tokensUltima5h / 2_000_000`.
- A parità di carico, tie-break con `fallbackOrder` (default `["claude", "codex", "gemini"]`).
- Se tutti gli agenti ammessi sono in cooldown, restituisce `{ agent: null, waitUntil: minBlockedUntil, scores }`.

### 2. Interfaccia `harness/providers.mjs`
Export richiesti:
- `SUPPORTED_AGENTS = ["claude", "codex", "gemini"]`
- `AGENT_NAMES = { claude: "Claude", codex: "Codex", gemini: "Gemini" }`
- `resolveCodexBin()` — cerca `codex` in `PATH`, `/Applications/Codex.app/Contents/Resources/codex`, oppure l'ultima estensione VS Code `~/.vscode/extensions/openai.chatgpt-*/bin/*/codex`.
- `buildInvocation({ agent, mode, prompt, session, cwd, addDirs, images, programs, noAutoPath })` → `{ cmd, argv, stdin? }`
  - `claude`: invariato rispetto al runner attuale.
  - `gemini`: invariato rispetto al runner attuale.
  - `codex`: `codex exec` (o `codex exec resume <session>` se c'è `session`) con `--json`, `-s read-only` (plan) / `-s workspace-write` (edits) / `--dangerously-bypass-approvals-and-sandbox` (auto), `--add-dir` ripetuto per ogni cartella extra, `-i` per ogni immagine allegata, `-` per leggere il prompt da stdin (evita limiti `ARG_MAX`).
- `createParser(agent, hooks)` — gestisce le righe JSONL di `claude`, `codex` (`thread.started`, `item.started`/`item.completed` per `agent_message`/`command_execution`/`file_change`/`mcp_tool_call`, `turn.completed`, `turn.failed`, `error`), `gemini` (`init`, `step_update`, `result`), invocando i callback standard `onSession`, `onTextDelta`, `onTextDone`, `onTool`, `onPlan`, `onRateLimit`, `onUsage`, `onError`, `onDone`.
- `detectRateLimit(agent, text, rawEvent)` → `{ limited: boolean, resetsAt?: number, reason?: string }` (riconosce 429, `rate_limit_event` rejected, `usage limit`, `quota exceeded`, `try again in Xm/Xh`, `resets at ...`).

### 3. Interfaccia `harness/quota.mjs`
Export richiesti:
- `DEFAULT_FALLBACK_ORDER = ["claude", "codex", "gemini"]`
- `SOFT_5H_BUDGET = { claude: 1_000_000, codex: 1_500_000, gemini: 2_000_000 }`
- `readQuota(quotaPath)` / `updateQuota(quotaPath, fn)` (scrittura atomica via temp+rename)
- `recordUsage(quotaPath, agent, { tokens, windows, now })`
- `markRateLimited(quotaPath, agent, { resetsAt, reason, defaultCooldownMs, now })`
- `isBlocked(entry, now)` / `blockedUntil(entry, now)`
- `agentLoad(entry, agent, now)` → numero `[0..1+]`
- `pickAgent(quota, { preferred, allowed, fallbackOrder, exclude, now })` → `{ agent, reason, waitUntil, scores }`

### 4. Interfaccia `harness/handoff.mjs` e `harness/runner.mjs`
- `handoff.mjs` esporta:
  - `updateLedger({ dir, cwd, events, agentNames })` → scrive `<dir>/state.md` in modo deterministico (ultimo riassunto `compact`, ultimo piano/checklist, ultimi messaggi, tool eseguiti nel turno corrente/ultimo, `git status --short` + `git diff --stat` con timeout 3s).
  - `readState(dir)` → contenuto di `<dir>/state.md` (o `""`).
  - `buildHandoffPrompt({ dir, cwd, events, fromAgent, toAgent, originalRequest, reason, interruptedTools })` → prompt completo per riprendere da dove l'agente precedente si è fermato.
  - `buildDiscussRound1Prompt(request, state)` / `buildDiscussRound2Prompt(request, ownAgent, ownAnswer, otherAnswers)` / `buildDiscussSynthesisPrompt(request, round1, round2)`
  - `buildReviewerPrompt(request, builderAgent, builderSummary, gitDiff)` / `buildFixPrompt(request, reviewerAgent, reviewFeedback)`
- `runner.mjs` accetta tutti i flag legacy + nuovi flag opzionali:
  - `--agent claude|codex|gemini|auto`
  - `--collab single|discuss|review`
  - `--allowed claude,codex,gemini`
  - `--fallback-order claude,codex,gemini`
  - `--auto-swap 0|1`
  - `--wait-reset 0|1`
  - `--collab-agents claude,codex,gemini`
  - `--images <file1>\n<file2>` (opzionale, utile per Codex `-i`)
- Nuovi eventi `events.jsonl` (retrocompatibili):
  - `{ t: "handoff", from, to, reason, blockedUntil, at }`
  - `{ t: "collab", mode, phase, round, agents, label, at }`

### 5. UI Dropdown in `mods/agent-chat/main.js` e `compact.js`
- Raggruppa i selettori della composer bar in **menu dropdown** (usando `Popup` di `gpui-base` con chiusura su Esc / selezione / toggle):
  1. **Dropdown Agente** (`Claude ▾` / `Codex ▾` / `Gemini ▾` / `Auto ▾`):
     - `Auto (meno carico)` + tutti gli agenti abilitati con icona (`claude.svg`, `codex.svg`, `gemini.svg`) e badge quota/cooldown live;
     - separatore + toggle `Auto-swap su rate limit` e `Attendi reset se tutti al limite` (salvati in `harness.json`).
  2. **Dropdown Collaborazione** (`Singolo ▾` / `Confronto ▾` / `Builder + Reviewer ▾`):
     - descrizione breve per ogni modalità;
     - quando è attivo `Confronto` o `Builder + Reviewer`, mostra i check per scegliere quali agenti partecipano.
  3. **Dropdown Permessi** (`Piano ▾` / `Modifiche ▾` / `Auto ▾`, mantiene `⇧Tab`).
  4. **Dropdown Ruolo** (mostrato solo se il progetto ha skill-ruolo, sostituisce la riga intera di pillole).
- Preserva al 100% allegati immagine (`⌘V` / `+ Immagine` / drag&drop) e ruoli da `~/.config/herdr-app/mods/agent-chat/main.js`.
- Renderizza i nuovi eventi `handoff` (card/separatore elegante) e `collab` (intestazione fase/round).

### 6. `request-loop` — Strada A (`~/Desktop/request-loop`)
- `scripts/quota.py`: legge/scrive atomicamente lo stesso `~/.config/herdr-app/data/agent-chat/quota.json` (override tramite env `HERDR_QUOTA_PATH`), implementa `pick_agent()` e `mark_rate_limited()` coerenti con `quota.mjs`.
- `scripts/agent_runner.py`: wrapper provider per `claude`, `codex`, `gemini` (costruzione comandi, permessi sicuri, rilevamento rate limit, aggiornamento `quota.json`).
- `scripts/nightly.py`:
  - Supporta configurazione `[nightly]` retrocompatibile con nuovi campi opzionali:
    - `triage_agents = ["claude"]` (default fisso a **solo Claude** per Strada A!)
    - `build_agents = ["claude", "codex", "gemini"]` (se non impostato e `multi_agent = false`, mantiene il comportamento legacy)
    - `selection = "least_used"` (default)
    - `quota_file` (default `~/.config/herdr-app/data/agent-chat/quota.json`)
  - Se l'inbox ha item `submitted`: esegue fase **triage** su `triage_agents` (solo Claude!).
  - Se l'inbox ha item `triaged` / `in_progress`: esegue fase **build + verify** scegliendo l'agente meno carico da `build_agents` (con fallback automatico su rate limit); quando l'agente non è Claude, passa SOLO il brief tecnico anonimizzato (`public_title`, `category`, `wanted_scope`, `effect`, `triage` notes — mai testo/messaggi/allegati grezzi dell'utente!).
  - Non tocca `dashboard.py` né `release.py`.

---

## Parallelizzazione degli Agenti

| Agente | Repo | File assegnati (disgiunti) |
|---|---|---|
| **Worker 1 — Providers & Quota** | `~/Desktop/herdr-agent-harness` | `harness/providers.mjs`, `harness/quota.mjs`, `harness/sessions.mjs`, `examples/programs.json`, `tests/providers-quota.test.mjs` |
| **Worker 2 — Handoff & Runner** | `~/Desktop/herdr-agent-harness` | `harness/handoff.mjs`, `harness/runner.mjs`, `tests/orchestrator.test.mjs` |
| **Worker 3 — Herdr Dropdown UI** | `~/Desktop/herdr-agent-harness` | `mods/agent-chat/compact.js`, `mods/agent-chat/main.js`, `tests/compact.test.mjs` |
| **Worker 4 — Request-Loop Strada A** | `~/Desktop/request-loop` | `scripts/quota.py`, `scripts/agent_runner.py`, `scripts/nightly.py`, `tests/test_scripts.py` |
