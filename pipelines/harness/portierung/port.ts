/**
 * Phase-1-Schritte: Test-Portierung (Budget A, Q3.4) + die beiden maschinellen Gates C2/C3.
 * Reine Bausteine über dem Bündel-Kontext — verwendet vom Phase-1-CLI (port-run.ts) und, bis
 * Phase 2 eigenständig ist, auch vom Übergangs-Monolithen src/run.ts.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Logger, parseFiles, stripFences } from "../shared/io.js";
import { maskCommentsAndStrings } from "../shared/code-mask.js";
import { c4ContractPreserved, describeEntryInterface, type C4Options } from "./contract-gates.js";
import {
  leseNichtPortierbar,
  nichtPortierbarFehlertext,
  NICHT_PORTIERBAR_RETRY_HINWEIS,
  type NichtPortierbarMeldung,
  type Pflichtmeldung,
} from "./nicht-portierbar.js";
import { unresolvedHelperImports, type FixedHelper } from "./helper-cache.js";
import { BundleContext, portTargets, targetModuleList, type PortPair } from "../shared/bundle.js";
import { Llm } from "../shared/llm.js";
import { writeModelFiles, writeProjectConfig, writeStubTree } from "../shared/scaffold.js";
import { registerPortedJestDom } from "../shared/deps.js";
import { transformierbareTestmuster } from "../shared/test-transforms.js";
import type { FileTransformContext } from "../shared/testport-lint.js";
import { runVitest, typecheckAsync, type RunResult } from "../shared/runner.js";
import {
  setupGlobals,
  synthPortMuster,
  type SynthMusterKontext,
} from "../shared/synth-port-muster.js";
import {
  nichtRegistrierteMatcher,
  testcodeSignature,
  unbestehbareTestmuster,
  type OptionalTestcodeMuster,
  type OptionalTestcodeSignature,
  type TestcodeMuster,
} from "../shared/testcode-signatures.js";
import { JEST_DOM_SETUP_REL } from "../shared/workspace-repairs.js";
import {
  BudgetBReport,
  RoundEvent,
  initBudgets,
  canContinue,
  spendCall,
  spendTest,
  nSaturated,
  mSaturated,
} from "../shared/migrate.js";
import type { TestExecutionTelemetry } from "../../experiment-core/src/test-execution.js";
import {
  bewerteTypecheck,
  diagnoseZeilen,
  type TypecheckVorbedingung,
} from "./typecheck-vorbedingung.js";

export { maskCommentsAndStrings };
export { c4ContractPreserved, type C4Options, type C4Result } from "./contract-gates.js";

/** Budget A (Test-Portierung, Protokoll 08 P6): dieselbe Doppel-Budget-Zählstruktur wie Budget B
 *  (usedN/usedM + Sättigungs-Flags + Runden-Log). Anders als bei der Migration wird das
 *  Assertion-ERGEBNIS hier nicht bewertet: "ported" ist erreicht, sobald Typecheck ok ist und
 *  Vitest die Assertion-Phase erreicht (Orakel wird erst in dieser Phase erzeugt). m_A wirkt daher
 *  nur als Cap auf Läufe bis zur Assertion-Phase. */
export type BudgetAResult = BudgetBReport & {
  ported: boolean;
  /** Nur Portierungen bis framework-port-gates-v6: Signatur der dort nicht bewerteten Diagnosen
   *  ausserhalb der Allowlist. Ab v7 blockieren sie (typecheckVorbedingung). */
  ignoredOutsideTypecheck?: string | null;
  /** Bewertung des letzten Typecheck-Laufs (v7): echte Diagnosen in nicht schreibbaren Dateien
   *  blockieren, stub-bedingte werden nur ausgewiesen. */
  typecheckVorbedingung?: TypecheckVorbedingung | null;
  lastError?: string; // entscheidender tsc/vitest-Fehler der letzten Runde (Diagnose, sonst nur im LLM-Prompt)
  /** Nur mit `PortExtras.nichtPortierbar`: alle Quelltests sind als nicht portierbar gemeldet. */
  nothingPortable?: boolean;
  testExecutions: Array<
    TestExecutionTelemetry & {
      round: number;
      ok: boolean;
      numTests: number;
      numPassed: number;
      numFailed: number;
      execErrorKind: string | null;
    }
  >;
};

/** v8: wie v7, aber nicht schreibbare Dateien mit echten Typdiagnosen laufen ohne Typprüfung
 *  (`meta.scaffoldRepair.noCheckFiles`), statt die Aufgabe auszuschließen. */
/** v9: wie v8, dazu Test- und Gerüst-Lint beim Versiegeln: Muster, die eine Testtransformation
 *  behebt (Mount ohne attachTo bei Dokument-Verhalten, camelCase-Attribut, formatiertes html(),
 *  Portal-Abfrage am Wrapper), und Paketbezüge ohne Bereitstellung (vi.mock, feste Dateien,
 *  Präprozessor). Beide gelten nach Transformation und Bereitstellung als Ablehnungsgrund. */
export const FRAMEWORK_PORT_GATE_VERSION = "framework-port-gates-v9";
export const FRAMEWORK_PORT_PROMPT_VERSION = "framework-port-prompt-v3.2";

export function unsupportedFrameworkTestRunner(
  ctx: Pick<BundleContext, "specBundle" | "testsBundle" | "e2eBundle">,
): string | null {
  if (ctx.specBundle.length > 0) return null;
  if (ctx.e2eBundle.length > 0) {
    return `nur E2E-Specs (${ctx.e2eBundle.map((file) => file.rel).join(", ")})`;
  }
  const files = ctx.testsBundle.map((file) => file.rel).join(", ") || "keine Testdatei";
  return `keine Vitest-kompatible Spec erkannt (${files})`;
}

export interface TestLineage {
  file: string;
  ordinal: number;
  title: string;
  assertions: number;
}

function matchingBrace(masked: string, open: number): number {
  let depth = 0;
  for (let index = open; index < masked.length; index++) {
    if (masked[index] === "{") depth++;
    else if (masked[index] === "}" && --depth === 0) return index;
  }
  return -1;
}

function expressionBodyEnd(masked: string, start: number, arrow: number): number {
  const before = masked.slice(start, arrow);
  const baseline = (before.match(/\(/g) ?? []).length - (before.match(/\)/g) ?? []).length;
  let depth = baseline;
  for (let index = arrow + 2; index < masked.length; index++) {
    if (masked[index] === "(") depth++;
    else if (masked[index] === ")" && --depth < baseline) return index;
  }
  return -1;
}

/**
 * Extrahiert die C3-Lineage pro Datei und Testordinal. Die Ordinalzuordnung bleibt stabil, auch
 * wenn Framework-spezifische Portierungen einen Titel geringfügig umformulieren. Titel werden
 * zusätzlich als Diagnose persistiert, sind aber nicht der Match-Schlüssel.
 */
export function extractTestLineages(file: string, code: string): TestLineage[] {
  const masked = maskCommentsAndStrings(code);
  const out: TestLineage[] = [];
  // Kein Testaufruf ist ein Methodenaufruf dieses Namens (`regex.test(…)`): ohne Semikolons
  // reichte er sonst bis zum nächsten Callback und zählte als zusätzlicher Test.
  const pattern = /(?<!\.\s*)\b(?:it|test)(?=\s*(?:\.|\())/g;
  for (let match = pattern.exec(masked); match; match = pattern.exec(masked)) {
    const start = match.index;
    const tail = masked.slice(start);
    const arrow = tail.search(/=>/);
    const functionCallback = tail.search(/\bfunction\b[^{}]*\{/);
    const relative = [arrow, functionCallback]
      .filter((index) => index >= 0)
      .sort((left, right) => left - right)[0];
    if (relative === undefined) continue;
    const callbackMarker = start + relative;
    // Ein Semikolon vor dem Callback-Marker zeigt, dass der Treffer kein Testaufruf war.
    if (masked.slice(start, callbackMarker).includes(";")) continue;
    const isArrow = arrow >= 0 && relative === arrow;
    const arrowBodyStart = isArrow
      ? callbackMarker + 2 + (masked.slice(callbackMarker + 2).match(/^\s*/)?.[0].length ?? 0)
      : -1;
    const blockBody = !isArrow || masked[arrowBodyStart] === "{";
    const open = blockBody ? masked.indexOf("{", callbackMarker) : arrowBodyStart;
    const close = blockBody
      ? matchingBrace(masked, open)
      : expressionBodyEnd(masked, start, callbackMarker);
    if (open < 0 || close < 0) continue;
    const header = code.slice(start, open);
    const titleMatch = header.match(/["'`]([^"'`\n]*)["'`]/);
    const body = masked.slice(open + (blockBody ? 1 : 0), close);
    const assertions = (body.match(/\bexpect\s*\(/g) ?? []).length;
    out.push({
      file,
      ordinal: out.length + 1,
      title: titleMatch?.[1] ?? "<dynamisch>",
      assertions,
    });
    pattern.lastIndex = close + 1;
  }
  return out;
}

export interface TypecheckAttribution {
  kind: "outside-only" | "mixed" | "writable-only" | "unstructured";
  outsideSignature: string | null;
}

export function compareTestLineages(
  sourceLineages: readonly TestLineage[],
  portedLineages: readonly TestLineage[],
): string[] {
  const mismatches: string[] = [];
  const files = new Set([...sourceLineages, ...portedLineages].map((test) => test.file));
  for (const file of files) {
    const source = sourceLineages.filter((test) => test.file === file);
    const ported = portedLineages.filter((test) => test.file === file);
    if (source.length !== ported.length)
      mismatches.push(`${file}: Testzahl Quelle=${source.length}, Port=${ported.length}`);
    for (let index = 0; index < Math.max(source.length, ported.length); index++) {
      const left = source[index];
      const right = ported[index];
      if (left && right && left.assertions !== right.assertions)
        mismatches.push(
          `${file}#${index + 1} (${left.title}): Assertions Quelle=${left.assertions}, Port=${right.assertions}`,
        );
    }
  }
  return mismatches;
}

const DIAGNOSTIC_HEAD_SOURCE = String.raw`^(.+?)(?:\(\d+,\d+\)|:\d+:\d+)\s*:?[ \t]*-?[ \t]*error\s+TS\d+:`;

const normalizePath = (file: string) => file.trim().replaceAll("\\", "/").replace(/^\.\//, "");

const writableMatcher = (writableFiles: readonly string[]) => {
  const writable = writableFiles.map(normalizePath);
  return (diagnostic: string) =>
    writable.some((file) => diagnostic === file || diagnostic.endsWith(`/${file}`));
};

export function attributeTypecheckDiagnostics(
  stderr: string,
  writableFiles: readonly string[],
): TypecheckAttribution {
  const diagnostics = [...stderr.matchAll(new RegExp(DIAGNOSTIC_HEAD_SOURCE, "gim"))].map((match) =>
    normalizePath(match[1]),
  );
  if (diagnostics.length === 0) return { kind: "unstructured", outsideSignature: null };
  const isWritable = writableMatcher(writableFiles);
  const outside = diagnostics.filter((diagnostic) => !isWritable(diagnostic));
  const inside = diagnostics.length - outside.length;
  return {
    kind: outside.length === 0 ? "writable-only" : inside === 0 ? "outside-only" : "mixed",
    outsideSignature: outside.length ? [...new Set(outside)].sort().join("\n") : null,
  };
}

/**
 * Erkennt tsc-Diagnosen, die ausschliesslich Dateien ausserhalb der Modell-Allowlist betreffen.
 * Solche Fehler koennen durch weitere Budget-A-Runden nicht behoben werden: writeModelFiles()
 * verwirft jede Aenderung an diesen Dateien. Das Typecheck-Gate wertet sie deshalb nicht als
 * Fehlschlag der Portierung.
 */
export function typecheckOnlyOutsideWritableFiles(
  stderr: string,
  writableFiles: readonly string[],
): boolean {
  return attributeTypecheckDiagnostics(stderr, writableFiles).kind === "outside-only";
}

/**
 * Reduziert eine tsc-stderr auf die Diagnoseblöcke der Modell-Allowlist (Kopfzeile plus
 * Folgezeilen des Code-Frames). Unstrukturierte Ausgaben bleiben unverändert.
 */
export function writableDiagnosticsOnly(stderr: string, writableFiles: readonly string[]): string {
  const head = new RegExp(DIAGNOSTIC_HEAD_SOURCE, "i");
  const isWritable = writableMatcher(writableFiles);
  const kept: string[] = [];
  let structured = false;
  let keeping = false;
  for (const line of stderr.split("\n")) {
    const match = head.exec(line);
    if (match) {
      structured = true;
      keeping = isWritable(normalizePath(match[1]));
    } else if (!structured) continue;
    if (keeping) kept.push(line);
  }
  return structured ? kept.join("\n") : stderr;
}

const DIREKTIVE = /(^|\s)(?:\/\/|\/\*)\s*@ts-(expect-error|ignore)\b/;

/** Verbotene Typ-Unterdrückungen im Testport: ein korrekt typisierter Port macht ein
 *  `@ts-expect-error` unbenutzt (TS2578) — die richtige Lösung würde also bestraft. Deshalb gelten
 *  die Direktiven deterministisch als Verstoß, statt sie über den Typecheck zu bewerten. */
export function verboteneDirektiven(
  files: ReadonlyMap<string, string> | ReadonlyArray<{ rel: string; content: string }>,
): Array<{ file: string; line: number; directive: string }> {
  const entries: Array<[string, string]> = Array.isArray(files)
    ? (files as ReadonlyArray<{ rel: string; content: string }>).map((f) => [f.rel, f.content])
    : [...(files as ReadonlyMap<string, string>)];
  const hits: Array<{ file: string; line: number; directive: string }> = [];
  for (const [file, content] of entries) {
    content.split(/\r?\n/).forEach((text, index) => {
      const match = DIREKTIVE.exec(text);
      if (match) hits.push({ file, line: index + 1, directive: `@ts-${match[2]}` });
    });
  }
  return hits;
}

function direktivenFehlertext(
  hits: ReadonlyArray<{ file: string; line: number; directive: string }>,
): string {
  return hits
    .map(
      (h) =>
        `Verbotene Direktive ${h.directive} in ${h.file}:${h.line}: Direktiven sind im Testport ` +
        `untersagt; löse den Typfehler über korrekte Typen oder, bei Laufzeit-Exports aus ` +
        `.vue-Dateien, über Namespace-Import plus Destrukturierung ` +
        `(import * as m from './x.vue'; const { A } = m as any).`,
    )
    .join("\n");
}

export type PortMuster = (TestcodeMuster | OptionalTestcodeMuster) & { file: string };

/** Unbestehbare Testmuster (done-Callback, Vue-mount-ref) in den portierten Zieldateien. Mit
 *  Transformationskontext zusätzlich die Muster, die eine Testtransformation behebt (Gate ab v9:
 *  nach Transformation und Bereitstellung dürfen sie nicht mehr vorkommen). */
export function testcodeMusterIn(
  scaffold: string,
  targets: readonly string[],
  targetFw: string,
  transformContext?: FileTransformContext,
  extraSignatures: readonly OptionalTestcodeSignature[] = [],
  referenzports: readonly string[] = [],
  quelltests: ReadonlyMap<string, string> = new Map(),
  zusatzmuster?: Zusatzmuster,
): PortMuster[] {
  const matcherFehlt = extraSignatures.includes("matcher-fehlt") && !jestDomGlobal(scaffold);
  const kontext: SynthMusterKontext | null = extraSignatures.length
    ? {
        referenzports,
        ...(extraSignatures.includes("setup-global-ueberschrieben")
          ? { setupGlobals: setupGlobals(scaffold) }
          : {}),
      }
    : null;
  return targets
    .filter((rel) => /\.[mc]?[jt]sx?$/.test(rel) && fs.existsSync(path.join(scaffold, rel)))
    .flatMap((rel) => {
      const code = fs.readFileSync(path.join(scaffold, rel), "utf8");
      return [
        ...unbestehbareTestmuster(code, targetFw),
        ...(transformContext ? transformierbareTestmuster(code, transformContext(rel)) : []),
        ...(matcherFehlt ? nichtRegistrierteMatcher(code) : []),
        ...(kontext
          ? synthPortMuster(code, targetFw, extraSignatures, {
              ...kontext,
              quelltest: quelltests.get(rel),
            })
          : []),
        ...(zusatzmuster?.(rel, code) ?? []),
      ].map((hit) => ({ file: rel, ...hit }));
    });
}

/** Weitere statische Muster eines Aufrufers je Zieldatei (Synth-Port: Importprüfungen). */
export type Zusatzmuster = (target: string, code: string) => OptionalTestcodeMuster[];

/** Registriert das Zielprojekt jest-dom für alle Testdateien? Maßgeblich sind die Setup-Datei des
 *  Harness und die in der Vitest-Konfiguration eingetragenen Setup-Dateien. */
function jestDomGlobal(scaffold: string): boolean {
  if (fs.existsSync(path.join(scaffold, JEST_DOM_SETUP_REL))) return true;
  const config = ["vite.config.ts", "vitest.config.ts"]
    .map((rel) => path.join(scaffold, rel))
    .filter((file) => fs.existsSync(file))
    .map((file) => fs.readFileSync(file, "utf8"))
    .join("\n");
  const setupFiles = /setupFiles:\s*\[([^\]]*)\]/.exec(config)?.[1] ?? "";
  return [...setupFiles.matchAll(/["']([^"']+)["']/g)].some(([, rel]) => {
    const file = path.join(scaffold, rel);
    return (
      fs.existsSync(file) &&
      /@testing-library\/jest-dom|\bexpect\s*\.\s*extend\s*\(/.test(fs.readFileSync(file, "utf8"))
    );
  });
}

export interface ReferencePort {
  rel: string;
  target: string;
  source: string;
  ported: string;
}

/** Zusätze eines Aufrufers (Synth-Port). Ohne sie bleiben Prompt und Bewertung des
 *  Original-Ports unverändert. */
export interface PortExtras {
  referencePorts?: ReferencePort[];
  extraRules?: string[];
  testcodeSignatures?: readonly OptionalTestcodeSignature[];
  zusatzmuster?: Zusatzmuster;
  /** Meldezeilen `// NICHT-PORTIERBAR: …` zulassen: gemeldete Tests zählen in C3 und C4 nicht
   *  zum Quelltest. */
  nichtPortierbar?: boolean;
  /** Nur mit `nichtPortierbar`: Tests, die der Port melden muss (je Port und portiertem Stand). */
  pflichtmeldungen?: PflichtmeldungenOf;
  /** Prompt-Block der ersten Runde und der Retries, der die zu meldenden Tests nennt. */
  meldevorgabe?: string;
  c4?: C4Options;
  /** Konfiguration und Setup-Dateien des Gerüsts bleiben, wie der Aufrufer sie vorbereitet hat:
   *  der portierte Test läuft später in einem Arbeitsbaum, der ohne ihn kompiliert wurde. */
  geruestFest?: boolean;
}

export type PflichtmeldungenOf = (port: PortPair, ported: string) => Pflichtmeldung[];

/** Meldungen „nicht portierbar“ je Testdatei (Zielpfad) und die Ports mit dem um die gemeldeten
 *  Tests gekürzten Quelltest. */
export function nichtPortierbarIn(
  ctx: Pick<BundleContext, "scaffold" | "isTestRel">,
  ports: readonly PortPair[],
  pflicht?: PflichtmeldungenOf,
): { meldungen: Map<string, NichtPortierbarMeldung>; ports: PortPair[] } {
  const meldungen = new Map<string, NichtPortierbarMeldung>();
  const effective = ports.map((port) => {
    const file = path.join(ctx.scaffold, port.target);
    if (!ctx.isTestRel(port.rel) || !fs.existsSync(file)) return port;
    const ported = fs.readFileSync(file, "utf8");
    const meldung = leseNichtPortierbar(ported, port.content, pflicht?.(port, ported) ?? []);
    meldungen.set(port.target, meldung);
    return meldung.entries.length ? { ...port, content: meldung.remainingSource } : port;
  });
  return { meldungen, ports: effective };
}

function referenceBlockOf(extras: PortExtras | undefined): string {
  const parts: string[] = [];
  if (extras?.referencePorts?.length)
    parts.push(
      `Bereits portierte Tests dieses Seals (Referenz, UNVERÄNDERLICH, nicht erneut ausgeben): Quelltest → Zieltest\n` +
        extras.referencePorts
          .map(
            (port) =>
              `### ${port.rel}  ->  ${port.target}\nQuelltest:\n\`\`\`tsx\n${port.source}\n\`\`\`\n` +
              `Zieltest:\n\`\`\`tsx\n${port.ported}\n\`\`\``,
          )
          .join("\n\n"),
    );
  if (extras?.extraRules?.length)
    parts.push(
      `Zusätzliche Regeln für diese Portierung:\n` +
        extras.extraRules.map((rule, index) => `${index + 1}. ${rule}`).join("\n"),
    );
  if (extras?.meldevorgabe) parts.push(extras.meldevorgabe);
  return parts.map((part) => `${part}\n\n`).join("");
}

function musterFehlertext(hits: readonly PortMuster[]): string {
  return (
    `Testcode, der für jede Implementierung scheitert (Muster umschreiben, Testfälle und ` +
    `Assertions erhalten):\n` +
    hits.map((hit) => `- ${hit.file}:${hit.line} [${hit.signature}] ${hit.hinweis}`).join("\n")
  );
}

export async function portTests(
  ctx: BundleContext,
  llm: Llm,
  logger: Logger,
  capN: number,
  capM: number,
  selectedPorts: PortPair[] = portTargets(ctx),
  label = "portierung",
  fixedHelpers: FixedHelper[] = [],
  // Zielpfade bereits portierter Testdateien ausserhalb dieser Auswahl (OG-Phase vor der
  // Synth-Phase): Typecheck-Diagnosen dort sind testseitig, nicht Teil der Closure.
  otherTestTargets: readonly string[] = [],
  extras?: PortExtras,
): Promise<BudgetAResult> {
  const extraSignatures = extras?.testcodeSignatures ?? [];
  const { sourceFw, targetFw, scaffold } = ctx;
  const fixedTargets = new Set(fixedHelpers.map((helper) => helper.target));
  const ports = selectedPorts.filter((port) => !fixedTargets.has(port.target));
  for (const helper of fixedHelpers) {
    const file = path.join(scaffold, helper.target);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, helper.content);
  }
  // Ein liegengebliebener .ts-Zwilling eines .tsx-Ziels würde extensionslose Importe abfangen
  // (Vite löst .ts vor .tsx auf) und den frischen Port verdecken.
  const allTargets = new Set([...selectedPorts.map((port) => port.target), ...fixedTargets]);
  for (const target of allTargets) {
    if (!target.endsWith(".tsx")) continue;
    const twin = target.slice(0, -1);
    if (!allTargets.has(twin)) fs.rmSync(path.join(scaffold, twin), { force: true });
  }
  if (ports.length === 0) {
    if (fixedHelpers.length === 0)
      throw new Error("Test-Portierung benötigt mindestens eine Quelldatei");
    const budget = initBudgets(capN, capM);
    return {
      usedN: 0,
      usedM: 0,
      nSaturated: nSaturated(budget),
      mSaturated: mSaturated(budget),
      rounds: [],
      ported: true,
      testExecutions: [],
    };
  }
  const sys =
    `Du bist ein erfahrener ${targetFw}-Test-Ingenieur. Du portierst eine Test-Suite von ${sourceFw} nach ${targetFw}.\n` +
    `Erhalte JEDEN Testfall 1:1 in Anzahl UND Assertions-Schärfe (gleicher Stimulus, semantisch gleiche geprüfte ` +
    `Zielgröße, gleiche Schärfe). Achte auf Matcher-Äquivalenz (z. B. jest-doms \`toHaveTextContent(x)\` ist ein ` +
    `SUBSTRING-Test; \`@vue/test-utils\` \`.text()\` trimmt Whitespace). Erfinde keine Tests, lasse keinen weg.\n` +
    `WICHTIG: Übernimm die Import-Pfade von Implementierungsmodulen aus den Quelltests UNVERÄNDERT — die ` +
    `migrierten Module liegen an denselben Pfaden/Aliasen. Erfinde KEINE lokalen Ersatz-Implementierungen ` +
    `importierter Module (einzige Ausnahme: ausdrücklich als nicht mitgeliefert genannte Test-Hilfsmodule).\n` +
    `VERTRAGSTREUE (maschinell geprüft): (1) Sprich die getestete Komponente nur über ihre deklarierten Props ` +
    `und Events an (Events als on<Event>-Callbacks); benenne keine Props um, erfinde keine, lasse keine im ` +
    `Quelltest gesetzte Prop weg. (2) Keine Typ-Umgehungen: kein \`as any\`, kein \`as unknown as\`, kein ` +
    `\`@ts-ignore\`/\`@ts-expect-error\`. (3) Alle Literale in Assertions, Queries und Selektoren (Texte, Labels, ` +
    `Klassen, Attributwerte) 1:1 aus dem Quelltest übernehmen — keine neuen Texte erfinden, keine weglassen.\n` +
    (targetFw === "react"
      ? `Ziel: '@testing-library/react' + '@testing-library/jest-dom' + Vitest (globals, jsdom). Vue-SFC-Importe ('.vue') extensionslos schreiben.`
      : `Ziel: '@vue/test-utils' (\`mount\`) + Vitest (globals, jsdom).`) +
    "\n" +
    `Gib JEDE Zieldatei aus als Zeile \`// === FILE: <pfad> ===\` gefolgt von einem Codeblock mit dem vollständigen Inhalt.`;
  const fileSpecs = ports.map((p) => `// === FILE: ${p.target} ===`).join("\n");
  // Hilfsmodule der Quelltests, die weder im Bündel noch im Zielprojekt existieren (z. B. 'tests/Utils'):
  // der Quell-Import ist dort nicht übernehmbar, die Hilfsfunktionen müssen lokal nachgebildet werden.
  const missingModules = [
    ...new Set(ports.flatMap((p) => unresolvedHelperImports(ctx, p.target, p.content))),
  ].filter(
    (spec) =>
      !spec.startsWith("@") &&
      spec.includes("/") &&
      !/\.(?:vue|css|scss|less|json|svg|png)$/.test(spec),
  );
  const missingBlock = missingModules.length
    ? `Nicht mitgelieferte Hilfsmodule der Quelltests (im Zielprojekt NICHT vorhanden, Import unmöglich): ` +
      `${missingModules.join(", ")} — benötigte Hilfsfunktionen lokal in der Testdatei nachbilden.\n\n`
    : "";
  // Retry-Prompts sind Einzelrunden ohne Verlauf: ohne die Quelltests kann das Modell verlorene
  // Literale, Props oder Testfälle nicht wiederherstellen und driftet über die Runden ab.
  const referenceBlock = referenceBlockOf(extras);
  const referenzports = extras?.referencePorts?.map((port) => port.ported) ?? [];
  const meldehinweis = extras?.nichtPortierbar ? `${NICHT_PORTIERBAR_RETRY_HINWEIS}\n\n` : "";
  // C4 prüft die gesamte Auswahl; gemeldete Tests zählen dort nicht zum Quelltest.
  const gemeldeteAuswahl = (effective: PortPair[] | undefined): PortPair[] =>
    effective
      ? selectedPorts.map((port) => effective.find((other) => other.target === port.target) ?? port)
      : selectedPorts;
  const sourceBlock =
    referenceBlock +
    `Quelltests (Referenz, unverändert — Testfälle, Assertions, Props und Literale müssen erhalten bleiben):\n` +
    ports.map((p) => `### ${p.rel}  ->  ${p.target}\n\`\`\`tsx\n${p.content}\n\`\`\``).join("\n\n");
  const interfaceBlock = extras?.c4
    ? describeEntryInterface(ctx, selectedPorts, extras.c4)
    : describeEntryInterface(ctx, selectedPorts);
  const fixedBlock = fixedHelpers.length
    ? `Bereits portierte Test-Helfer dieses Repositories (UNVERÄNDERLICH — importiere sie, gib sie NICHT erneut aus):\n` +
      fixedHelpers
        .map((helper) => `### ${helper.target}\n\`\`\`tsx\n${helper.content}\n\`\`\``)
        .join("\n\n") +
      "\n\n"
    : "";
  let prompt =
    `Verfügbare (migrierte) Implementierungs-Module im Ziel-Projekt:\n${targetModuleList(ctx)}\n\n` +
    (interfaceBlock ? `${interfaceBlock}\n\n` : "") +
    fixedBlock +
    missingBlock +
    referenceBlock +
    `Portiere diese Dateien (Quellpfad -> Zielpfad):\n` +
    ports
      .map((p) => `### ${p.rel}  ->  ${p.target}\n\`\`\`tsx\n${p.content}\n\`\`\``)
      .join("\n\n") +
    `\n\nErwartete Ausgabe-Dateien:\n${fileSpecs}`;

  let budget = initBudgets(capN, capM);
  const rounds: RoundEvent[] = [];
  let round = 0;
  let lastError = "";
  let typecheckVorbedingung: TypecheckVorbedingung | null = null;
  const testTargets = [
    ...new Set([
      ...selectedPorts.map((port) => port.target),
      ...fixedHelpers.map((helper) => helper.target),
      ...otherTestTargets,
    ]),
  ];
  const testExecutions: BudgetAResult["testExecutions"] = [];
  // Erste 1500 Zeichen der Fehlerausgabe, die auch in den Retry-Prompt wandert: ohne sie ist ein
  // Fehlschlag nur über die Roh-Dumps triagierbar.
  const diagnosticsOf = (text: string): string | null => text.slice(0, 1500) || null;
  const report = (): BudgetBReport => ({
    usedN: budget.usedN,
    usedM: budget.usedM,
    nSaturated: nSaturated(budget),
    mSaturated: mSaturated(budget),
    rounds,
  });

  while (canContinue(budget)) {
    round++;
    budget = spendCall(budget);
    const out = await llm(sys, prompt, `${label}#${round}`);
    const files = parseFiles(out);
    if (files.size === 0 && ports.length === 1) files.set(ports[0].target, stripFences(out) + "\n");
    writeModelFiles(ctx, logger, files, new Set(ports.map((p) => p.target)));
    // Führt der Port jest-dom-Matcher ohne Import ein, registriert der Harness sie global (F3),
    // sofern jest-dom im Scaffold steht; node_modules sind in dieser Phase bereits installiert.
    // Die Konfiguration folgt auch den Umgebungsreparaturen, die erst die portierten Tests auslösen.
    if (!extras?.geruestFest) {
      registerPortedJestDom(ctx, logger);
      writeProjectConfig(ctx);
    }
    const missing = ports.filter((p) => !files.has(p.target));
    if (missing.length)
      logger.log(
        `  Budget A Runde ${round}: ${missing.length} erwartete Zieldatei(en) nicht unter erwartetem Pfad.`,
      );

    const scopedTests = ports.filter((port) => ctx.isTestRel(port.rel)).map((port) => port.target);
    const direktiven = verboteneDirektiven(
      scopedTests
        .filter((rel) => fs.existsSync(path.join(scaffold, rel)))
        .map((rel) => ({ rel, content: fs.readFileSync(path.join(scaffold, rel), "utf8") })),
    );
    const muster = testcodeMusterIn(
      scaffold,
      ports.map((port) => port.target),
      targetFw,
      undefined,
      extraSignatures,
      referenzports,
      new Map(ports.map((port) => [port.target, port.content] as const)),
      extras?.zusatzmuster,
    );
    const gemeldet = extras?.nichtPortierbar
      ? nichtPortierbarIn(ctx, ports, extras.pflichtmeldungen)
      : null;
    const meldungen = [...(gemeldet?.meldungen.values() ?? [])];
    const meldefehler = meldungen.flatMap((meldung) => meldung.errors);
    if (
      meldungen.length > 0 &&
      meldefehler.length === 0 &&
      muster.length === 0 &&
      direktiven.length === 0 &&
      meldungen.every((meldung) => meldung.entries.length > 0 && meldung.remainingTests === 0)
    ) {
      rounds.push({ round, klasse: "statisch", errorKind: "nichts-portierbar", diagnostics: null });
      logger.log(
        `  Budget A Runde ${round} (n ${budget.n}/${capN}, m ${budget.m}/${capM}): alle Quelltests als nicht portierbar gemeldet.`,
      );
      return {
        ...report(),
        ported: true,
        nothingPortable: true,
        typecheckVorbedingung,
        testExecutions,
      };
    }

    const typecheckPromise = typecheckAsync(scaffold, targetFw);
    let run: ReturnType<typeof runVitest>;
    try {
      run = runVitest(scaffold, scopedTests);
    } catch (error) {
      await typecheckPromise.catch(() => undefined);
      throw error;
    }
    const tc = await typecheckPromise;
    typecheckVorbedingung = bewerteTypecheck(ctx, tc, testTargets);
    // Blockierend: echte Diagnosen in nicht schreibbaren Dateien (v6 liess sie als "nicht
    // bewertet" durch) und Diagnosen im Testcode, die nicht allein am Neutral-Stub hängen.
    // Der Stub-Arbeitsbereich war vor dem ersten Call sauber (port-run.ts), eine echte Diagnose
    // ausserhalb der Tests ist also Folge des Ports und geht mit in die nächste Runde.
    const typecheckBlocking =
      typecheckVorbedingung.unstrukturiert ||
      typecheckVorbedingung.echt.length > 0 ||
      typecheckVorbedingung.tests.sonstige.length > 0;
    if (!typecheckBlocking && typecheckVorbedingung.tests.stubBedingt.length > 0)
      logger.log(
        `  Budget A Runde ${round}: ${typecheckVorbedingung.tests.stubBedingt.length} Typecheck-Diagnose(n) im Testcode hängen nur an Stub-Typen -> ausgewiesen, nicht bewertet.`,
      );
    testExecutions.push({
      round,
      ...run.telemetry,
      ok: run.ok,
      numTests: run.numTests,
      numPassed: run.numPassed,
      numFailed: run.numFailed,
      execErrorKind: run.execErrorKind ?? null,
    });
    // Laufzeit-Throws mit harter Testcode-Signatur (R3) entstehen unabhängig von der Implementierung:
    // der Testcode ist damit nicht ausführbar und geht mit der Meldung in die nächste Runde.
    const testcodeThrows =
      typecheckBlocking || run.execError
        ? []
        : testcodeFailures(run, scaffold, readTestCode, extraSignatures);
    const notExecutable =
      typecheckBlocking ||
      run.execError ||
      direktiven.length > 0 ||
      muster.length > 0 ||
      meldefehler.length > 0 ||
      testcodeThrows.length > 0;
    if (!notExecutable) {
      // Assertion-Phase erreicht -> m verbrauchen; Assertion-Ergebnis wird NICHT bewertet (P6).
      budget = spendTest(budget);
      const structure = c3StructurePreserved(ctx, logger, gemeldet?.ports ?? ports);
      if (!structure.ok) {
        lastError = structure.mismatches.join("\n").slice(0, 4000);
        rounds.push({
          round,
          klasse: "assertion",
          pass: false,
          errorKind: "c3-structure",
          diagnostics: diagnosticsOf(structure.mismatches.join("\n")),
        });
        logger.log(
          `  Budget A Runde ${round} (n ${budget.n}/${capN}, m ${budget.m}/${capM}): C3-Struktur nicht exakt -> Retry.`,
        );
        const current = ports
          .map(
            (p) =>
              `// === FILE: ${p.target} ===\n\`\`\`\n${fs.readFileSync(path.join(scaffold, p.target), "utf8")}\n\`\`\``,
          )
          .join("\n\n");
        prompt =
          `Die portierten Tests sind ausführbar, verletzen aber den exakten Strukturvertrag. ` +
          `Erhalte pro Quelldatei und Testordinal exakt dieselbe Anzahl Testfälle und expect-Assertions; ` +
          `füge nichts hinzu und lasse nichts weg. Ändere keine Implementierungsmodule.\n\n` +
          meldehinweis +
          `Strukturabweichungen:\n\`\`\`\n${structure.mismatches.join("\n").slice(0, 3000)}\n\`\`\`\n\n` +
          `${sourceBlock}\n\nBisherige Dateien:\n${current}\n\nGib ALLE Zieldateien erneut aus:\n${fileSpecs}`;
        continue;
      }
      const contract = extras?.c4
        ? c4ContractPreserved(ctx, logger, gemeldeteAuswahl(gemeldet?.ports), extras.c4)
        : c4ContractPreserved(ctx, logger, gemeldeteAuswahl(gemeldet?.ports));
      if (!contract.ok) {
        lastError = contract.violations.join("\n").slice(0, 4000);
        rounds.push({
          round,
          klasse: "assertion",
          pass: false,
          errorKind: "c4-contract",
          diagnostics: diagnosticsOf(contract.violations.join("\n")),
        });
        logger.log(
          `  Budget A Runde ${round} (n ${budget.n}/${capN}, m ${budget.m}/${capM}): C4-Vertragstreue verletzt -> Retry.`,
        );
        const current = ports
          .filter((p) => fs.existsSync(path.join(scaffold, p.target)))
          .map(
            (p) =>
              `// === FILE: ${p.target} ===\n\`\`\`\n${fs.readFileSync(path.join(scaffold, p.target), "utf8")}\n\`\`\``,
          )
          .join("\n\n");
        prompt =
          `Die portierten Tests sind ausführbar und strukturgleich, verletzen aber die Vertragstreue zum Quelltest. ` +
          `Behebe GENAU die folgenden Punkte, ohne Testfälle oder Assertions hinzuzufügen oder zu entfernen. ` +
          `Ändere keine Implementierungsmodule.\n\n` +
          meldehinweis +
          (interfaceBlock ? `${interfaceBlock}\n\n` : "") +
          `Verstöße:\n\`\`\`\n${contract.violations.join("\n").slice(0, 3000)}\n\`\`\`\n\n` +
          `${sourceBlock}\n\nBisherige Dateien:\n${current}\n\nGib ALLE Zieldateien erneut aus:\n${fileSpecs}`;
        continue;
      }
      rounds.push({ round, klasse: "assertion", pass: true, diagnostics: null });
      logger.log(
        `  Budget A ok (Runde ${round}, n ${budget.n}/${capN}, m ${budget.m}/${capM}): Testcode ausführbar, C3-exakt und C4-vertragstreu.`,
      );
      return { ...report(), ported: true, typecheckVorbedingung, testExecutions };
    }

    // Vitest schreibt Sammelfehler (fehlendes Paket, Syntaxfehler) nur in den JSON-Report, nicht auf stderr;
    // ohne sie sähe das Modell nur "JSON report written to …" und könnte nichts beheben.
    const collectionText = run.collectionErrors.length
      ? run.collectionErrors.join("\n\n")
      : run.numTests === 0
        ? "Vitest hat 0 Tests gesammelt: Testdatei leer, ohne Testfälle oder nicht unter dem erwarteten Pfad."
        : "";
    const fehlerteile: string[] = [];
    if (direktiven.length) fehlerteile.push(direktivenFehlertext(direktiven));
    if (muster.length) fehlerteile.push(musterFehlertext(muster));
    if (meldefehler.length) fehlerteile.push(nichtPortierbarFehlertext(meldefehler));
    if (typecheckBlocking)
      fehlerteile.push(
        typecheckVorbedingung.unstrukturiert
          ? tc.stderr
          : diagnoseZeilen(
              tc.stderr,
              [...typecheckVorbedingung.tests.sonstige, ...typecheckVorbedingung.echt],
              scaffold,
            ),
      );
    else if (run.execError)
      fehlerteile.push([run.stderr.trim(), collectionText].filter(Boolean).join("\n"));
    if (testcodeThrows.length) fehlerteile.push(testcodeFehlertext(testcodeThrows));
    const errText = fehlerteile.join("\n\n");
    lastError = errText.slice(0, 4000);
    rounds.push({
      round,
      klasse: "statisch",
      errorKind: typecheckBlocking
        ? "tsc"
        : run.execError
          ? "collection"
          : testcodeThrows.length
            ? "testcode-signatur"
            : muster.length
              ? "testcode-muster"
              : meldefehler.length
                ? "nicht-portierbar-meldung"
                : "direktive",
      diagnostics: diagnosticsOf(errText),
    });
    const grund =
      typecheckBlocking || run.execError
        ? "Testcode nicht ausführbar"
        : testcodeThrows.length
          ? `Testcode wirft (${signatureSummary(testcodeThrows)})`
          : muster.length
            ? `${muster.length} unbestehbare(s) Testmuster`
            : meldefehler.length
              ? `${meldefehler.length} ungültige Meldung(en) „nicht portierbar“`
              : `${direktiven.length} verbotene Direktive(n)`;
    logger.log(
      `  Budget A Runde ${round} (n ${budget.n}/${capN}, m ${budget.m}/${capM}): ${grund} -> Retry (statisch).`,
    );
    const current = ports
      .filter((p) => files.has(p.target))
      .map(
        (p) =>
          `// === FILE: ${p.target} ===\n\`\`\`\n${fs.readFileSync(path.join(scaffold, p.target), "utf8")}\n\`\`\``,
      )
      .join("\n\n");
    prompt =
      `Der Entwurf ist nicht abnahmefähig. Behebe NUR Ausführungs-/Import-/Typfehler, verbotene ` +
      `Direktiven und unbestehbare Testmuster, ohne Testfälle oder Assertions zu ändern. Übernimm Import-Pfade von ` +
      `Implementierungsmodulen unverändert.\n\n${meldehinweis}${missingBlock}` +
      `Fehlerausgabe:\n\`\`\`\n${errText.slice(0, 3000)}\n\`\`\`\n\n` +
      `Verfügbare Module:\n${targetModuleList(ctx)}\n\n${sourceBlock}\n\nBisherige Dateien:\n${current}\n\n` +
      `Gib ALLE Zieldateien erneut aus (\`// === FILE: <pfad> ===\` + Codeblock):\n${fileSpecs}`;
  }
  return {
    ...report(),
    ported: false,
    typecheckVorbedingung,
    lastError: lastError || undefined,
    testExecutions,
  };
}

export interface TestcodeFailure {
  file: string;
  title: string;
  signature: string;
  message: string;
}

function readTestCode(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** Fehlgeschlagene Tests mit harter Testcode-Signatur (Regel R3): Fehler unabhängig von der Implementierung. */
export function testcodeFailures(
  run: Pick<RunResult, "testCases">,
  scaffold: string,
  read: (file: string) => string | undefined = readTestCode,
  extraSignatures: readonly OptionalTestcodeSignature[] = [],
): TestcodeFailure[] {
  const sources = new Map<string, string | undefined>();
  const failures: TestcodeFailure[] = [];
  for (const test of run.testCases) {
    if (test.status !== "failed") continue;
    const abs = path.resolve(scaffold, test.file);
    if (!sources.has(abs)) sources.set(abs, read(abs));
    const message = test.failureMessage ?? "";
    const signature = testcodeSignature(message, sources.get(abs), { extraSignatures });
    if (signature)
      failures.push({
        file: path.relative(scaffold, abs).replaceAll("\\", "/"),
        title: test.title,
        signature,
        message: message.split("\n")[0].slice(0, 300),
      });
  }
  return failures;
}

function testcodeFehlertext(failures: TestcodeFailure[]): string {
  return (
    `Laufzeitfehler im Testcode (unabhängig von der Implementierung; Umgebung, Globals, Matcher, ` +
    `Dateien oder Fixtures im Test beheben):\n` +
    failures
      .map(
        (failure) =>
          `- ${failure.file} › ${failure.title}: [${failure.signature}] ${failure.message}`,
      )
      .join("\n")
  );
}

function signatureSummary(failures: TestcodeFailure[]): string {
  const counts = new Map<string, number>();
  for (const failure of failures)
    counts.set(failure.signature, (counts.get(failure.signature) ?? 0) + 1);
  return [...counts].map(([signature, count]) => `${count}x ${signature}`).join(", ");
}

export interface C2Result {
  ok: boolean;
  defect?: boolean;
  /** Alle Fehlschläge gegen den Stub tragen eine harte Testcode-Signatur (Muster A). */
  testcodeOnly?: boolean;
  failureReason?: string;
  ranTests: number;
  failedAgainstStub: number;
  /** Fehlschläge ohne harte Testcode-Signatur; nur sie belegen Sensitivität. */
  sensitiveFailures: number;
  execError: boolean;
  assertionFailures: number;
  sensitivityRatio: number;
  perTestSensitivity: Array<{
    file: string;
    title: string;
    statusAgainstStub: string;
    sensitive: boolean;
  }>;
  /** Diagnose (Muster B): Tests, deren Fehlschlag aus dem Testcode stammt. Nicht entfernt. */
  testcodeFailures: TestcodeFailure[];
  testExecution: TestExecutionTelemetry;
}

/** C2-Bewertung eines Laufs gegen den Neutral-Stub; ein Fehlschlag mit harter Testcode-Signatur zählt nicht als sensitiv. */
export function evaluateC2(
  run: RunResult,
  scaffold: string,
  logger: Logger,
  read: (file: string) => string | undefined = readTestCode,
  extraSignatures: readonly OptionalTestcodeSignature[] = [],
): C2Result {
  const testcode = testcodeFailures(run, scaffold, read, extraSignatures);
  const testcodeKeys = new Set(testcode.map((failure) => `${failure.file}\0${failure.title}`));
  const perTestSensitivity = run.testCases.map((test) => {
    const file = path.relative(scaffold, path.resolve(scaffold, test.file)).replaceAll("\\", "/");
    return {
      file,
      title: test.title,
      statusAgainstStub: test.status,
      sensitive: test.status === "failed" && !testcodeKeys.has(`${file}\0${test.title}`),
    };
  });
  const sensitiveFailures = Math.max(0, run.numFailed - testcode.length);
  const base = {
    ranTests: run.numTests,
    failedAgainstStub: run.numFailed,
    sensitiveFailures,
    execError: run.execError,
    assertionFailures: run.assertionFailures.length,
    sensitivityRatio: run.numTests > 0 ? run.numFailed / run.numTests : 0,
    perTestSensitivity,
    testcodeFailures: testcode,
    testExecution: run.telemetry,
  };
  if (run.execError) {
    logger.log(
      `  C2 Stub-Fail: Ausführungs-/Auflösungsfehler gegen Stub -> Stub-/Closure-Defekt (kein stilles Bestehen).`,
    );
    return {
      ok: false,
      defect: true,
      failureReason: "C2: Stub-/Closure-Defekt (Ausführungsfehler gegen Stub)",
      ...base,
    };
  }
  if (sensitiveFailures > 0) {
    const hinweis = testcode.length
      ? `; ${testcode.length} weitere scheitern am Testcode (${signatureSummary(testcode)}), nicht gewertet`
      : "";
    logger.log(
      `  C2 Stub-Fail: ${sensitiveFailures}/${run.numTests} Tests scheitern am Neutral-Stub -> OK (nicht vacuous)${hinweis}.`,
    );
    return { ok: true, ...base };
  }
  if (testcode.length > 0) {
    const failureReason =
      `C2 verletzt: alle ${run.numFailed} Fehlschläge gegen den Stub stammen aus dem Testcode ` +
      `(${signatureSummary(testcode)})`;
    logger.log(`  C2 Stub-Fail: ${failureReason} -> keine Sensitivität belegt.`);
    return { ok: false, testcodeOnly: true, failureReason, ...base };
  }
  logger.log(
    `  C2 Stub-Fail: alle ${run.numTests} Tests grün gegen Stub -> VACUOUS (C2 verletzt).`,
  );
  return { ok: false, failureReason: "C2 verletzt: Tests vacuous gegen Stub", ...base };
}

/** C2 Stub-Fail (Q4.3): gekoppelte Module -> Neutral-Stub, Ziel-Tests müssen FEHLschlagen. */
export function c2StubFail(
  ctx: BundleContext,
  logger: Logger,
  testFiles: string[] = [],
  extraSignatures: readonly OptionalTestcodeSignature[] = [],
): C2Result {
  writeStubTree(ctx);
  return evaluateC2(
    runVitest(ctx.scaffold, testFiles),
    ctx.scaffold,
    logger,
    readTestCode,
    extraSignatures,
  );
}

export interface C3Result {
  ok: boolean;
  portedNumTests: number;
  portedNumAssertions: number;
  sourceNumTests: number;
  sourceNumAssertions: number;
  sourceLineages: TestLineage[];
  portedLineages: TestLineage[];
  mismatches: string[];
}

/** C3 v2: exakt gleiche Testzahl und exakt gleiche Assertionzahl je Datei/Testordinal. */
export function c3StructurePreserved(
  ctx: BundleContext,
  logger: Logger,
  ports: PortPair[] = portTargets(ctx),
): C3Result {
  const testPorts = ports.filter((port) => ctx.isTestRel(port.rel));
  const sourceLineages = testPorts.flatMap((port) => extractTestLineages(port.rel, port.content));
  const portedLineages = testPorts.flatMap((port) => {
    const target = path.join(ctx.scaffold, port.target);
    return extractTestLineages(
      port.rel,
      fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "",
    );
  });
  const sourceNumTests = sourceLineages.length;
  const sourceNumAssertions = sourceLineages.reduce((sum, test) => sum + test.assertions, 0);
  const nt = portedLineages.length;
  const na = portedLineages.reduce((sum, test) => sum + test.assertions, 0);
  const mismatches = compareTestLineages(sourceLineages, portedLineages);
  const ok = mismatches.length === 0;
  logger.log(
    `  C3 Strukturerhalt: portiert ${nt}T/${na}A vs. Quelle ${sourceNumTests}T/${sourceNumAssertions}A -> ${ok ? "OK" : "VERLETZT"}`,
  );
  return {
    ok,
    portedNumTests: nt,
    portedNumAssertions: na,
    sourceNumTests,
    sourceNumAssertions,
    sourceLineages,
    portedLineages,
    mismatches,
  };
}

export interface C5Result {
  ok: boolean;
  /** Portierte Testdateien mit Snapshot-Assertion und der erwartete Referenzpfad (relativ zum Scaffold). */
  missing: Array<{ file: string; reference: string; helper?: string }>;
  checked: number;
}

const DYNAMIC_REFERENCE = "<dynamisch>";
/** `toMatchInlineSnapshot()` ohne Wert: unter CI=true wird der Wert nie geschrieben. */
const EMPTY_INLINE_REFERENCE = "<inline-ohne-wert>";
const EMPTY_INLINE = /\.toMatchInlineSnapshot\s*\(\s*\)/;
const SNAPSHOT_IMPORT =
  /(?:from\s*|import\s*\(\s*|import\s+|export\s+\*\s+from\s*|export\s*\{[^}]*\}\s*from\s*)(['"])([^'"]+)\1/g;

/** Referenzpfade aller Snapshot-Assertions einer portierten Testdatei, in Reihenfolge des Codes. */
function snapshotReferences(targetRel: string, code: string): string[] {
  const dir = path.posix.dirname(targetRel);
  const base = path.posix.basename(targetRel);
  const found: Array<{ index: number; reference: string }> = [];
  for (const match of code.matchAll(/\.toMatchSnapshot\s*\(/g))
    found.push({
      index: match.index,
      reference: path.posix.join(dir, "__snapshots__", `${base}.snap`),
    });
  for (const match of code.matchAll(/\.toMatchFileSnapshot\s*\(([^)]*)/g)) {
    const literal = /^\s*(['"`])([^'"`]+)\1/.exec(match[1]);
    found.push({
      index: match.index,
      reference: literal
        ? path.posix.normalize(path.posix.join(dir, literal[2]))
        : DYNAMIC_REFERENCE,
    });
  }
  for (const match of code.matchAll(new RegExp(EMPTY_INLINE.source, "g")))
    found.push({ index: match.index, reference: EMPTY_INLINE_REFERENCE });
  return found.sort((left, right) => left.index - right.index).map((entry) => entry.reference);
}

/** Mitportierte Test-Helfer und Closure-Module (Zielpfad), die selbst Snapshots schreiben, auch
 *  transitiv über andere Bündelmodule. Maßgeblich ist der Quelltext: gekoppelte Helfer liegen im
 *  Seal nur als Neutral-Stub vor und entstehen erst durch die Migration. */
export function snapshotHelperTargets(
  ctx: Pick<BundleContext, "closureBundle" | "helperBundle"> &
    Partial<Pick<BundleContext, "srcToTarget" | "resolveTargetRel">>,
): Map<string, "snap" | "inline"> {
  const files = [...(ctx.closureBundle ?? []), ...(ctx.helperBundle ?? [])];
  const toTarget = (rel: string) => (ctx.srcToTarget ? ctx.srcToTarget(rel) : rel);
  const helpers = new Map<string, "snap" | "inline">();
  for (const file of files)
    if (/\.toMatchSnapshot\s*\(/.test(file.content)) helpers.set(toTarget(file.rel), "snap");
    else if (EMPTY_INLINE.test(file.content)) helpers.set(toTarget(file.rel), "inline");
  if (!ctx.resolveTargetRel) return helpers;
  for (let changed = helpers.size > 0; changed; ) {
    changed = false;
    for (const file of files) {
      const target = toTarget(file.rel);
      if (helpers.has(target)) continue;
      for (const match of file.content.matchAll(SNAPSHOT_IMPORT)) {
        const resolved = ctx.resolveTargetRel(match[2], file.rel);
        if (resolved === null || !helpers.has(resolved)) continue;
        helpers.set(target, helpers.get(resolved)!);
        changed = true;
        break;
      }
    }
  }
  return helpers;
}

/** Snapshot-Referenzen, die eine Testdatei über importierte Snapshot-Helfer verlangt. */
function helperSnapshotReferences(
  ctx: Partial<Pick<BundleContext, "resolveTargetRel">>,
  helpers: ReadonlyMap<string, "snap" | "inline">,
  sources: ReadonlyArray<{ rel: string; content: string }>,
  targetRel: string,
): Array<{ reference: string; helper: string }> {
  if (helpers.size === 0 || !ctx.resolveTargetRel) return [];
  for (const source of sources)
    for (const match of source.content.matchAll(SNAPSHOT_IMPORT)) {
      const resolved = ctx.resolveTargetRel(match[2], source.rel);
      if (resolved === null || !helpers.has(resolved)) continue;
      const reference =
        helpers.get(resolved) === "inline"
          ? EMPTY_INLINE_REFERENCE
          : path.posix.join(
              path.posix.dirname(targetRel),
              "__snapshots__",
              `${path.posix.basename(targetRel)}.snap`,
            );
      return [{ reference, helper: resolved }];
    }
  return [];
}

/**
 * C5 Snapshot-Referenz (Protokoll 15): Snapshot-Assertions ohne mitgeführte Referenzdatei sind
 * unter CI=true von keinem Modell erfüllbar — der Task ist ein Datensatzdefekt, kein Modellfall.
 * `toMatchInlineSnapshot` mit Wert trägt seine Referenz im Testfile und ist nicht betroffen. Die
 * Assertion kann auch in einem mitportierten Test-Helfer stecken (z. B. `createSnapshotTest`), dann
 * schreibt Vitest den Snapshot neben die aufrufende Testdatei.
 */
export function c5SnapshotReference(ctx: BundleContext, logger: Logger): C5Result {
  const result = c5Pruefung(ctx, (file, target) => {
    const absolute = path.join(ctx.scaffold, target);
    if (!fs.existsSync(absolute)) return null;
    return [file, { rel: target, content: fs.readFileSync(absolute, "utf8") }];
  });
  if (result.ok)
    logger.log(
      `  C5 Snapshot-Referenz: ${result.checked} Testdatei(en) geprüft, keine fehlende Referenz -> OK`,
    );
  else
    for (const entry of result.missing)
      logger.log(
        `  C5 Snapshot-Referenz: ${entry.file} verlangt ${entry.reference}` +
          `${entry.helper ? ` (über Helfer ${entry.helper})` : ""}, Datei fehlt -> Task nicht versiegelbar`,
      );
  return result;
}

/**
 * C5 vor dem Provider-Call: dieselbe Referenzprüfung auf dem Quelltest unter seinem Zielpfad.
 * Die Portierung übernimmt Snapshot-Assertions strukturtreu (C3/C4), eine fehlende Referenz im
 * vorbereiteten Scaffold sagt den C5-Fehlschlag also voraus, ohne LLM-Kosten.
 */
export function c5SnapshotPrecheck(ctx: BundleContext): C5Result {
  return c5Pruefung(ctx, (file) => [file]);
}

function c5Pruefung(
  ctx: BundleContext,
  quellen: (
    file: { rel: string; content: string },
    target: string,
  ) => Array<{ rel: string; content: string }> | null,
): C5Result {
  const missing: C5Result["missing"] = [];
  const helpers = snapshotHelperTargets(ctx);
  let checked = 0;
  for (const file of ctx.specBundle) {
    const target = ctx.targetTestRel(file.rel).replaceAll("\\", "/");
    const sources = quellen(file, target);
    if (!sources) continue;
    checked++;
    const code = sources.at(-1)!.content;
    const references: Array<{ reference: string; helper?: string }> = [
      ...snapshotReferences(target, code).map((reference) => ({ reference })),
      ...helperSnapshotReferences(ctx, helpers, sources, target),
    ];
    for (const entry of references) {
      if (
        entry.reference !== DYNAMIC_REFERENCE &&
        entry.reference !== EMPTY_INLINE_REFERENCE &&
        fs.existsSync(path.join(ctx.scaffold, entry.reference))
      )
        continue;
      missing.push({ file: target, ...entry });
      break;
    }
  }
  return { ok: missing.length === 0, missing, checked };
}
