import * as fs from "node:fs";
import * as path from "node:path";
import type { LlmToolCall, LlmToolDefinition } from "./llm.js";

/** Werkzeuge des Agentenmodus (`harness.solverMode=tool-loop`). Reihenfolge und Wortlaut sind Teil
 *  des stabilen Request-Präfixes und damit des providerseitigen Prompt-Cachings: nicht dynamisch
 *  erzeugen und keine laufabhängigen Werte (Budget, Zeit) einsetzen. */
export const AGENT_TOOL_DEFINITIONS: readonly LlmToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "list_files",
      description:
        "Listet Dateien und Unterordner eines Ordners im Arbeitsbaum (nicht rekursiv). Ordner enden auf /.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Ordner relativ zur Wurzel, z. B. ." } },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Liest eine Datei im Arbeitsbaum, optional nur die Zeilen startLine bis endLine (1-basiert, inklusive).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          startLine: { type: "integer", minimum: 1 },
          endLine: { type: "integer", minimum: 1 },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep",
      description:
        "Sucht einen regulären Ausdruck (JavaScript-Syntax) zeilenweise in Dateien unterhalb von path. node_modules wird nur durchsucht, wenn path darin liegt.",
      parameters: {
        type: "object",
        properties: { pattern: { type: "string" }, path: { type: "string" } },
        required: ["pattern"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description:
        "Schreibt eine erlaubte Zieldatei vollständig neu (legt sie bei Bedarf an). Andere Pfade werden abgelehnt.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Ersetzt in einer erlaubten Zieldatei genau ein Vorkommen von search durch replace. search muss exakt einmal vorkommen.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          search: { type: "string" },
          replace: { type: "string" },
        },
        required: ["path", "search", "replace"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_typecheck",
      description: "Führt den Typecheck des Projekts aus und liefert die Diagnosen.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "run_tests",
      description:
        "Führt die Bewertungstests aus, optional nur Tests, deren Name filter enthält (vitest -t). Jeder Aufruf verbraucht einen Testlauf aus dem Budget.",
      parameters: {
        type: "object",
        properties: { filter: { type: "string" } },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "finish",
      description: "Beendet die Arbeit. Danach bewertet der Harness den Arbeitsbaum.",
      parameters: {
        type: "object",
        properties: { summary: { type: "string" } },
        additionalProperties: false,
      },
    },
  },
];

export type AgentToolName =
  | "list_files"
  | "read_file"
  | "grep"
  | "write_file"
  | "edit_file"
  | "run_typecheck"
  | "run_tests"
  | "finish";

/** Tool list with harness.agentFinishTool=off; fixed like the full list. */
export const AGENT_TOOL_DEFINITIONS_WITHOUT_FINISH: readonly LlmToolDefinition[] =
  AGENT_TOOL_DEFINITIONS.filter((definition) => definition.function.name !== "finish");

const RUN_TESTS_DESCRIPTION_TEST_STATES =
  "Führt die Bewertungstests aus, optional nur Tests, deren Name filter enthält (vitest -t). Ohne filter wiederholt ein Aufruf auf unverändertem Stand das letzte Ergebnis, ohne erneut zu laufen. Jeder Aufruf mit filter verbraucht einen gefilterten Testlauf aus dem Budget.";

/** Tool lists with harness.agentTestBudget=states; fixed like the full list. */
export const AGENT_TOOL_DEFINITIONS_TEST_STATES: readonly LlmToolDefinition[] =
  AGENT_TOOL_DEFINITIONS.map((definition) =>
    definition.function.name === "run_tests"
      ? {
          ...definition,
          function: { ...definition.function, description: RUN_TESTS_DESCRIPTION_TEST_STATES },
        }
      : definition,
  );
export const AGENT_TOOL_DEFINITIONS_TEST_STATES_WITHOUT_FINISH: readonly LlmToolDefinition[] =
  AGENT_TOOL_DEFINITIONS_TEST_STATES.filter((definition) => definition.function.name !== "finish");

export interface AgentTypecheckResult {
  ok: boolean;
  output: string;
}

export interface AgentTestResult {
  ok: boolean;
  numPassed: number;
  numFailed: number;
  output: string;
}

/** Ein Werkzeug konnte wegen der Ausführungsumgebung nicht laufen (nicht wegen des Modellcodes);
 *  der Lauf endet dann wie im Einzelschuss-Modus als Infrastrukturfehler. */
export class AgentToolInfrastructureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentToolInfrastructureError";
  }
}

export interface AgentToolEnvironment {
  /** Absolute Wurzel des Arbeitsbaums. */
  workspace: string;
  /** Schreibpolitik (Zieldateien wie im Einzelschuss-Ausgabeformat); null = erlaubt, sonst Grund. */
  writeRejection(relativePath: string): string | null;
  /** Geschützte Dateien (Tests, Snapshots, Seal) — unabhängig von der Schreibpolitik nie schreibbar. */
  protectedFiles: ReadonlySet<string>;
  maxOutputChars: number;
  budgetM: number;
  /** Nur bei harness.agentCheckBudget=rounds: Zahl der Prüfrunden. Eine Prüfrunde ist ein geprüfter
   *  Lösungsstand: der erste Aufruf von run_typecheck oder run_tests nach einer tatsächlichen
   *  Änderung (bzw. überhaupt) eröffnet eine; danach sind Änderungen gesperrt. Fehlt das Feld, gilt
   *  das Altverhalten. */
  checkBudgetN?: number;
  /** Only with harness.agentFinishGuard=on (requires checkBudgetN): `finish` is refused while a
   *  check round and a test run remain and the current state is not green. */
  finishGuard?: boolean;
  /** Only with harness.agentFinishTool=off (requires checkBudgetN): the model has no `finish`
   *  tool, and no model-facing text names it. */
  withoutFinish?: boolean;
  /** Only with harness.agentTestBudget=states (requires checkBudgetN): budgetM limits the
   *  filtered test runs only; an unfiltered run on a state that already has an unfiltered result
   *  returns that result again without running. */
  testBudgetStates?: boolean;
  /** Only with harness.agentMissingOutputHint=always: every check reply names the target files
   *  that are not written yet. */
  missingOutputHintAlways?: boolean;
  runTypecheck(): Promise<AgentTypecheckResult>;
  runTests(filter?: string): Promise<AgentTestResult>;
  /** Zieldateien, deren Fehlen die Abschlussbewertung als `missing-output` wertet; ein Grün-Stopp
   *  setzt eine leere Liste voraus. Fehlt die Funktion, gilt keine Datei als fehlend. */
  missingOutputs?(): string[];
  /** Normalisiert Inhalte vor dem Schreiben wie im Einzelschuss (Import-Rewrite der erlaubten
   *  Zieldateien); `changes` nennt die umgeschriebenen Importpfade. */
  transformWrite?(relativePath: string, content: string): { content: string; changes: string[] };
  /** Runs at the start of run_typecheck and run_tests, before the check round is counted: the
   *  harness normalises the working tree as the round-based solver does after applying an answer.
   *  The normalised state is the state that is checked; the normalisation opens no check round
   *  and is no change of the solution state. `notes` go into the tool output directly after the
   *  head line, one line or block each. */
  beforeCheck?(): { notes: string[] };
}

export interface AgentToolStats {
  calls: Record<string, number>;
  invalidCalls: number;
  rejectedWrites: number;
  rejectedPaths: number;
  usedM: number;
  /** Nur bei agentCheckBudget=rounds: verbrauchte Prüfrunden. */
  usedChecks?: number;
  /** Nur bei agentCheckBudget=rounds: nach erschöpftem Prüfbudget abgelehnte Schreibversuche
   *  (nicht in rejectedWrites). */
  writesAfterCheckBudget?: number;
  /** Only with agentFinishGuard=on: refused finish calls. */
  rejectedFinishes?: number;
  /** Only with agentTestBudget=states: unfiltered run_tests calls answered with the stored result
   *  of the unchanged state. */
  repeatedTestCalls?: number;
  /** Vom Harness selbst ausgeführte Typechecks nach grünen Tests (nur gesetzt, wenn > 0). */
  autoTypechecks?: number;
  writtenFiles: string[];
}

export interface AgentToolOutcome {
  content: string;
  finished: boolean;
  summary?: string;
  /** Grün: auf demselben Lösungsstand Typecheck ok und ungefilterter Testlauf bestanden. */
  green?: true;
  /** Typecheck, den der Harness nach grünen Tests selbst ausgeführt hat (kein Werkzeugaufruf). */
  autoTypecheck?: AgentTypecheckResult;
}

/** Hinweis an das Modell, wenn die Tests grün sind, der Typecheck desselben Stands aber nicht. */
export const GREEN_TESTS_TYPECHECK_FAILED = "Hinweis: Tests grün, Typecheck mit Fehlern.";

/** Hinweis an das Modell, wenn Tests und Typecheck grün sind, aber Zieldateien fehlen; die Liste
 *  folgt nach einem Leerzeichen. */
export const GREEN_MISSING_OUTPUTS =
  "Hinweis: Tests und Typecheck grün, es fehlen noch Zieldateien (ohne sie ist die Lösung unvollständig):";

/** First line of a repeated unfiltered test result (agentTestBudget=states). */
export const REPEATED_TEST_RESULT =
  "Stand unverändert seit dem letzten ungefilterten Testlauf – Ergebnis wiederholt, kein neuer Testlauf.";

/** Line of a check reply with agentMissingOutputHint=always; the list follows after a space. */
export const MISSING_OUTPUTS_LINE = "Noch nicht geschriebene Zieldateien:";

const GREP_MAX_MATCHES = 200;
const GREP_MAX_FILE_BYTES = 1_000_000;
const GREP_LINE_MAX_CHARS = 300;
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git"]);

/** Kürzt nur beim Erzeugen einer Werkzeugausgabe; einmal erzeugte Ausgaben bleiben unverändert im
 *  Verlauf, damit das Präfix der Folgeturns stabil bleibt. */
export function truncateToolOutput(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n[gekürzt: ${omitted} weitere Zeichen ausgelassen]`;
}

class ToolInputError extends Error {}

export class AgentToolDispatcher {
  readonly stats: AgentToolStats = {
    calls: {},
    invalidCalls: 0,
    rejectedWrites: 0,
    rejectedPaths: 0,
    usedM: 0,
    writtenFiles: [],
  };
  private readonly workspaceReal: string;
  /** Tools sent to the model and accepted by `dispatch`. */
  readonly toolDefinitions: readonly LlmToolDefinition[];
  private readonly toolNames: ReadonlySet<string>;

  constructor(private readonly environment: AgentToolEnvironment) {
    this.workspaceReal = fs.realpathSync(environment.workspace);
    this.toolDefinitions = environment.testBudgetStates
      ? environment.withoutFinish
        ? AGENT_TOOL_DEFINITIONS_TEST_STATES_WITHOUT_FINISH
        : AGENT_TOOL_DEFINITIONS_TEST_STATES
      : environment.withoutFinish
        ? AGENT_TOOL_DEFINITIONS_WITHOUT_FINISH
        : AGENT_TOOL_DEFINITIONS;
    this.toolNames = new Set(this.toolDefinitions.map((definition) => definition.function.name));
    if (environment.checkBudgetN !== undefined) {
      this.stats.usedChecks = 0;
      this.stats.writesAfterCheckBudget = 0;
    }
    if (environment.finishGuard) this.stats.rejectedFinishes = 0;
    if (environment.testBudgetStates) this.stats.repeatedTestCalls = 0;
  }

  /** Arbeitsbaum seit dem letzten Prüfaufruf tatsächlich geändert (anfangs wahr). */
  private changedSinceCheck = true;
  /** Zähler tatsächlicher Änderungen; identifiziert den Lösungsstand für den Grün-Stopp. */
  private stateVersion = 0;
  private typecheckState: { version: number; ok: boolean } | null = null;
  private greenTestsVersion: number | null = null;
  /** Only with agentTestBudget=states: reply of the last unfiltered test run, split around the
   *  place of the missing-outputs line. */
  private unfilteredResult: { version: number; head: string; tail: string } | null = null;

  private markChanged(): void {
    this.changedSinceCheck = true;
    this.stateVersion += 1;
  }

  /** Prüfrunden erschöpft (nur bei agentCheckBudget=rounds); Schreibvorgänge sind dann gesperrt. */
  get checksExhausted(): boolean {
    const { checkBudgetN } = this.environment;
    return checkBudgetN !== undefined && (this.stats.usedChecks ?? 0) >= checkBudgetN;
  }

  /** No test run left that could reach a green state; never with agentTestBudget=states, where
   *  budgetM does not limit unfiltered runs. */
  get testsExhausted(): boolean {
    return !this.environment.testBudgetStates && this.stats.usedM >= this.environment.budgetM;
  }

  get withoutFinish(): boolean {
    return this.environment.withoutFinish === true;
  }

  async dispatch(call: LlmToolCall): Promise<AgentToolOutcome> {
    const name = call.function.name;
    if (!this.toolNames.has(name)) {
      this.stats.invalidCalls += 1;
      return this.reply(
        `Fehler: unbekanntes Werkzeug ${JSON.stringify(name)}. Verfügbar: ${[...this.toolNames].join(", ")}`,
      );
    }
    this.stats.calls[name] = (this.stats.calls[name] ?? 0) + 1;
    let args: Record<string, unknown>;
    try {
      const parsed: unknown = call.function.arguments.trim()
        ? JSON.parse(call.function.arguments)
        : {};
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("kein JSON-Objekt");
      }
      args = parsed as Record<string, unknown>;
    } catch (error) {
      this.stats.invalidCalls += 1;
      return this.reply(`Fehler: Argumente sind kein gültiges JSON-Objekt (${String(error)})`);
    }
    if ((name === "write_file" || name === "edit_file") && this.checksExhausted) {
      this.stats.writesAfterCheckBudget = (this.stats.writesAfterCheckBudget ?? 0) + 1;
      return this.reply(
        this.withoutFinish
          ? "Fehler: Prüfbudget erschöpft, keine weiteren Änderungen möglich."
          : "Fehler: Prüfbudget erschöpft, keine weiteren Änderungen; rufe finish auf oder prüfe den aktuellen Stand.",
      );
    }
    try {
      switch (name as AgentToolName) {
        case "list_files":
          return this.reply(this.listFiles(optionalString(args.path, "path") ?? "."));
        case "read_file":
          return this.reply(
            this.readFile(
              requiredString(args.path, "path"),
              optionalLine(args.startLine, "startLine"),
              optionalLine(args.endLine, "endLine"),
            ),
          );
        case "grep":
          return this.reply(
            this.grep(requiredString(args.pattern, "pattern"), optionalString(args.path, "path")),
          );
        case "write_file":
          return this.reply(
            this.writeFile(requiredString(args.path, "path"), stringValue(args.content, "content")),
          );
        case "edit_file":
          return this.reply(
            this.editFile(
              requiredString(args.path, "path"),
              requiredString(args.search, "search"),
              stringValue(args.replace, "replace"),
            ),
          );
        case "run_typecheck": {
          const notes = this.prepareCheck();
          const check = this.spendCheck();
          const result = await this.environment.runTypecheck();
          this.typecheckState = { version: this.stateVersion, ok: result.ok };
          const head = `${check}Typecheck ${result.ok ? "ohne Fehler" : "mit Fehlern"}\n${this.missingOutputsLine()}${notes}`;
          const text = `${head}${result.output}`.trimEnd();
          if (!result.ok || this.greenTestsVersion !== this.stateVersion) return this.reply(text);
          const missingHint = this.missingOutputsHint();
          return missingHint
            ? this.reply(`${head}${missingHint}\n${result.output}`.trimEnd())
            : { ...this.reply(text), green: true };
        }
        case "run_tests":
          return await this.runTests(optionalFilter(args.filter));
        case "finish": {
          const summary = optionalString(args.summary, "summary");
          const refusal = this.finishRefusal();
          if (refusal !== null) {
            this.stats.rejectedFinishes = (this.stats.rejectedFinishes ?? 0) + 1;
            return this.reply(refusal);
          }
          return {
            content: "Abgeschlossen. Der Harness bewertet jetzt den Arbeitsbaum.",
            finished: true,
            ...(summary === undefined ? {} : { summary }),
          };
        }
      }
    } catch (error) {
      if (error instanceof AgentToolInfrastructureError) throw error;
      if (error instanceof ToolInputError) {
        if (name === "write_file" || name === "edit_file") this.stats.rejectedWrites += 1;
        else this.stats.invalidCalls += 1;
        return this.reply(`Fehler: ${error.message}`);
      }
      return this.reply(`Fehler: ${(error as Error).message ?? String(error)}`);
    }
    return this.reply("Fehler: Werkzeug nicht ausführbar");
  }

  private reply(content: string): AgentToolOutcome {
    return {
      content: truncateToolOutput(content, this.environment.maxOutputChars),
      finished: false,
    };
  }

  /** Relativen Pfad prüfen: weder absolut noch mit `..` aus dem Arbeitsbaum heraus, und auch nicht
   *  über einen Symlink, dessen Ziel außerhalb liegt. */
  private resolve(relative: string): { absolute: string; relative: string } {
    const normalized = path.posix.normalize(relative.replaceAll("\\", "/")).replace(/\/+$/, "");
    if (
      path.posix.isAbsolute(normalized) ||
      normalized === ".." ||
      normalized.startsWith("../") ||
      relative.includes("\0")
    ) {
      this.stats.rejectedPaths += 1;
      throw new ToolInputError(`Pfad liegt außerhalb des Arbeitsbaums: ${relative}`);
    }
    const effective = normalized === "" ? "." : normalized;
    const absolute = path.resolve(this.workspaceReal, effective);
    let existing = absolute;
    while (!fs.existsSync(existing) && existing !== this.workspaceReal) {
      existing = path.dirname(existing);
    }
    const real = fs.realpathSync(existing);
    if (real !== this.workspaceReal && !real.startsWith(this.workspaceReal + path.sep)) {
      this.stats.rejectedPaths += 1;
      throw new ToolInputError(`Pfad führt über einen Symlink aus dem Arbeitsbaum: ${relative}`);
    }
    return { absolute, relative: effective };
  }

  private listFiles(relative: string): string {
    const { absolute, relative: normalized } = this.resolve(relative);
    if (!fs.existsSync(absolute)) return `Fehler: ${normalized} existiert nicht`;
    if (!fs.statSync(absolute).isDirectory()) return `Fehler: ${normalized} ist kein Ordner`;
    const entries = fs
      .readdirSync(absolute, { withFileTypes: true })
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
      .sort();
    return entries.length ? entries.join("\n") : "(leer)";
  }

  private readFile(relative: string, startLine?: number, endLine?: number): string {
    const { absolute, relative: normalized } = this.resolve(relative);
    if (!fs.existsSync(absolute)) return `Fehler: ${normalized} existiert nicht`;
    if (!fs.statSync(absolute).isFile()) return `Fehler: ${normalized} ist keine Datei`;
    const lines = fs.readFileSync(absolute, "utf8").split("\n");
    const from = startLine ?? 1;
    const to = Math.min(endLine ?? lines.length, lines.length);
    if (from > lines.length || from > to) {
      return `Fehler: Zeilenbereich ${from}–${endLine ?? lines.length} liegt außerhalb von ${lines.length} Zeilen`;
    }
    return `# ${normalized} (Zeilen ${from}–${to} von ${lines.length})\n${lines.slice(from - 1, to).join("\n")}`;
  }

  private grep(pattern: string, relative?: string): string {
    let regex: RegExp;
    try {
      regex = new RegExp(pattern);
    } catch (error) {
      throw new ToolInputError(`ungültiger regulärer Ausdruck: ${(error as Error).message}`);
    }
    const { absolute, relative: normalized } = this.resolve(relative ?? ".");
    if (!fs.existsSync(absolute)) return `Fehler: ${normalized} existiert nicht`;
    const matches: string[] = [];
    let truncated = false;
    const visit = (file: string): void => {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) return;
      if (stat.isDirectory()) {
        for (const name of fs.readdirSync(file).sort()) {
          if (truncated) return;
          if (SKIPPED_DIRECTORIES.has(name)) continue;
          visit(path.join(file, name));
        }
        return;
      }
      if (!stat.isFile() || stat.size > GREP_MAX_FILE_BYTES) return;
      const content = fs.readFileSync(file, "utf8");
      if (content.includes("\0")) return;
      const rel = path.relative(this.workspaceReal, file).split(path.sep).join("/");
      for (const [index, line] of content.split("\n").entries()) {
        if (!regex.test(line)) continue;
        if (matches.length >= GREP_MAX_MATCHES) {
          truncated = true;
          return;
        }
        matches.push(`${rel}:${index + 1}: ${line.slice(0, GREP_LINE_MAX_CHARS)}`);
      }
    };
    visit(absolute);
    if (!matches.length) return "Keine Treffer";
    return truncated
      ? `${matches.join("\n")}\n[nach ${GREP_MAX_MATCHES} Treffern abgebrochen]`
      : matches.join("\n");
  }

  private writable(relative: string): { absolute: string; relative: string } | string {
    const resolved = this.resolve(relative);
    const rejection =
      resolved.relative.split("/").includes("node_modules") ||
      this.environment.protectedFiles.has(resolved.relative)
        ? `${resolved.relative} ist geschützt (Test-, Snapshot- oder Abhängigkeitsdatei)`
        : this.environment.writeRejection(resolved.relative);
    if (rejection !== null) return rejection;
    if (fs.existsSync(resolved.absolute) && fs.lstatSync(resolved.absolute).isSymbolicLink()) {
      return `${resolved.relative} ist ein Symlink`;
    }
    return resolved;
  }

  private writeFile(relative: string, content: string): string {
    const target = this.writable(relative);
    if (typeof target === "string") {
      this.stats.rejectedWrites += 1;
      return `Fehler: Schreiben abgelehnt: ${target}`;
    }
    const transformed = this.transform(target.relative, content);
    const previous = fs.existsSync(target.absolute)
      ? fs.readFileSync(target.absolute, "utf8")
      : null;
    fs.mkdirSync(path.dirname(target.absolute), { recursive: true });
    fs.writeFileSync(target.absolute, transformed.content);
    if (previous !== transformed.content) this.markChanged();
    this.recordWrite(target.relative);
    return `Geschrieben: ${target.relative} (${transformed.content.split("\n").length} Zeilen)${transformed.note}`;
  }

  private editFile(relative: string, search: string, replace: string): string {
    const target = this.writable(relative);
    if (typeof target === "string") {
      this.stats.rejectedWrites += 1;
      return `Fehler: Schreiben abgelehnt: ${target}`;
    }
    if (!fs.existsSync(target.absolute)) {
      return `Fehler: ${target.relative} existiert nicht; neue Dateien mit write_file anlegen`;
    }
    const content = fs.readFileSync(target.absolute, "utf8");
    const first = content.indexOf(search);
    if (first < 0) return `Fehler: search kommt in ${target.relative} nicht vor`;
    if (content.indexOf(search, first + 1) >= 0) {
      return `Fehler: search kommt in ${target.relative} mehrfach vor; mehr Kontext angeben`;
    }
    const transformed = this.transform(
      target.relative,
      content.slice(0, first) + replace + content.slice(first + search.length),
    );
    fs.writeFileSync(target.absolute, transformed.content);
    if (transformed.content !== content) this.markChanged();
    this.recordWrite(target.relative);
    return `Geändert: ${target.relative}${transformed.note}`;
  }

  private transform(relative: string, content: string): { content: string; note: string } {
    const result = this.environment.transformWrite?.(relative, content);
    if (!result || result.content === content) return { content, note: "" };
    return {
      content: result.content,
      note: `\nImportpfade normalisiert: ${result.changes.join(", ")}`,
    };
  }

  private recordWrite(relative: string): void {
    if (this.stats.writtenFiles.includes(relative)) return;
    this.stats.writtenFiles.push(relative);
    // A first write with unchanged content keeps the state version but changes the missing files.
    this.unfilteredResult = null;
  }

  private async runTests(filter?: string): Promise<AgentToolOutcome> {
    const { budgetM, testBudgetStates } = this.environment;
    const filtered = filter !== undefined;
    if (testBudgetStates && !filtered && this.unfilteredResult?.version === this.stateVersion) {
      this.stats.repeatedTestCalls = (this.stats.repeatedTestCalls ?? 0) + 1;
      const { head, tail } = this.unfilteredResult;
      return this.reply(
        `${REPEATED_TEST_RESULT}\n${head}${this.missingOutputsLine()}${tail}`.trimEnd(),
      );
    }
    if (this.stats.usedM >= budgetM && (filtered || !testBudgetStates)) {
      return this.reply(
        testBudgetStates
          ? `Fehler: Budget für gefilterte Testläufe erschöpft (${budgetM} von ${budgetM}). Ungefilterte Testläufe bleiben möglich.`
          : this.withoutFinish
            ? `Fehler: Testbudget erschöpft (${budgetM} von ${budgetM} Testläufen verbraucht), keine weiteren Testläufe möglich.`
            : `Fehler: Testbudget erschöpft (${budgetM} von ${budgetM} Testläufen verbraucht). run_typecheck und die Datei-Werkzeuge bleiben verfügbar; rufe finish auf, wenn du fertig bist.`,
      );
    }
    const notes = this.prepareCheck();
    const check = this.spendCheck();
    if (filtered || !testBudgetStates) this.stats.usedM += 1;
    const result = await this.environment.runTests(filter);
    const verdict =
      result.ok && result.numPassed + result.numFailed === 0
        ? filtered
          ? "kein Test passt zum Filter"
          : "keine Tests ausgeführt"
        : result.ok
          ? "bestanden"
          : "nicht bestanden";
    const counts = `${verdict} · ${result.numPassed} bestanden · ${result.numFailed} fehlgeschlagen`;
    const filterNote = filtered ? ` (Filter ${JSON.stringify(filter)})` : "";
    // Restbudget nur in der neuen Werkzeugausgabe, nie im Präfix; der Kopf steht vorn, damit die
    // Kürzung ihn nicht abschneidet.
    const header = !testBudgetStates
      ? `Testlauf ${this.stats.usedM}/${budgetM}${filterNote}: ${counts} · verbleibende Testläufe ${budgetM - this.stats.usedM}`
      : filtered
        ? `Gefilterter Testlauf ${this.stats.usedM}/${budgetM}${filterNote}: ${counts} · verbleibende gefilterte Testläufe ${budgetM - this.stats.usedM}`
        : `Testlauf: ${counts}`;
    const head = `${check}${header}\n`;
    const missingLine = this.missingOutputsLine();
    // Hinweis vor der Testausgabe, damit die Kürzung ihn nicht abschneidet.
    const withHint = (hint?: string): string => {
      const tail = `${notes}${hint === undefined ? "" : `${hint}\n`}${result.output}`;
      if (testBudgetStates && !filtered) {
        this.unfilteredResult = { version: this.stateVersion, head, tail };
      }
      return `${head}${missingLine}${tail}`.trimEnd();
    };
    const content = withHint();
    const green =
      filter === undefined && result.ok && result.numFailed === 0 && result.numPassed > 0;
    if (!green) return this.reply(content);
    this.greenTestsVersion = this.stateVersion;
    if (this.typecheckState?.version === this.stateVersion) {
      if (!this.typecheckState.ok) {
        return this.reply(
          withHint(`${GREEN_TESTS_TYPECHECK_FAILED} (siehe letzten run_typecheck)`),
        );
      }
      const missingHint = this.missingOutputsHint();
      return missingHint
        ? this.reply(withHint(missingHint))
        : { ...this.reply(content), green: true };
    }
    // Typecheck auf diesem Stand noch nicht gelaufen: der Harness prüft selbst (keine Prüfrunde).
    const typecheck = await this.environment.runTypecheck();
    this.typecheckState = { version: this.stateVersion, ok: typecheck.ok };
    this.stats.autoTypechecks = (this.stats.autoTypechecks ?? 0) + 1;
    const autoTypecheck = {
      ok: typecheck.ok,
      output: truncateToolOutput(typecheck.output, Math.floor(this.environment.maxOutputChars / 2)),
    };
    if (typecheck.ok) {
      const missingHint = this.missingOutputsHint();
      return missingHint
        ? { ...this.reply(withHint(missingHint)), autoTypecheck }
        : { ...this.reply(content), green: true, autoTypecheck };
    }
    return {
      ...this.reply(
        withHint(
          `${GREEN_TESTS_TYPECHECK_FAILED} Typecheck (vom Harness ausgeführt):\n${autoTypecheck.output}`.trimEnd(),
        ),
      ),
      autoTypecheck,
    };
  }

  /** Hinweis bei fehlenden Zieldateien (dieselbe Bedingung wie `missing-output` der
   *  Abschlussbewertung), sonst null. */
  private missingOutputsHint(): string | null {
    const missing = this.environment.missingOutputs?.() ?? [];
    return missing.length ? `${GREEN_MISSING_OUTPUTS} ${missing.join(", ")}` : null;
  }

  /** Line naming the missing target files with agentMissingOutputHint=always, otherwise empty. */
  private missingOutputsLine(): string {
    if (!this.environment.missingOutputHintAlways) return "";
    const missing = this.environment.missingOutputs?.() ?? [];
    return missing.length ? `${MISSING_OUTPUTS_LINE} ${missing.join(", ")}\n` : "";
  }

  /** Reason why the finish guard refuses `finish` on the current state, otherwise null. The guard
   *  applies only while a check round and a test run remain: without either the agent can no
   *  longer reach a green state, so `finish` is its regular exit. */
  private finishRefusal(): string | null {
    const { finishGuard, checkBudgetN, budgetM, testBudgetStates } = this.environment;
    if (!finishGuard || checkBudgetN === undefined) return null;
    const checksLeft = checkBudgetN - (this.stats.usedChecks ?? 0);
    const testsLeft = budgetM - this.stats.usedM;
    if (checksLeft <= 0 || this.testsExhausted) return null;
    const missing = this.environment.missingOutputs?.() ?? [];
    const reason = missing.length
      ? `es fehlen noch Zieldateien: ${missing.join(", ")}. Schreibe sie und prüfe den Stand mit run_typecheck und run_tests.`
      : this.typecheckState?.version !== this.stateVersion || !this.typecheckState.ok
        ? "der aktuelle Stand ist nicht mit run_typecheck fehlerfrei geprüft. Behebe die Fehler und prüfe erneut."
        : this.greenTestsVersion !== this.stateVersion
          ? "die Bewertungstests sind auf dem aktuellen Stand nicht bestanden (run_tests ohne Filter). Behebe die Fehlschläge und prüfe erneut."
          : null;
    if (reason === null) return null;
    return `Fehler: finish abgelehnt, ${reason} Verbleibend: ${checksLeft} Prüfrunden${testBudgetStates ? "" : `, ${testsLeft} Testläufe`}.`;
  }

  /** Lets the harness normalise the working tree before a check and returns its notes as lines
   *  for the tool output; empty without the hook or without a note, so that the outputs stay
   *  byte-identical. */
  private prepareCheck(): string {
    const notes = this.environment.beforeCheck?.().notes ?? [];
    return notes.length ? `${notes.join("\n")}\n` : "";
  }

  /** Verbucht eine Prüfrunde, wenn der Stand seit dem letzten Prüfaufruf geändert wurde, und
   *  liefert die Kopfzeile mit dem Restbudget; ohne Prüfbudget leer, damit die Ausgaben im Modus
   *  `turns` byteidentisch bleiben. */
  private spendCheck(): string {
    const { checkBudgetN } = this.environment;
    if (checkBudgetN === undefined) return "";
    const opens = this.changedSinceCheck;
    if (opens) this.stats.usedChecks = (this.stats.usedChecks ?? 0) + 1;
    this.changedSinceCheck = false;
    const used = this.stats.usedChecks ?? 0;
    return `Prüfrunde ${used}/${checkBudgetN}${opens ? "" : " (gleicher Stand)"} · verbleibende Prüfrunden ${checkBudgetN - used}\n`;
  }
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== "string") throw new ToolInputError(`${label} muss ein String sein`);
  return value;
}

function requiredString(value: unknown, label: string): string {
  const text = stringValue(value, label);
  if (!text) throw new ToolInputError(`${label} darf nicht leer sein`);
  return text;
}

function optionalString(value: unknown, label: string): string | undefined {
  return value === undefined || value === null ? undefined : stringValue(value, label);
}

/** An empty or whitespace-only filter is no filter: vitest would match no test with it. */
function optionalFilter(value: unknown): string | undefined {
  const filter = optionalString(value, "filter");
  return filter?.trim() ? filter : undefined;
}

function optionalLine(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw new ToolInputError(`${label} muss eine ganze Zahl >= 1 sein`);
  }
  return value as number;
}
