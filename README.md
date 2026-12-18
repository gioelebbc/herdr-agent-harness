# Herdr agent harness

Un harness per lavorare con **Claude Code** e **Gemini (Antigravity CLI)** dentro [Herdr](https://herdr.dev), senza stare nel terminale: chat con scelta dell'agente e della modalità, compattazione manuale e automatica del contesto, task list e piani in Markdown condivisi tra i due agenti, PR e CI, cronologia delle sessioni, skill e MCP comuni, dettatura vocale locale.

Pensato per chi deve usare agenti diversi su progetti diversi (vincoli del cliente, legali, di costo) ma vuole lo stesso modo di lavorare ovunque.

> Progetto personale, non affiliato a Herdr, Anthropic o Google.

## Cosa c'è

| | |
|---|---|
| **Progetti** (⌘O) | Elenco dei progetti; Invio apre una chat, ⇧Invio un terminale Claude, ⌘Invio un terminale Gemini. **+ Nuovo progetto…** crea la cartella (nella prima cartella di `roots`, o dove scegli), fa `git init`, installa l'harness e apre la chat. |
| **Chat** | Claude o Gemini, modalità Piano / Modifiche / Auto (⇧Tab), Invio invia, ⇧Invio va a capo, Esc ferma. Se cambi agente a metà, il nuovo riceve il riassunto di quello che si è perso. Piani salvabili in `.agents/plans/`. I link ai file nei messaggi si aprono: `.md` e testo nel lettore, il resto con l'app di sistema, il web nel browser. |
| **Lettore di file** | Una tab con il Markdown formattato (titoli, tabelle, codice, link cliccabili) o il codice con i colori, aggiornata quando il file cambia. "Sorgente" mostra il Markdown grezzo. **Copia per Teams** (anche sotto ogni risposta in chat) mette negli appunti il testo formattato: incollato in Teams, Outlook o Word tiene titoli, grassetti, elenchi, tabelle e codice; i link a file locali diventano testo. Nel pannello Files i `.md` si vedono formattati, con "Apri" per la tab. |
| **Caricare file** | Nel pannello Files: **+ Carica** apre il selettore e copia i file scelti nella radice del progetto; oppure trascini file e cartelle dal Finder sul pannello (su una cartella dell'albero finiscono dentro quella). Non sovrascrive mai: se il nome c'è già diventa `nome 2.ext`. Solo per cartelle di questo computer. |
| **Tasto destro sui file** | Nel pannello Files, tasto destro su un file o una cartella: Copia percorso, Copia relativo, @ Cita in chat, Mostra nel Finder, Apri con l'app, Rinomina, Sposta nel Cestino (chiede conferma con un secondo clic). |
| **Menzioni @** | Nella chat scrivi `@` e parte del nome: compare l'elenco di file e cartelle del progetto e dei repository collegati (↑↓, Invio o Tab inserisce, Esc chiude; su una cartella l'elenco continua dentro di lei). All'agente arrivano anche i percorsi completi dei file citati che esistono. |
| **Colonna Task** (⌘⇧T) | Quattro viste: **Task** (kanban da `.agents/TASKS.md`), **Piani** (`.agents/plans/` e CHANGELOG), **PR** (PR aperte e CI con `gh`), **Cronologia** (sessioni Claude, Gemini e chat, anche nate nel terminale, da riprendere in chat o nel terminale). |
| **Repository collegati** | "+ Repo" in testa alla chat: scegli altre cartelle (es. frontend e backend) che Claude e Gemini possono leggere e, fuori da Piano, modificare. Valgono per tutte le chat di quel progetto; × li scollega. |
| **Worktree per task** | "Chat in worktree" crea un branch `task/t-012-…` in un worktree e apre lì la chat: due agenti su due task senza pestarsi i piedi. |
| **Avvisi e quota** | Suono e avviso quando un agente finisce o ha un piano da approvare; quota Claude (5h / 7 giorni) e token Gemini del giorno. |
| **Skill e MCP** | Una sola fonte nel progetto: `.agents/skills/` (Gemini le legge da lì, Claude tramite link in `.claude/skills/`) e `.agents/mcp.json` (copiato in `.mcp.json` per Claude e in un plugin di progetto per Gemini). Niente nelle configurazioni globali. |
| **Comandi rapidi** (⌘⇧K) | Stato e pulsanti per i servizi locali: dashboard di revisione, giro di request-loop, account di Claude Swap, Docker, ambiente di sviluppo. Solo macOS. |
| **Revisione** (⌘⇧R) | Le richieste di request-loop da provare o da rilasciare; se la dashboard è spenta la accende prima di aprirla. |
| **Anteprima HTML** | I file `.html` (es. i mockup scritti da un agente) si aprono nel lettore come pagina vera: Chrome headless la fotografa intera e la tab mostra l'immagine in scala, **Desktop** (1440 px) o **Mobile** (390 px), aggiornata quando il file cambia. **Apri nel browser** per cliccarci dentro. Serve Chrome (o Chromium, Edge, Brave; altrimenti `HTML_SHOT_CHROME`). |
| **Compattazione contesto** | Pulsante **Compatta** nella barra di stato della chat (o comando `agent-chat.compact` dalla palette) e **auto-compact** oltre una soglia di token configurabile (default: 120k Claude, 250k Gemini), con uno switch on/off nella stessa barra. L'agente corrente scrive un handoff compatto in modalità Piano, la sessione si azzera e il turno successivo riparte pulito. |
| **Dettatura** (⌘⇧M nella chat) | ffmpeg registra, whisper.cpp trascrive sul tuo computer: l'audio non esce e viene cancellato subito. |

### Regole condivise tra agenti

"Installa harness" (dal pannello Task o dalla chat) aggiunge al progetto, senza sovrascrivere nulla:

- `AGENTS.md` con un blocco di regole comuni (task list, piani, changelog, skill e MCP), aggiornabile;
- `CLAUDE.md` che importa `AGENTS.md` (`@AGENTS.md`), così Claude e Gemini leggono le stesse regole;
- `CHANGELOG.md`, `.agents/TASKS.md`, `.agents/plans/_template.md`;
- `.agents/config.json`: `agents` limita gli agenti permessi nel progetto (es. `["gemini"]`), più agente e modalità di default, `autoCompact` (`true`/`false`) e `compactAt` (numero unico o per agente, es. `{"claude": 120000, "gemini": 250000}`; `0` disattiva l'auto-compact). `repos` (facoltativo) elenca repository collegati condivisi col team, meglio relativi: `["../mio-backend"]`.

I repository collegati con "+ Repo" sono personali: stanno in `~/.config/herdr-app/repos.json` (progetto → cartelle), non nel progetto, perché i percorsi cambiano da un computer all'altro. Nella chat compaiono come etichette; quelli di `.agents/config.json` hanno "team" e non si scollegano da lì.

## Requisiti

- [Herdr](https://herdr.dev) (testato con la 0.1.21 su macOS)
- Node.js 18+
- [Claude Code](https://claude.com/claude-code) (`claude`) e/o [Antigravity CLI](https://antigravity.google) (`agy`), con login fatto
- Facoltativi: [GitHub CLI](https://cli.github.com) (`gh`) per la vista PR; `ffmpeg` e whisper.cpp per la dettatura; `sqlite3` (già su macOS) per la cronologia di Gemini

## Installazione

```sh
git clone <questo repository> herdr-agent-harness
cd herdr-agent-harness
./install.sh
```

`install.sh` copia mod, script e layout nella cartella di Herdr (`~/.config/herdr-app`, o `$HERDR_APP_HOME`), salvando prima i file che sostituisce. Poi:

1. aggiungi le scorciatoie di `examples/keys.snippet.json` in `~/.config/herdr-app/keys.json`;
2. attiva il layout con la colonna Task: `herdr-app do layout.switch --name harness`;
3. controlla `~/.config/herdr-app/programs.json`: i comandi con cui partono Claude e Gemini.

### Comandi degli agenti

Tutto legge `programs.json`. Di default Claude parte con `claude` e Gemini con `agy`.

Gemini, tre modi:

- **Account Google** (gratuito, Google AI Pro o Ultra): fai una volta `agy login` e lascia `"run": ["agy"]`. Il modello e la quota sono quelli del tuo piano.
- **Vertex AI** con un tuo progetto Google Cloud: vedi `examples/bin/agy-vertex.example` e metti `"run": ["agy-vertex"]`.
- Per scegliere un modello preciso: `"run": ["agy", "--model", "<modello>"]` (`agy models` li elenca).
- Modello ed effort si scelgono anche dalla chat, per ogni agente: menu in basso a sinistra, apri il provider e scegli. In Builder + Reviewer scegli chi implementa e chi rivede (due agenti diversi). L'elenco dei modelli lo legge `harness/models.mjs` da `agy models` e `codex debug models` e si aggiorna una volta al giorno.

Per codice di clienti o aziendale controlla i termini di Google sull'uso dei dati del tipo di account che usi: un account personale non ha le stesse garanzie di Vertex.

### Compattazione del contesto (manuale e automatica)

Nella barra di stato della chat compare il contesto corrente accanto alla soglia (es. `contesto Claude 96k / 120k`, evidenziato dall'80% in poi), il pulsante **Compatta** e lo switch **Auto-compact**:

- **Manuale**: clicca **Compatta** (o cerca «Compatta il contesto» nella palette). L'agente corrente, in sola lettura (Piano), scrive un handoff strutturato (obiettivo, decisioni, file toccati, prossimo passo); la vecchia sessione viene chiusa e il turno successivo riparte da una sessione nuova con il solo handoff. Se la compattazione fallisce o la interrompi con `Esc`, la sessione precedente resta intatta.
- **Automatica**: al termine di un turno normale, se il contesto supera `compactAt` (default `120000` token per Claude e `250000` per Gemini), la compattazione parte da sola. Lo switch **Auto-compact** (o il comando `agent-chat.toggle-auto-compact`) la accende e la spegne al volo, per tutte le chat aperte; la scelta si salva in `~/.config/herdr-app/harness.json`. Le soglie si regolano in `.agents/config.json` del progetto o in `~/.config/herdr-app/harness.json` (il file del progetto ha precedenza).

### Comandi rapidi e Revisione

Si configurano in `~/.config/herdr-app/rapidi.json` (vedi `examples/rapidi.json`): cartella del progetto, `loopctl.py` di request-loop, porta ed etichette launchd, comando dell'ambiente di sviluppo. La riga di Claude Swap compare solo se c'è `cswap`. La logica è in `harness/servizi.mjs`, usabile anche dal terminale (`node servizi.mjs status`). Durante un rilascio il riavvio della dashboard viene rifiutato.

### Dettatura

1. `ffmpeg` (macOS: `brew install ffmpeg`; Windows: `winget install Gyan.FFmpeg`).
2. whisper.cpp: su macOS `brew install whisper-cpp`, oppure compilalo:
   ```sh
   git clone --depth 1 https://github.com/ggml-org/whisper.cpp ~/.local/share/whisper.cpp
   cd ~/.local/share/whisper.cpp
   cmake -B build -DCMAKE_BUILD_TYPE=Release -DGGML_METAL=ON
   cmake --build build -j --config Release --target whisper-cli
   ```
   Su Windows: `whisper-cli.exe` dalle release di whisper.cpp, in `%LOCALAPPDATA%\whisper.cpp\`.
3. Il modello, in `~/.config/herdr-app/data/whisper/`:
   ```sh
   curl -L -o ~/.config/herdr-app/data/whisper/ggml-large-v3-turbo-q5_0.bin \
     https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin
   ```
4. Controllo: `node ~/.config/herdr-app/harness/dictate.mjs check`.

Opzioni in `dictation.json` (vedi `examples/dictation.json`): `device` (nome o indice del microfono), `language`, `prompt` (parole tecniche da riconoscere), `replace` (correzioni dopo la trascrizione), `whisper`, `model`, `maxSeconds`. Su macOS la prima volta il sistema chiede il permesso del microfono per Herdr.

## Come funziona

- **`harness/runner.mjs`**: un turno di chat. Lancia `claude -p --output-format stream-json` o `agy -p --output-format stream-json` in background e scrive eventi semplici (`events.jsonl`) che la chat legge. Modalità: Piano → `plan`, Modifiche → `acceptEdits` / `accept-edits`, Auto → `bypassPermissions` (Claude) / `auto` + `--dangerously-skip-permissions` (Gemini).
  Senza terminale nessuno può approvare un permesso, quindi il runner dà a ogni modalità i permessi che le servono, solo per quella sessione (`--allowedTools` per Claude, `--settings` per Gemini):
  - **Piano**: legge file ovunque e pagine web (`Read`, `Glob`, `Grep`, `WebFetch`, `WebSearch` / `read_file(*)`, `read_url(*)`), non modifica.
  - **Modifiche**: in più modifica file ovunque (`Edit`, `Write` / `write_file(*)`) e usa gli MCP del progetto; niente comandi.
  - **Auto**: tutto senza chiedere: comandi, file, rete, MCP, anche fuori dalla sandbox di agy (Docker, cartelle come `~/Desktop`, altri repository).
- **`harness/init-project.mjs`**: installa i file condivisi in un progetto.
- **`harness/sessions.mjs`**: cronologia; legge solo inizio e fine dei file di sessione.
- **`harness/agents-setup.mjs`**: skill e MCP condivisi (scan, condivisione, allineamento).
- **`harness/dictate.mjs`**: registra e trascrive.
- **`harness/html-shot.mjs`**: screenshot di una pagina HTML intera con Chrome headless, senza dipendenze (`node html-shot.mjs pagina.html out.png [larghezza] [mobile]`).
- **`harness/copy-rich.mjs`**: Markdown → HTML negli appunti (macOS; altrove solo testo). `--html` stampa l'HTML.
- **`mods/`**: le interfacce in Herdr (`agent-chat` + `compact.js`, `agent-tasks`, `agent-setup`, `plan-view` = lettore di file, piani e anteprima HTML, `progetti`, `rapidi`, `revisione`, `files-md` = copia del pannello Files di Herdr che mostra il Markdown formattato e carica file).
- **`layouts/harness.json`**: il layout `main` di Herdr con la colonna Task a destra e `files-md` al posto di `files`.

I dati locali (chat, quota, stato della dettatura, modello) stanno in `~/.config/herdr-app/data/` e non sono nel repository.

## Limiti noti

- In modalità Modifiche gli agenti non possono lanciare comandi (test, lint): non c'è un terminale per approvarli. Auto li lancia tutti.
- Permessi ampi per scelta: in Auto Claude e Gemini fanno tutto senza chiedere, come nel terminale con `--dangerously-skip-permissions`. Usalo su progetti di cui ti fidi; per lavorare con cautela resta in Piano o Modifiche. Con alcuni account Google la modalità auto di agy non c'è: l'harness usa `accept-edits` con le stesse regole.
- Il limite di agenti di `.agents/config.json` vale per chat e pannelli, non per il menu "+" di Herdr.
- La quota Claude si aggiorna solo quando gira una chat.
- I repository collegati valgono per le chat, non per i terminali aperti da ⌘O (lì: `claude --add-dir <cartella>`).
- Pensato e provato su macOS: gli script usano `/bin/zsh`. `dictate.mjs` supporta Windows (dshow) ma il resto non è stato provato lì.
- Testi dell'interfaccia in italiano.

## Aggiornare il repository dalla tua configurazione

Se modifichi i file direttamente in `~/.config/herdr-app`, `./export.sh` li riporta qui. Metti in `.export-blocklist` (escluso da git) le parole che non devono finire online, es. il nome della tua azienda: se compaiono, lo script si ferma.

## Test

```sh
node --test tests/*.test.mjs
```

## Licenza e attribuzioni

`layouts/harness.json` deriva dal layout `main` di Herdr e `mods/files-md` dal mod `files` di Herdr (con le sue icone), distribuiti con licenza Apache 2.0. Le icone degli agenti e gli altri mod di sistema usati dall'interfaccia sono quelli di Herdr e non sono inclusi qui.
