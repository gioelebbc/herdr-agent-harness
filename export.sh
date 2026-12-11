#!/bin/sh
# Copia nel repository le versioni attuali dei file dalla configurazione di Herdr
# (per salvare le modifiche fatte lì). Poi controlla che non siano finiti dati da non pubblicare:
# metti una parola o espressione per riga in .export-blocklist (escluso da git), es. il nome dell'azienda.
set -eu

SRC="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
REPO="$(cd "$(dirname "$0")" && pwd)"
MODS="agent-chat agent-tasks agent-setup plan-view progetti rapidi revisione files-md"

for m in $MODS; do
  mkdir -p "$REPO/mods/$m"
  cp "$SRC/mods/$m/"*.js "$SRC/mods/$m/mod.json" "$REPO/mods/$m/"
  for a in "$SRC/mods/$m/"*.svg; do if [ -e "$a" ]; then cp "$a" "$REPO/mods/$m/"; fi; done
done
cp "$SRC/harness/"*.mjs "$REPO/harness/"
cp -R "$SRC/harness/template" "$REPO/harness/"
cp "$SRC/layouts/harness.json" "$REPO/layouts/harness.json"

if [ -f "$REPO/.export-blocklist" ]; then
  if grep -rInE -f "$REPO/.export-blocklist" "$REPO/mods" "$REPO/harness" "$REPO/layouts" "$REPO/examples" "$REPO/README.md"; then
    printf "\nATTENZIONE: le righe sopra contengono parole della blocklist. Correggi prima di pubblicare.\n" >&2
    exit 2
  fi
fi
cd "$REPO" && git status --short 2>/dev/null || true
