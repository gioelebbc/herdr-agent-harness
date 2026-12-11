#!/bin/sh
# Installa l'harness multi-agente nella configurazione di Herdr.
# Uso: ./install.sh            (cartella di Herdr: $HERDR_APP_HOME o ~/.config/herdr-app)
# Prima di sovrascrivere, copia i file esistenti in <herdr>/backup-harness-<data>/.
set -eu

SRC="$(cd "$(dirname "$0")" && pwd)"
DEST="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
MODS="agent-chat agent-tasks agent-setup plan-view progetti rapidi revisione files-md"

if [ ! -d "$DEST" ]; then
  echo "Non trovo la cartella di Herdr ($DEST). Apri Herdr almeno una volta, o imposta HERDR_APP_HOME." >&2
  exit 1
fi

BACKUP="$DEST/backup-harness-$(date +%Y%m%d-%H%M%S)"
backup() { if [ -e "$DEST/$1" ]; then mkdir -p "$BACKUP/$(dirname "$1")"; cp -R "$DEST/$1" "$BACKUP/$1"; fi; }

for m in $MODS; do backup "mods/$m"; done
backup harness
backup layouts/harness.json

for m in $MODS; do
  mkdir -p "$DEST/mods/$m"
  cp "$SRC/mods/$m/"*.js "$SRC/mods/$m/mod.json" "$DEST/mods/$m/"
  for a in "$SRC/mods/$m/"*.svg; do if [ -e "$a" ]; then cp "$a" "$DEST/mods/$m/"; fi; done
done
mkdir -p "$DEST/harness" "$DEST/layouts"
cp "$SRC/harness/"*.mjs "$DEST/harness/"
cp -R "$SRC/harness/template" "$DEST/harness/"
cp "$SRC/layouts/harness.json" "$DEST/layouts/harness.json"

# Configurazione personale: solo se manca, non tocca la tua.
for f in programs.json progetti.json dictation.json rapidi.json; do
  [ -e "$DEST/$f" ] || cp "$SRC/examples/$f" "$DEST/$f"
done

[ -d "$BACKUP" ] && echo "Backup dei file sostituiti: $BACKUP"
cat <<EOF

Installato in $DEST

Ancora da fare a mano:
  1. Aggiungi le scorciatoie di examples/keys.snippet.json in $DEST/keys.json (sezione "global").
  2. Attiva il layout con la colonna Task:  herdr-app do layout.switch --name harness
  3. Controlla programs.json: comandi di Claude ("claude") e di Gemini ("agy" o un tuo wrapper).
  4. Facoltativo, dettatura: ffmpeg + whisper.cpp + modello (vedi README, sezione Dettatura).
EOF
