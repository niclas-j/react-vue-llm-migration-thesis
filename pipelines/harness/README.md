# Experiment-Harness — Portier-/Treue-Pipeline

Arbeitet auf einem `artifact_bundle/`. LLM-Calls laufen über
die offizielle **OpenAI-JavaScript-SDK** gegen DeepSeek, OpenRouter oder OpenAI-kompatible Endpunkte. Seit dem
2026-06-23 in **zwei Phasen** geteilt,
getrennt an der Freeze-Linie:

```
shared/        Framework-Adapter (bundle · scaffold · runner · freeze · migrate)
../experiment-core/ neutraler Kern (LLM · Budgets · Provenienz · Pläne · Prozesse · Artefakte)
portierung/    PHASE 1 — Test-Portierung (Präambel, einmalig, automatisch geprüft/eingefroren)
migration/     PHASE 2 — Code-Migration (Einzel-, Batch- und Matrixläufe)
```

Die **Test-Portierung** ist die Präambel (nicht der Forschungsgegenstand): einmal pro Fall
auto-portiert, durch C2/C3 geprüft und anschließend direkt per SHA-256 eingefroren.
Ergebnis ist ein **versiegeltes Testbündel** unter
`${MA_DATA_ROOT}/decisions/candidates/sealed/<id>/` = persistiertes Ground Truth außerhalb des
Repositories. Die **Code-Migration** (Phase 2) läuft wiederholt mit variierenden Parametern gegen
diesen eingefrorenen Vertrag.

Optional kann vor der Portierung ein coverage-geführter Source-Synth-Test materialisiert werden.
OG und Synth laufen getrennt durch denselben Portiermechanismus; Herkunft, Sichtbarkeit,
OG/SYN/ALL-Ergebnisse und Symbol-Coverage bleiben durchgängig getrennt.

## Setup & Modell

```bash
cd ../experiment-core && npm install   # gemeinsamer Provider-/Ausführungskern
cd ../harness && npm install
export DEEPSEEK_API_KEY=…
# alternativ OpenCode Go:
export OPENCODE_GO_API_KEY=[REDACTED]
export OPENCODE_GO_BASE_URL=https://opencode.ai/zen/go/v1
# alternativ für einen OpenAI-kompatiblen Endpunkt:
export OPENAI_BASE_URL=http://host:port/v1
export OPENAI_API_KEY=…
# oder OpenRouter mit einer konkreten Modell-ID (openrouter/free ist gesperrt):
export OPENROUTER_API_KEY=…
```

Default-Modell `deepseek-v4-flash` (DeepSeek V4, Preview seit 2026-04-24; 1M-Kontext, Thinking-Mode
default). Modell-ID, Modus und SDK-Versionen landen in der Provenienz (Q6.6).
Voraussetzung für jeden Lauf: im `target_scaffold/` des Bündels muss `npm install` gelaufen sein (der
Harness ruft `vue-tsc`/`tsc` und `vitest` dort auf).

## Phase 1 — Portierung (`portierung/`)

```bash
# auto-portieren → C2 → C3 → automatisches Seal
npx tsx portierung/port-run.ts <bundleDir> [--provider=…] [--model=…] [--capN=10] [--capM=3]
# → schreibt direkt nach candidates/sealed/<id>/
```

Siehe `portierung/README.md`.

### Scan eingefrorener Datensätze auf unbestehbare Testport-Defekte (modellfrei)

```bash
npm run scan:testport -- <datensatz-bündel|seals-dir> [--out=<datei.json>] [--alle]
# z. B. npm run scan:testport -- ~/ma-data/masterarbeit/outbox/dataset-bundles/framework-130x2-20260929-v4.1 \
#   --out=$MA_DATA_ROOT/orchestrator/harness-validierung/scan-v41.json
```

Ausgabe je Task `{ taskId, fehlertypen[], belege, schwere }` (ohne `--alle` nur Tasks mit Befund),
Zählung je Fehlertyp auf stderr. Jeder Beleg nennt `Datei:Zeile`. `schwere` ist die höchste Stufe
über alle Fehlertypen des Tasks (`null` ohne Befund):

- `blockierend`: keine ordentliche Lösung kann bestehen (z. B. `snapshot-ohne-referenz`,
  `done-callback`, `vue-mount-ref`, `test-eigener-schluessel`, `nachbau-geteilter-zustand`,
  `modul-mock-unvollstaendig`, `spy-ohne-setup`, `vue-aktualisierung-ohne-await`).
- `verdacht`: wahrscheinlicher Defekt, Sichtung nötig (`jest-dom-ohne-registrierung`,
  `vue-mount-ohne-attach`, `attribut-camelcase`, `html-formatiert`, `portal-wrapper-abfrage`,
  `transformation-abgewiesen`, `modul-mock-erzwingt-umbau`).
- `hinweis`: alle `*-heuristisch`-Typen, ohne Aussage zur Lösbarkeit: `vue-attachto-leer`,
  `alias-ausserhalb-workspace`, `indexeddb-ohne-fake`, `browser-only`, `runtime-stub-then`,
  `vue-mount-detached`, `test-concurrent-rtl`, `vi-mock-ohne-export`, `farbliteral-computed-style`,
  `findby-synchron`, `nachbau-statt-import`, `spy-ohne-setup`.

jest-dom-Matcher ohne Registrierung repariert der Harness beim Aufbau des Workspaces selbst, sofern
jest-dom im Scaffold steht.

Private Verträge (`shared/testport-vertraege.ts`) vergleichen den Port mit dem Originaltest:

- `test-eigener-schluessel`: Der Port legt einen eigenen `Symbol()`/`createContext`/`InjectionKey`
  an und stellt darüber bereit (`provide(K, …)`, `K.Provider`). Die Lösung kann diesen Schlüssel
  nicht kennen. Kein Befund, wenn schon das Original eigene Schlüssel anlegt.
- `nachbau-geteilter-zustand`: Das Original importiert einen Zustandsträger (`use*`, `create*`,
  `atom*`, `*Provider`/`Store`/`Context`/`Client`, Klasse, `new Map` usw.) aus einem Paket, das auch
  der Produktcode importiert. Der Port baut ihn lokal nach, Test und Lösung teilen keinen Zustand.
  Sonstige lokale Nachbauten (Icons, Konstanten, Erstmodule) sind `nachbau-statt-import-heuristisch`.
  Platzhalter ohne Initialisierer (`let x!: …` für `await import`) und Umbenennungen echter Importe
  zählen nicht.
- `modul-mock-unvollstaendig`: Eine geschlossene `vi.mock`-Factory lässt einen Export weg, den ein
  vom Test erreichtes festes Modul beim Laden auswertet (Top-Level, nicht im Funktionsrumpf).
  Werten nur Lösungsmodule der Quelle ihn aus, heißt der Befund `modul-mock-erzwingt-umbau`.
- `spy-ohne-setup`: Spy-Matcher (`toHaveBeenCalled…`) auf einem Closure-Export bzw. einem daraus
  abgeleiteten Objekt (`const store = useStore()`), ohne `vi.spyOn`, `vi.mocked`, `= vi.fn`,
  `vi.mock` oder `createTestingPinia` in Port und Port-Helfern. Hat das Original eine solche
  Kapselung, ist der Befund blockierend, sonst `-heuristisch`.
- `vue-aktualisierung-ohne-await` (Vue-Ziel): `setProps`/`setData` ohne `await`, direkt gefolgt von
  einer Assertion.
- `findby-synchron-heuristisch` (React→Vue): Die Transformation `vue-findby-abwarten` würde greifen,
  der Port prüft also einmalig, wo der Quelltest per `findBy`/`waitFor` wartet. Kein Befund, wenn
  die Anweisung selbst schon `await` enthält.

### Umgebungsreparaturen (`shared/workspace-repairs.ts`)

`writeProjectConfig` erkennt am Workspace-Inhalt, was der Testvertrag unter jsdom braucht, und
schreibt es nur bei Anlass in die Konfiguration (sonst byte-identisch):

- `src/__harness__/env-setup.ts` mit `CSS.escape`-Polyfill, Weiterreichen fremder AbortSignals an
  Nodes `Request` (react-router unter jsdom) und `fake-indexeddb/auto` (IndexedDB/Dexie ohne eigenes
  Fake; das Paket ergänzt `ensureFakeIndexedDb` bei Portierung und `reseal`, also erst mit neuem
  Dependency-Satz wirksam).
- `resolve.mainFields` mit ESM-Einstieg zuerst, wenn ein Test ein im Scaffold fehlendes Paket mockt
  (z. B. `react` im Vue-Ziel): nur transformierte ESM-Builds sehen `vi.mock`.

`applyWorkspaceRepairs` trägt dieselben Reparaturen (plus jest-dom) in fertig kompilierte Workspaces
nach; die Agenten-Probe nutzt das für Bundles älterer Datensatz-Images.

## Closure-Baum-Rekonstruktion

Das `artifact_bundle/` ist **Staging** (`closure/` + `tests/` getrennt, keine lauffähige Struktur).
Der Harness rekonstruiert daraus unter `target_scaffold/` ein **lauffähiges Ziel-Projekt**, indem er
die Closure als Modul-**Baum** an ihren gespiegelten Repo-Pfaden materialisiert und die Quell-Aliase
(`@/`→`src` etc., aus `meta.aliases`) in `vite.config.ts`/`tsconfig.json` wiederherstellt — **kein
Kollaps in eine Einzeldatei**. Dadurch importieren die portierten Tests echten migrierten Code statt
vom LLM erfundene Stubs.

- **Gekoppelte** Closure-Dateien (SFC/JSX oder Framework-Import) werden migriert; **agnostische**
  (reines TS ohne Framework-Bezug) verbatim übernommen (Entscheidung, behebt Korruptionsrisiko).
- **Test-Helfer** (`tests.supportFiles`) reisen mit und werden portiert.
- **Extension-Tausch** SFC↔Komponente plus Import-Rewrite: react→vue hängt `.vue` an Komponenten-
  Importe an, vue→react strippt es.
- **Closure-Defekt (Q3.4):** vom Extraktor als unauflösbar markierte First-Party-Importe
  (`meta.unresolvedImports`, ohne Assets) → Artefakt ausgeschlossen, **kein Fabrizier-Retry**.

## Pipeline

Die Schritte stehen je Phase in den Paket-READMEs: Baum-Setup, Portierung (Budget A), C2, C3 und
Freeze in [`portierung/README.md`](portierung/README.md), Integritäts-Gate, Migration (Budget B),
Hash-Re-Check, Outcome-Triage und Finalisierung in [`migration/README.md`](migration/README.md)
(Abschnitt „Ablauf“). Gate-Kennungen: C1 Portierung, C2 Stub-Fail, C3 Strukturerhalt (exakte
Test- und Assertionzahl je Datei/Testordinal), C4 Vertragstreue, C5 Snapshot-Referenz.
Die Offline-Klassifikation der Läufe heißt Outcome-Triage; im Lauf-Record und im Store trägt sie
aus historischen Gründen den Namen `c5` bzw. `c5_klasse`.

Exec-vs-assertion-Trennung (Q3.2/Q3.3) über den strukturierten Vitest-JSON-Report
(`--reporter=json`): Collection-/Crash-vor-Assertion = exec (Retry), exekutierter
`expect`-Mismatch = Assertion-Runde. **Offen (Q3.2-Vorbehalt):** ein In-Test-`throw` (z. B. React-Hook
außerhalb `renderHook`) wird derzeit als assertion-fail gezählt, nicht als exec-Klasse — gegen die
Vitest-Version noch zu verfeinern.

**Gate-Historie:** Das ursprünglich geplante menschliche C4-Audit ist
entfallen. Seit `framework-port-gates-v3` bezeichnet C4 die Vertragstreue, seit
`framework-port-gates-v4` bezeichnet C5 die Snapshot-Referenz;
`framework-port-gates-v6` erweitert C5 auf Snapshot-Helfer und ergänzt das Gate für unbestehbare
Testmuster. `framework-port-gates-v7` ergänzt die Typecheck-Vorbedingung: keine
echte Diagnose in nicht schreibbaren Dateien des Stub-Arbeitsbereichs, geprüft vor dem ersten
Modellaufruf und nach der Portierung; `outside-only` besteht nicht mehr. `framework-port-gates-v8`
nimmt betroffene TypeScript-Dateien vor dem ersten Modellaufruf per
`meta.scaffoldRepair.noCheckFiles` aus der Typprüfung, statt die Aufgabe auszuschließen.

**Nicht umgesetzt:** Q1.4-Mutationskalibrierung, O2-Sensitivitätsarm, Playwright/S4-Pfad. Der Stub
ist signaturbewusst (statt props-Heuristik), aber ohne ts-morph (regex-basierte Export-Erkennung).

## Ergebnisaufzeichnung — Legacy-Hostpfad

Dieser Abschnitt beschreibt den Legacy-Hostpfad (`npm run batch`). Kanonisch für
Messläufe ist die Container-Messkette mit Ergebnisbündeln unter `outbox/runs/<id>/bundle/…`, siehe
[`pipelines/experiment-container/README.md`](../experiment-container/README.md) Abschnitt „Die zwei
Befehle“.

Forschungsdatenmanagement der Läufe nach dem Stern-Datenmodell **Experiment × Vertrag × Replikat k**.
Die externe SQLite-Datenbank ist die Source of Truth; große
Evidenz wird content-addressiert referenziert. Dateibündel unter der Outbox sind nach bestätigter
Ingestion, Vollprüfung und Backup löschbar.

### Verzeichnisbaum

```
${MA_DATA_ROOT}/outbox/runs/<experiment-id>/
  experiment.json                   Manifest: id, title, description, directions[], tags[], configuration, status, batches[]
  k<i>/<sealId>/                    ein Verzeichnis je Lauf (Replikat i × versiegelter Vertrag)
    run-result.json                 Lauf-Record (schemaVersion "run-v1")
    run-log.txt                     Log
    raw/                            transiente Rohdaten bis zur Ingestion
    artifacts/                      kompakter Code-/Test-Snapshot + SHA-256-Manifest
  ${MA_DATA_ROOT}/cache/framework-harness/
    framework-deps-v2-<fw>-<hash>/  persistenter Dependency-Cache (gitignored)
    npm-downloads/                  persistenter npm-Tarball-Cache
  logs/                             Batch-Kindprozess-Logs
  batch-summary.json / .md
```

### Pflichtfelder je Lauf (`run-result.json`)

| Feld | Inhalt |
|---|---|
| `schemaVersion` | `"run-v1"` (Schema-Version des Records) |
| `experiment` | `{id, description, status}` aus dem Manifest (oder `null`) |
| `kIndex` | Replikat-Index (aus `--k`, sonst aus `k<n>`-Verzeichnis, sonst `null`) |
| `harnessGit` | `{head, dirty, dirtyFiles}` — Ausführungsstand je Lauf |
| `provenance` | getrennte `plannedFromGitSha` und `executionGitSha` |
| `config` | aufgelöste Konfiguration (Modell, Sampling, Budgets n/m, Timeout, Retry) |
| `runtime` | Modus/SDK-Versionen/Zeitstempel/aufgelöste LLM-Optionen |
| `contract` | Vertrags-Provenienz inklusive `freezeSha256` |
| `integrity` / `hashRecheck` | Freeze-Integrität vor/nach der Migration |
| `budgetB` | verbrauchte n/m + Sättigung + Runden-Ereignislog |
| `llm` | System-Prompt + Usage-Summen + Call-für-Call-Metadaten |
| `outcome` / `c5` / `triage` | Testergebnis + Outcome-Triage (Feldname `c5`: Klasse/Unterklasse) |
| `raw` | `{dir: "raw", files: [relative Pfade]}` — Manifest der Rohdaten |

### Inhalt von `raw/`

- `llm/<nn>__<label>.json` — je LLM-Call vollständiger **system- UND user-Prompt**, Roh-Antwort
  (bzw. Fehlertext des final gescheiterten Retrys), Usage, Zeitstempel, Versuchszahl.
- `vitest-report-runde-<n>.json` — der Vitest-JSON-Report **jeder** Budget-B-Testrunde.
- `migrat/<pfad>` — die vom Modell erzeugten Zieldateien (pfad-gespiegelt).
- Phase 1 legt die Portierungs-Provenienz analog unter `<bundleDir>/raw/portierung/` ab; sie wandert
  bewusst mit ins versiegelte Bündel (der Freeze-Hash betrifft nur die Testdateien).

### Schema-Evolution

`schemaVersion` in jedem Record. Änderungen sind **additiv** (neue Felder, alte bleiben); eine
Breaking Change bekommt eine neue Version (`run-v2`) und das Index-Skript versteht beide. **Alte
Records werden nie umgeschrieben** (append-only, Präzedenz `budgetSchema: "n-m-v1"`). Bestandsläufe
werden nur durch ein nachgerüstetes `experiment.json` einsortiert, die Records selbst bleiben
unangetastet (Retro-Migration D4).

### Workflow — ein Befehl je Schritt

```bash
# 1. Planen und Planartefakte prüfen
npm run batch -- --dry-run --k=3 --title="…" --description="…" --tags="pilot,retry-ablation" --status=pilot [--filter=…] [--runs=<root>]
# 2. Mit identischen Argumenten ausführen
npm run batch -- --k=3 [--filter=…] [--runs=<root>]
# alternativ mehrere Treatment-Zellen: npm run matrix -- --spec=<matrix.json> [--dry-run]
# 3. Idempotenter Import in die externe SQLite-Source-of-Truth
npm run index
# 4. Dateninspektion mit Drizzle Studio; spätere statistische Auswertung liest dieselbe SQLite-DB
#    cd ../result-store && npm run db:studio
```

Einzellauf ohne Batch: `npm run migrate:run -- <sealId> --k=<n> [--runs=<root>]`.
