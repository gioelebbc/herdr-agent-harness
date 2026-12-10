<!-- harness:start · gestito da Herdr harness, viene aggiornato in automatico: scrivi le tue regole fuori da questo blocco -->
## Lavoro condiviso tra agenti (Claude, Gemini)

Su questo progetto lavorano più agenti, anche in momenti diversi. Questi file sono la memoria condivisa: leggili prima di iniziare e tienili aggiornati.

| File | A cosa serve |
|---|---|
| `AGENTS.md` | regole del progetto (questo file) |
| `.agents/TASKS.md` | task list: Todo, In corso, In review, Serve umano, Fatto |
| `.agents/plans/` | piani in Markdown, uno per attività (`_template.md` come base) |
| `CHANGELOG.md` | cosa è cambiato, sotto `[Unreleased]` |

### Prima di iniziare
1. Leggi `.agents/TASKS.md` e, se il task ha un piano, il file in `.agents/plans/`.
2. Se la richiesta non ha un task, aggiungilo in `## Todo` con il prossimo ID libero (`T-001`, `T-002`, …).

### Mentre lavori
- Sposta il task in `## In corso` e segna chi lo fa: `(agente: claude)` o `(agente: gemini)`.
- Attività con più di 3 passi: scrivi prima un piano in `.agents/plans/AAAA-MM-GG-<slug>.md` partendo da `_template.md`, e collega il piano dal task (`· piano: .agents/plans/...`).
- Se ti blocchi o serve una decisione: sposta il task in `## Serve umano` e scrivi sotto, indentato, cosa serve.

### Quando finisci
- Aggiungi una voce in `CHANGELOG.md` sotto `[Unreleased]`, nella sezione giusta (Aggiunto / Modificato / Corretto / Rimosso), con ID task e agente: `- Login con magic link (T-012, claude)`.
- Sposta il task in `## In review` (o `## Fatto` se non serve review), con `[x]` e data.
- Non cancellare voci scritte da altri agenti e non riscrivere voci vecchie del changelog.

### Formato dei task
```
- [ ] T-012 Titolo breve · piano: .agents/plans/2026-12-10-login.md · (agente: claude)
  - nota facoltativa, indentata
- [x] T-011 Titolo · (agente: gemini) · 2026-12-09
```

### Skill e MCP condivisi
- Le skill del progetto stanno in `.agents/skills/<nome>/SKILL.md` (frontmatter con `name` e `description`). Gemini le legge da lì; per Claude c'è un link `.claude/skills/<nome>` → `../../.agents/skills/<nome>`. Se crei una skill, crea anche il link.
- I server MCP del progetto stanno in `.agents/mcp.json`. `.mcp.json` (Claude) e `.agents/plugins/progetto/mcp_config.json` (Gemini) sono copie: non modificarle a mano, si allineano dal pannello "Skill e MCP" di Herdr.
- Niente segreti in questi file: sono nel repository. Le chiavi vanno in variabili d'ambiente.
<!-- harness:end -->
