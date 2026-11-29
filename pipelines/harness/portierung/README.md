# Phase 1 — Portier-Harness (Präambel)

Die Test-Portierung ist die **einmalige Vorarbeit** je Fall, nicht das Experiment: auto-portieren →
maschinelle Gates C2/C3 → automatisch einfrieren. Ergebnis ist ein **versiegeltes Testbündel**
(persistiertes Ground Truth außerhalb von Git), auf dem Phase 2 (Migration) wiederholt aufsetzt. Es gibt keinen
manuellen Review- oder zusätzlichen LLM-Kritikerinnen-Schritt.

## Ablauf

Knöpfe (Modell, `budgetN`, `budgetM`, `sealedRoot`) zentral in `portierung/config.json`;
`--config=<pfad>` testet eine andere, einzelne `--model=`/`--capN=`/`--capM=`/`--sealed=`-Flags
überschreiben punktuell. Das aufgelöste Config-Objekt landet beim Versiegeln in
`meta.json` (`provenance.port.config`).

```bash
# Rekonstruiert das Ziel-Scaffold, portiert die Tests, prüft C2/C3 und versiegelt automatisch.
npx tsx portierung/port-run.ts <bundleDir>     # Knöpfe aus config.json
# → port-result.json (status: sealed) + ${MA_DATA_ROOT}/decisions/candidates/sealed/<sealId>/
```

## Was passiert beim Versiegeln (`seal.ts`)

1. **Re-Gates** auf den automatisch portierten Tests: C2 (mindestens ein Test muss gegen den
   Neutral-Stub-Baum FEHLschlagen; ein Fehlschlag mit harter Testcode-Signatur, etwa ein nicht
   definiertes Global, ein nicht registrierter Matcher oder ENOENT, zählt nicht, siehe
   `shared/testcode-signatures.ts`; per-Test-Sensitivität wird gespeichert) und C3 (exakte Testzahl
   und exakte Zahl expliziter `expect`-Aufrufe je Datei/Testordinal). Schlägt eines fehl, wird
   **nicht** versiegelt — das schützt das Ground Truth.
2. **Freeze** (Q6.1): normalisierter SHA-256 je Testdatei + `chmod 0o444`.
3. **Transformationsnachweis**: Vergleich gegen die Auto-Port-Hashes (`draftHashes`).
4. **Kopie** nach `${MA_DATA_ROOT}/decisions/candidates/sealed/<sealId>/` ohne
   `node_modules`/Lauf-Artefakte.
   `sealId = <repo>__<symbol>__<source>-to-<target>`.

## Neuversiegelung ohne Modell (`reseal.ts`)

```bash
npm run reseal -- <sealDir> <repoCheckout am Pin> --out=<neuer-seal-root> [--cache=<root>]
```

Kopiert das Seal in ein Arbeitsverzeichnis, rüstet den Test-Setup-Transfer aus dem Checkout nach,
schreibt die Scaffold-Konfiguration neu und versiegelt mit den aktuellen Gates (C2/C3/C4) nach
`<neuer-seal-root>/<sealId>/`. Die eingefrorenen Testdateien müssen byte-identisch bleiben, sonst
Abbruch. `provenance.port` (Modell, Kosten, Budget A) bleibt unverändert; neu ist
`provenance.reseal[]` bzw. `freeze.json.reseal` (Gate-Version alt/neu, Datum, Setup-Transfer). Das
Eingangsbündel wird nie verändert, der Seal-Root des Eingangs ist als Ziel gesperrt; bei einem
Gate-Fehlschlag entsteht keine Ausgabe.

Drei weitere modellfreie Arten, je als eigener Schritt:

- `--rederive=<symbols-verified.json>` (`closure-rederive`): Closure mit dem aktuellen Extraktor
  neu ableiten und frisch materialisieren; portierte Tests und Helfer werden byte-identisch
  übernommen. Abbruch, wenn sich Quelltests, Testvertrag oder Test-Helfer ändern (dann Neuport).
- `--transform=<art,…>` (`test-transform`): deterministische Umformungen der eingefrorenen Tests
  aus `shared/test-transforms.ts` (`concurrent-sequenziell`, `done-promise`, `vue-mount-attach`, `jest-dom-eigenbau` und die vier unten).
  Die Assertions werden vor und nach der Umformung verglichen; der Vermerk trägt je Datei Art,
  Anzahl und die Hashes vorher/nachher. `--transform=standard` wendet
  `STANDARD_TEST_TRANSFORMS` an und versiegelt auch Seals ohne Treffer neu (Reseal aller Seals
  auf Gate v9).
- `--zielform` (`target-form`): Zielform react→vue nach `zielform.ts` ableiten und als
  `meta.targetForm` schreiben, die Neutral-Stubs der betroffenen Module als `.ts` statt `.vue`
  neu anlegen und Importe der eingefrorenen Tests und der agnostischen Module nachziehen. Ein
  Import wird nur geändert, wenn er im Ziel-Scaffold (Vite-Auflösung) eine andere oder keine Datei
  träfe; maßgeblich ist der Import gleichen Stamms in der Quellfassung (Quelltest bzw.
  Closure-Quelle), sonst die Quelldatei hinter dem bisherigen Ziel. Das korrigiert auch
  Namenskollisionen in vue→react (`../src/divider` traf `divider.ts` statt `divider.tsx`, jetzt
  `../src/divider.tsx`; `tsconfig` erlaubt die Endung dann über `allowImportingTsExtensions`).
  Der Vermerk enthält Modulliste, ersetzte Stubs und je Datei die Importänderungen mit Hashes
  vorher/nachher. Ohne Änderung entsteht keine Ausgabe.

### Zielform react→vue (`zielform.ts`)

Bis Datensatz v4.6/v3.2 bekam jede `.tsx`/`.jsx` der Closure ein `.vue`-Ziel, auch reine
TS-Module (Typen, Context-Objekte, Hooks, Themes, Barrels). Seals mit `meta.targetForm` geben
diesen Modulen ein `.ts`-Ziel. Kriterium (Syntaxbaum der Quelldatei, deterministisch): kein JSX,
kein Aufruf einer aus `react`/`react-dom` importierten Element- oder Komponentenfabrik
(`createElement`, `cloneElement`, `forwardRef`, `memo`, `lazy`, `createPortal`, `Children.*`;
`document.createElement` zählt nicht), kein `styled`-Konstrukt, keine Klasse über
`Component`/`PureComponent`, keine renderlose Komponente (Funktion mit Großbuchstaben-Namen, die
`null`/`children` zurückgibt oder einen Rendertyp deklariert). Gemischte Module (JSX plus Hooks
oder Typ-Exporte) bleiben `.vue`, ebenso Module, deren `.ts`-Ziel mit einer vorhandenen Datei
kollidierte; Test-Helfer sind nicht betroffen. Neue Ports (`port-run.ts`) leiten die Zielform vor
dem ersten Laden ab; Seals ohne das Feld behalten das Altverhalten. vue→react braucht keine
Entsprechung, weil `.tsx` jede `.ts`-Form aufnimmt.

### Assertionserhaltende Testtransformationen (Syntaxbaum)

Jeder Schritt prüft: Zahl der Tests und `expect`-Aufrufe gleich (auch in Callbacks wie
`vi.waitFor` oder `nextTick`); Assertions textgleich, außer bei den vier Subjekt-Transformationen
unten. Dort wird das Subjekt vor dem Vergleich nur mit dem Muster normalisiert, das die jeweilige
Art erlaubt (`assertionInvariant`); jede andere Subjektänderung und jede Änderung an
Matcher-Kette oder Erwartungsargumenten verletzt die Invariante. Eine Verletzung lehnt den
Reseal ab; im Port-Lauf wird die Aufgabe mit Begründung ausgeschlossen.

Auto-Unmount (`enableAutoUnmount(afterEach)`) wird nur ergänzt, wenn jeder Mount — direkt oder
über einen Helfer — in `beforeEach` oder in genau einem `it`/`test`-Callback lebt und der Wrapper
nicht in eine außerhalb deklarierte Variable geht. Ein `beforeEach`-Mount zählt für alle Tests
seines `describe` (samt inneren). Eingehängt wird nur, wenn danach abgeräumt wird: Auto-Unmount
sicher einfügbar oder schon vorhanden (`enableAutoUnmount` in Datei oder Setup bzw. je Mount ein
`afterEach`, der genau dessen Wrapper-Bindung unbedingt auf oberster Ebene abräumt und dessen
`describe` den Mount umfasst). Mounts in Schleifen oder in einem als Argument übergebenen Callback,
der nicht selbst Test- oder Hook-Rumpf ist (`forEach`, `Array.from` …), können mehrere Wrapper an
einer Stelle erzeugen und sperren beide Transformationen; `it.each`-Zeilen sind
eigene Tests mit eigenem `afterEach` und zählen wie ein normaler Testrumpf. Sonst — Mounts in `beforeAll`, im `describe`-Körper, auf Modulebene, über Tests
geteilte Wrapper — bleibt die Datei unverändert, damit keine Wrapper früherer Tests im Dokument
liegen; das gilt für `vue-attach-to` und `portal-dokument`. Zur Invariante zählen auch
`expect.soft` und `expect.poll`.

| Art | Was | Wann nicht |
|---|---|---|
| `vue-attach-to` | `mount`/`shallowMount` von `@vue/test-utils` bekommt `attachTo: document.body`, dazu einmal `enableAutoUnmount(afterEach)` | Datei prüft weder Sichtbarkeit, Fokus noch Klick/Submit/user-event; Optionen nicht literal (Spread, Variable); Setup oder Datei ruft `enableAutoUnmount` schon |
| `attribut-kleinschreibung` | `attributes('tabIndex')`, `attributes().readOnly` u. ä. → HTML-Attributname (`tabindex`, `readonly`) | Name ohne React-DOM-Entsprechung |
| `html-normalisierung` | `wrapper.html()` → `wrapper.html({ raw: true })`, wenn die Erwartung ein einzeiliges Markup-Literal ist, das js-beautify umbrechen würde | `.not`, Erwartung ist Variable/Snapshot, `innerHTML` (kein Formatter beteiligt) |
| `portal-dokument` | `W.find/findAll/get(...)` und `W.element.querySelector(All)` direkt im `expect`-Subjekt → über `document.body` (`new DOMWrapper(document.body)`), dazu Attach + Auto-Unmount | ohne Beleg je Testdatei: Quelle nutzt kein Portal (`createPortal`, Radix/Headless-Portal, `Teleport`), Quelltest fragt nicht dokumentweit (`screen`, `document.body`) oder containerrelativ (`container.querySelector`); Test mit mehr oder weniger als einem Mount; Mount außerhalb von `it`/`test`/`beforeEach`; Interaktionsketten (`trigger`, `setValue` …), Zählungen (`findAll(...).length`, `toHaveLength`), `text()` |

Bewusst nicht gebaut: `await`-Ergänzung (verändert das Timing der Erwartung), Normalisierung von
`innerHTML`, `text()` unter Portal (dokumentweiter Text ist Ober-, nicht Teilmenge des
Wrapper-Texts und schwächte `toContain`/`toMatch` ab), Zählungen und Interaktionen über das
Dokument (weitere Wrapper im Dokument verfälschten Anzahl bzw. Ereignisziel).

### Gezielte Transformationen (nicht in `standard`)

`TARGETED_TEST_TRANSFORMS` greifen nur bei ausdrücklichem `--transform=<art>` und nur mit Beleg aus
Quelltest bzw. Testport-Scan; sie ändern den Testvertrag und sind deshalb Einzelentscheidungen
(eingesetzt für Datensatz v4.6/v3.2 und v4.7/v3.3).

| Art | Was | Beleg |
|---|---|---|
| `store-aktion-spy` | nach `const S = useXStore()` im Testrumpf `vi.spyOn(S, 'm')` für jede mit Spy-Matchern geprüfte Aktion (vue→react) | Quelltest nutzt `createTestingPinia` (Aktionen dort automatisch gestubbt) |
| `vi-mock-original-erhalten` | geschlossene `vi.mock`-Fabrik eines eigenen Moduls → `async (importOriginal) => ({ ...(await importOriginal()), … })` | Quelltest mockt ein Paket, Scan meldet das Modul-Mock als unvollständig |
| `vitest-umgebung-dom` | entfernt `@vitest-environment node` aus dem Kopfkommentar | Datei importiert Testing Library oder `@vue/test-utils` |
| `style-tohavestyle` | `expect(E.getAttribute('style')).toContain('p: v')` → `expect(E).toHaveStyle('p: v')` (react→vue); der Roh-String hängt von der Serialisierung der `:style`-Bindung ab | Quelltest prüft dasselbe Literal mit `toHaveStyle` |
| `react-keypress-charcode` | `fireEvent.keyPress(E, { key })` ohne `charCode` → mit `charCode` (Enter 13, Leertaste 32, druckbare Zeichen ihr Code; vue→react); Reacts `onKeyPress` verwirft keypress mit `charCode` 0 | Quelltest löst `trigger('keypress.<taste>')` aus |
| `vue-attachto-mountelement` | `C.childNodes` u. ä. auf einem frischen Element, das als `attachTo: C` an genau einen Mount geht → `(C.firstElementChild ?? C).childNodes` (react→vue); VTU rendert in ein eigenes Mount-Element in `C` | Quelltest liest `container.<kinder>` aus `render` |
| `dragevent-datatransfer` | `new DragEvent(t, { …, dataTransfer: D })` → `Object.assign(new Event(t, { … }), { dataTransfer: D })`; die DOM-Umgebung übernimmt `dataTransfer` aus dem Init nicht | Quelltest setzt `dataTransfer` auf ein einfaches Ereignis- bzw. Mock-Objekt und nutzt kein `DragEvent` |

### Bereitstellung im Zielgerüst (`shared/provisioning.ts`)

Vor dem Versiegeln (Port-Lauf und Reseal) werden alle Bare-Imports und `vi.mock`-Ziele aus
Closure, festen Dateien und Tests gegen das Gerüst abgeglichen:

- **Installation** (`package.json`, Lockfile wird neu erzeugt), Version exakt aus dem
  Quell-Lockfile (`package-lock.json`, `yarn.lock` v1/Berry, `pnpm-lock.yaml` v5–v9; Paketwurzel
  vor Repo-Wurzel) → `thirdparty.json` → Range der Quell-`package.json` → Fallback (`less`,
  `sass`, `stylus`, `lodash-es` bei `lodash-unified`). Das Lockfile braucht den Quell-Checkout am
  Pin: Reseal immer, Port-Lauf über `--quellrepo` (setzt `prepare-qualified` aus dem Repo-Cache).
  Version, Quelle und Lockfile je Paket stehen in `meta.provenance.bereitstellung`.
- `vi.importActual`, `jest.requireActual` und eine `vi.mock`-Factory, die ihr `importOriginal`
  aufruft, laden die echte Implementierung und zählen deshalb als Import (Installation, kein Stub).
- **Paket-Stub** (`meta.scaffoldRepair.packageStubs`, Laufzeit-Stub + `declare module`) für
  framework-gekoppelte Pakete, Pakete, die nur per `vi.mock` ersetzt werden, und Pakete ohne
  Versionsquelle. Die Experimentphase erzeugt Projekt-Config und `styles.d.ts` daraus neu;
  `dataset-repair.ts` vereinigt `scaffoldRepair` des neuen Seals mit der geerbten Reparatur; ein
  Eintrag unter `seals` im Reparatur-Spec ersetzt die geerbte vollständig (auch Entfernen), die
  vom Reseal abgeleiteten Stubs bleiben.

Die Entscheidung Installation vs. abgeleiteter `scaffoldRepair`: installiert wird, was die
Lösung zur Laufzeit wirklich braucht (Lock bleibt Teil des Seals); gestubbt wird nur, was der
Test selbst ersetzt oder was im Zielframework nicht existiert.

Reichweite von Stub und Installation. Der Paket-Stub ist ein projektweiter Alias:
Auch der Modellcode löst das Paket gegen das Proxy-Modul auf, und testseitig installierte Pakete
stehen der Lösung ebenfalls zur Verfügung. Beides bleibt bewusst so: Die eingefrorenen Tests
importieren bzw. mocken diese Pakete, das Gerüst muss sie also auflösen, und eine Trennung nach
Test- und Lösungsseite gäbe es im Quellprojekt nicht — dort sind dieselben Pakete für Code und
Tests sichtbar (Quellsemantik). Ein Stub verschafft der Lösung keinen Vorteil: Er ist ohne
Verhalten, und die Tests, die ihn brauchen, ersetzen das Paket per `vi.mock` selbst.

### Gate v9 (`framework-port-gates-v9`)

Nach Transformation und Bereitstellung lehnt `seal.ts` ab, wenn eine Standard-Transformation
noch etwas ändern würde (`vue-mount-ohne-attach`, `attribut-camelcase`, `html-formatiert`,
`portal-wrapper-abfrage`) oder ein Paket fehlt (`mock-paket-fehlt`, `praeprozessor-fehlt`,
`fixe-datei-paket-fehlt`, `test-paket-fehlt`). `revalidate.ts` prüft dieselben Regeln (mit
Transformationskontext und Bereitstellungs-Lint), transformiert und provisioniert aber nicht.
Lesender Scan über einen Datensatz:
`npx tsx portierung/testport-scan-cli.ts <bundle> --alle [--nach-transformation]`.

## Versiegeltes Bündel (Handoff an Phase 2)

```
candidates/sealed/<sealId>/
  meta.json        + provenance.port { model, mode, sdk{openai}, portedAt, sealedAt, budgetA }
  entry.json · thirdparty.json
  closure/         Quell-Closure (gekoppelt + agnostisch) — Migrations-Input für Phase 2
  tests/           Quelltests (+ Helfer) — O3-Vertrag für Phase 2
  target_scaffold/
    src/…          Neutral-Stub-Baum + agnostische Module verbatim
    src|tests/…    EINGEFRORENE portierte Tests (read-only)
    vite.config.ts · tsconfig.json · package.json
  freeze.json      gateVersion · promptVersion · testsFrozenHashes · gateResults{c2,c3} · editLog
```

Phase 2 kopiert das Scaffold in ein ephemeres Run-Verzeichnis, prüft die Hash-Integrität, tauscht die
Stubs gegen migrierten Code und läuft die eingefrorenen Tests — die Tests werden nie angefasst.
