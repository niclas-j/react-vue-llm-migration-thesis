# Phase 2 — Migrations-Harness (Hauptexperiment)

Die Einstiegspunkte dieses Ordners (`run.ts`, `batch.ts`, `run-matrix.ts`) bilden den
Legacy-Hostpfad (`npm run batch` / `npm run matrix`). Kanonische Messläufe laufen über
die Container-Messkette, siehe
[`pipelines/experiment-container/README.md`](../../experiment-container/README.md) Abschnitt „Die zwei
Befehle“; sie nutzt dieselben Framework-Adapter aus `shared/`.

Phase 2 ist das **wiederholbare** Experiment: dieselbe versiegelte Test-Basis, variierende Parameter
(Modell, Temperatur, Budgets, Richtung). Sie setzt
**read-only** auf dem Phase-1-Ground-Truth auf. Arbeitskopien und Outbox-Bündel sind ephemer;
finalisierte Fakten werden in die externe SQLite-Source-of-Truth ingestiert, große Evidenz in den
content-addressierten Artefaktspeicher. Git enthält keine Forschungsdaten.

## Zentrale Konfiguration (`migration/config.json`)

Eine Stelle für alle Parameter; CLI-Flags überschreiben einzeln. Die **aufgelöste** Config wandert in
jede `run-result.json` (Reproduzierbarkeit — aus dem Ergebnis ist ablesbar, womit gelaufen wurde).

| Feld | Bedeutung |
|---|---|
| `provider` | `deepseek`, `opencode-go`, `opencode-zen`, `openai-compatible` oder `openrouter` |
| `model` | Konkrete Provider-Modell-ID; bei OpenRouter ist `openrouter/free` gesperrt |
| `temperature` | Sampling-Temperatur (Studien-Konstante bzw. Sensitivitätsfaktor) |
| `maxOutputTokens` | Output-Cap pro Call |
| `thinking` / `reasoningEffort` | Providerneutral angeforderter Denkmodus und Effort |
| `budgetN` | Budget B, LLM-Call-Runden n (Default 10) |
| `budgetM` | Budget B, Testausführungen mit Assertion-Phase m (Default 3) |
| `requestTimeoutMs` | Request-Timeout pro LLM-Call (AbortSignal, behebt den 93-min-Hänger F7b) |
| `llmMaxAttempts` / `llmBackoffBaseMs` | D3-Wrapper-Retry um transiente API-/Parse-Fehler (kein methodischer Versuch) |
| `llmBackoffMaxMs` / `llmRetryMaxWaitMs` / `llmBackoffJitter` | Optional: Deckel je Backoff-Pause, Gesamt-Wartebudget je Call, Jitter `none`/`equal`; fehlen sie, gilt das Altverhalten |
| `sealedRoot` | Wurzel der versiegelten Bündel (Default `${MA_DATA_ROOT}/decisions/candidates/sealed`) |
| `runsRoot` | Externe Outbox-Wurzel; nach bestätigter Ingestion, Vollprüfung und Backup löschbar |

## Ablauf (`migration/run.ts`)

```
tsx migration/run.ts <sealId | sealedBundleDir> \
   [--model=…] [--temp=0] [--maxout=8192] [--capN=10] [--capM=3] [--timeout=600000] \
   [--sealed=<root>] [--runs=<root>] [--cache=<root>] [--config=<pfad>]
```

1. **Laden + ephemere Kopie:** sealed-Bündel → `runsRoot/<sealId>/` (frisch, ohne node_modules).
2. **Integritäts-Gate (Q6.2):** jeden eingefrorenen Test gegen `freeze.json.testsFrozenHashes`
   (normalisierter SHA-256) prüfen. Mismatch → Abbruch (`integritaets-/freeze-verletzt`) vor jeder
   Migration; danach werden die Tests read-only gesetzt.
3. **node_modules:** je Ziel-Framework, Dependency-Satz und Laufzeit einmal `npm install`, sonst
   Symlink auf den persistenten Cache
   `cacheRoot/framework-deps-v2-<fw>-<key>/node_modules` (der Cache MUSS wörtlich
   `node_modules` heißen, sonst findet tsc Peer-Dep-Re-Exporte über den Symlink nicht — siehe
   BERICHT §7 G1). Der Schlüssel enthält Dependency-/Lockfile-Zustand sowie Node, npm, ABI,
   Plattform und Architektur.
4. **Migration (Budget B, O3):** `shared/migrate.ts` — ein Multi-File-Call ersetzt die Neutral-Stubs
   durch die migrierten Module; das Modell sieht nur die **Quell**-Tests als Vertrag. Statische und
   Assertion-Fehler liefern getrenntes Feedback, bis Budget n beziehungsweise m erschöpft ist.
5. **Hash-Re-Check:** die eingefrorenen Tests dürfen durch die Migration nicht verändert sein.
6. **Outcome-Triage** (offline; Feldname im Lauf-Record `c5`): `gruen` / `ausfuehrungsfehler-terminal` / `assertion-fail` /
   `integritaets-/freeze-verletzt` / `provider-terminal`.
7. **Atomare Finalisierung:** Quellcode, letzte Modellfassung, Styles und beide Testseiten werden
   unter `artifacts/` mit SHA-256-Manifest gesichert. Log und Resultat folgen atomar; erst danach
   wird die rekonstruierbare Arbeitskopie entfernt.

## Agentenmodus (`prompts/framework-agent-tool-loop.json`)

Der Agentenmodus (`harness.solverMode: "tool-loop"` in `experiment.json`) läuft nur über die
Container-Messkette, nicht über `run.ts`. Seine Promptvorlage liegt in
`prompts/framework-agent-tool-loop.json` (Schema `framework-agent-prompt-v1`, nur `system` und
`initial`, Platzhalter `{{AGENT_ENVIRONMENT_BLOCK}}` für Werkzeuge, Zieldateien und Budget); ein
Experiment kopiert sie als `prompt.json`. `prompts/framework-agent-tool-loop-v2.json` ist dieselbe
Vorlage mit dem Platzhalter `{{INSTALLED_PACKAGES_BLOCK}}` direkt nach `{{COUPLED_DEPS_BLOCK}}`;
ein Agentenexperiment mit `harness.installedPackages: "prompt"` braucht sie.
`prompts/framework-agent-tool-loop-v3.json` ist v2 ohne jede Erwähnung von `finish`; ein
Agentenexperiment mit `harness.agentFinishTool: "off"` braucht sie. Der Agentenmodus
läuft in derselben Umgebung wie der rundenbasierte Löser (Zeit- und Stillstandsgrenze des
Testlaufs, Stack-Frames, Paketliste, JSX-Umbenennung, Import-Normalisierung, Closure-Hinweise). Parameter und Budgets stehen oben im Abschnitt
„Zentrale Konfiguration“.

## Geteilt aus `shared/`

`bundle` (Kontext, `migrateTargets`, Import-Rewrite), `scaffold` (transaktionales
`writeModelFiles` inkl. Style-Datei-Contract), `runner` (Vitest-JSON + Typecheck), `freeze`
(`hashRecheck`, `unfreeze`) und `migrate` (fachlicher Framework-Adapter). Provider, Config,
Rundenmotor, Provenienz, Input-Freeze, Manifest, Worker-Pool, Kindprozesse, Result- und
Artefakt-Store kommen aus `../experiment-core`.

## Batch (`migration/batch.ts`)

Paralleler Runner über die Matrix (sealId × Wiederholung 1..k). Jeder Job ist ein Kindprozess
`tsx migration/run.ts` (Prozess-Isolation; `run.ts` bleibt die einzige Lauf-Semantik).

```
tsx migration/batch.ts [--k=N] [--concurrency=N] [--runs=<root>] [--cache=<root>] \
   [--sealed=<root>] \
   [--config=<pfad>] [--filter=<substr>] \
   [--provider=…] [--model=…] [--temp=0] [--maxout=32768] \
   [--thinking=enabled|disabled] [--reasoning-effort=none|minimal|low|medium|high|xhigh|max] \
   [--capN=10] [--capM=3] [--timeout=600000] \
   [--llm-max-attempts=4] [--llm-backoff-base-ms=1500] \
   [--dry-run] [sealId ...]
```

- Ohne positionale sealIds: alle Bündel unter `sealedRoot`; `--filter` schränkt per Substring ein.
  `--k` Default 1, `--concurrency` Default 6. Der VPS-Standard ist zentral in
  `pipelines/experiment-core/execution-policy.json` hinterlegt; effektiv laufen höchstens so viele
  unabhängige Jobs wie vorhanden. Container-Läufe setzen ihre Parallelität in `experiment.json`
  (`execution.concurrency`).
- **Layout:** EIN gemeinsamer `runsRoot` mit Unterverzeichnis je Wiederholung
  (`<runsRoot>/k<rep>/<sealId>`). Ein dauerhafter `cacheRoot` unter
  `${MA_DATA_ROOT}/cache/framework-harness` sorgt dafür, dass Portierung,
  Einzellauf, Batch und Matrix dieselben Dependency-Caches wiederverwenden. Direkte Harness-Aufrufe
  setzen dafür explizit `--cache=<dir>`; ohne Flag bleibt der kompatible Fallback `runsRoot`.
- **Parallelität:** ein Dateisystem-Lock pro Dependency-Key macht Erstinstallationen atomar.
  Gleiche Schlüssel warten auf den fertigen Cache, unterschiedliche Schlüssel dürfen parallel
  installieren; ein globaler Warmup-Lauf ist nicht nötig.
- **Resume:** Job wird nur übersprungen, wenn `<runDir>/run-result.json` eine fachliche C5-Klasse
  trägt. `harness-exception`, unvollständige und unlesbare Resultate bleiben `crashed`, stoppen den
  Batch erneut und erfordern für einen neuen Versuch eine neue Experiment-ID.
- **Infrastruktur-Fail-Stop:** Ein Kindprozess ohne fachlich verwertbares Resultat oder mit
  `harness-exception` gilt als `crashed`. Bereits laufende Jobs dürfen enden, neue Jobs werden nicht
  mehr gestartet.
- **Output:** je Job `<runsRoot>/logs/<sealId>__k<rep>.log`; Zusammenfassung `batch-summary.json` +
  `batch-summary.md` (Matrix Einheit × k, Detailtabelle, Git-Stand des Harness, aufgelöste Parameter).
- `--dry-run` verlangt saubere experimentrelevante Pfade, friert Code, Config und versiegelte
  Verträge in `batch-plan.json` ein und legt das immutable Experiment-Manifest an. Der echte Lauf
  verlangt die committeten Planartefakte und identische Eingabehashes.

## Konfigurationsmatrix (`migration/run-matrix.ts`)

Eine Matrix-Spec definiert mehrere Treatment-Zellen. Jede Zelle erhält eine eigene Experiment-ID;
die Tasks und Verträge bleiben identisch. Beispiel:

```json
{
  "schemaVersion": "framework-experiment-matrix-v1",
  "matrixId": "framework-pilot-01",
  "execution": { "repetitions": 3, "taskConcurrency": 4 },
  "cells": [
    {
      "id": "thinking",
      "experimentId": "framework-thinking-01",
      "title": "Framework-Migration mit Thinking",
      "description": "Pilotzelle",
      "parameters": { "thinking": "enabled" }
    },
    {
      "id": "non-thinking",
      "experimentId": "framework-non-thinking-01",
      "title": "Framework-Migration ohne Thinking",
      "description": "Pilotzelle",
      "parameters": { "thinking": "disabled" }
    }
  ]
}
```

```bash
# Plan, Kindpläne und Manifeste extern erzeugen; anschließend prüfen
npm run matrix -- --spec=/pfad/matrix.json --dry-run

# Derselbe Plan wird fail-closed ausgeführt
npm run matrix -- --spec=/pfad/matrix.json
```

## Offen

- **Replay-Modus**: aufgezeichnete LLM-Antworten einspielen (für LLM-freies Iterieren an Toolchain/
  Triage, ohne API-Calls).
- H/P/M/T-Fehlerklassifikation als fester Auswertungsschritt (die Outcome-Triage trennt exec vs.
  assertion, nicht harness vs. modell).
