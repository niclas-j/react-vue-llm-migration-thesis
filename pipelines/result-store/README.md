# Kanonischer Result-Store

`pipelines/result-store` verwaltet die zentrale SQLite-Source-of-Truth der Masterarbeit. Datenbank,
Outbox, Backups und content-addressierte Artefakte liegen außerhalb des Git-Repositories.

Wurzel ist `MA_DATA_ROOT` (Standard `~/ma-data/masterarbeit`).

## Aufbau

```text
<MA_DATA_ROOT>/
├── db/results.sqlite
├── artifacts/sha256/aa/bb/<voller-sha256>
├── outbox/
├── backups/
├── checkpoints/<zeitpunkt>/results.sqlite
├── receipts/corpora/
└── exports/
```

SQLite enthält die relationalen Fakten, Provenienz und Referenzen. Große oder dateibasierte
Artefakte werden exakt einmal anhand ihres SHA-256 gespeichert. `source_documents` hält für jede
eingelesene Herkunft den logischen und ursprünglichen Pfad sowie die Artefaktreferenz fest, aber
bewusst keine zweite Vollkopie des JSON-Inhalts. Vollständige Run-Records bleiben zusätzlich in
`runs.raw_json` direkt abfragbar.

Für die optionale Test-Synthese stehen zusätzlich `run_test_artifacts`
(OG/Synth-Herkunft und Lineage), `run_test_suite_outcomes` (`OG`/`SYN`/`ALL`) und
`run_coverage_profiles` (exakte Symbol-Coverage) bereit. Die Run-Tabelle enthält die häufig
benötigten Felder `synth_enabled`, `synth_visibility`, `pass_og`, `pass_syn`, `pass_all` und
`synth_only_failure`. `experiments.synthetic` behält seine ältere Bedeutung
„automatisch erzeugtes Experimentmanifest“.

## Befehle

```bash
npm run db:init
npm run db:import
npm run db:ingest-bundle -- --root=/absoluter/pfad/result-bundle
npm run db:ingest-bundle -- --root=/absoluter/pfad/result-bundle --expect-config=/pfad/experiment.json
npm run db:ingest-corpus -- --root=/absoluter/corpus-pfad
npm run db:status
npm run db:verify
npm run db:verify -- --full
npm run db:backup
npm run db:checkpoint
npm run db:compact
npm run db:studio
npm run categorize-run -- --file=/absoluter/pfad/run-result.json
npm run categorize-runs
npm run categorize-runs -- --experiment=experiment-id
```

Regression vor Änderungen am Store: `npm run test` (vitest), `npm run test:bundle` (bun-Suite für
die kanonische Bundle-Ingestion, von vitest ausgeschlossen) und `npm run typecheck`. CI führt diese
Tests nicht aus; sie laufen lokal.

`db:import` ist idempotent; im regulären Betrieb werden ausschließlich externe Pfade entdeckt.
Finalisierte neue Läufe werden durch `experiment-core` automatisch über `ingest-run` übernommen.
Dabei wird die deterministische Fehlerklassifikation vor dem Import erzeugt und gemeinsam mit dem
Run in SQLite persistiert. `db:import` klassifiziert nach dem Import alle mit der aktuellen
Engine noch nicht bearbeiteten Runs. `categorize-runs` erlaubt denselben idempotenten Backfill
global oder für ein einzelnes Experiment.
`corpus:refresh` verwendet nach einem erfolgreichen Freeze automatisch den spezialisierten
`ingest-corpus`-Pfad und schreibt ein Receipt unter `receipts/corpora/`. Bei einem
Ingestionsfehler bleiben das vollständige Outbox- beziehungsweise Corpus-Bündel erhalten.

Dockerisierte und entfernte Läufe verwenden ausschließlich `db:ingest-bundle`. Der Befehl verlangt
ein vollständig hashgeprüftes `experiment-result-bundle-v2` oder `-v3` mit einem zuletzt
geschriebenen, manifestgebundenen `_SUCCESS`-Marker. Das gesamte Bundle wird als eine Herkunft importiert;
Fehlerklassifikation und ein idempotentes Receipt unter `receipts/result-bundles/` folgen erst
nach erfolgreicher Validierung. Der Experimentcontainer selbst erhält keinen Datenbankzugriff.

Bei `experiment-result-bundle-v3` entsteht `outbox/runs/<experimentId>/` erst bei der Ingestion:
`bundle/` wird hashgeprüft aus dem Result-Bundle übernommen und um den Marker `experiment.json`
(`experiment-ingested-v1`) ergänzt. Vorhandene Dateien werden nie überschrieben, sondern
gegengeprüft. `--expect-config=` bindet die lokal eingereichte `experiment.json` über ihren
Hash an `experimentConfigSha256` des Bundles und schützt davor, ein fremdes Bundle zu ingestieren.

### Ersetzte Läufe (Fortsetzungslauf)

Stürzt ein Lauf an der Infrastruktur ab (`terminal.outcome = "not-evaluable"`,
`terminal.resume = "retryable"`), wiederholt ihn ein Fortsetzungslauf des Experimentcontainers
(siehe `pipelines/experiment-container/README.md`). Dessen Result-Manifest trägt den Block
`resume` mit Quell-Experiment, Quell-Manifesthash und der wiederholten Auswahl.

`db:ingest-bundle` prüft ein solches Bundle vor jedem Schreibzugriff doppelt: das Receipt des
Quelllaufs muss unter `receipts/result-bundles/<sourceRunBundleContentSha256>/` liegen, und jedes
wiederholte Paar aus Task und Replikat muss im Store als genau eine nicht auswertbare, noch nicht
ersetzte Zeile vorliegen. Die Planartefakte landen unter
`outbox/runs/<experimentId>/resume/<resultManifestSha256[0:12]>/`; der Marker `experiment.json`
des Vollaufs wird nur gegengeprüft, nie neu geschrieben. Das Receipt hält `resume` (Quelle und
Anzahl) und `supersession` (Anzahl ersetzter Zeilen) fest.

Ketten (Ursprung → abgebrochene, partiell finalisierte Fortsetzung → weitere Fortsetzung) laufen
ohne Sonderpfad: die zweite Fortsetzung nennt das erste Fortsetzungsbundle als Quelle, dessen
nachgetragene `not-evaluable`-Zeilen sind dann die einzigen nicht ersetzten Zeilen je Lauf.

Die Zuordnung selbst leitet `applyRunSupersession` (`src/run-supersession.ts`) allein aus den Daten
ab: je Gruppe (`experiment_id`, `cell_id`, `artifact_id`, `replicate`) gewinnt die zuletzt
gestartete Zeile, frühere nicht auswertbare Zeilen tragen deren Id in
`runs.superseded_by_run_id`. Der Aufruf ist idempotent und läuft am Ende jeder Bundle-Ingestion
(für dieses Experiment) sowie am Ende von `db:import` (global) — ein Neuaufbau des Stores stellt
dieselbe Zuordnung wieder her. Würde eine frühere auswertbare Zeile von einer späteren verdeckt,
bricht der Aufruf mit Nennung des Laufs ab.

Die abgestürzte Zeile bleibt als Beleg erhalten, fällt aber aus jeder Zählung: `db:status` weist sie
getrennt als `superseded_runs` aus, `categorize-runs` klassifiziert sie weiterhin, zählt sie aber
nur unter `ersetzte`, und die Analyse blendet sie aus. Die Sicht `fault_run_analysis` führt
`superseded_by_run_id` dafür mit.

## Thinking-Provenienz (`annotate-thinking`)

```bash
bun src/cli.ts annotate-thinking --help
bun src/cli.ts annotate-thinking --dry-run --experiment-like='framework130x2v43s65x2%' --work=/var/tmp/tp
bun src/cli.ts annotate-thinking            # alle Runs ohne aktuelle Annotation
```

Schreibt je Run die Annotation `thinking-provenance/thinking-provenance-v1` (Engine-Version unter
`$.engine.version`). Grundlage ist der Rohdump je LLM-Aufruf im Artefaktspeicher
(`…/raw/llm/*.json`, Zuordnung zu `llm_calls` über `requestId`, sonst eindeutiges `label`). Je
Aufruf: gesendete Denk-Felder (`sent`), wirksame Stufe (`effortEffective` + `effortEvidence`),
`reasoningTokens`/`visibleTokens`, `method` (`provider-reported` | `tokenizer-recount` |
`total-minus-visible` | `thinking-off` | `unavailable`), Tokenizer-Hash, `residualTokens`
(completion − Denken − sichtbar) und `providerDeviation`; dazu Run-Summen unter `$.run`.

- vLLM-Qwen meldet keine `reasoning_tokens`: Nachzählung von `reasoning`/`response` mit dem
  gepinnten HF-Tokenizer, ohne Denktext `completion − tok(response) − 2`. Stufe: Qwen3.6
  `none-levels` (Template kennt nur an/aus), Qwen3.8 Template-Default `xhigh`, je Aufruf belegt
  durch Rendern des Chat-Templates und Abgleich mit `usage.prompt_tokens`.
- OpenRouter-Gemma 4 unterzählt `reasoning_tokens` um ~9 %: Nachzählung hat Vorrang.
  `reasoning: {enabled: true}` → `provider-default`.
- Provider-Zahl bei vorhandenem Denktext 0 oder außerhalb 2–8 Zeichen/Token (MiMo, ox-alpha):
  `provider-implausible`, `method = unavailable`, kein Schätzwert.
- Rohdaten (`runs`, `llm_calls`, Artefakte) bleiben unverändert; die Spalten
  `runs.llm_reasoning_tokens`, `llm_visible_output_tokens` und `reasoning_effort_effective` sind
  für vLLM bzw. nicht gesendete Stufen falsch belegt. Die Analyse liest die Annotation und fällt
  nur ohne sie auf die Spalten zurück.

Die Nachzählung läuft über `scripts/thinking-tokenize.py` (`uv run --script`, Abhängigkeiten in
`thinking-tokenize.py.lock` gepinnt). Tokenizer-Dateien liegen SHA-256-geprüft unter
`$MA_DATA_ROOT/cache/tokenizers/<repo>/<revision>/` und werden bei Bedarf von HF nachgeladen.

## Deterministische Fehlerklassifikation

`categorize-run` erzeugt neben Evaluationsvalidität und Outcome ein evidenzreiches
`fault-classification-v3` der Taxonomie `2.0`. Das Artefakt enthält normalisierte Compiler-, Runtime- und
Assertion-Observations, Codeorte mit Artefaktherkunft, Test-/Expected-/Actual-Informationen,
Runden- und Prozesszusammenfassungen sowie ausschließlich hochpräzise deterministische Root
Causes.

Ein gültiger Fehlschlag kann null bis beliebig viele gleichrangige Faults tragen. Jede Fault
referenziert mindestens eine erklärte Observation; es gibt weder eine Primärrolle noch eine
künstliche `UNDETERMINED`-Fault. Offene Observations bleiben sichtbar. Ihre Abdeckung wird in den
Views aus Observation↔Fault-Relationen berechnet und nicht als eigener Status persistiert.

Hat ein gültiger Fehlschlag keine belegte Fault oder noch offene Observations, wird zusätzlich ein
`fault-diagnosis-request-v3` mit Status `AVAILABLE` geschrieben. Der Auftrag ist nur eine
deferbare Schnittstelle; der Command ruft kein LLM auf und die primäre Auswertung wartet nicht
darauf.

Alle Klassifikationsartefakte sind eingabehashgebunden und append-only. Vor dem Speichern prüft
ein deterministischer Validator Taxonomiecodes, Observation-Referenzen und Zustandskonsistenz.
Klassifikation und deferierbarer Diagnoseauftrag werden als versionierte Annotations gespeichert.
Die Views `fault_run_analysis`, `fault_run_faults`, `fault_run_tags`,
`fault_run_observations` und `experiment_result_summary` stellen sie ohne JSON-Auswertung in den
Grafana-Panels bereit. `fault_run_analysis` enthält unter anderem Fault- und Observation-Zahlen
sowie die abgeleitete `observation_coverage`. Nicht klassifizierte Runs bleiben ausdrücklich
sichtbar.

## Checkpoints

```bash
# Vollprüfung, konsistenter Snapshot, entferntes Backup und Restoreprüfung
npm run db:checkpoint

# Bewusst nur lokal, beispielsweise für Entwicklung und Tests
npm run db:checkpoint -- --local-only

# Nur, wenn seit dem letzten remote verifizierten Checkpoint ingestiert wurde (Timer, Batches)
npm run db:checkpoint -- --if-due

# Aufbewahrung lokaler Vollkopien anzeigen bzw. anwenden
npm run db:checkpoint -- prune --dry-run
npm run db:checkpoint -- prune
```

Ingestion erzeugt keinen Checkpoint. Jeder schreibende Befehl (`ingest-*`, `import`,
`categorize-*`, `annotate-thinking`, `re-exec-ingest`, `init`) vermerkt die Änderung in
`checkpoints/.checkpoint-due.json`; `--if-due` vergleicht diesen Zeitpunkt mit dem Start des
letzten remote verifizierten Checkpoints (mit `--local-only` zählen auch lokale).

Nach jedem erfolgreichen Checkpoint (abschaltbar mit `--no-prune`) und über `checkpoint prune`
bleiben lokal die neuesten 5, je Kalendertag (Ortszeit) der neueste der letzten 30 Tage und der
neueste remote verifizierte Checkpoint. Gelöscht werden nur ältere Kopien, deren Report
`remote.status = verified` trägt; Verzeichnisse ohne lesbaren Report oder außerhalb des
Namensschemas (z. B. `manual/`) bleiben stehen. Entfernte Snapshots werden nicht angefasst.

`--hash-cache` bestätigt unveränderte Artefakte (Größe, mtime, ctime, Inode gleich, letzte echte
Hashprüfung höchstens 7 Tage alt) aus `checkpoints/.artifact-hash-cache.json`, statt sie neu zu
lesen. Ohne die Option bleibt es bei der Vollhashprüfung; der Cache wird in jedem Lauf
fortgeschrieben. Report-Format und `verification.hashVerified` bleiben gleich.

`db:checkpoint` hasht alle registrierten Artefakte erneut, prüft SQLite und Fremdschlüssel,
schreibt einen konsistenten Snapshot und einen maschinenlesbaren `checkpoint.json`-Report. Ohne
`--local-only` sichert der Command den neuen Checkpoint, den vollständigen content-addressierten
Artefaktbaum, Receipts und eine gegebenenfalls vorhandene Outbox in ein entferntes Backup
(`src/remote-backup.ts`).
Anschließend liest er den SQLite-Snapshot und eine deterministische Artefaktstichprobe aus dem
neuen Remote-Snapshot zurück und vergleicht ihre SHA-256-Werte. Ein lokaler Checkpoint bleibt auch
bei einem Remote-Fehler erhalten, der Command liefert dann aber bewusst Exitcode 1.

Der lokale Report dokumentiert Snapshot-ID und Restoreprüfung. Dass Quelldaten gelöscht werden
dürfen, wird daraus nicht abgeleitet; nur die lokalen Checkpoint-Kopien selbst fallen unter die
Aufbewahrungsregel.

## Sicherheitsmodell

- Finalisierte Runs werden nicht überschrieben; identische Records werden über ihren Hash
  dedupliziert, unterschiedliche Revisionen derselben semantischen Identität bleiben getrennt.
- SQLite nutzt Fremdschlüssel, WAL, `synchronous=FULL` und transaktionale Imports.
- `verify --full` prüft SQLite, Fremdschlüssel, Dateigrößen und jeden Artefakt-Hash.
- `backup` erzeugt nach einem Checkpoint einen konsistenten SQLite-Snapshot mit SHA-256-Datei.
- `checkpoint` kombiniert Vollprüfung, Snapshot, entfernte Sicherung und selektive
  Remote-Restoreprüfung; jeder Teilschritt ist fail-closed. `--if-due` sichert nur nach
  Ingestion, `prune` wendet die Aufbewahrungsregel auf lokale Kopien an.
- `compact` prüft den Store vor und nach `VACUUM` und gibt nach Schemaänderungen freie Seiten
  kontrolliert an das Dateisystem zurück.
- Quelldateien dürfen erst nach erfolgreichem Import, vollständiger Prüfung und vorhandenem Backup
  entfernt werden.
