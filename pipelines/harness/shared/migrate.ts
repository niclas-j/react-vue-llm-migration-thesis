/**
 * Migration (Protokoll 06 Schritt 5, Budget B) + C5-Klassifikation als geteilte Bausteine.
 * O3-Verblindung: das Modell sieht die QUELL-Tests als Vertrag, nie die portierten Ziel-Tests.
 *
 * Budget-Schema "n-m-v1" (Protokoll 08, Amendment zu 06 Q3.1/Q3.5/Q3.6): Doppel-Budget statt
 * Einzel-Cap. Jede Runde beginnt mit einem LLM-Call und verbraucht n. Ein statischer Fehler
 * (Typecheck, fehlende Module, Vitest-Collection-/Crash-Fehler vor der Assertion-Phase) löst
 * einen Retry aus, der NUR n verbraucht. Erreicht ein Vitest-Lauf die Assertion-Phase, verbraucht
 * er m: PASS beendet den Lauf erfolgreich, FAIL ist NICHT terminal, sondern speist ein
 * Assertion-Feedback (failende Testnamen + Diff) in die nächste Runde ein. Der Lauf endet bei
 * Erfolg, erschöpftem n oder erschöpftem m. Genutzt vom Phase-2-Harness (migration/run.ts).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { parseFiles, stripFences, Logger } from "./io.js";
import { BundleContext, currentFilesBlock, migrateTargets, ThirdPartyDep } from "./bundle.js";
import { Llm } from "./llm.js";
import { writeModelFiles } from "./scaffold.js";
import { runVitest, typecheckAsync } from "./runner.js";
import {
  runMigrationEngine,
  type MigrationEngineResult,
  type RoundEvaluation,
} from "../../experiment-core/src/migration-engine.js";
import type { RoundClass } from "../../experiment-core/src/budget.js";
import type {
  TestExecutionTelemetry,
  TestProcessFailureKind,
} from "../../experiment-core/src/test-execution.js";
import {
  CONVERSATION_PROMPT_FIELDS,
  renderMigrationPromptTemplate,
} from "../../experiment-core/src/migration-task.js";
import { planMigrationStages } from "../../experiment-core/src/migration-stage-plan.js";
import {
  ADVISOR_PROMPT_FIELDS,
  DEFAULT_STAGED_REPAIR_CONTEXT,
  type StagedRepairContext,
} from "../../experiment-core/src/migration-strategy.js";

export {
  canContinue,
  classifyRound,
  initBudgets,
  mSaturated,
  nSaturated,
  spendCall,
  spendTest,
} from "../../experiment-core/src/budget.js";
export type {
  Budgets,
  RoundClass,
  RoundClassification,
  RoundInput,
} from "../../experiment-core/src/budget.js";

export interface MigrateOutcome {
  assertionPhaseReached: boolean;
  pass: boolean;
  numTests?: number;
  numPassed?: number;
  numFailed?: number;
  assertionFailures?: string[];
  note?: string;
}

/** Fehlerart der letzten Exec-Runde — Grundlage der C5-Ebene-1-Unterklassen. Die gemeinsamen
 * Prozessfehler bleiben strukturiert erhalten, statt Timeout, Signal und Reportfehler als
 * undifferenzierten "crash" zusammenzufassen. */
export type LastErrorKind = "tsc" | "collection" | TestProcessFailureKind;

/** Prozessfehler des Testlaufs, im Retry-Prompt als Ausführungs- statt Typfehler formuliert. Die
 *  Vollständigkeit ist compilergeprüft: eine neue Fehlerart in TestProcessFailureKind bricht hier,
 *  statt still als Typecheck-Fehler an das Modell zu gehen. */
const TEST_PROCESS_FAILURE_KINDS: Record<TestProcessFailureKind, true> = {
  "filesystem-write-error": true,
  "memory-pressure": true,
  "test-timeout": true,
  "output-overflow": true,
  "process-signal": true,
  "process-spawn-error": true,
  "report-error": true,
  "thread-exhaustion": true,
  "test-selection-empty": true,
  "pretest-failed": true,
  "runner-process-error": true,
};

/**
 * Verengt die terminale Klasse des Rundenmotors auf das, was dieser Adapter erzeugen kann: er
 * fährt kein Toolchain-Gate, also bleibt nur der Providerabbruch. Der `never`-Zweig bricht den
 * Build, sobald der Motor eine weitere Klasse kennt — sie muss dann bewusst auf die C5-Triage
 * abgebildet werden, statt ihr stumm als unbekannter String zuzulaufen.
 */
function migrateTerminalKind(
  kind: MigrationEngineResult["terminalKind"],
): "provider-terminal" | undefined {
  switch (kind) {
    case null:
      return undefined;
    case "provider-terminal":
      return kind;
    case "infrastructure-error":
    case "replay-mismatch":
      throw new Error(`Terminale Klasse ${kind} ist im Budget-B-Adapter nicht vorgesehen`);
    default: {
      const unbehandelt: never = kind;
      throw new Error(`Unbehandelte terminale Klasse: ${String(unbehandelt)}`);
    }
  }
}

/** Ereignis-Eintrag je Budget-B-Runde (Protokoll 08). errorKind nur bei statischen Runden
 *  ("missing" = fehlende erwartete Module), pass nur bei Assertion-Runden. */
export interface RoundEvent {
  round: number;
  klasse: RoundClass;
  errorKind?: string;
  providerError?: string;
  pass?: boolean;
  capKind?: "initial" | "folge";
  /** Gekürzte tsc-/Vitest-Fehlerausgabe der Runde; macht Fehlschläge ohne Roh-Dumps triagierbar. */
  diagnostics?: string | null;
}

/** Doppel-Budget-Bericht (Protokoll 08): verbrauchte LLM-Calls (usedN) und Testausführungen mit
 *  Assertion-Phase (usedM), Sättigungs-Flags und Runden-Ereignislog. */
export interface BudgetBReport {
  usedN: number;
  usedM: number;
  nSaturated: boolean;
  mSaturated: boolean;
  rounds: RoundEvent[];
}

export interface MigrateResult {
  budgetB: BudgetBReport;
  degeneration: MigrationEngineResult["degeneration"];
  outcome: MigrateOutcome;
  systemPrompt: string; // über alle Budget-B-Runden konstanter System-Prompt (Provenienz)
  lastError?: string; // entscheidender tsc/vitest-Fehler der letzten Exec-Runde (Diagnose, sonst nur im LLM-Prompt)
  lastErrorKind?: LastErrorKind;
  failureReason?: string; // additiver terminaler Grund des gemeinsamen Rundenmotors
  terminalKind?: "provider-terminal";
  generatedFiles: string[];
  testExecutions: Array<
    TestExecutionTelemetry & {
      round: number;
      ok: boolean;
      numTests: number;
      numPassed: number;
      numFailed: number;
      execErrorKind: LastErrorKind | null;
    }
  >;
}

/** Sicht auf das Bündel im Arm `tests-only`: der Quelltext der Entry-Datei wird durch den Stub
 *  ersetzt, und alles, was allein aus ihm abgeleitet ist, entfällt. Ohne die Option bleiben alle
 *  Bausteine byte-identisch. */
export interface PromptPartOptions {
  entrySourceStub?: (rel: string) => string;
  /** Inhalt eines framework-unabhängigen Hilfsmoduls im Prompt; ohne Angabe die Rohquelle. */
  agnosticContent?: (rel: string, target: string) => string;
}

/** `usedApi` ist aus den Importen der Closure-Dateien abgeleitet: was nur die Entry-Datei nutzt,
 *  verriete im Arm `tests-only` deren Abhängigkeiten. Deps ohne `usedApi` (Alt-Bündel) lassen sich
 *  keiner Datei zuordnen und bleiben namentlich stehen. */
function withoutEntryUsage(ctx: BundleContext, dep: ThirdPartyDep): ThirdPartyDep[] {
  if (!dep.usedApi?.length) return [dep];
  const isEntry = (file: string): boolean => file.replace(/^closure\//, "") === ctx.entryRel;
  const usedApi = dep.usedApi
    .map((api) => ({ api, usedIn: api.usedIn.filter((file) => !isEntry(file)) }))
    .filter(({ api, usedIn }) => usedIn.length > 0 || api.usedIn.length === 0)
    .map(({ api, usedIn }) => ({ ...api, usedIn }));
  return usedApi.length ? [{ ...dep, usedApi }] : [];
}

/** Prompt-Baustein für framework-gekoppelte Third-Party-Deps (F6-Fix 2026-07-09): das Zielprojekt
 *  installiert sie NICHT und ersetzt sie NICHT durch eine Äquivalenz-Lib — das Modell baut die
 *  genutzte Funktionalität selbst nach. Leerstring, wenn keine gekoppelten Deps existieren (der
 *  Migrations-Prompt bleibt dann byte-identisch zum Stand vor dem F6-Fix). */
export function coupledDepsBlock(ctx: BundleContext, options: PromptPartOptions = {}): string {
  const coupled = (ctx.thirdParty ?? [])
    .filter((d) => d.frameworkCoupled)
    .flatMap((d) => (options.entrySourceStub ? withoutEntryUsage(ctx, d) : [d]));
  if (coupled.length === 0) return "";
  const hasSource = coupled.some((d) => (d.usedApi ?? []).some((e) => e.sourceCode));
  const body = coupled
    .map((d: ThirdPartyDep) => {
      const head = `- ${d.name}@${d.version}`;
      const api = d.usedApi ?? [];
      if (api.length === 0) return head; // Alt-Bündel ohne usedApi: nur namentlich.
      const parts = api.map((e) => {
        const usedIn = e.usedIn.length ? `  (genutzt in: ${e.usedIn.join(", ")})` : "";
        if (e.sourceCode) {
          return (
            `#### ${d.name}.${e.importedName}\n` +
            `\`${e.signature}\`${usedIn}\n` +
            `\`\`\`ts\n${e.sourceCode}\n\`\`\``
          );
        }
        return `    - ${e.importedName}: ${e.signature}${usedIn}`;
      });
      return `${head}\n${parts.join("\n")}`;
    })
    .join("\n");
  const tail = hasSource ? `Als Referenz der Originalcode der genutzten Symbole:` : `Genutzte API:`;
  return (
    `Folgende Quell-Bibliotheken sind framework-gekoppelt und existieren im Zielprojekt NICHT. ` +
    `Installiere KEINEN Ersatz. Baue die genutzte Funktionalität selbst nach (eigene Implementierung ` +
    `im Zielframework), mit gleicher Semantik. ${tail}\n${body}\n\n`
  );
}

/** Bausteine des Migrations-Prompts (rein, ohne LLM/Vitest — für Prompt-Regressionstests). */
export function migratePromptParts(
  ctx: BundleContext,
  options: PromptPartOptions = {},
): {
  migs: ReturnType<typeof migrateTargets>;
  sourceFw: string;
  targetFw: string;
  targetImportNote: string;
  agnosticBlock: string;
  coupledDepsBlock: string;
  fileSpecs: string;
  sourceModulesBlock: string;
  o3Block: string;
} {
  const migs = migrateTargets(ctx);
  const agnosticBlock = ctx.agnosticFiles.length
    ? `Diese framework-unabhängigen Hilfsmodule sind UNVERÄNDERT vorhanden — importiere sie, gib sie NICHT erneut aus:\n` +
      ctx.agnosticFiles
        .map((f) => {
          const target = ctx.srcToTarget(f.rel);
          const content = options.agnosticContent
            ? options.agnosticContent(f.rel, target)
            : f.content;
          return `### ${target}\n\`\`\`ts\n${content}\n\`\`\``;
        })
        .join("\n\n") +
      "\n\n"
    : "";
  return {
    migs,
    sourceFw: ctx.sourceFw,
    targetFw: ctx.targetFw,
    targetImportNote:
      ctx.targetFw === "react" ? ` Vue-SFC-Importe ('.vue') extensionslos schreiben.` : ``,
    agnosticBlock,
    coupledDepsBlock: coupledDepsBlock(ctx, options),
    fileSpecs: migs.map((m) => `// === FILE: ${m.target} ===`).join("\n"),
    sourceModulesBlock: migs
      .map((m) => {
        const content =
          options.entrySourceStub && m.rel === ctx.entryRel
            ? options.entrySourceStub(m.rel)
            : m.content;
        return `### ${m.rel}  ->  ${m.target}\n\`\`\`tsx\n${content}\n\`\`\``;
      })
      .join("\n\n"),
    o3Block: `\`\`\`tsx\n${ctx.sourceTestCode}\n\`\`\``,
  };
}

export interface FrameworkMigrationPromptDefinition {
  system: string;
  initial: string;
  retryStatic: string;
  retryAssertion: string;
  /** Nur in Edit-Vorlagen (`repairResponseFormat=search-replace`): Systemprompt der Reparaturrunden. */
  retrySystem?: string;
  /** Nur in Gesprächsvorlagen (`repairContext=conversation`): Rückmeldungen im Nachrichtenverlauf
   *  und die einmalige Edit-Formatanweisung der ersten Rückmeldung. */
  retryConversationStatic?: string;
  retryConversationAssertion?: string;
  conversationEditFormat?: string;
  /** Only for `harness.advisorModel`: the bundle blocks are filled here, the round placeholders
   *  ({{CHECK_OUTPUT}}, {{CURRENT_FILES}}, {{ADVICE}}, …) by the runner at the advisor call. */
  advisorSystem?: string;
  advisorRequest?: string;
  advisorHandover?: string;
}

/** Promptvorlage des Framework-Wechsels: bündelabhängige Blöcke stehen als ctx-Platzhalter, die
 *  Rundenplatzhalter ({{ERROR}}, {{ERROR_KIND}}, {{FAILURES}}, {{CURRENT_FILES}}) bleiben stehen und
 *  werden erst je Budget-B-Runde von renderMigrationPromptTemplate ersetzt. */
export type FrameworkMigrationPromptTemplate = FrameworkMigrationPromptDefinition;

/** Eingebaute Vorlage. Mit ihr ist die gerenderte Definition byte-identisch zum Prompt, den der
 *  Batch-Pfad (migration/run.ts) seit Protokoll 08 fährt. */
export const FRAMEWORK_MIGRATION_PROMPT_TEMPLATE: FrameworkMigrationPromptTemplate = {
  system:
    `Du bist ein erfahrener {{TARGET_FRAMEWORK}}-Entwickler. Du migrierst eine {{SOURCE_FRAMEWORK}}-Einheit samt First-Party-Closure ` +
    `nach {{TARGET_FRAMEWORK}}. Verhalten und öffentliche API (Props/Events, gerenderte DOM-Struktur, CSS-Klassen) müssen exakt ` +
    `erhalten bleiben. Übernimm Import-Pfade zwischen den Modulen UNVERÄNDERT (gleiche Pfade/Aliase).{{TARGET_IMPORT_NOTE}}` +
    "\n" +
    `Wenn ein migriertes Modul eine Style-Datei importiert (z. B. ein CSS-Modul \`*.module.css/scss\`), gib diese Style-Datei als eigenen FILE-Block mit aus — importiere nie eine Datei, die du nicht lieferst.` +
    "\n" +
    `Gib JEDE Zieldatei aus als Zeile \`// === FILE: <pfad> ===\` gefolgt von einem Codeblock mit dem vollständigen Inhalt.`,
  initial:
    `{{AGNOSTIC_BLOCK}}{{COUPLED_DEPS_BLOCK}}` +
    `Migriere diese Dateien (Quellpfad -> Zielpfad):\n{{SOURCE_MODULES_BLOCK}}` +
    `\n\nDie Quell-Tests beschreiben das geforderte Verhalten (Vertrag, O3):\n{{O3_TESTS_BLOCK}}\n\n` +
    `Erhalte alle CSS-Klassennamen und die DOM-Struktur exakt.\n\nErwartete Ausgabe-Dateien:\n{{FILE_SPECS}}`,
  retryStatic:
    `Die migrierten Module {{ERROR_KIND}}. Behebe die Fehler, ohne Verhalten oder öffentliche API zu ändern. ` +
    `Passe die genannten Ziel-Module an; gib KEINE Testdatei aus. Wenn ein Modul eine CSS-/Style-Datei ` +
    `importiert, gib auch diese Datei als eigenen FILE-Block aus (importiere nichts, was du nicht lieferst).\n\n` +
    `Fehler:\n\`\`\`\n{{ERROR}}\n\`\`\`\n\n` +
    `Quell-Module (maßgeblich für die korrekten Typen/Signaturen):\n{{SOURCE_MODULES_BLOCK}}\n\n` +
    `Vertrag (Quell-Tests, O3) — die Zielmodule müssen zu diesen Props/Aufrufen passen:\n{{O3_TESTS_BLOCK}}\n\n` +
    `Bisherige (fehlerhafte) Zieldateien:\n{{CURRENT_FILES}}\n\n` +
    `Gib ALLE erwarteten Zieldateien erneut aus:\n{{FILE_SPECS}}`,
  retryAssertion:
    `Die migrierten Module sind ausführbar, aber Tests scheitern an Assertions (erwarteter vs. tatsächlicher Wert). ` +
    `Behebe die Ursachen im Verhalten der Ziel-Module, ohne die öffentliche API zu ändern; gib KEINE Testdatei aus. ` +
    `Wenn ein Modul eine CSS-/Style-Datei importiert, gib auch diese Datei als eigenen FILE-Block aus.\n\n` +
    `Fehlgeschlagene Tests (Name: erwartet vs. tatsächlich):\n\`\`\`\n{{FAILURES}}\n\`\`\`\n\n` +
    `Quell-Module (maßgeblich für Verhalten/Signaturen):\n{{SOURCE_MODULES_BLOCK}}\n\n` +
    `Vertrag (Quell-Tests, O3) — die Zielmodule müssen zu diesen Props/Aufrufen passen:\n{{O3_TESTS_BLOCK}}\n\n` +
    `Bisherige Zieldateien:\n{{CURRENT_FILES}}\n\n` +
    `Gib ALLE erwarteten Zieldateien erneut aus:\n{{FILE_SPECS}}`,
};

const MIGRATED_FILES_INTRO =
  "Bereits migrierte Zieldateien früherer Stufen — sie sind vorhanden; ändere sie nur, wenn " +
  "deine Dateien oder die Tests es verlangen:";
const MIGRATED_FILES_REPAIR_INTRO =
  "Bereits migrierte Zieldateien früherer Stufen — sie sind vorhanden und gehören zu dieser " +
  "Migration; liegt die Ursache eines Fehlers in einer dieser Dateien, korrigierst du sie dort:";
const EARLIER_SOURCES_INTRO =
  "Quelldateien der früheren Stufen (Grundlage der oben gezeigten, bereits migrierten " +
  "Zieldateien; maßgeblich für deren Verhalten und Signaturen, nur bei einer Korrektur neu " +
  "auszugeben):";
const STAGE_USERS_INTRO =
  "Diese Quelldateien der Einheit verwenden die Dateien dieser Stufe und werden in einer späteren " +
  "Stufe migriert (nur zur Orientierung, jetzt NICHT ausgeben):";

/** Runtime block of the migrated target files a stage imports, in their current state. */
export function migratedFilesBlock(
  files: ReadonlyArray<{ path: string; content: string }>,
  repairContext: StagedRepairContext = DEFAULT_STAGED_REPAIR_CONTEXT,
): string {
  if (!files.length) return "";
  return (
    `${repairContext === "earlier-sources" ? MIGRATED_FILES_REPAIR_INTRO : MIGRATED_FILES_INTRO}\n` +
    files.map((file) => `### ${file.path}\n\`\`\`tsx\n${file.content}\n\`\`\``).join("\n\n") +
    "\n\n"
  );
}

function sourceModulesBlock(pairs: ReturnType<typeof migrateTargets>): string {
  return pairs
    .map((pair) => `### ${pair.rel}  ->  ${pair.target}\n\`\`\`tsx\n${pair.content}\n\`\`\``)
    .join("\n\n");
}

const STAGED_PROMPT_PLACEHOLDER =
  /\{\{(SOURCE_FRAMEWORK|TARGET_FRAMEWORK|TARGET_IMPORT_NOTE|AGNOSTIC_BLOCK|COUPLED_DEPS_BLOCK|STAGE_INDEX|STAGE_COUNT|STAGE_PLAN_BLOCK|STAGE_SOURCE_MODULES_BLOCK|STAGE_USERS_BLOCK|STAGE_FILE_SPECS)\}\}/g;

export interface FrameworkMigrationStage {
  /** 1-based. */
  index: number;
  sourceFiles: string[];
  files: string[];
  /** Target paths of earlier stages that the stage imports directly or transitively; in the last
   *  stage all target paths of all earlier stages. */
  migratedFiles: string[];
  /** Source paths of later stages that import a file of the stage directly. */
  userFiles: string[];
  /** Absent in a one-stage plan: that one runs on the single-pass `initial`. */
  initial?: string;
}

/**
 * Stage plan with the pre-rendered opening message of every stage conversation. Bundle content is
 * inserted here; the runtime placeholders ({{INSTALLED_PACKAGES_BLOCK}}, {{MIGRATED_FILES_BLOCK}},
 * {{VISIBLE_TESTS_BLOCK}}) stay and are filled by the runner when the stage starts.
 */
export function frameworkMigrationStages(
  ctx: BundleContext,
  stagedInitial: string,
  maxStages: number,
  promptOptions: PromptPartOptions = {},
  repairContext: StagedRepairContext = DEFAULT_STAGED_REPAIR_CONTEXT,
): FrameworkMigrationStage[] {
  const parts = migratePromptParts(ctx, promptOptions);
  const byRel = new Map(parts.migs.map((pair) => [pair.rel, pair]));
  const pairs = (rels: readonly string[]) => rels.map((rel) => byRel.get(rel)!);
  const stages = planMigrationStages({
    files: ctx.coupledFiles.map((file) => ({ rel: file.rel, content: file.content })),
    passThroughFiles: ctx.agnosticFiles.map((file) => ({ rel: file.rel, content: file.content })),
    entryRel: ctx.entryRel,
    aliases: ctx.aliases,
    maxStages,
  });
  const planBlock = stages
    .map(
      (stage) =>
        `Stufe ${stage.index}: ${pairs(stage.files)
          .map((pair) => pair.target)
          .join(", ")}`,
    )
    .join("\n");
  return stages.map((stage) => {
    const current = pairs(stage.files);
    const users = pairs(stage.users);
    const earlier = repairContext === "earlier-sources" ? pairs(stage.dependencies) : [];
    const values: Record<string, string> = {
      SOURCE_FRAMEWORK: parts.sourceFw,
      TARGET_FRAMEWORK: parts.targetFw,
      TARGET_IMPORT_NOTE: parts.targetImportNote,
      AGNOSTIC_BLOCK: parts.agnosticBlock,
      COUPLED_DEPS_BLOCK: parts.coupledDepsBlock,
      STAGE_INDEX: String(stage.index),
      STAGE_COUNT: String(stages.length),
      STAGE_PLAN_BLOCK: planBlock,
      STAGE_SOURCE_MODULES_BLOCK: earlier.length
        ? `${sourceModulesBlock(current)}\n\n${EARLIER_SOURCES_INTRO}\n${sourceModulesBlock(earlier)}`
        : sourceModulesBlock(current),
      STAGE_USERS_BLOCK: users.length
        ? `${STAGE_USERS_INTRO}\n${sourceModulesBlock(users)}\n\n`
        : "",
      STAGE_FILE_SPECS: current.map((pair) => `// === FILE: ${pair.target} ===`).join("\n"),
    };
    return {
      index: stage.index,
      sourceFiles: stage.files,
      files: current.map((pair) => pair.target),
      migratedFiles: pairs(stage.dependencies).map((pair) => pair.target),
      userFiles: stage.users,
      ...(stages.length > 1
        ? {
            initial: stagedInitial.replace(
              STAGED_PROMPT_PLACEHOLDER,
              (_match, name: string) => values[name],
            ),
          }
        : {}),
    };
  });
}

const FRAMEWORK_PROMPT_PLACEHOLDER =
  /\{\{(SOURCE_FRAMEWORK|TARGET_FRAMEWORK|TARGET_IMPORT_NOTE|AGNOSTIC_BLOCK|COUPLED_DEPS_BLOCK|SOURCE_MODULES_BLOCK|O3_TESTS_BLOCK|FILE_SPECS)\}\}/g;

/** Genau EIN Durchlauf über die Vorlage: eingesetzter Bündelinhalt darf nicht erneut nach
 *  Platzhaltern durchsucht werden, denn Vue-Quelltext enthält mit `{{ … }}` legale Mustaches, die
 *  eine Kette aufeinanderfolgender replaceAll-Aufrufe als Platzhalter missdeuten würde. */
function renderFrameworkPromptTemplate(
  template: string,
  values: Readonly<Record<string, string>>,
): string {
  return template.replace(FRAMEWORK_PROMPT_PLACEHOLDER, (_match, name: string) => values[name]);
}

function frameworkMigrationPromptDefinitionFromParts(
  parts: ReturnType<typeof migratePromptParts>,
  template: FrameworkMigrationPromptTemplate = FRAMEWORK_MIGRATION_PROMPT_TEMPLATE,
): FrameworkMigrationPromptDefinition {
  const values = {
    SOURCE_FRAMEWORK: parts.sourceFw,
    TARGET_FRAMEWORK: parts.targetFw,
    TARGET_IMPORT_NOTE: parts.targetImportNote,
    AGNOSTIC_BLOCK: parts.agnosticBlock,
    COUPLED_DEPS_BLOCK: parts.coupledDepsBlock,
    SOURCE_MODULES_BLOCK: parts.sourceModulesBlock,
    O3_TESTS_BLOCK: parts.o3Block,
    FILE_SPECS: parts.fileSpecs,
  };
  return {
    system: renderFrameworkPromptTemplate(template.system, values),
    initial: renderFrameworkPromptTemplate(template.initial, values),
    retryStatic: renderFrameworkPromptTemplate(template.retryStatic, values),
    retryAssertion: renderFrameworkPromptTemplate(template.retryAssertion, values),
    ...(template.retrySystem === undefined
      ? {}
      : { retrySystem: renderFrameworkPromptTemplate(template.retrySystem, values) }),
    ...Object.fromEntries(
      [...CONVERSATION_PROMPT_FIELDS, ...ADVISOR_PROMPT_FIELDS]
        .filter((field) => template[field] !== undefined)
        .map((field) => [field, renderFrameworkPromptTemplate(template[field]!, values)]),
    ),
  };
}

/** Vollständiger Promptvertrag des Framework-Wechsels als serialisierbare Task-Daten. Ohne Vorlage
 *  gilt die eingebaute; eine eingefrorene Experimentkonfiguration reicht ihre prompt.json durch. */
export function frameworkMigrationPromptDefinition(
  ctx: BundleContext,
  template?: FrameworkMigrationPromptTemplate,
  options: PromptPartOptions = {},
): FrameworkMigrationPromptDefinition {
  return frameworkMigrationPromptDefinitionFromParts(migratePromptParts(ctx, options), template);
}

export async function migrate(
  ctx: BundleContext,
  llm: Llm,
  logger: Logger,
  capN: number,
  capM: number,
  rawDir?: string,
): Promise<MigrateResult> {
  const log = (s: string) => logger.log(s);
  const scaffold = ctx.scaffold;

  let lastErrorKind: LastErrorKind | undefined;
  let generatedFiles: string[] = [];
  const testExecutions: MigrateResult["testExecutions"] = [];
  const promptParts = migratePromptParts(ctx);
  const { migs } = promptParts;
  const prompts = frameworkMigrationPromptDefinitionFromParts(promptParts);
  const sys = prompts.system;
  const initialPrompt = prompts.initial;

  const engine = await runMigrationEngine({
    llm,
    budgetN: capN,
    budgetM: capM,
    adapter: {
      systemPrompt: sys,
      initialPrompt,
      async evaluateResponse(out, round) {
        const files = parseFiles(out);
        if (files.size === 0 && migs.length === 1)
          files.set(migs[0].target, stripFences(out) + "\n");
        const missing = migs.filter((m) => !files.has(m.target));
        if (missing.length) {
          const evaluation: RoundEvaluation = {
            kind: "static",
            errorKind: "missing",
            message: `Fehlende Module: ${missing.map((m) => m.target).join(", ")}`,
            details: { receivedFiles: [...files.keys()] },
          };
          return evaluation;
        }
        generatedFiles = writeModelFiles(
          ctx,
          logger,
          files,
          new Set(migs.map((m) => m.target)),
          true,
          generatedFiles,
        );
        const tc = await typecheckAsync(scaffold, ctx.targetFw);
        if (!tc.ok) {
          const errText = tc.stderr;
          lastErrorKind = "tsc";
          const evaluation: RoundEvaluation = {
            kind: "static",
            errorKind: lastErrorKind ?? "missing",
            message: errText,
            details: { receivedFiles: [...files.keys()] },
          };
          return evaluation;
        }
        const run = runVitest(scaffold);
        testExecutions.push({
          round,
          ...run.telemetry,
          ok: run.ok,
          numTests: run.numTests,
          numPassed: run.numPassed,
          numFailed: run.numFailed,
          execErrorKind: run.execErrorKind ?? null,
        });
        if (rawDir) {
          const report = path.join(scaffold, ".vitest-report.json");
          if (fs.existsSync(report)) {
            fs.mkdirSync(rawDir, { recursive: true });
            fs.copyFileSync(report, path.join(rawDir, `vitest-report-runde-${round}.json`));
          }
        }
        if (run.execError) {
          const errText = run.collectionErrors.length
            ? run.collectionErrors.join("\n\n")
            : run.stderr;
          lastErrorKind = run.execErrorKind ?? "runner-process-error";
          const evaluation: RoundEvaluation = {
            kind: "static",
            errorKind: lastErrorKind,
            message: errText,
          };
          return evaluation;
        }
        lastErrorKind = undefined;
        const evaluation: RoundEvaluation = {
          kind: "assertion",
          pass: run.ok,
          numTests: run.numTests,
          numPassed: run.numPassed,
          numFailed: run.numFailed,
          failures: run.assertionFailures,
        };
        return evaluation;
      },
      buildRetryPrompt(evaluation) {
        if (evaluation.kind === "assertion")
          return renderMigrationPromptTemplate(prompts.retryAssertion, {
            failures: evaluation.failures,
            currentFiles: currentFilesBlock(scaffold, migs),
          });
        const available = migs.filter((m) => fs.existsSync(path.join(scaffold, m.target)));
        const kind =
          evaluation.errorKind === "collection" ||
          Object.hasOwn(TEST_PROCESS_FAILURE_KINDS, evaluation.errorKind)
            ? "verursachen einen Ausführungsfehler (kein Assertion-Mismatch)"
            : "haben Typecheck-/Vollständigkeitsfehler";
        return renderMigrationPromptTemplate(prompts.retryStatic, {
          error: evaluation.message,
          errorKind: kind,
          currentFiles: currentFilesBlock(scaffold, available),
        });
      },
      onRound(event) {
        const usedN = event.round;
        const usedM = event.klasse === "assertion" ? "Assertion" : "statisch";
        log(
          `  Budget B Runde ${event.round} (n ${usedN}/${capN}): ${usedM}${event.pass === undefined ? "" : event.pass ? " -> PASS" : " -> FAIL"}.`,
        );
      },
    },
  });

  const rounds: RoundEvent[] = engine.rounds.map((round) => ({
    round: round.round,
    klasse: round.klasse,
    ...(round.errorKind ? { errorKind: round.errorKind } : {}),
    ...(round.providerError ? { providerError: round.providerError } : {}),
    ...(round.pass === undefined ? {} : { pass: round.pass }),
    ...(round.capKind ? { capKind: round.capKind } : {}),
  }));
  return {
    budgetB: { ...engine.budget, rounds },
    degeneration: engine.degeneration,
    systemPrompt: sys,
    outcome: engine.outcome,
    lastError: engine.lastError ?? undefined,
    lastErrorKind,
    failureReason: engine.failureReason ?? undefined,
    terminalKind: migrateTerminalKind(engine.terminalKind),
    generatedFiles,
    testExecutions,
  };
}

/** C5-Triage (Protokoll 06 Schritt 7, offline — ändert Code nie). hashMatch===false hat Vorrang. */
export function c5Klasse(outcome: MigrateOutcome, hashMatch: boolean | undefined): string {
  if (hashMatch === false) return "integritaets-/freeze-verletzt";
  if (outcome.pass) return "gruen";
  if (!outcome.assertionPhaseReached) return "ausfuehrungsfehler-terminal (Budget B erschoepft)";
  return "assertion-fail (portierungs-/genuin-induziert — Offline-Triage manuell)";
}

/** Ebene-1-Unterklasse für terminale Ausführungsfehler (Protokoll 07b), abgeleitet aus der
 *  Fehlerart der letzten Exec-Runde (deren Fehlertext als diagnostics.lastError persistiert ist).
 *  Nur für die Klasse "ausfuehrungsfehler-terminal" definiert; abwärtskompatibles Zusatzfeld
 *  (c5.unterklasse), c5.klasse bleibt unverändert. Undefined bei nicht ableitbarer Fehlerart
 *  (z. B. reiner Vollständigkeitsfehler: Modell liefert erwartete Module nicht). */
export function c5Unterklasse(
  outcome: MigrateOutcome,
  hashMatch: boolean | undefined,
  lastErrorKind: LastErrorKind | undefined,
): string | undefined {
  if (hashMatch === false || outcome.pass || outcome.assertionPhaseReached) return undefined;
  switch (lastErrorKind) {
    case "tsc":
      return "1a-typpruefungsfehler-tsc";
    case "collection":
      return "1b-lade-importfehler-vitest-collection";
    case "test-timeout":
      return "1c-test-timeout";
    case "output-overflow":
      return "1d-output-overflow";
    case "process-signal":
      return "1e-prozesssignal";
    case "process-spawn-error":
      return "1f-prozessstartfehler";
    case "report-error":
      return "1g-reportfehler";
    case "test-selection-empty":
      return "1h-leere-testselektion";
    case "runner-process-error":
      return "1c-laufzeit-absturz-timeout";
    default:
      return undefined;
  }
}
