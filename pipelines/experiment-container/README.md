# Dockerisierter Experiment-Runner

Dieses Paket kapselt beide Migrations-Harnesses hinter einem gemeinsamen, providerneutralen
Containervertrag:

```text
experiment.json + Datensatz-Image -> Container (kompiliert, versiegelt, laeuft)
  -> Result-Bundle v3 inkl. bundle/ -> lokale SQLite-Ingestion
```

Der Plan entsteht **im Container**, nicht auf dem Host: aus `experiment.json`, der per Pfad und
SHA-256 gebundenen `prompt.json` und dem eingefrorenen Datensatz-Bundle im Image. Damit gibt es
keinen vorbereiteten Migrations-Run-Bundle-Transport mehr; die Provenienz kommt im Result zurueck.
Der Container schreibt nie in die kanonische SQLite-Datenbank (`RESULT_STORE_AUTO_INGEST=0` ist im
Image gesetzt). Provider-Credentials werden ausschliesslich zur Laufzeit aus der Umgebung gelesen
und sind kein Bestandteil eines Bundles oder Images.

## Schichtenmodell

Alles, was einen Lauf bestimmt, liegt im Image (keine Mounts, kein `--env-file`) — und zugleich
darf eine Config-Aenderung nicht den teuren Teil neu bauen.

```text
masterarbeit-runtime:<rezept12>           node:24 + apt-Pakete + Nutzer 10001 (Dockerfile.runtime)
  └─ masterarbeit-dataset-base:<bundle12>-<deps-id12>-<runtime-id12>
       /opt/prewarmed-stores.tar.zst (COPY --from masterarbeit-deps:<hash12>)
       + Datensatz-Bundle unter /dataset (Dockerfile.dataset, kein Harness-Code)
       └─ masterarbeit-dataset:<bundle12>-<sha12>
            Harness: npm ci (Lockfiles), Quellen unter /app, Provenienz-Labels/-ENV
            (Dockerfile, Target `dataset`)
            └─ masterarbeit-exp:<name>-<cfg12>
                 experiment.json + prompt.json unter /experiment (Dockerfile.experiment)
```

Der Harness ist die oberste austauschbare Schicht unter der Config. Ein Harness-Wechsel baut nur
die npm- und Quellschichten neu (wenige hundert MB, Sekunden bis wenige Minuten); Laufzeitbasis,
Archiv- und Bundle-Schicht bleiben per Digest identisch und werden von allen Harness-Staenden
geteilt. Jede Stufe darunter ist ein Tag, und das Tag ist der Cache: `masterarbeit-runtime` haengt
am Hash von `Dockerfile.runtime`, `masterarbeit-deps` an Datensatz-Hash, Rezept- und Archivversion,
`masterarbeit-dataset-base` an Bundle-Hash und den Image-Ids von Deps und Laufzeit. Existiert ein
Tag, entfaellt der Build; `docker builder prune` schadet deshalb nicht.

Das Deps-Archiv entsteht weiter mit dem Harness (`prepare-dependencies`): Dafuer baut
`dataset:package` das Werkzeugimage `masterarbeit-harness:migration-base-<sha12>` (Dockerfile,
Target `harness`, auf der Laufzeitbasis) — aber nur, wenn das Deps-Image fehlt, und nie als Basis
des Datensatz-Images. Tag-Semantik, Labels, ENV, `USER`, `WORKDIR`, `ENTRYPOINT`, `CMD` und alle
Pfade (`/app`, `/dataset`, `/opt/prewarmed-stores.tar.zst`, `/work/prewarmed`) des Datensatz-Images
sind gegenueber der frueheren Schichtung (Harness unten) unveraendert.

Das Archiv ist ein einziger tar-Strom, in dem identische Dateien als Hardlinks liegen
(`scripts/pack-prewarmed-stores.sh`); Dateien, die sich mehrere Dependency-Saetze teilen, haben
zusaetzlich einen Namen unter `migration-pool/` am Archivanfang, damit das Teilentpacken einzelner
Saetze die Link-Ziele findet. Der Runner entpackt beim Start nur die Saetze des Plans samt Pool
nach `/work/prewarmed`, loescht den Pool danach und am Laufende (auch nach Fehlern) die ganzen
entpackten Stores. Aeltere
Mehrstrom-Archive ohne Pool werden weiter entpackt.

Unpacked stores carry `migration-dependencies/.prewarmed-archive.json` (archive identity: size,
mtime, SHA-256 over the first and last MiB; unpacked dependency sets or `null` for the whole
archive), written after a successful extraction. A work directory that stays in place (re-exec) is
reused on that basis: missing dependency sets are extracted on top, together with the pool; stores
from a different archive or without the file are removed and unpacked anew.

Die Experimentidentitaet ist `experimentId = <name>-<configSha256[0:12]>`; jede
Parameteraenderung ist eine neue `experiment.json` und damit ein neues Experiment.

### Hot-Swap des Harness

Nach einer Harness-Aenderung (committet) genuegt derselbe Befehl wie beim Erstbau:

```bash
npm run dataset:package -- --bundle=<bundle> --root=/var/tmp/<neu>
# Laufzeitbasis wird wiederverwendet: masterarbeit-runtime:…
# Deps-Image wird wiederverwendet, Build übersprungen: masterarbeit-deps:…
# Datensatz-Unterbau wird wiederverwendet: masterarbeit-dataset-base:…
# Nur Harness-Schicht neu gebaut: masterarbeit-dataset:<bundle12>-<neu12> (…s, Harness … MB, …)
```

`dataset-package.json` haelt dazu unter `layers` fest, welche Stufen wiederverwendet wurden und
wie gross und schnell die Harness-Schicht war. Das Image bleibt selbsttragend und braucht keine
Mounts.

## Die zwei Befehle

```bash
cd pipelines/experiment-container

# 1. Datensatz-Image: Bundle erzeugen (oder uebernehmen), Deps-Image sicherstellen, Image bauen
npm run dataset:package -- \
  --dataset=versionen-vue70-20260818-v1 \
  --bundle=/var/tmp/masterarbeit-dataset-bundle-vue70 \
  --deps-image=masterarbeit-deps:b5b53fdec620 \
  --root=/var/tmp/masterarbeit-dataset-package-vue70

# 2. Experiment-Schicht bauen und lokal laufen lassen, mit Provider-Variablen aus der Umgebung
npm run experiment:run -- \
  --config=../experiments/vue70-closure-repair-qwen27b/experiment.json \
  --dataset-image=masterarbeit-dataset:d51f26aeed88-<sha12> \
  --results=/var/tmp/lauf/results --work=/var/tmp/lauf/work
```

Schritt 2 baut vorher das Experiment-Image und bindet die Konfiguration nicht als Volume ein: `/experiment` ist auch lokal eine Image-Schicht. Sonst waehlt `trash` (in
`trash dist` der Post-Pass-Builds) aus `/proc/self/mountinfo` den ersten Mountpunkt des Geraets —
das read-only `/experiment` — und scheitert beim Anlegen von `.Trash-1000`.

Ohne `--bundle=` erzeugt `dataset:package` das Bundle selbst. Fehlt das
Deps-Image, wird es aus `<bundle>/dependency-inputs` gebaut (vorher das Harness-Werkzeugimage);
existiert das Tag, entfaellt der teure Schritt komplett — das Tag ist der Cache und haengt nur am
Datensatz-Hash. Mit `--skip-base-build` wird ein vorhandenes Werkzeugimage (`--base-image=`)
nicht neu gebaut.

`--dependency-keys=k1,k2` (local builds only) installs only these dependency sets: the deps image
is hashed over the selected descriptors (own `masterarbeit-deps:` tag), the dataset image gets the
suffix `-subset-<deps12>`, and the dataset bundle inside stays complete. A run whose plan needs a
set outside the selection fails at extraction with the missing keys. Selecting every key equals
the full build. The replication `run.sh` uses it for `--tasks`/`--limit`.

## Gates

- Der Quellbaum muss sauber sein (`--allow-dirty` nur fuer lokale Proben; ein Image aus einem
  dirty Baum ist zur Laufzeit ohnehin gesperrt: `HARNESS_SOURCE_DIRTY` muss `false` sein).
- `HARNESS_GIT_SHA` muss ein 40-stelliger Commit-Hash sein und wandert ins Run-Manifest.
- `experiment.json` bindet `prompt.path` per SHA-256 und optional `dataset.bundleSha256`; weicht
  eines vom Image ab, bricht der Start ab.
- Nach dem Datensatz-Build wird im Image geprueft, dass `/dataset/manifest.json` lesbar ist, sein
  `datasetBundleSha256` zum Label `de.htwk.masterarbeit.dataset-bundle-sha256` passt und das
  Dependency-Archiv angekommen ist.
- `experiment:run` laesst vor dem Lauf `validate-experiment` echt im Datensatz-Image laufen.
- Das Ergebnisverzeichnis muss neu sein; vorhandene Resultate werden nie ueberschrieben.
  Ausgenommen sind allein die Dateien, die der
  Queue-Runner dort selbst fuehrt: `job.log`, `job-status.json`, `job-events.jsonl` und die
  kurzlebige Nachbardatei `.job-status-*` seines atomaren Statuswechsels. Sie gehoeren dem Runner
  (eigene UID, Modus 0600), werden vom Harness weder gelesen noch ins Result-Manifest aufgenommen
  und duerfen sich nach `_SUCCESS` weiter aendern. Dasselbe gilt bei der Validierung fuer die
  Archivmarker `.vllm-archive-complete.json` und `.vllm-legacy-archive-complete.json`, sodass ein
  archiviertes Bundle direkt ingestierbar ist.
- `_SUCCESS` bzw. `_FAILED` wird zuletzt geschrieben und bindet das Result-Manifest per SHA-256.
  Nur ein erfolgreich validiertes Bundle darf ingestiert werden.
- Der Lauf installiert nichts nach: ein fehlender Dependency- oder Runtime-Layer bricht ab.

## Prozesshygiene und Ressourcentelemetrie

Der Queue-Runner begrenzt den Container auf ein festes PID-Kontingent (`--pids-limit`), das sich
von aussen nicht anheben laesst. Bei sechzehn parallelen Workern, die je Aufgabe eine
Node-Toolchain starten, ist dieses Kontingent die knappe Ressource; laeuft es voll, sterben
Toolchain-Aufrufe still per Signal und der betroffene Lauf faellt als `not-evaluable` aus der
Auswertung. Dagegen greifen vier Vorkehrungen:

- **Init-Prozess:** `tini` ist PID 1 des Images. Node erntet nur die eigenen Kinder; ein Enkel, der
  seinen Elternprozess ueberlebt, bliebe sonst dauerhaft als Zombie stehen und zaehlt weiter gegen
  das Kontingent.
- **Gruppen-Abraeumung:** Jeder Toolchain-Aufruf laeuft in einer eigenen Prozessgruppe, die nach
  dem Ende des Aufrufs abgeraeumt wird — auch nach regulaerem Exit, denn Compilerdienste und
  Testrunner-Worker ueberleben ihren Aufrufer regelmaessig.
- **Heartbeat:** Waehrend eines Messlaufs schreibt der Runner im festen Takt eine `[res]`-Zeile mit
  belegten PIDs samt Anteil am Kontingent, Prozess-, Zombie- und Threadzahl sowie freiem Platz auf
  der Arbeitsplatte und verfuegbarem Speicher. Ab 90 Prozent Auslastung pausiert der Pool von
  selbst, statt auf den ersten abgestuerzten Lauf zu warten. Die Abschlusszeile nennt die
  Spitzenwerte von PIDs und Zombies.
- **Prozessdump:** Beim ersten Infrastrukturbefund eines Laufs (und hoechstens dreimal je Lauf)
  landet die Prozesstabelle als `proc-dump-<n>.txt` neben `run-log.txt` im Laufverzeichnis und
  damit im Result-Bundle: Kopfzeile mit dem Ressourcenstand, danach je Zeile PID, Elternprozess,
  Zustand, Threadzahl, Arbeitsverzeichnis und Kommandozeile.

`HARNESS_RESOURCE_HEARTBEAT_MS` steuert den Takt (Standard 60000; `0` schaltet den Heartbeat ab).

## Laufzeitvariablen

Provider, Modell, Samplingparameter und Budgets stehen unveraenderlich in `experiment.json`. Nur
Credentials, Endpunkte und Betriebsschalter werden beim Containerstart injiziert:

| Provider | Laufzeitvariablen |
|---|---|
| Anthropic (Messages API) | `ANTHROPIC_API_KEY`, optional `ANTHROPIC_BASE_URL` (Standard `https://api.anthropic.com`) |
| DeepSeek | `DEEPSEEK_API_KEY`, optional `DEEPSEEK_BASE_URL` |
| OpenCode Go | `OPENCODE_GO_API_KEY`, optional `OPENCODE_GO_BASE_URL` |
| OpenRouter | `OPENROUTER_API_KEY`, optional `OPENROUTER_BASE_URL` |
| Z.ai | `ZAI_API_KEY`, optional `ZAI_BASE_URL` (Standard `https://api.z.ai/api/paas/v4`) |
| lokaler OpenAI-kompatibler Endpunkt | `OPENAI_API_KEY`, `OPENAI_BASE_URL`, optional `OPENAI_NATIVE_REASONING_EFFORT=1` (Denkstufe als natives `reasoning_effort`), `OPENAI_STREAM=1` (Antwort per SSE, gegen Gateway-Zeitlimits) |
| vLLM-Manager (Modell-Lease) | `VLLM_MANAGER_TOKEN`, `VLLM_MANAGER_URL` |

Betriebsvariablen des Images: `HARNESS_GIT_SHA`, `HARNESS_SOURCE_SHA256`, `HARNESS_SOURCE_DIRTY`,
`HARNESS_DATASET_BUNDLE_SHA256`, `HARNESS_EXPERIMENT_CONFIG_SHA256`, `MIGRATION_PREWARMED_ARCHIVE`,
`MIGRATION_DEPENDENCY_ROOT`, `MIGRATION_RUNTIME_ROOT`, `HARNESS_REQUIRE_PREWARMED_DEPS`,
`RESULT_STORE_AUTO_INGEST=0`.

Die Modell-Lease ist Betriebssache des Zielservers und darf die Experimentidentitaet nicht
veraendern; sie kommt deshalb aus der Umgebung, nicht aus `experiment.json`:
`VLLM_MANAGER_LEASE=1`, `VLLM_LEASE_TTL_SECONDS` (60 bis 86400, Standard 60),
`VLLM_LEASE_REQUIRED` (Standard `true`; mit `false` laeuft der Runner bei belegter Lease bewusst
ohne Schutz weiter). Die Lease-Telemetrie wird als `vllm-lease.json` Bestandteil des
Result-Bundles.

## CLI

```bash
# Kompilieren, versiegeln, Zusammenfassung — ohne Lauf (Schritte des Starts 1–3)
npm run run -- validate-experiment --experiment=/experiment --dataset=/dataset --work=/work

# Kompilieren, versiegeln, laufen (Standard-CMD der Images)
npm run run -- run-experiment \
  --experiment=/experiment --dataset=/dataset --output=/results --work=/work

# Werkzeuge am Bundle
npm run run -- seal --bundle=/pfad/run-bundle --draft=/pfad/manifest-entwurf.json
npm run run -- validate --bundle=/pfad/run-bundle
npm run run -- inspect --bundle=/pfad/run-bundle

# Finalisiertes Ergebnis vor der Ingestion pruefen
npm run run -- verify-result --result=/pfad/results

# Auswahl der wiederholbaren Laeufe eines abgeschlossenen Result-Bundles (auch Fortsetzungsbundle)
npm run run -- resume-plan --bundle=/pfad/results --output=/pfad/resume.json

# Abgebrochenen Gesamtlauf partiell finalisieren (Quelle bleibt unveraendert)
npm run run -- finalize-partial --results=/pfad/results --bundle=/pfad/work/bundle \
  [--output=/pfad/results-partial] [--reason=job-aborted] [--resume=/pfad/resume.json]
```

## Fortsetzungslauf

Ein Lauf, den die Infrastruktur abgebrochen hat (`terminal.outcome = "not-evaluable"`,
`terminal.resume = "retryable"`), laesst sich nachziehen, ohne das Experiment neu aufzusetzen:
`experiment.json` und `prompt.json` bleiben byteidentisch, die `experimentId` damit auch. Nur eine
zusaetzliche `resume.json` im Experimentverzeichnis schraenkt den Plan auf die betroffenen Laeufe
ein. Sie faehrt im Image mit.

```bash
cd pipelines/experiment-container

# 1. Auswahl aus dem Result-Bundle des Vollaufs erzeugen (nur lesend)
npm run run -- resume-plan \
  --bundle=/var/tmp/ergebnisse/2026-09-10_<experimentId> \
  --output=/var/tmp/resume.json

# 2. resume.json in den Build-Kontext der Experimentschicht legen
cp /var/tmp/resume.json <root>/experiment-context/experiment/resume.json

# 3. Image mit eigenem Tag bauen (Suffix -resume1 von Hand; das Tag ist nicht Teil der Identitaet)
docker build --file Dockerfile.experiment \
  --build-arg DATASET_IMAGE=masterarbeit-dataset:<bundle12>-<sha12> \
  --build-arg EXPERIMENT_CONFIG_SHA256=<configSha256> \
  --tag masterarbeit-experiment:<experimentId>-resume1 .

# 4. Preflight: die Zusammenfassung nennt resume.runs, die Quelle und den Auswahlhash
npm run run -- validate-experiment --experiment=/experiment --dataset=/dataset --work=/work
```

Lokal reicht `npm run experiment:run -- … --resume=/var/tmp/resume.json`: die Datei wandert in den
Build-Kontext der Experimentschicht, das Image bekommt den Suffix `-resume`; `--results=` muss auf
ein neues Verzeichnis zeigen.

`prepareExperimentRun` prueft `resume.json` gegen den kompilierten Plan: fremde `experimentId`,
unbekannte Aufgaben und Replikate oberhalb von `execution.repetitions` brechen den Lauf ab.
Der Lauf selbst meldet `[run] Fortsetzung: <n> von <m> Laeufen ausgewaehlt · Quelle <experimentId>
· Manifest <sha12>` und endet mit `completed=<n>/<n>`; Reihenfolge, `_SUCCESS`-Semantik,
`bundle/` und Provenienz bleiben die eines Vollaufs. Das Result-Manifest (nur v3) traegt den
zusaetzlichen Block `resume`.

### Parallelitaet zur Laufzeit (`EXPERIMENT_CONCURRENCY_OVERRIDE`)

`execution.concurrency` ist ein Ausfuehrungsparameter, kein Treatment. Fuer einen Lauf laesst er sich
ueberschreiben, ohne `experiment.json` anzufassen: per Env `EXPERIMENT_CONCURRENCY_OVERRIDE=<n>`
oder per `run-experiment --concurrency=<n>`; das Flag
hat Vorrang. Lokal reicht `npm run experiment:run -- … --concurrency=<n>`. Erlaubt ist jede
positive Ganzzahl, verringern wie erhoehen; alles andere bricht vor der Vorbereitung ab.

- Identitaet bleibt: Plan, Run-Manifest, `experimentId`, `configSha256` und
  `runBundleContentSha256` tragen weiter den Wert aus `experiment.json`. Der Override wirkt nur auf
  den Worker-Pool (`[run] concurrency zur Laufzeit überschrieben: 32 → 12`).
- Provenienz: `execution-override.json` im Ergebnisbaum (auch nach `finalize-partial`), im
  Result-Manifest (nur v3) der Block `executionOverride = { concurrency: { configured, effective,
  source } }` neben dem unveraenderten `execution`, in `migration-plan-summary.json` `concurrency`
  und im Ingestion-Receipt `executionOverride`. Bundles ohne Override bleiben byteidentisch zum
  bisherigen Schema.

Das Ergebnis gehoert in ein eigenes Verzeichnis (etwa mit dem Suffix `…-resume1`), damit es nicht
neben dem Vollauf landet. Die Ingestion laeuft unveraendert ueber
`npm run db:ingest-bundle -- --root=<ergebnis> --expect-config=<pfad>/experiment.json`; der
Result-Store prueft Quelle und Ersetzbarkeit und markiert die abgestuerzten Zeilen anschliessend
als ersetzt (siehe `pipelines/result-store/README.md`).

## Abgebrochener Gesamtlauf

Bricht der Job als Ganzes ab (Kostenwaechter, `docker stop`, Job-Timeout,
Containerabsturz), fehlen `result-manifest.json`, `_SUCCESS` und `bundle/`; `ingest-bundle`,
`refinalize-result` und `resume-plan` greifen dann nicht. Die fertigen Einzellaeufe liegen aber
konsistent unter `runs/`, weil der Runner `run-result.json` erst ganz zuletzt atomar schreibt.
`finalize-partial` macht daraus ein regulaeres Result-Bundle v3:

- Das versiegelte Run-Bundle des Laufs (`/work/bundle`) liefert Plan und Identitaet. Ist `/work`
  verloren, baut `validate-experiment` im selben Experiment-Image es nach; `runBundleContentSha256`
  haengt nur an Datensatz, Config, Prompt, Harness-Commit und Plan und ist deshalb identisch.
- Abgleich mit dem Plan: `matrixId`, Jobliste aus `migration-plan-summary.json`, keine
  Laufverzeichnisse ausserhalb des Plans, `harnessGitSha` und Identitaet jedes fertigen Laufs,
  Seed-Prompts offener Laeufe byteidentisch zum Seed des Run-Bundles. Jede Abweichung bricht ab.
- Uebernommen wird ein Lauf nur, wenn `run-result.json` dem Schema genuegt, `terminal` finalisiert
  ist und Artefaktmanifest samt Artefakt-Hashes stimmen. Die Dateien bleiben byteidentisch.
- Jeder uebrige geplante Lauf bekommt einen terminalen Eintrag `not-evaluable`/`retryable` mit
  `reason = "job-aborted"` (dieselbe Form wie ein Infrastrukturabbruch im Lauf). Reste
  halbfertiger Laeufe (`raw/`, Artefakte ohne gueltiges `run-result.json`) werden verworfen; nur
  das Seed-Prompt bleibt.
- Das Manifest traegt `finalization = { mode: "partial", finalizedAt, reason, plannedRuns,
  completedRuns, abortedRuns, discardedRuns }`, `notEvaluableRuns` zaehlt die nachgetragenen
  Laeufe mit; `migration-plan-summary.json` steht auf `mode = "run"` mit `notStarted` und
  `stoppedEarly`. Versiegelt wird ueber denselben `finalizeResult` wie im Normalfall.

Geschrieben wird nur in ein neues Verzeichnis (Standard `<results>-partial`). Ein bereits mit
`_SUCCESS` finalisiertes Bundle bleibt unangetastet; `_FAILED`-Bundles laufen weiter ueber
`refinalize-result`.

```bash
cd pipelines/experiment-container

# 1. Run-Bundle nachbauen, falls /work nicht mehr existiert (kein Modellaufruf)
docker run --rm --network none -u "$(id -u):$(id -g)" -v /var/tmp/<lauf>/work:/work \
  masterarbeit-exp:<experimentId> \
  validate-experiment --experiment=/experiment --dataset=/dataset --work=/work

# 2. Teilergebnis finalisieren und pruefen
npm run run -- finalize-partial --results=/var/tmp/<lauf>/results \
  --bundle=/var/tmp/<lauf>/work/bundle --output=/var/tmp/<lauf>/results-partial
npm run run -- verify-result --result=/var/tmp/<lauf>/results-partial

# 3. Einspielen wie jeden Lauf; die nachgetragenen Laeufe stehen als not-evaluable im Store
cd ../result-store
npm run db:ingest-bundle -- --root=/var/tmp/<lauf>/results-partial \
  --expect-config=<pfad>/experiment.json

# 4. Offene Laeufe nachziehen: weiter wie im Abschnitt Fortsetzungslauf
cd ../experiment-container
npm run run -- resume-plan --bundle=/var/tmp/<lauf>/results-partial --output=/var/tmp/resume.json
```

Der Fortsetzungslauf ersetzt die `job-aborted`-Zeilen bei der Ingestion ueber
`runs.superseded_by_run_id`, genau wie abgestuerzte Einzellaeufe; die Auswertung blendet die
ersetzten Zeilen aus.

### Abgebrochener Fortsetzungslauf und Kette

Bricht ein Fortsetzungslauf selbst ab (`migration-plan-summary.json` traegt `resume`), ist die
geplante Menge die Auswahl aus seiner `resume.json`, nicht der volle Plan. Das Run-Bundle traegt die
Auswahl nicht; `finalize-partial` liest sie aus `--resume=` oder, ohne Angabe, aus der Ablage von
`experiment:run` (`<bundle>/../experiment-context/experiment/resume.json`) und prueft sie gegen
Experiment, `resume`-Block der Zusammenfassung (Quelle, `plannedJobCount`) und Jobliste. Laeufe
ausserhalb der Auswahl brechen ab. Das Manifest traegt denselben Block `resume` wie ein regulaer
beendeter Fortsetzungslauf, dazu `finalization.mode = "partial"`.

`resume-plan` nimmt auch ein Fortsetzungsbundle als Quelle: die naechste Auswahl sind dessen
`retryable`-Laeufe, `sourceExperimentId` bleibt gleich, `sourceResultManifestSha256` zeigt auf das
Fortsetzungsbundle. Der Runner prueft `resume.json` nur gegen Experiment und Plan und akzeptiert die
Kette daher ohne Aenderung. Eingespielt wird in Kettenreihenfolge (Ursprung, Fortsetzung 1,
Fortsetzung 2, …), weil jede Ingestion das Receipt ihrer Quelle verlangt; je Lauf bleibt die
zuletzt gestartete Zeile aktiv.

```bash
npm run run -- finalize-partial --results=/var/tmp/<lauf>-resume1/results \
  --bundle=/var/tmp/<lauf>-resume1/work/bundle --output=/var/tmp/<lauf>-resume1/results-partial \
  --reason=cost-cap [--resume=/var/tmp/<lauf>/resume.json]
npm run run -- resume-plan --bundle=/var/tmp/<lauf>-resume1/results-partial \
  --output=/var/tmp/<lauf>/resume2.json
```

## Operationen

| `operation.kind` | Verhalten |
|---|---|
| `migration` | Benchmark-Lauf aus `experiment.json` + Datensatz-Bundle (`run-experiment`) |
| `smoke` | API-freier Container- und Dateisystemtest (`run --bundle=`) |

`run --bundle=` traegt nur noch die Betriebsprobe `smoke`: sie braucht weder Datensatz noch
Dependencies. Ein Migrations-Run-Bundle nimmt dieser Einstieg nicht mehr an.

## Lokale Proben

```bash
cd pipelines/experiment-container
npm ci

# API-freier Container-Smoke (baut bei Bedarf das Basisimage, schreibt nach /tmp)
npm run smoke:local

# Modellfreier Smoke des Schichtenmodells gegen ein vorhandenes Datensatz-Image
npm run smoke:experiment -- masterarbeit-dataset:<bundle12>-<sha12>
```

`smoke:experiment` prueft Bundle-Bindung im Image und Plankompilation im Container ohne
Modellaufruf.

Fuer Transport-, Retry-, Streaming- und Lease-Tests steht der Manager-Doppelgaenger auch einzeln
zur Verfuegung; er proxyt nichts und kann keinen GPU-Call ausloesen:

```bash
npm run mock:vllm
```

Ein expliziter Image-Name ist moeglich; `build-local.sh` pusht kein Image und bindet Git-SHA, einen
Hash des tatsaechlichen Build-Quellstands und den Dirty-Zustand als OCI-Metadaten ein. Ohne zweites
Argument baut es das Werkzeugimage auf der Laufzeitbasis (`scripts/ensure-runtime-image.sh`), mit
einem Datensatz-Unterbau als zweitem Argument die Harness-Schicht des Messimages:

```bash
./scripts/build-local.sh masterarbeit-harness:dev
./scripts/build-local.sh masterarbeit-dataset:<bundle12>-dev masterarbeit-dataset-base:<…>
EXPERIMENT_IMAGE=masterarbeit-harness:dev npm run smoke:local
```

## Realprobe (Stand AP5)

| Schritt | Ergebnis |
|---|---|
| `dataset:package` vue70 mit vorhandenem Bundle und `--deps-image` | `masterarbeit-dataset:d51f26aeed88-2c8100a744a6`, 7,63 GB, Image-Build 556 s, gesamt 605 s |
| `validate-experiment` im Datensatz-Image | `vue70-closure-repair-qwen27b-5c418c4aabe0`, 70 Tasks, 14 s |
| `experiment:run` ohne Provider-Key | `_FAILED`-Bundle v3 mit `bundle/` (`experiment/`, `migration-plan.json`, `run-manifest.json`, `tasks/`); 16 Jobs `INFRA-FAIL`, `failure.detail = "OPENAI_API_KEY oder VLLM_MANAGER_TOKEN fehlt in der Umgebung"` |

## Realprobe Schichtung „Harness oben" (07.10.2026)

Schweres Bundle `framework-schwer-vorlaeufig-20261007-v3.1` (`a4734dec84e7`, Deps-Archiv 5,06 GB),
Docker mit containerd-Snapshotter (jede Schicht liegt komprimiert und entpackt vor):

| Schritt | Harness unten (vorher) | Harness oben (nachher) |
|---|---|---|
| Erstbau Datensatz-Image (Deps-Image vorhanden) | 224 s gesamt, Datensatz-Image 191 s (138 s Layer-Export, 32 s Entpacken) | 192 s (Laufzeitbasis, Unterbau 162 s, Harness 21 s) |
| Harness-Wechsel, Build-Cache leer | wie Erstbau (gemessen: 845f3bd1 → 31b146ac): Archiv- und Bundle-Schicht neu, ≈ 5,3 GB je Image | 26 s, nur Harness-Schicht (≈ 0,3 GB, 0,56 GB Platte) |
| Harness-Wechsel, npm-Schicht im Cache | wie oben | 5 s |
| Unterbau-Schichten nach dem Wechsel | neu geschrieben | 11 Schichten per Digest identisch |

`validate-experiment` (agentischer Nachlauf und Gespraechsmodus-Variante) liefert auf altem und
neuem Image dieselbe `experimentId` und Taskzahl; ENV, Labels, `USER`, `WORKDIR`, `ENTRYPOINT`,
`CMD`, `/app`-Inhalt ausserhalb der geaenderten Dateien und das Archiv sind gleich.
