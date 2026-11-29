#!/usr/bin/env bash
# Packt Dependency- und Runtime-Store als EIN tar-Strom mit Hardlinks (Dockerfile.deps).
#
#   pack-prewarmed-stores.sh <wurzel> <archiv.tar.zst>
#
# <wurzel> enthaelt migration-dependencies/ und migration-runtimes/ und wird dabei veraendert.
# 1. tree-Symlinks zeigen in den Install-Cache des Builders (fehlt zur Laufzeit) und werden durch
#    echte Verzeichnisse ersetzt (cp -al, Fallback cp -a). Ein globales --dereference verbietet
#    sich, weil es auch die node_modules/.bin-Symlinks zu Kopien machen und damit deren relative
#    Requires brechen wuerde.
# 2. hardlink (util-linux) verlinkt Dateien mit gleichem Inhalt, Modus und Eigentuemer; dieselben
#    Pakete liegen in fast jedem Dependency-Satz (vitest, typescript, jsdom …). Die mtime wird
#    ignoriert (--ignore-time): sie ist nur die Install-Sekunde des Satzes und verhinderte sonst
#    die meisten Links. Alle Namen eines Inodes tragen danach dieselbe mtime.
# 3. Teilentpacken waehlt je Lauf nur einige Dependency-Saetze. tar speichert jede weitere
#    Hardlink-Instanz als Verweis auf den zuerst archivierten Namen; laege der in einem nicht
#    gewaehlten Satz, scheiterte das Entpacken. Deshalb bekommt jede Datei, die sich mehrere
#    Saetze teilen, einen Namen unter migration-pool/, und der Pool steht im Archiv vorn. Der
#    Entpacker nimmt den Pool immer mit und loescht ihn danach (nur Namen, die Inhalte bleiben
#    ueber die Saetze erreichbar). Nur innerhalb eines Satzes geteilte Dateien brauchen keinen
#    Pooleintrag. Die Runtimes werden getrennt verlinkt und duerfen nichts mit den Saetzen
#    teilen, weil die Image-Pruefung sie allein entpackt.
# Der erste Archiveintrag ist migration-pool/; daran erkennt der Entpacker das Format.
set -euo pipefail

root="${1:?Wurzel mit migration-dependencies und migration-runtimes fehlt}"
archive="${2:?Zielarchiv fehlt}"
cd "$root"
test -d migration-dependencies && test -d migration-runtimes

for store in migration-dependencies/*/; do
  tree="${store}tree"
  [ -L "$tree" ] || continue
  target="$(readlink -f "$tree")"
  rm "$tree"
  if ! cp -al "$target" "$tree" 2>/dev/null; then
    rm -rf "$tree"
    cp -a "$target" "$tree"
  fi
done

hardlink --quiet --ignore-time migration-dependencies
hardlink --quiet --ignore-time migration-runtimes

mkdir -p migration-pool
if [ -n "$(ls -A migration-pool)" ]; then
  echo "migration-pool ist nicht leer" >&2
  exit 1
fi
# Je Inode: erster Pfad und erster Satz; geteilt, sobald ein zweiter Satz denselben Inode zeigt.
find migration-dependencies migration-runtimes -type f -printf '%i %p\n' \
  | awk '
      {
        inode = $1
        file = substr($0, length(inode) + 2)
        n = split(file, part, "/")
        owner = part[1] == "migration-dependencies" && n > 2 ? part[1] "/" part[2] : part[1]
        if (!(inode in first)) { first[inode] = file; firstOwner[inode] = owner; next }
        if (firstOwner[inode] == owner || inode in shared) next
        shared[inode] = 1
        if (owner == "migration-runtimes" || firstOwner[inode] == "migration-runtimes") {
          print "Runtime-Store teilt Inode mit Dependency-Satz: " file > "/dev/stderr"
          failed = 1
        }
        print inode " " first[inode]
      }
      END { exit failed }
    ' \
  | while read -r inode file; do ln "$file" "migration-pool/$inode"; done

echo "[pack] Pool: $(find migration-pool -type f | wc -l) geteilte Dateien" >&2
tar -cf - migration-pool migration-dependencies migration-runtimes \
  | zstd -T0 -3 -q -o "$archive"
