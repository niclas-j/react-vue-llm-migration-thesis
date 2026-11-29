# Versions-Migrations-Harness (Vue 2->3, React 17->18)

Testbasierte Evaluation LLM-gestuetzter **Versions-Migrationen** auf Symbol-Ebene S1-S4. Ein Repo
hat eine Major-Migration durchlaufen (z. B. Vue 2 -> 3); wir bestimmen einen `beforeRef` (letzter
Stand mit alter Major, Tests gruen) und einen `afterRef` (Stand mit neuer Major, Tests gruen). Das
Modell bekommt die Vorher-Fassung eines Symbols und migriert es auf die Ziel-Major; die migrierte
Datei wird in den Nachher-Baum eingesetzt und die zum Symbol gehoerenden **Tests des Nachher-Baums
laufen als Orakel**.

## Grobarchitektur

```mermaid
flowchart LR
    A["GitHub-Daten sammeln"] --> B["Kandidaten prüfen"]
    B --> C["Migrationsfälle auswählen"]
    C --> D["Experimentkorpus einfrieren"]
    D --> E["LLM migriert Code"]
    E --> F["Zieltests ausführen"]
    F --> G["Ergebnisse auswerten"]
```

## Abgrenzung zur Framework-Port-Harness (`../harness`)

Beide messen dasselbe Format (LLM-Migration + Test-Orakel, Triage analog C5), aber:

- Die Framework-Port-Harness portiert **React <-> Vue** und muss dafuer die Tests der Quelle in die
  Zielsprache **portieren** (Praeambel, maschinell ueber die Treue-Gates C1–C5 geprueft, per
  SHA-256 eingefroren) — die Test-Portierung ist ein eigener Fehlerkanal
  (Assertion-Schaerfe-Drift).
- Diese Harness migriert **innerhalb desselben Frameworks ueber Major-Versionen** (Vue 2->3,
  React 17->18). Das Orakel sind **direkt die Tests der Nachher-Version aus dem echten
  Migrations-Repo** — keine Test-Portierung. Die Sensitivitaet des Orakels wird vor dem
  Experimentkorpus einmalig über eine **Baseline** geprüft (unveränderte Vorher-Datei am
  Nachher-Pfad; Erwartung: Tests scheitern) und kryptografisch eingefroren.

Provider-, Config- und Rundensemantik kommen aus dem neutralen Experimentkern
(`../experiment-core`); die Symbol-Discovery wird aus `../extractor/src` wiederverwendet.

Eine optionale, vor dem Korpus-Freeze laufende Testverstärkung erzeugt einen zusätzlichen
Before-Test und leitet daraus identity-first ein After-Gegenstück ab. Standardmäßig sieht das
Migrationsmodell nur den synthetischen Before-Test; `visibility=hidden` hält ihn für einen
späteren Ablationsarm zurück.

## Voraussetzungen

- `gh` (GitHub CLI) authentifiziert (`gh auth status`) — nur fuer `discover`.
- `DEEPSEEK_API_KEY` in der Umgebung — fuer DeepSeek-Läufe ohne `--dry-run`.
- Für OpenCode Go: `OPENCODE_GO_API_KEY`, optional `OPENCODE_GO_BASE_URL` (Default
  `https://opencode.ai/zen/go/v1`), Provider `opencode-go` und direkte Modell-ID wie
  `deepseek-v4-flash`.
- Für OpenAI-kompatible Endpunkte: `OPENAI_BASE_URL` und `OPENAI_API_KEY`; die URL
  endet auf `/v1`, Zugangsdaten kommen ausschließlich aus der Umgebung.
- Für OpenRouter: `OPENROUTER_API_KEY`; zulässig sind konkrete Modell-IDs einschließlich
  `author/model:free`, der dynamische Router `openrouter/free` wird abgelehnt.
- Der gemeinsame Experimentkern muss einmalig installiert sein:

  ```bash
  cd pipelines/experiment-core && npm install
  ```

- Die Symbol-Discovery wird aus dem Extraktor importiert; dessen Dependencies (`ts-morph`,
  `@vue/compiler-sfc`) muessen einmalig installiert sein:

  ```bash
  cd pipelines/extractor && npm install
  ```

- Diese Harness selbst installieren:

  ```bash
  cd pipelines/version-harness && npm install
  ```

- Fuer historische Repos bestimmt `validate` die Node-Major aus paketlokaler und anschließend
  workspaceweiter `.nvmrc`, `.node-version`-/Volta- sowie CI-Provenienz. Breite Engine-Ranges
  werden nicht mehr blind auf ihre kleinste Major reduziert; bei historischen CI-LTS-Aliasen wird
  die zum Commitdatum gehörige kompatible LTS-Major verwendet. Verfügbar sind `mise`/`fnm`;
  andernfalls werden Node und der passende Paketmanager reproduzierbar über `npx -p`
  bereitgestellt.

## Schrittfolge

Jeder Schritt ist ein eigener Befehl mit eigenem Artefakt; nichts ist all-or-nothing, alles ist
idempotent (bereits Vorhandenes wird uebersprungen, `--force` erzwingt Neuaufbau).

### Externer Result-Store statt Git-Promotion

Der Work-Baum liegt standardmäßig unter
`${MA_DATA_ROOT}/work/version-harness`. Nach der atomaren Finalisierung wird jeder Lauf synchron
in `${MA_DATA_ROOT}/db/results.sqlite` ingestiert; große Dateien landen dedupliziert unter
`${MA_DATA_ROOT}/artifacts/sha256/`. Das verbleibende Laufverzeichnis ist danach nur noch Outbox
und darf nach Vollprüfung und Backup entfernt werden.

Der folgende Promoter bleibt ausschließlich als Legacy-Werkzeug für alte Work-Bäume erhalten:

```bash
# vom Repository-Root; mehrere getrennte Git-Worktrees in einer Transaktion pruefen
npm run artifacts:promote -- \
  --work=/pfad/worktree-a/pipelines/version-harness/work \
  --work=/pfad/worktree-b/pipelines/version-harness/work \
  --dry-run

# erst nach erfolgreichem Dry-Run schreiben
npm run artifacts:promote -- \
  --work=/pfad/worktree-a/pipelines/version-harness/work \
  --work=/pfad/worktree-b/pipelines/version-harness/work \
  --apply
```

Das Legacy-Werkzeug übernimmt
Resultat, Log, Prompt, LLM-Rohtranskript und kompakte Code-/Testsnapshots, aber keine Klone,
`node_modules`, Buildausgaben oder vollstaendigen Laufbaeume. Alte Runs ohne `artifacts/` werden
aus ihrem noch vorhandenen Laufbaum und `symbols.json` einmalig als kompakte Snapshots gesichert.
Bei diesen Legacy-Rekonstruktionen wird die fehlende historische Commit-Bindung explizit als
`unverified` markiert; der Testvertrag muss dagegen exakt mit dem Run-Ergebnis uebereinstimmen.
Qualification-Logs werden ebenfalls als ungebundene Workdir-Assoziation gekennzeichnet. Jedes Ziel
besitzt ein SHA-256-Manifest; abweichende bestehende Ziele oder Hashfehler brechen vor der ersten
Zielveroeffentlichung ab. Einzeldateien ab 90 MiB werden verlustfrei als `.gz` gespeichert; das
Manifest enthält zusätzlich Hash und Bytezahl der unkomprimierten Quelle. Neue Läufe verwenden
keine Git-Promotion mehr.

### 1. discover — ereigniszentrierte PR-Suche

Der primäre Suchpfad startet bei explizit benannten, gemergten Vue-2→3-Pull-Requests. Dadurch sind
Base- und Merge-SHA bereits als kausales Vorher-/Nachher-Ereignis gegeben. Titelqueries und
Merge-Zeitraum werden vollständig eingefroren. Neue Query-Blätter werden auf höchstens 100
Treffer geteilt und nach jeder GitHub-Seite samt Cursor atomar gespeichert; dadurch sind auch
lange Suchen nach API- oder Netzwerkfehlern ohne Trefferverlust fortsetzbar.

`--query-set=base|extended` wählt den Phrasensatz: `base` (Default) sind die bisherigen
Titelphrasen, `extended` hängt je Framework zusätzliche Phrasen dedupliziert an (Basis zuerst).
Das Set steht als `querySet` im `query-manifest.json` und ist wie das Intervall eingefroren;
Altmanifeste ohne Feld gelten als `base`. Zwei generische Erweiterungsphrasen (`"vue 3"`,
`"react 18"`) laufen ohne Bot-Pull-Requests (`-author:app/dependabot -author:app/renovate`), weil
Bot-PRs reine Versionsanhebungen ohne Migrationsarbeit sind und dort über 80 % der Titeltreffer
stellen; die Basisqueries bleiben unverändert. `baseQueries` im Manifest führt die tatsächlich
gesendeten Query-Strings.

Der Suchstand (Treffer und Segment-Cursor) wird atomar und gemeinsam geschrieben, aber nur alle 20
Suchseiten sowie am Segmentende. Ein Abbruch kostet damit höchstens die letzten Seiten, die der
Resume erneut holt; Treffer ohne passenden Cursor-Stand kann es nicht geben.

`--reuse-qualification=<snapshot>` übernimmt Qualifikationsergebnisse eines früheren Snapshots:
PRs mit gleicher URL **und** gleicher Base-/Merge-SHA behalten ihr Ergebnis unverändert
(`reusedFrom` im Eintrag) und werden nicht erneut bei GitHub abgefragt. Die Gates bleiben
unverändert; die Metadatengates (Fork, Archiv, Sterne, Lizenz) kosten keine Abfrage und werden
gegen den neuen Suchstand neu ausgewertet.

```bash
# vollständiger, resumierbarer Vue-2→3-PR-Snapshot mit eingefrorenem Intervall
npm run discover:prs -- --framework=vue --search-prs --snapshot=2026-07-13-prs \
  --from=2018-01-01 --to=2026-07-13

# erweiterter Phrasensatz, Qualifikation übernimmt den alten Snapshot
npm run discover:prs -- --framework=vue --search-prs --snapshot=2026-09-17-prs-ext \
  --query-set=extended --from=2018-01-01 --to=2026-09-17
npm run discover:prs -- --framework=vue --qualify-prs=2026-09-17-prs-ext \
  --reuse-qualification=2026-08-04-prs

# billiger statischer Funnel: Metadaten, PR-Dateien, package.json/tsconfig an beiden SHAs
npm run discover:prs -- --qualify-prs=2026-07-13-prs

# Kandidatenliste aus einem bereits qualifizierten Snapshot erneut synchronisieren
npm run discover:prs -- --sync-pr-candidates=2026-07-13-prs

# React 17→18: eigener Snapshot, Datenroot und eigenes Kandidatenmanifest
npm run discover:prs -- --framework=react --search-prs --snapshot=2026-07-15-prs \
  --from=2018-01-01 --to=2026-07-15 \
  --data=decisions/candidates/version-migrations/react-17-to-18
npm run discover:prs -- --framework=react --qualify-prs=2026-07-15-prs \
  --data=decisions/candidates/version-migrations/react-17-to-18 \
  --candidates=decisions/candidates/version-migrations/react-17-to-18/candidates.json
npm run discover:prs -- --framework=react --sync-pr-candidates=2026-07-15-prs \
  --data=decisions/candidates/version-migrations/react-17-to-18 \
  --candidates=decisions/candidates/version-migrations/react-17-to-18/candidates.json
```

Getrackte Ausgaben: `pull-requests.json`, `query-manifest.json` und `qualification.json` unter
`decisions/candidates/version-migrations/vue-2-to-3/discovery/<snapshot>/`. Akzeptierte PR-Paare
werden kompatibel in
`decisions/candidates/version-migrations/vue-2-to-3/candidates.json` zusammengeführt.
Eine erneute Qualifikation ersetzt dabei den bisherigen PR-Teil der Kandidatenliste vollständig,
damit nach Gate-Korrekturen keine veralteten PR-Treffer erhalten bleiben.
Die Qualifikation schreibt nach jedem GraphQL-Batch einen Versionsstand. Wird derselbe Snapshot um
weitere Titelqueries erweitert, werden bereits mit derselben Gate-Version geprüfte PR-URLs
übernommen und nur neue Ereignisse abgefragt.

#### Vergleichsarm: Repository-/Tag-Suche

Grenze bestimmen: erster Tag mit neuer Framework-Major (aus der package.json des Tags gelesen,
`dependencies` > `devDependencies` > `peerDependencies`), Binaersuche ueber die semver-sortierten
Tags. Rationale: die Framework-Major ist entlang der Version monoton nicht-fallend, also findet die
Binaersuche die Grenze in O(log n) package.json-Abrufen statt linear.

Dieser ältere Vergleichsarm ist ebenfalls getrennt: Zuerst wird der unveränderte GitHub-Rohpool mit Query- und
Zeitprovenienz eingefroren; anschließend wird die teurere Tag-/Commit-Analyse resumierbar darauf
ausgeführt. Vue-SFC-Repositories werden über eine eigene `language:Vue`-Query erfasst. Ein
JavaScript-, TypeScript- und Vue-Sprachqueries bilden getrennte, anschließend deduplizierte
Sucharme. Für Ergänzungssuchen kann ein früherer vollständiger Snapshot als Vergleich angegeben
werden; dann bleibt der vollständige neue Rohpool erhalten, während die Analyse ausschließlich
`repositories-delta.json` verarbeitet. Ein Vue-2-Tag gilt nur dann als `before`, wenn sein Commit im Git-Graph tatsächlich Vorfahr des
Vue-3-Tags ist (Parallelzweige werden nicht als Zeitfolge fehlinterpretiert).

```bash
# vollständiger Topic-/Sprach-Snapshot (Sternintervalle werden bei >1.000 Treffern geteilt)
npx tsx src/discover.ts --search --snapshot=2026-07-13

# quota-schonender JavaScript-Ergänzungsarm; alter Snapshot bleibt unverändert
npx tsx src/discover.ts --search --snapshot=2026-07-14-js \
  --languages=JavaScript --exclude-snapshot=2026-07-13
npx tsx src/discover.ts --analyze=2026-07-14-js --scope=delta

# ergänzender Snapshot gezielter Migrationscommits, danach Metadaten in GraphQL-Batches
npx tsx src/discover.ts --search-commits --snapshot=2026-07-13-commits
npx tsx src/discover.ts --enrich=2026-07-13-commits

# Tag-Paare analysieren; schreibt nach jedem Repo einen Resume-Stand
npx tsx src/discover.ts --analyze=2026-07-13 --limit=100
npx tsx src/discover.ts --analyze=2026-07-13-commits --limit=300

# einzelnes Repository prüfen
npx tsx src/discover.ts --probe owner/repo
```

Getrackte Ausgaben liegen unter
`decisions/candidates/version-migrations/vue-2-to-3/discovery/<snapshot>/`:
`query-manifest.json`, `repositories.json`, optional `commits.json`/`enrichment.json` und
`pair-analysis.json`. Die zusammengeführten akzeptierten Paare stehen kompatibel in
`decisions/candidates/version-migrations/vue-2-to-3/candidates.json`.

### 2. validate — beide Endpunkte muessen gruen sein

```bash
npx tsx src/validate.ts ankurk91/vue-toast-notification
# Refs aus dem Vue-Kandidatenmanifest; oder explizit: --before=<ref> --after=<ref>
```

Klont das Repo nach `<workRoot>/<owner>__<repo>/repo`, legt per `git worktree` die Baeume `before/`
und `after/` an, erkennt den Paketmanager am nächsten Lockfile-Anker des konfigurierten
`packageRoot`, installiert, ermittelt das Test-Script und fuehrt die Tests aus (Timeout 10 min).
Jest wird stets mit `--watch=false --ci --no-cache` gestartet. Reine Skriptdelegationen werden bis
zum Runner verfolgt. Bei zusammengesetzten Testskripten muss zuerst das unveränderte native Skript
vollständig grün sein; anschließend erzeugt ein separater lokaler Runner-Aufruf den strukturierten
Report, damit Jest-/Vitest-/Mocha-Argumente nicht bei einem nachgelagerten Lint-/Typecheck landen.
Jeder zeitbegrenzte Befehl läuft in einer von GNU `timeout` verwalteten Prozessgruppe; nach `TERM`
folgt nach fünf Sekunden `KILL`, sodass keine Watch-Kinder zurückbleiben. Ist der Before-Stand nicht
grün, wird die methodisch irrelevante After-Validierung übersprungen. Before wird einmal gebaut
und getestet; After wird einmal gebaut und zweimal getestet. Ausgabe:
`<workdir>/validation.json` und Logs unter `<workdir>/logs/`. Validation- und Installationscache
sind an die aktuelle `validationPolicy` gebunden. Grüne Nachweise der unmittelbar vorherigen
Policy mit demselben Protokoll bleiben als Evidenz kompatibel; rote Nachweise der Vorgängerpolicy
belegen nur deren Umgebungswahl und gelten nicht als Ausschluss. Andere ältere Artefakte werden
nicht stillschweigend wiederverwendet.

Die Umgebungswahl von `version-validation-policy-v16` folgt ausschließlich Repositorymetadaten:
die pnpm-Major stammt aus `lockfileVersion` (bzw. aus `packageManager`) und wird auf die von der
gewählten Node-Major tragbare Version abgesenkt, nie umgekehrt; aus einer CI-Matrix wird die
kleinste `engines`-konforme Major genommen, `.nvmrc`/`.node-version`/Volta gelten nur, wenn sie
`engines` erfüllen, sonst die kleinste konforme LTS; die Commitdatums-LTS unterschreitet die
`engines`-Untergrenze nicht. Es gibt keinen Host-Node-Fallback: nach einem Engine-/Syntaxfehler
folgen höchstens zwei ältere, `engines`-konforme LTS-Majors (`nodeAttempts` in `validation.json`),
und Before und After laufen unter derselben Major, sofern beide Stände sie zulassen (`nodePlan`).
Workspace-Wurzeln (npm-/Yarn-/pnpm-Workspaces, Lerna, nx, turbo) bauen vor dem Zielpaket ihr
Root-Buildskript mit 30-Minuten-Budget. Ohne Testskript und ohne paketlokales Runner-Binary wird
kein `npx <runner>` gestartet; das bleibt ein technischer, wiederholbarer Fehler. Rein
browsergetriebene Testskripte (`start-server-and-test`, Cypress, Nightwatch, Playwright, Karma …)
gelten als `unsupported-test-runner` und damit als eigener terminaler Ausschlussgrund statt als
fehlgeschlagene Tests.

Drei Regeln ergänzen die Umgebungswahl, ohne die Policy zu ändern; grüne v16-Nachweise bleiben
gültig. Erstens deckelt ein `node-sass`-Eintrag (Manifest oder Lockfile) die Node-Leiter auf die
höchste Major, für die diese `node-sass`-Major noch Prebuilt-Binaries ausliefert (4.x→14, 5.x→15,
6.x→16, 7.x→17, 8.x→19, 9.x→20); die Deckelung darf die aus CI/`engines` abgeleitete Wahl
unterschreiten, weil darüber node-gyp aus dem Quelltext übersetzt und an der fehlenden
python2-Toolchain scheitert. Zweitens lösen delegierte Monorepo-Testskripte (`nx test <projekt>`,
`nx run <projekt>:test`, `lerna run test --scope=…`, `turbo run test --filter=…`,
`pnpm --filter … test`, `yarn workspace … test`) auf das Projektverzeichnis auf — über
`project.json`, `workspace.json`/`angular.json` oder die Workspace-Globs —, und Build wie Tests
laufen dort mit der Konfiguration des Projekts statt im Repository-Root. Drittens gelten fehlende
Host-Werkzeuge (`gyp ERR!` mit `Can't find Python executable`, `python2`, `sh: 1: <cmd>: not found`)
als Fehlerart `host-environment` mit Kategorie `infrastructure`; sie führen zum Repositorystatus
`infrastructure-retry` statt zu einem dauerhaften Ausschluss.

### 3. symbols — Symbole S1-S4 auf dem after-Baum

```bash
npx tsx src/symbols.ts ankurk91/vue-toast-notification
```

Symbol-Discovery (S1 Hook/Composable, S2 Komponente, S3 Modul, S4 Programm) und Test-Zuordnung aus
dem Extraktor; im Nachher-Baum zaehlt zusaetzlich jede `.vue`-Datei mit Export als S2-Kandidat (auch
reine Options-API-Komponenten ohne Composition-Marker). Zu jeder Nachher-Datei wird die Entsprechung
im before-Baum gesucht (exakter Pfad, sonst gleicher Basisname mit anderer Extension, sonst gleicher
Export-/Komponentenname). Betroffenheit (`affected`): whitespace-normalisierter Inhalt von Vorher-
und Nachher-Datei differiert. Als direktes Orakel zaehlen nur Testdateien, die der scoped
Jest-/Vitest-/Mocha-Runner wirklich ausfuehren kann. Cypress-/Playwright-Specs sowie deren
Blueprints, Page Objects und Supportdateien werden nicht an einen Unit-Runner uebergeben; ohne
anderes ausfuehrbares Orakel bleibt das Symbol strukturell ausgeschlossen. Ausgabe:
`<workdir>/symbols.json`.

Validierung und Symbolgewinnung lassen sich resumierbar über alle Kandidaten fahren. Der
installationsfreie Preflight priorisiert Kandidaten nach der Zahl geänderter Implementierungsdateien;
danach werden die tatsächlich direkt getesteten und betroffenen Symbole zuerst vollvalidiert. Die
Priorisierung verändert kein Gate und entfernt keinen Kandidaten:

Eine gecachte grüne Validation kann auch dann wiederverwendet werden, wenn ihre reproduzierbaren
Git-Worktrees zwischenzeitlich bereinigt wurden. Vor Symbolgewinnung und integrierter Eligibility
materialisiert der Batch `before/after` automatisch neu; für Eligibility stellt er zusätzlich die
policyaktuelle Installation und den Build des After-Baums wieder her. Die bereits belegten
wiederholten Volltests werden dabei nicht erneut ausgeführt.

```bash
npm run batch -- --stage=validate --concurrency=2
npm run batch -- --stage=symbols --concurrency=2

# billiger AST-Preflight vor Installation, Build und vollständiger Testsuite
npm run batch -- --stage=preflight --pending-only --limit=10 --concurrency=6

# nur der neue PR-Sampling-Frame
npm run batch -- --stage=validate --source=migration_pr --concurrency=2
npm run batch -- --stage=symbols --source=migration_pr --concurrency=2

# fehlgeschlagene Paare nach einem Setup-Fix erneut prüfen; bereits neu geprüfte Repos ausnehmen
npm run batch -- --stage=validate --failed-only --exclude=owner/repo,owner2/repo2 --concurrency=2

# React 17→18 mit eigenem Daten-/Arbeitsbereich; verworfene Klone danach bereinigen
npm run batch -- --stage=validate --concurrency=4 --prune-rejected \
  --candidates=decisions/candidates/version-migrations/react-17-to-18/candidates.json \
  --data=decisions/candidates/version-migrations/react-17-to-18 \
  --work=pipelines/version-harness/work/react-17-to-18
npm run batch -- --stage=symbols --concurrency=4 \
  --candidates=decisions/candidates/version-migrations/react-17-to-18/candidates.json \
  --data=decisions/candidates/version-migrations/react-17-to-18 \
  --work=pipelines/version-harness/work/react-17-to-18
```

Das getrackte Summary liegt unter
`decisions/candidates/version-migrations/vue-2-to-3/qualification-summary.json`.

### 4. Zustandsbasierter Korpus-Refresh — Prüfung, Eligibility und Freeze

```bash
# Plan für beide Richtungen anzeigen; keine Builds, Tests oder Schreibzugriffe
npm run corpus:refresh -- --direction=all --concurrency=2 --dry-run

# Resumierbarer Gesamtlauf für Vue und React
npm run corpus:refresh -- --direction=all --concurrency=2

# Bei Bedarf nur eine Richtung nachziehen; dataset-index.json wird erst bei "all" erneuert
npm run corpus:refresh -- --direction=vue --concurrency=2
```

Die Kandidatensuche verwendet TypeScript ausschließlich als gespeicherten Hinweis, nicht als
Ausschlussgate. JavaScript-, TypeScript- und gemischte Implementierungen durchlaufen dieselben
Lizenz-, Versions-, Build- und Testgates.

Jeder Validierungsprozess kapselt npm-, Yarn-, pnpm- und Corepack-Caches in seinem eigenen
Harness-Tempverzeichnis und entfernt dieses beim Prozessende. Abgebrochene Prozess-Sessions
werden beim nächsten Start anhand ihrer nicht mehr existierenden PID bereinigt. Vor jedem
externen Clone-, Worktree-, Install-, Build- oder Testschritt müssen mindestens 10 GiB frei sein;
andernfalls wird das Repository als Infrastruktur-Retry gespeichert, bevor die Platte vollläuft.
Zusätzlich müssen vor jedem dieser Kindprozesse mindestens 4 GiB laut Linux
`MemAvailable` verfügbar sein. Unterschreitet der Host diese Reserve, wird
`memory-pressure` als Infrastrukturursache im Repositoryzustand gespeichert, ohne den Prozess
überhaupt zu starten.
Kindprozesse verwenden das lokal installierte `tsx` direkt und erzeugen keinen zusätzlichen
globalen `npx`-Cache.

`corpus:refresh` startet je Richtung genau einen Repository-Pipelinebatch und danach den Freeze.
Erfolgreich eingefrorene Richtungen werden anschließend automatisch und transaktional über
`result-store:ingest-corpus` in die externe SQLite-Source-of-Truth übernommen. Bei
`--direction=all` wird zuerst der gemeinsame Dataset-Index erzeugt und mit ingestiert; danach
führt der Workflow automatisch `db:checkpoint` einschließlich Storage-Box- und Restoreprüfung
aus. Ein Ingestions- oder Checkpointfehler liefert Exitcode 1, ohne Freeze-Artefakte zu entfernen.
Ein richtungsspezifischer Refresh ingestiert seinen Corpus bereits, wartet mit dem gemeinsamen
Checkpoint aber auf einen vollständigen `--direction=all`-Lauf.

Der Batch führt Preflight, beidseitige Repositoryvalidierung, Symbolgewinnung und die
symbolbezogenen Eligibility-Gates im bereits warmen Repository-Worktree aus. Build, Typecheck und
vollständige Repositorytests bleiben repositoryweit einmalige Validierungsschritte. Für
Eligibility werden nur die ausgewählten Symboltests gestartet. Die unabhängigen
Transplantations-Baselines werden pro Repository in bis zu `--concurrency` größenbalancierte
Worker-Chunks verteilt; ein globaler Prozesslimiter verhindert, dass Repository- und
Eligibility-Worker zusammen die konfigurierte Parallelität überschreiten. Symbole mit identischer
Testauswahl bleiben im selben Chunk, damit ihre Gold-Canary weiterhin nur einmal läuft. Jeder
Chunk meldet Start, ungefähr fünf aggregierte Heartbeats und seinen Abschluss; Setupfehler werden
unmittelbar mit Symbol-ID ausgegeben. Dadurch bleibt ein langer Repositorylauf sichtbar, ohne pro
Gate und Symbol mehrere Logzeilen zu erzeugen. Vor dem Start misst der Batch Baumgröße und freien
Speicher. Er reserviert dauerhaft mindestens 5 GiB und reduziert die Eligibility-Workerzahl
automatisch, wenn die angeforderte Parallelität diese Reserve unterschreiten würde.
Seine einzige kanonische Steuerungsquelle ist eine atomare Datei je Repository unter
`pipeline-state/`. `qualification-summary.json`, `symbol-pool.json` und
`eligibility-summary.json` werden daraus nach dem Batch vollständig neu abgeleitet und niemals
als Steuerungseingabe verwendet. Dadurch kann ein Lauf nach jedem Repository sicher fortgesetzt
werden, ohne einen separaten Qualifikations- oder Reviewpass.

Repository- und Symbolfehler beenden den Worker-Pool nicht: Ihr Status und die konkrete Ursache
bleiben in `pipeline-state/*.json`, `validation.json` beziehungsweise dem Eligibility-Artefakt
gespeichert, während unabhängige Kandidaten weiterlaufen. Ein unerwarteter Repositoryfehler wird
zusätzlich als `lastProcessingError` im kanonischen Repositoryzustand festgehalten. Der Batch
liefert nach dem Join trotzdem Exitcode 1, solange offene Zustände existieren. `corpus:refresh`
überspringt dann nur den Freeze der betroffenen Richtung, bearbeitet weitere Richtungen und
beendet sich erst anschließend mit Exitcode 1. Derselbe Befehl versucht dank `--pending-only`
später ausschließlich die offenen Zustände erneut.

Der Workflow speichert den aktuellen Git-SHA und Dirty-Status als Provenienz, blockiert den
Korpusrefresh aber nicht aufgrund eines neuen HEAD oder lokaler Änderungen.

Ein strukturell geeignetes Symbol wird ohne menschlichen Prüfschritt automatisch
`qualified`, sobald sein aktueller Eligibility-Nachweis `eligible` ist. Historische `behavior-reviews.json` bleiben als
Bestandsartefakte erhalten, sind aber weder Eingabe noch Gate des aktuellen Flows. Mögliche
fachliche Co-Changes realer Migrationsereignisse werden als Limitation behandelt, nicht durch
eine subjektive Einzelfallprüfung operationalisiert.

Eligibility führt die Transplantations-Baseline weiterhin separat je Symbol aus. Identische
Gold-Canaries desselben Zielbaums, Paketroots und derselben Testselektion werden innerhalb eines
Repository-Chunks nur einmal ausgeführt und danach wiederverwendet. Jeder Worker materialisiert
den validierten After-Baum höchstens einmal. Vor dem nächsten Symbol setzt `rsync --delete` diesen
Baum vollständig auf den After-Stand zurück; Testartefakte und die vorherige Transplantation werden
dabei entfernt. Die Symbolfälle bleiben dadurch isoliert, ohne auf ext4 denselben mehrgigabytegroßen
Baum pro Symbol erneut zu kopieren. Kombinierte Transplantationen sind ausdrücklich unzulässig,
weil sie Fehler zwischen Symbolen maskieren oder erzeugen könnten. Abgebrochene Worker-Scratch-
Bäume werden beim Resume vor einer neuen Plattenreservierung entfernt. Eine interne,
rein lokale Äquivalenz- und Performance-Evaluation steht über `npm run perf:eligibility` bereit
und schreibt ihre letzte Messung nach
`src/internal/performance/results/latest.json`. Die
resumierbaren `version-symbol-eligibility-v2`-Artefakte binden Ergebnis, Testaufruf, Zielbaum,
Vorher-Dateien, Symboldefinition, Runner-Version und Testtimeout kryptografisch. Die ambient
Node-Version bleibt im Artefakt als Provenienz erhalten, gehört aber nicht zur
Eligibility-Identität und ist kein Ausschlussgrund. Hat die Validation das Repository mit einer
historischen Node-Runtime installiert, verwenden Gold-Canary und Baseline automatisch denselben
`mise`-/`fnm`-/`npx`-Runtime-Prefix. Scoped Jest läuft zusätzlich `--runInBand`, damit die
Repository-Parallelität nicht durch interne Jest-Worker vervielfacht wird. Der direkte scoped
Aufruf verwendet dabei das paketlokale Runner-Binary des Paketroots statt eines möglicherweise
inkompatiblen Runners vom Workspace-Root. Gültige Nachweise werden beim Resume übersprungen.
Baseline-grüne sowie deterministisch nicht
ausführbare Gold-Canary-Symbole bleiben mit Ausschlussgrund im Gesamtpool, gelangen aber nicht in
den Experimentkorpus. Echte Infrastrukturabbrüche, `setup-error` oder fehlende Nachweise
verhindern den Freeze vollständig. Bei `sample --all` gilt dasselbe für noch nicht abgeschlossene
Symbole, Repository-Preflights, Validierungen und technische Retries, damit der Freeze den
vollständig ausgeschöpften Kandidatenstand repräsentiert. Eine deterministisch leere, durch die
Repository-Konfiguration ausgeschlossene Testselektion ist ein fachlicher Gold-Canary-Ausschluss
und wird nicht erneut versucht. Andere technische Fehler in der Gold-Canary sowie
Infrastrukturfehler in der Baseline persistieren ihr Diagnoseartefakt, markieren das Symbol als
`retry` und lassen unabhängige Kandidaten weiterlaufen. Sie verhindern weiterhin den Freeze. Ein
regulärer Assertion-Fail der Gold-Canary ist ebenfalls ein fachlicher Ausschluss. Bei zuvor grüner
Gold-Canary qualifizieren rote Assertions sowie ein
durch den transplantierten Vorher-Code ausgelöster Collection- oder expliziter `pretest`-Fehler
die Baseline: Sie belegen, dass der unveränderte Vorher-Code unter demselben Testorakel nicht
erfolgreich ist. Reportlose, aber unbekannte Runnerfehler bleiben `setup-error`.

JavaScript und TypeScript sind zugelassen; jedes Symbol wird aus seiner Implementierungs-Closure
je Seite als `ts`, `js` oder `mixed` klassifiziert. Der integrierte Freeze übernimmt mit
`sample --all` sämtliche automatisch qualifizierten Symbole ohne Repo-Cap und speichert
Ziehungsreihenfolge, Sprach- und Repo-Verteilung, den primären sowie den repo-balancierten
Sensitivitäts-Analyseplan sowie die festgeschriebenen Git-SHAs, Symbolfingerprints und Hashes der
eingefrorenen Symbolmerkmale und Eligibility-Artefakte in `version-corpus-v4`. Einzelne
Implementierungs- und Testdateien werden nicht redundant erneut gehasht. Ein abweichender vorhandener
Korpus wird deterministisch archiviert; ein inhaltlich identischer Freeze wird nicht neu
geschrieben. Der Freeze startet nur bei vollständig terminalen Repository- und Symbolzuständen.
Nach beiden Richtungen erzeugt `dataset:index` den gemeinsamen Index neu.

`symbol-features-v1` wird genau einmal pro Symbol eingefroren. Es enthält Source- und
Testumfang, approximative Zyklomatik, Closure-/Abhängigkeitsgrößen und die einmalig auf dem
Gold-Stand gemessene Coverage. Coverage ist eine deskriptive Kovariate: Fehlt die
Instrumentierungsunterstützung, wird `coverageStatus=unavailable|not-supported` gespeichert,
ohne das Eligibility-Gate zu verändern. Modellläufe referenzieren ausschließlich den
Feature-Hash; nur Outcome, Kosten, Zeiten und Output-Deltas werden je Run erhoben.

Die reguläre Batch-Pipeline erhebt Coverage standardmäßig. Für reine technische Diagnose- oder
Schnellläufe kann sie ausschließlich explizit mit `--no-collect-coverage` ausgesetzt werden;
`--collect-coverage` bleibt als kompatibler, wirkungsgleicher Aufruf erhalten.

Die strukturellen Full-Pools bleiben unverändert archiviert: Vue 2→3 umfasst 53 Symbole aus fünf
Repositories, React 17→18 umfasst 45 Symbole aus sechs Repositories. Der Eligibility-Freeze vom
2026-07-15 reduziert sie auf die tatsächlichen Experimentkorpora: Vue **23 Symbole aus drei
Repositories** (`6 ts`, `2 js`, `15 mixed`), React **16 Symbole aus vier Repositories** (`11 ts`,
`5 js`). Insgesamt referenziert `dataset-index.json` v2 damit 39 eligible Symbole; 57
Baseline-grüne und zwei nicht ausführbare Gold-Canary-Symbole bleiben ausschließlich in den
Qualifikationsartefakten erhalten.

### 5. run — LLM-Migration eines Symbols

```bash
# Direkte Einzelaufrufe benötigen den im Korpus referenzierten Eligibility-Nachweis:
npx tsx src/run.ts ankurk91/vue-toast-notification \
  --symbol="S2:src/index.ts#Toast" --dry-run \
  --eligibility-artifact=decisions/candidates/version-migrations/vue-2-to-3/eligibility/<artefakt>.json \
  --corpus-sha256=<korpus-hash> --feature-sha256=<feature-hash>

# echter Lauf (braucht DEEPSEEK_API_KEY):
npx tsx src/run.ts ankurk91/vue-toast-notification \
  --symbol="S2:src/index.ts#Toast" \
  --eligibility-artifact=decisions/candidates/version-migrations/vue-2-to-3/eligibility/<artefakt>.json \
  --corpus-sha256=<korpus-hash> --feature-sha256=<feature-hash>
```

Für den privaten Trace Viewer können mehrere Tasks unter einer Experiment-ID gruppiert werden:

```bash
npx tsx src/run.ts ankurk91/vue-toast-notification \
  --symbol="S2:src/index.ts#Toast" \
  --experiment="vue-2-auf-3-pilot-01" \
  --title="Vue 2→3 mit pass@1(10,3)" \
  --description="Erster Lauf des eingefrorenen Korpus mit dem gemeinsamen Doppel-Budget." \
  --tags="vue-2-zu-3,pass-at-1,pilot"
```

Beim ersten Task eines Experiments sind `--title` und `--description` Pflicht; dabei wird
`${MA_DATA_ROOT}/outbox/runs/<experiment-id>/experiment.json` angelegt. Weitere Tasks mit derselben ID lesen dieses
Manifest. Ohne `--experiment` gruppiert der Viewer Versionsläufe als importierten Legacy-Run pro
Repository.

### Paralleler Korpuslauf

Mehrere eingefrorene Korpus-Tasks werden über einen resumierbaren Worker-Pool ausgeführt. Die
Parallelität ist ein reiner Ausführungsparameter: Prompt, Modell, Budgets und Tests jedes Tasks
bleiben unverändert. Sie wird aus dem expliziten Flag oder der zentralen VPS-Policy aufgelöst und
anschließend im Experiment-Manifest, `batch-plan.json` und jedem `run-result.json` gespeichert.

Vor der Aufnahme in einen **neuen** Batch- oder Matrixplan wirkt ein separates Größen-Gate
`version-experiment-size-gate-v1`: `locBundle <= 10.000` und
`sourceFiles <= 128`. Die zugrunde liegende Eligibility und der eingefrorene Korpus werden dadurch
nicht verändert. v2-Pläne halten qualifizierte Ausgangsmenge, aufgenommene Tasks, Grenzwerte und
strukturierte Ausschlussgründe fest. Bereits vorhandene v1-Pläne werden beim Resume unverändert
ausgeführt; nur ein explizites Replan wendet die aktuelle Gate-Policy an.

```bash
# neues Experiment vorbereiten: nativer Dry-Run für jeden Task, kein LLM-Aufruf
npm run run:batch -- \
  --experiment=vue-2-zu-3-parallel-01 \
  --concurrency=6 \
  --dry-run \
  --title="Vue 2→3 – Parallelitäts-Pilot" \
  --description="Identischer Korpus mit bis zu sechs isolierten Task-Workern." \
  --tags="vue-2-zu-3,parallelitaet-6"

# echter resumierbarer Lauf
npm run run:batch -- \
  --experiment=vue-2-zu-3-parallel-01 \
  --concurrency=6
```

Ohne `--concurrency` verwendet der Versions-Batch den zentral hinterlegten VPS-Standard 6. Der
effektive Parallelismus ist `min(6, unabhängige Tasks)`; Repository-Sperren können ihn weiter
begrenzen. Matrix-Specs halten `execution.concurrency` weiterhin explizit fest.

Der Batch übernimmt zusätzlich `--provider`, `--model`, `--temp`, `--maxout`, `--thinking`,
`--reasoning-effort`, `--budget-n`, `--budget-m`, `--timeout`, `--llm-max-attempts`,
`--llm-backoff-base-ms`, `--context` und `--context-placement` unverändert in jeden Task.

Vor dem echten Lauf müssen das im Dry-Run erzeugte `experiment.json` und `batch-plan.json`
vorliegen. Bereits vorhandene Resultate derselben Experiment-/Symbol-Kombination werden
übersprungen. Ein reguläres PASS/FAIL beendet andere Worker nicht. Bei einem Prozessfehler, etwa
einem nicht aufgefangenen API-, Harness- oder Infrastrukturfehler, dürfen bereits laufende Tasks
enden; neue Tasks werden nicht mehr gestartet. Die Parallelität eines Experiments ist nach dem
Dry-Run unveränderlich — ein anderer Wert verlangt eine neue Experiment-ID. Jest-Tasks nutzen
isolierte Worker-Arbeitsbereiche und laufen mit einem je Slot persistenten Jest-Cache auch
innerhalb desselben Repositories parallel. Andere Runner bleiben innerhalb eines Repositories
seriell, solange ihre Cache-Isolation nicht belegt ist; Tasks verschiedener Repositories dürfen
parallel laufen.

Der Batchplan protokolliert zusätzlich `preflightNodeVersion`. Der Wert beschreibt die ambient
Laufzeit des jeweiligen Preflights, bindet aber weder Dry-Run noch echten Lauf und stoppt keinen
Provideraufruf. Experimentrelevant gebunden bleiben Git-Stand, Korpus-Freeze,
Eligibility-Artefakte und deren fachliche Eingaben.

Repository-Runtimes werden einmalig mit höchstens drei parallelen Warmup-Workern vorbereitet und
über `experiment-runtime.json` an Before-/After-SHA, Paketroot und Installationsmarker gebunden.
Weitere Batch- oder Matrixläufe verwenden sie ohne erneutes Klonen, Installieren, Bauen oder
Volltesten. Pro Experiment bestätigt ein zentraler `preflight-receipt.json` anschließend alle
Repository-Runtimes und Tasks; Kindprozesse prüfen nur diesen kleinen Beleg und ihren
Eligibility-Artefakthash. Repository-Runtimes bleiben repo- und Git-standgebunden erhalten,
damit weitere Experimente sie wiederverwenden können; sie werden nicht zeitgesteuert entfernt.
Nur flüchtige Worker-Bäume unter `.experiment-workspaces/` haben eine eigene Aufräumregel.
Vor jedem neuen Warmup bleiben mindestens 5 GiB Plattenreserve.

### Versionierter Guide-Kontext

Der freigegebene offizielle Vue-2→3-Guide-Core wird deterministisch aus einem festgehaltenen
Commit von `vuejs/v3-migration-guide` erzeugt. Der Generator speichert die unveränderten
Quellenauszüge, ihre Einzel-Hashes und den Hash des vollständigen Kontextartefakts:

```bash
npm run context:build
```

Ein Run lädt den Kontext über seine stabile ID. Der Loader prüft den SHA-256 vor jedem Task;
`initial-only` fügt ihn ausschließlich dem ersten Modellaufruf vor dem taskspezifischen Code hinzu.
Retry-Prompts bleiben unverändert und enthalten den Guide nicht erneut.

```bash
npm run run:batch -- \
  --experiment=vue-2-zu-3-js-ts-guide-v1-k1 \
  --concurrency=6 \
  --replicate=1 \
  --context=vue3-migration-guide-core-v1 \
  --context-placement=initial-only \
  --dry-run \
  --title="Vue 2→3 – offizieller Guide-Core V1, k1" \
  --description="Explorativer kontrollierter Guide-Kontext-Vergleich auf dem eingefrorenen Korpus." \
  --tags="vue-2-zu-3,guide-context,official-vue-guide,v1,initial-only,k1,concurrency-6"
```

Das Experiment-Manifest, der Batchplan und jedes echte Resultat führen Kontext-ID, Platzierung,
Kontext-/Prompt-Hash, Snippet-IDs, Source-Commit, Korpus-Hash, Replikat und Harness-Git-Provenienz.

Der Runner akzeptiert ausschließlich Tasks aus `version-corpus-v4`. Vor dem Prompt-/Providerpfad
prüft er den eingefrorenen Eligibility-Artefakthash und beim direkten Einzelaufruf zusätzlich den
aktuellen Eingabefingerprint. Der Matrix- und Batchrunner validieren alle Zielbäume einmal zentral
und übergeben diese Preflight-Bestätigung an die Kindprozesse. Es entstehen daher weder
Gold-/Baseline-Laufzeit pro Modellzelle noch `excluded-baseline-passed`-Experimentresultate.

Anschließend setzt der Runner einen festen, exklusiv gesperrten Worker-Arbeitsbereich
inkrementell auf den after-Baum zurück und transplantiert die vollständige Task-Closure auf ihren
Before-Stand. Damit bleiben ausgelassene Dateien echte Quellfassungen und können keine
Gold-Implementierung leaken. Das Modell liefert standardmäßig kompakte, pfadgebundene
SEARCH/REPLACE-Edits; jeder SEARCH-Block muss im aktuellen Zwischenstand exakt einmal vorkommen.
Steht eine Kopfzeile `// === EDIT: <pfad> ===` hinter Fließtext in derselben Zeile und folgt ihr
(optional nach einer Fence) direkt `<<<<<<< SEARCH`, wird vor dem Parsen ein Zeilenumbruch
eingefügt (`trenneEingebetteteEditKoepfe`); bleiben trotzdem SEARCH-Marker ohne geparsten Block,
meldet die Rückmeldung der nächsten Runde sie mit der jeweils vorangehenden Zeile, auch wenn
andere Edits derselben Antwort angewandt wurden.
Alle Edits einer Antwort werden erst im Speicher und anschließend dateiübergreifend atomar
angewandt. Als robuster Fallback bleibt eine beliebige nichtleere Teilmenge vollständiger
Closure-Dateien zulässig. Nicht editierte Dateien und Textstellen bleiben im Before-
beziehungsweise zuletzt migrierten Stand. Dependency-Bäume werden nur verlinkt; unveränderte
Jest-Transform-Caches bleiben je Worker erhalten. Das Ergebnisverzeichnis
`<workdir>/runs/<symbol>__<timestamp>/` enthält nur Prompt, Logs, Ergebnis und den atomaren
Artefaktsnapshot, keine weitere Repository-Vollkopie. Der System-Prompt migriert vom alten auf den
neuen Framework-Major; der User-Content kennzeichnet Stufe, Entry-Pfad und Entry-Symbol explizit,
ordnet die Entry-Datei vor der restlichen deterministisch sortierten Before-Closure und enthält
daneben den package.json-Diff sowie erwartete Export-Namen. Identische Before-/After-Pfade werden
nicht wiederholt; die Dateiheader definieren zugleich den erlaubten Edit-Scope. Das Modell sieht
NIE die Nachher-Implementierung, Quelltests oder Nachher-Tests. Nach einem scoped Test-PASS laufen
einmalig die nativen Typecheck-/Build-Skripte des Paketroots. Ein fachlicher Fehler wird als
`typecheck-failed` beziehungsweise `build-failed` in die Reparaturschleife zurückgegeben;
Infrastrukturfehler bleiben davon getrennt. Das Doppel-Budget
`pass@1(n,m)` entspricht dem Hauptexperiment: jeder LLM-Aufruf verbraucht `n`, nur eine erreichte
Assertion-Phase verbraucht `m`; statische Fehler und Assertion-Fails liefern Feedback für die
nächste Runde. Default: `n=12`, `m=6` (seit 2026-09-05; bis dahin 10/3). Ausgabe: `<rundir>/run-result.json` und
`<rundir>/run-log.txt`.
Edits und Mehrdatei-Antworten werden erst nach vollständiger Pfadprüfung gemeinsam geschrieben.
Dateien außerhalb der eingefrorenen Closure werden ignoriert; eine Antwort ohne mindestens einen
zulässigen Edit oder eine zulässige Closure-Datei wird als `missing-output` zurückgewiesen.
Fehlende oder mehrdeutige SEARCH-Blöcke erzeugen `invalid-edit`-Feedback. Jede partielle Änderung
wird gegen den vollständigen transplantierten Closure-Baum getestet. Jede Runde speichert
zusätzlich den tatsächlich verwendeten Antwortmodus (`search-replace` oder
`full-file-fallback`) und die Telemetrie der Post-PASS-Gates.

### Allgemeine Experimentmatrix

`npm run run:matrix` ist ein einzelner, wiederverwendbarer Orchestrator. Pro Experiment wird nur
eine versionierte `version-experiment-matrix-spec-v1` angelegt; es entsteht kein neues Run-Script.
Die Spec hält Korpus, Arbeitsbereich, Parallelität, Replikat, Seed, gemeinsame Basisparameter,
Metadaten und das Auswertungsdisclaimer fest. `axes` erzeugt das kartesische Produkt aller Werte.
Jeder Achsenwert darf mehrere gekoppelte Parameter setzen, etwa `provider` und `model`. Für
nicht-faktorielle Designs kann anstelle von `axes` eine explizite `cells`-Liste verwendet werden.

```json
{
  "schemaVersion": "version-experiment-matrix-spec-v1",
  "matrixId": "beispiel-modell-temperatur",
  "corpusPath": "decisions/candidates/version-migrations/vue-2-to-3/corpus.json",
  "workRoot": "pipelines/version-harness/work",
  "execution": { "concurrency": 6, "replicate": 1, "seed": "beispiel-seed" },
  "metadata": {
    "title": "Modell- und Temperaturvergleich",
    "description": "Faktorieller Vergleich auf demselben Korpus.",
    "tags": ["vergleich"],
    "cellIdTemplate": "{matrixId}--{model}--{temperature}",
    "cellTitleTemplate": "{model.label} bei {temperature.label}",
    "report": {
      "status": "descriptive",
      "disclaimer": "Keine Inferenz ohne Analyseplan."
    }
  },
  "base": {
    "provider": "deepseek",
    "maxOutputTokens": 65536,
    "thinking": "disabled",
    "reasoningEffort": "high",
    "budgetN": 12,
    "budgetM": 6,
    "requestTimeoutMs": 600000,
    "llmMaxAttempts": 3,
    "llmBackoffBaseMs": 1500,
    "context": null
  },
  "axes": [
    {
      "id": "model",
      "values": [
        {
          "id": "v4",
          "label": "DeepSeek V4",
          "parameters": { "model": "deepseek-v4" }
        },
        {
          "id": "v3",
          "label": "DeepSeek V3",
          "parameters": { "model": "deepseek-v3" }
        }
      ]
    },
    {
      "id": "temperature",
      "values": [
        {
          "id": "t0",
          "label": "Temperatur 0",
          "parameters": { "temperature": 0 }
        },
        {
          "id": "t1",
          "label": "Temperatur 1",
          "parameters": { "temperature": 1 }
        }
      ]
    }
  ]
}
```

Das Beispiel löst zu vier Zellen auf. Der Runner sortiert Tasks aus dem Seed deterministisch und
rotiert die Zellreihenfolge blockweise, sodass jede Zelle möglichst gleich oft an jeder Position
steht. Alle Zellen desselben Tasks teilen eine Ressourcensperre und laufen nicht gleichzeitig.
Resume akzeptiert ein Resultat nur mit passender Matrix-, Zell-, Replikat-, Korpus-, Plan- und
vollständiger Zellkonfigurationsprovenienz. Die Summary enthält Kennzahlen je Zelle sowie
Kontingenzen für jedes ungeordnete Zellenpaar.

Ein Prozess-, Provider- oder anderer joblokaler Infrastrukturfehler beendet die Matrix nicht.
Stattdessen schreibt der Runner unter
`runs/<matrix-id>/infrastructure-failures/` ein retryfähiges JSON-Artefakt mit Repository,
Symbol, Zelle, vollständiger Modellkonfiguration, Exitcode, Signal, Laufzeit und begrenzten
stdout-/stderr-Tails. Die konkrete Modell-×-Symbol-Zelle bleibt offen, während unabhängige Jobs
weiterlaufen. Der Matrixprozess endet erst nach allen gestarteten Jobs mit Exitcode 1, falls noch
Infrastrukturfehler offen sind. Beim Resume werden erfolgreiche Resultate übersprungen und nur
offene Zellen erneut versucht; ein später erfolgreiches Resultat entfernt den Fehler aus der
aktuellen Summary, das historische Diagnoseartefakt bleibt erhalten. Zentraler Preflight,
Eingabehashprüfung und ein nicht auffangbarer Orchestratorfehler bleiben weiterhin fail-fast.

```bash
# Plan erzeugen und jeden Task ohne API-Aufruf materialisieren
npm run run:matrix -- --spec=../../runs/<matrix-id>/matrix-spec.json --dry-run

# noch nicht ausgeführten Plan nach einer Harness-Änderung kontrolliert revidieren
npm run run:matrix -- --spec=../../runs/<matrix-id>/matrix-spec.json --dry-run --replan

# echter Lauf
npm run run:matrix -- --spec=../../runs/<matrix-id>/matrix-spec.json
```

### Lokale Harness-Tests

Shared Harness, Versions-Harness und Result-Store verwenden TypeScript 7. Für einen vollständigen,
reproduzierbaren Lauf dient `npm test` beziehungsweise `npm run test:unit`; beim lokalen Iterieren
hält `npm run test:watch` Vitest offen und führt nur betroffene Tests erneut aus. Die Vitest-Globs
des Versions-Harness sind auf `src/**/*.test.ts` begrenzt, damit materialisierte Fremdrepository-
Tests unter `work/` nicht eingesammelt werden.

Ein `--replan` verweigert die Revision, sobald Resultate dieser Matrix existieren, schreibt die
Planrevision atomar und ergänzt das append-only `execution.jsonl` um das supersedierte Plan-SHA.
Ein echter Lauf akzeptiert `--replan` nicht.

Der scoped Testlauf startet je nach Testplan das aufgelöste native `package.json`-Testskript oder
das paketlokale Runner-Binary, damit projektspezifische Optionen und die zum Paket installierte
Runner-Version erhalten bleiben. Watch-Modi sowie der Jest-Cache werden für reproduzierbare
CI-Läufe explizit deaktiviert. Eligibility-Artefakte
speichern Gold-Canary und Baseline samt Befehl, Argumenten, Working Directory, Exitcode, Signal,
Timeout, Reportstatus, Dauer und Testzahlen. `runtime.testExecutions` enthält ausschließlich die
Modellrunden. Prozessfehler werden als `test-timeout`, `output-overflow`,
`process-signal`, `report-error` oder `runner-process-error` getrennt; Collection-Fehler bleiben
eine eigene, codeinduzierte Klasse. Ihre Diagnose nennt je Testdatei die Compilerzeile aus dem
eigenen Abschnitt der Rohausgabe und hängt den Codeframe an (bei SFC-/Vite-Parsefehlern ohne
Dateiangabe zusätzlich die per Codeframe eindeutig ermittelte Datei samt Zeile). In der Gold-Canary bleiben sie technisch offen; erst nach
grüner Gold-Canary gelten sie in der Transplantations-Baseline als Sensitivitätsnachweis.

Auch die beidseitige Jest-Vollvalidierung läuft seriell mit `--runInBand`. Damit bleibt
`--concurrency` die einzige Harness-Parallelitätsgrenze und große Jest-Projektmatrizen erzeugen
keinen zusätzlichen CPU-breiten Workerpool. Für diese Vollsuite gilt ein separates Timeout von
30 Minuten; Installationen bleiben bei 20 Minuten und andere Build-/Git-Schritte bei 10 Minuten.
Timeouts beenden die gesamte vom Validator erzeugte Prozessgruppe erst mit `TERM` und spätestens
fünf Sekunden später mit `KILL`, sodass npm-/npx-Wrapper keine Test-Enkelprozesse zurücklassen.

Die Generationsgrenze beträgt für neue Experimente `maxOutputTokens=65536`. Thinking bleibt zur
Vergleichbarkeit mit den bisherigen `deepseek-v4-flash`-Läufen explizit auf `enabled` mit
`reasoningEffort=high`; Reasoning und sichtbarer Code teilen sich providerseitig dieselbe
Ausgabegrenze. Jeder Call speichert `finishReason` und `limitKind`. Bei `finishReason=length`
klassifiziert die Harness einen Call nahe der konfigurierten Grenze als `max-output-tokens`, sonst
konservativ als `context-window-or-provider-limit`; abgeschnittene Antworten werden nicht in den
Task-Baum geschrieben. Ein endgültig fehlgeschlagener Lauf speichert die letzte Unterklasse unter
`failure.reason`.

## Konfiguration

`config.json` (CLI-Flag > config.json > Default): `provider`, `model`, `temperature`, `maxOutputTokens`
(Default 65536), `thinking` (Default `enabled`), `reasoningEffort` (Default `high`), `budgetN`
(Default 12), `budgetM` (Default 6), `workRoot` und `dataRoot`.
Die aufgeloeste Konfiguration wandert in `run-result.json` (Reproduzierbarkeit).

## Output-Schemata

- `decisions/candidates/version-migrations/<richtung>/candidates.json`:
  `[{schemaVersion, full_name, framework, stars, license, discovery,
before: {ref, sha, version, committedAt}, after: {...}, distance, scripts,
typescriptHint}]`
- `validation.json`: `{schemaVersion, repo, framework, protocol, pairStableGreen, before,
after}`; je Baum werden aufgelöster SHA, Installmetadaten, der Build und jede Testwiederholung
  gespeichert. Ein grüner Testlauf benötigt einen strukturierten Jest-, Vitest- oder Mocha-Report
  mit mindestens einem ausgeführten Test.
- `symbols.json`: `{schemaVersion, repo, framework, counts, symbols: [{id, stufe, afterFiles,
beforeFiles, filePairs, testFiles, beforeTestFiles, affected, neu, strictTypeScript,
languageBefore, languageAfter, languageTransition, languageClass, directTestsBothSides,
matchUnambiguous, runnable, exportsExpected}]}`. `languageClass` ist `ts`, wenn beide Seiten rein
  TypeScript sind, `js`, wenn beide rein JavaScript sind, andernfalls `mixed`.
- `eligibility/*.json`: einmalige Gold-/Baseline-Qualifikation mit Eingabefingerprint und
  Ausführungstelemetrie; `eligibility-summary.json` fasst eligible, ausgeschlossene und offene
  Symbole zusammen.
- `pipeline-state/*.json`: atomarer kanonischer Repository-/Symbolzustand des automatischen
  Korpus-Refreshs; Qualification-Summary, Symbolpool und Eligibility-Summary sind daraus
  abgeleitete Sichten.
- `run-result.json`: `{repo, symbol, framework, versions, config, eligibility, qualification,
runtime, budgetB, outcome, triage, failure, llm}`. `symbol` führt die vier Sprachfelder aus `symbols.json` mit;
  `config.concurrency` dokumentiert die Worker-Zahl; `config.context` und `prompt` dokumentieren
  das Kontext-/Promptartefakt. `triage` ist `gruen` /
  `ausfuehrungsfehler-terminal` / `assertion-fail` / `provider-terminal`.

## Bekannte Grenzen

- Die Migrationsgrenze wird nur aus der package.json-Version gelesen, nicht aus dem Testerfolg;
  `validate` prueft die Test-Gruene der beiden Refs erst nachgelagert. Ist die Major-Angabe entlang
  der Tags nicht monoton, kann die Binaersuche die Grenze verfehlen — dann `--before`/`--after`
  manuell setzen.
- Die historische API-Suche ist technisch begrenzt auf 300 Tags je Repository, 24 stabile Tags je
  Richtung um die binär bestimmte Grenze und 12 Vorfahrvergleiche. Überschreitungen werden als
  Ablehnungsgrund protokolliert, können aber False Negatives erzeugen.
- `run` migriert nur die Closure des Symbols. Neue Nachher-Dateien ohne Vorher-Entsprechung werden
  bereits durch `runnable=false` aus der Qualifikation ausgeschlossen.
- Historische Node-Fallbacks verwenden Node 16 und danach Node 14; klassische Yarn-v1-Lockfiles
  werden unabhängig vom global installierten Yarn mit Yarn 1.22.22 ausgeführt. npm darf bei einem
  reinen Peer-Auflösungsfehler als protokollierten Setup-Fallback `--legacy-peer-deps` verwenden.
- Validiert werden nur Jest, Vitest und Mocha mit strukturiertem Report; unbekannte Runner und
  reine Platzhalter-Testskripte werden nicht über einen bloßen Exit-Code als grün akzeptiert.
- Für scoped Mocha-Läufe rekonstruiert `run` Arbeitsverzeichnis und Runner-Optionen aus dem
  `test`-Skript. Nichtstandardisierte Shellskripte können deshalb trotz grüner Volltests später als
  nicht ausführbar klassifiziert werden.
