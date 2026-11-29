# Extraktor — Discovery-Stufe

Setzt die Skript-Regeln für Granularität, Test-Eignung und Größenkorridor um. Statische Analyse
eines geklonten Kandidaten-Repos; erzeugt den Symbol-Pool als JSON.

Der Extraktor erwartet **geeignete Repos bzw. Paketscopes als Input** — Größen- und
Eindeutigkeits-Guards sitzen in der Such-Pipeline (`src/scan-shortlist.ts` +
`src/rank-shortlist.ts`). Kandidaten- und Extraktionsartefakte liegen standardmäßig
unter `${CANDIDATES_ROOT:-$HOME/ma-data/masterarbeit/decisions/candidates}` außerhalb von Git.
Batch-Scan über die Shortlist: `npm run scan`
(resume-fähig, Summaries unter `shortlist-scan/results/` dieser Datenwurzel), danach
`npm run rank` für das Kurations-Ranking und `npm run review` für die Review-UI
(lokaler Server auf :8731, öffnet den Browser; Entscheidungen mit Grund/Notiz werden
direkt nach `shortlist-scan/kuratierung.json` in der externen Datenwurzel geschrieben).

```bash
npm install
npx tsx src/discover.ts <pfad-zum-repo> --out=symbols.json
# Monorepo:
npx tsx src/discover.ts <pfad-zum-repo> --package-root=packages/web --out=symbols.json
npx tsx src/coverage-verify.ts <pfad-zum-repo> symbols.json --out=verify.json --merge=symbols-verified.json
npx tsx src/sample.ts --seed=<seed> --out=<dir> [--exclude=excl.json] pool1.json [pool2.json ...]
```

## Suchlauf (`src/search.ts`)

`npm run search` führt die konfigurierte Runde (Konstante `SUCHLAUF`) aus und legt Discovery,
Shortlist und Trichter-Protokoll unter der Kandidaten-Wurzel ab. Neben der Query-Discovery gibt
es den **Listenmodus**: Ist `repoList` gesetzt (Pfad auf ein JSON-Array mit `full_name`, dazu
`minStars` und `pushedSince`), entfällt die Suche und jedes Repo der Liste wird einmal über
`gh api repos/<owner>/<name>` aufgelöst — Sterne, Push-Datum, Lizenz und Default-Branch kommen
also vom Stichtag, nicht aus der Liste. Sternschwelle und Push-Korridor, die in den Queries nur
als Query-Text existieren, laufen hier als eigene Gates vor den übrigen Such-Gates und
erscheinen mit den Gründen `sterne`/`push-korridor` im Protokoll; nicht mehr erreichbare Repos
(404) werden als `repo-nicht-erreichbar` vermerkt statt den Lauf abzubrechen, Forks und
archivierte Repos als `fork-archiviert`. Die Dedup gegen frühere `discovered-*.json` bleibt im
Listenmodus aus, weil diese Pools rohe Suchtreffer und keine geprüften Kandidaten enthalten —
das Protokoll hält den ausgesetzten Abgleich fest.

## Ablauf

```mermaid
flowchart TD
    A["Kandidaten-Repo (geklont)"] --> B["Paketscope + Git-tracked Quellen laden<br/>TS/JS + virtuelle SFC-Script-Blöcke<br/>+ Alias-Map"]

    B --> C["Klassifikation"]
    C --> C1["S1: use*-Funktion<br/>mit Framework-Primitiv"]
    C --> C2["S2: JSX-Komponente / jede SFC /<br/>Vue-Komponente in JS/TS"]
    C --> C3["S3: Barrel mit ≥ 2 Modulen,<br/>davon ≥ 1 mit S1/S2-Symbol"]
    C --> C4["S4: App-Root<br/>(createRoot / createApp().mount)"]

    C1 & C2 & C3 & C4 --> D["Closure-Auflösung<br/>BFS über First-Party-Imports;<br/>Third-Party gesammelt, nicht verfolgt"]

    B --> E["Test-Zuordnung<br/>*.test.* / *.spec.* / __tests__/<br/>direkter Import des Entry-Moduls<br/>(Symbolname · Default · 1 Barrel-Ebene)"]
    E --> F

    D --> F["Metriken & Flags<br/>LOC(Entry/Bündel) · Tokens (gpt-tokenizer)<br/>#Tests · #Assertions · Portierungsdistanz<br/>Mocks-auf-Closure · framework-gekoppelte Deps"]

    F --> G{"Gates"}
    G --> G1["minLocEntry: Entry ≥ 10 LOC<br/>(nicht für S4)"]
    G --> G2["tokenBudget:<br/>Bündel + Tests ≤ 32k"]
    G --> G3["hasDirectTest:<br/>≥ 1 direkter Testfall"]

    G1 & G2 & G3 --> H["symbols.json<br/>(voller Pool, Gates als Booleans)"]

    H --> I["Coverage-Verify (coverage-verify.ts)<br/>Testlauf T(s) mit Instrumentierung<br/>Entry-Statement-Coverage > 0<br/>→ Gate coverageVerified + Kovariate %"]
    I --> J["Sampling (sample.ts)<br/>Ketten S1⊂S2⊂S3 · Seed-Ziehung<br/>Quoten 10/Zelle · S4-Vollerhebung<br/>Ausschlüsse + Nachrück-Log"]
    J --> L["ziehung.json +<br/>pool-snapshot.json"]
    L --> K["Bündel-Materialisierung<br/>(materialize.ts, artifact_bundle)"]
```

## Was es tut

1. **Laden:** ausschließlich Git-versionierte TS/JS-Quelldateien via ts-morph; unversionierte
   Buildoutputs beeinflussen den Pool nicht. `.vue`-SFCs werden mit `@vue/compiler-sfc`
   geparst und ihr Script-Block als virtuelle TS-Datei eingehängt (Pfad-Suffix `.__sfc.ts`).
   Alias-Auflösung aus den Root-`tsconfig*`/`jsconfig*` einschließlich `extends` und Referenzen
   plus Vite-Konvention `@/ → src/`. `--package-root` begrenzt Analyse und Pfade auf ein
   Monorepo-Paket; der Shortlist-Scan leitet diesen Scope nur bei Eindeutigkeit automatisch ab.
2. **Klassifikation:**
   - **S1**: exportierte `use[A-Z]…`-Funktion, deren Rumpf ≥ 1 Framework-Primitiv nutzt, das im
     File aus `react`/`vue` importiert ist (Marker-Kategorien: Reaktivität · Effekte/Lifecycle ·
     Props/Events · Context · DOM/Refs).
   - **S2 React**: exportiertes großgeschriebenes Symbol mit JSX + ≥ 1 Marker. **S2 Vue**: jede
     SFC (Marker werden weiter als Kovariate erfasst) sowie exportierte JS/TS-Komponenten über
     `defineComponent`, `Vue.extend` oder Options-API-Objekte mit `render`/`template`.
   - **S3**: `index.ts*`-Barrel, das ≥ 2 lokale Module re-exportiert, davon ≥ 1 mit
     S1/S2-Symbol. Ausbeute hängt an der Repo-Architektur (Feature-Folder) — Kurationskriterium.
   - **S4**: App-Root (`createRoot`/`ReactDOM.render` bzw. `createApp().mount`), 1+ pro Repo.
3. **Closure:** transitive First-Party-Closure per BFS über den
   Import-Graph; Third-Party-Pakete werden gesammelt, nicht verfolgt.
4. **Test-Zuordnung:** ausführbare Unit-/Component-Testdateien
   (`*.test.*`, `*.spec.*`,
   `__tests__/`), die das Entry-Modul direkt importieren (Symbolname, Default/Namespace, oder
   eine Barrel-Ebene verfolgt). Cypress-/Playwright-/E2E-Dateien gelten für S1–S3 nicht als
   scoped Orakel; bei S4 bleiben E2E-Specs Teil des Programmvertrags. Kovariaten
   #Tests/#Assertions werden statisch gezählt;
   Portierungsdistanz-Heuristik (framework-API-Signale schlagen DOM-Signale);
   `vi.mock`/`jest.mock` auf Closure-Pfade → Flag.
5. **Korridor & Gates:** LOC (Entry bei S1 = Symboltext, sonst
   Entry-Datei; Bündel = alle Closure-Dateien, SFCs komplett inkl. Template/Style), Tokens via
   gpt-tokenizer. Gates: `minLocEntry` (≥ 10, **nicht für S4** — Root-Dateien sind trivial klein,
   das Programm nicht), `tokenBudget` (Bündel+Tests ≤ 32k, vorläufig), `hasDirectTest` (≥ 1).

Kandidaten ohne Gate-Bestehen bleiben im Output (Gates als Booleans) — Filterung/Reporting
passiert nachgelagert, der Pool bleibt transparent.

## Implementierungsentscheidungen

- **Closure auf Dateiebene**, kein Symbol-Slicing: importiert die Entry-Datei etwas, wandert die
  ganze Zieldatei ins Bündel. Konservativ (Bündel eher zu groß als unvollständig).
- **Token-Schätzung** mit gpt-tokenizer (cl100k); modellabhängige Abweichung möglich — Grenze ist
  ohnehin vorläufig.
- **#Tests/#Assertions statisch** (Regex auf `it|test(`/`expect(`); die Coverage-Verifikation
  läuft als eigener Schritt nach der Discovery (`coverage-verify.ts`,
  s. u.) — sie braucht ein installierbares Repo.
- **Vue Options-API**: Reaktivitäts-Marker über `data()`/`computed:`/`methods:`-Heuristik.

## Coverage-Verify (`src/coverage-verify.ts`)

Verifiziert pro Symbol, dass die zugeordneten Tests `T(s)` das Entry-Modul **nachweislich
ausführen** (Statement-Coverage > 0); Import ohne Ausführung disqualifiziert. Die
Coverage-% wird als Kovariate erfasst (Bezugsobjekt nur das Entry-Modul).

- Symbole mit identischem `T(s)` teilen sich einen Lauf (Coverage stammt exakt aus den
  zugeordneten Tests, nicht aus dem Gesamtlauf); resume-fähig über die Output-Datei.
- Instrumentierung gezielt auf die Entry-Dateien der Gruppe (`coverage.include` bzw.
  `collectCoverageFrom`), Repo-Excludes neutralisiert — sonst verschlucken Default-Excludes
  wie `test/**` z. B. SFC-Fixtures (Befund maska: 14 Komponenten erst nach Override sichtbar).
- Runner-Erkennung (vitest/jest) aus `package.json`; Läufe mit Repo-Config (cwd = Repo).
  `packageManager`-Pin wird respektiert (npx), fehlender Vitest-Coverage-Provider wird
  nachinstalliert. Repo muss installierbar sein (`node_modules` wird ggf. angelegt).
- E2E-Specs (Playwright/Cypress, zählen als direkte S4-Tests) sind nicht unit-instrumentierbar
  → Status `nur-e2e`, Gate bleibt `null` (manuelle Beurteilung statt stillem Bestehen).
- `--merge=<datei>` schreibt den Pool mit `tests.coverageEntryPct` und Gate
  `gates.coverageVerified` (true/false/null); `sample.ts` schließt nur bei explizitem
  `false` aus — unverifizierte Pools bleiben kompatibel.

## Deep-Check (`src/deep-check.ts`, Vorarbeit für die Stufe-5-Kuratierung)

Erzeugt pro Top-Kandidat (Default: Top 10 je Framework nach Ranking-Score, `--repos=` für
gezielte Auswahl) ein **reproduzierbares Faktenblatt** als Entscheidungsgrundlage — die
Kurationsentscheidung selbst bleibt manuell. Pipeline pro Repo: klonen → installieren →
Testsuite ausführen (K1: grün?, #Tests geparst) → Discovery → Coverage-Verify → GitHub-Meta
via `gh api` (createdAt/pushedAt/Lizenz/archived — Kontaminations-Doku). Output je Repo:
`summary.json`, `symbols.json`, `coverage-verify.json`, `symbols-verified.json` unter
`deep-check/<owner__name>/` der Kandidaten-Wurzel; resume = vorhandene `summary.json`.
Die Review-UI (`npm run review`) zeigt die Faktenblätter als „Check"-Spalte + Detailblock.

### Additiver v2-Pfad: source-qualified → experiment-ready

Altbestände unter `deep-check/` und bestehende Sealed-Bündel werden nicht migriert. Für die neue
Runde-3-Shortlist erzeugt der opt-in v2-Modus zusätzlich pro Symbol ein hashgebundenes
`framework-source-eligibility-v1` und behält den commitgebundenen Checkout im gemeinsamen Cache:

```bash
npm run deepcheck:v2:runde3
```

Der Lauf ist resume-fähig, verarbeitet ausschließlich `shortlist-runde3.json` und stoppt nach
240 source-qualified Symbolen oder wenn die neue React-Shortlist ausgeschöpft ist. Quellsuite,
Discovery und Coverage laufen pro Repository/Testgruppe nur in diesem Schritt.

Schritt 2 validiert Commit, Discovery-/Summary-Hashes und benötigte Quelldateien, ohne Clone,
Quellinstallation, Quelltests, Discovery oder Coverage zu wiederholen:

```bash
npm run prepare:qualified -- \
  --qualification="${CANDIDATES_ROOT:-$HOME/ma-data/masterarbeit/decisions/candidates}/deep-check-runde3-v2" \
  --out="$HOME/ma-data/masterarbeit/work/framework-prepare-runde3-v2" \
  --run-id=framework-runde3-2026-07-30 \
  --direction='react->vue' \
  --dry-run
```

`--materialize-only` erzeugt nur Arbeitsbündel. Ohne dieses Flag folgen Testportierung, C2/C3 und
Versiegelung; dieser externe LLM-Lauf verlangt `--provider`, `--model` sowie einen separaten
`--sealed`-Root. Erst ein erfolgreich versiegeltes Bündel ist `experiment-ready`.

## Sampling (`src/sample.ts`)

Merged ein oder mehrere `symbols.json` zum Pool und zieht deterministisch (xmur3+mulberry32,
Seed dokumentiert): pro Richtung bis zu 5 Ketten (S1⊂S2⊂S3 über Closure-Enthaltensein,
vollständige vor Fallback-Paaren, überlappungsfrei), dann Zellen S1–S3 auf 10 auffüllen
(Defizit < 8 wird gemeldet), S4 = Vollerhebung 1/Repo. `--exclude` entfernt Artefakte mit
Begründung vor der Ziehung — bei gleichem Seed rücken deterministisch die nächsten nach
(Nachrück-Log). Output: `pool-snapshot.json` + `ziehung.json`.

## Bündel-Materialisierung (`src/materialize.ts`)

Erzeugt aus einem gezogenen Artefakt + Quellrepo-Klon das `artifact_bundle/` nach dem
unten beschriebenen I/O-Vertrag. Aufruf:

```bash
npx tsx src/materialize.ts <repo> <discovery.json> --id=<symbolId|substr> --out=<bundleDir>
```

Bündel-Layout:

```
artifact_bundle/
  meta.json          # Stufe, Richtung, Kovariaten, Provenienz (inkl. repoCommit)
  entry.json         # Zeiger {file, symbol, framework, pathInClosure}
  closure/           # alle closureFiles (inkl. Entry) verbatim, Repo-Struktur erhalten
  tests/             # Quelltests verbatim (Portierung = späterer LLM-Schritt)
  thirdparty.json    # Quell-Deps, Lockfile-gepinnt, frameworkCoupled-Flag, usedApi (gekoppelte Deps)
  target_scaffold/   # lauffähiges Ziel-Projekt: Vite + Ziel-Framework + Vitest (S1–S3) / Playwright (S4)
```

```mermaid
flowchart TD
    A["gezogenes Artefakt<br/>(SymbolRecord aus discovery.json)"] --> M["materialize.ts"]
    R["Quellrepo-Klon<br/>(Quelldateien + Lockfile)"] --> M
    M --> META["meta.json<br/>Stufe · Richtung · Kovariaten · Provenienz"]
    M --> ENT["entry.json<br/>file · symbol · framework"]
    M --> CL["closure/<br/>Entry + First-Party-Closure<br/>(Quellframework, verbatim)"]
    M --> TS["tests/<br/>Quelltests verbatim"]
    M --> TP["thirdparty.json<br/>Lockfile-gepinnt · frameworkCoupled · usedApi"]
    M --> SC["target_scaffold/<br/>Vite + Ziel-Framework + Vitest/Playwright"]
    SC -.-> V["Validierung<br/>vue-tsc/tsc → vite build → vitest/playwright"]
    CL & TS -.-> LLM["LLM-Übersetzung + Migration<br/>(Experiment-Kern, Schritt 7)"]

    style LLM stroke-dasharray: 5 5
    style V stroke-dasharray: 5 5
```

Gestrichelt = nachgelagerte Schritte (nicht Teil des Materializers).

Implementierungsentscheidungen:

- **Third-Party-Regel (F6-Fix, 2026-07-09)**: `thirdparty.json` führt jede Quell-Dep mit
  Lockfile-Version und `frameworkCoupled`-Flag. Danach gilt:
  - **agnostische Deps** (`frameworkCoupled=false`, auflösbare Version) werden IMMER ins
    `target_scaffold/package.json` gepinnt — `@types/*` in `devDependencies`, Runtime-Deps in
    `dependencies` — damit sie auch in versiegelten Bündeln stecken (`usedApi: null`);
  - **framework-gekoppelte Deps** werden im Ziel NICHT installiert und NICHT durch eine
    Äquivalenz-Lib ersetzt. Der Materializer extrahiert stattdessen die tatsächlich genutzten
    API-Signaturen UND den Originalcode der Symbol-Implementierung (`usedApi`: `importedName`,
    `kind`, `signature`, `sourceCode`, `usedIn`; bei fehlgeschlagener Typauflösung
    `signature: "<nicht auflösbar>"` + `rawImports`). Der `sourceCode` löst .d.ts-Deklarationen zur
    JS/TS-Implementierung im Paket auf (package.json exports/main/module bzw. `.js/.mjs/.cjs` neben
    dem d.ts); minifizierte Bundles werden übersprungen (Cap 4000 Zeichen/Symbol, 20000/Dep). Der
    Migrations-Prompt legt dem LLM diesen Originalcode als Nachbau-Referenz vor. Doppelter Guard
    gegen das teils fehlerhafte Flag über eine Namens-Regex (`vue`/`react`/`vueuse`-Segmente).
  Deps mit unauflösbarer Version (`*`) werden NICHT ins Scaffold aufgenommen (Ausschluss bleibt beim
  bestehenden Harness-Gate).
- **Lockfile-Pinning** best-effort über pnpm/npm/yarn; Fallback auf die
  package.json-Range mit `source`-Markierung (`lockfile` | `package.json-range` | `unresolved`).
- **Ziel-Framework-/Tooling-Versionen** sind vorläufig in `materialize.ts`
  gepinnt (Vue ^3.5 / React ^18.3, Vite ^6, Vitest ^2);
  `meta.json` markiert sie via `scaffoldVersionsProvisional: true`.
- **Platzhalter** in `target_scaffold/src` + `tests`, damit build/test auf dem leeren Scaffold
  grün laufen (Validierung); werden vom Übersetzungsschritt ersetzt.

Validiert (2026-06-15) an gitify `ReviewsPill` (S2, react→vue): Bündel materialisiert, Scaffold
`npm install` → `vue-tsc` → `vite build` → `vitest` alle grün.

## Noch offen (Folgeschritte)

1. **Batch-Materialisierung** über `ziehung.json` + `pool-snapshot.json` (aktuell Einzel-Artefakt
   via `--id`); dünner Loop auf `materialize.ts`.
2. **Reproduzierbarkeit:** Discovery/Sampling pinnen keinen Repo-Commit-SHA — Materialisierung
   liest „latest" des Klons (Commit wird in `meta.json` nur dokumentiert, nicht erzwungen).
3. **Experiment-Kern:** Test-Übersetzung (separater LLM-Call)
   + Code-Migration + Validierungs-Harness über das Bündel + Metriken. Bindet auch die vorläufigen
   Scaffold-Versionen und das Third-Party-Äquivalenz-Mapping.

Weitere Auflösungs-Details (aus dem Probelauf gehärtet): Default-Exports erhalten ihren
effektiven Namen aus Deklaration bzw. Dateiname; explizites `baseUrl` erlaubt bare Imports
(`components/App`); Barrel-Re-Exports von `.vue`-Dateien werden manuell verfolgt;
SFC-Dateinamen ↔ Import-Aliase werden normalisiert verglichen (`button.vue` ↔ `Button`);
E2E-Specs (Playwright/Cypress) zählen als direkte Tests des S4-Artefakts.

## Probelauf (2026-06-10)

4 unkuratierte Shortlist-Repos (gitify, omni-tools, bitmappery, vexip-ui), Discovery +
Seed-Ziehung end-to-end.
