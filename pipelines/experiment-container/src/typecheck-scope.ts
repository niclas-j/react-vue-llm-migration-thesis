import * as fs from "node:fs";
import * as path from "node:path";
import { haengtAnStubSymbol } from "../../harness/portierung/typecheck-vorbedingung.js";

/** Kopfzeile einer tsc/vue-tsc-Diagnose, nicht-pretty `pfad(z,s): error TSn: …` oder pretty
 *  `pfad:z:s - error TSn: …`. Folgezeilen ohne Kopf gehören zur vorigen Diagnose. */
const DIAGNOSTIC_HEAD =
  /^(\S.*?)(?:\((\d+),(\d+)\)|:(\d+):(\d+))\s*:?\s*-?\s*error\s+(TS\d+)\s*:\s*(.*)$/;
/** Eine Diagnose ohne Dateizuordnung, etwa `error TS5083: Cannot read file …`. */
const UNATTRIBUTED_ERROR = /\berror\s+TS\d+\b/;
/** Folgezeilen einer Diagnose: eingerückt, leer oder (pretty) Codeausschnitt `12 code`. */
const CONTINUATION = /^(?:$|\s|\d+\s)/;
const ANSI = /\u001b\[[0-9;]*m/g;
const MESSAGE_LIMIT = 500;
/** Konfigurations- und Projektfehler (TS5xxx Compileroptionen, TS6xxx Projekt/Dateiliste) und
 *  Diagnosen in einer tsconfig betreffen den ganzen Typecheck, nie nur Nicht-Lösungsdateien. */
const ALWAYS_COUNTED_CODE = /^TS[56]\d{3}$/;
/** Compiler-option errors; always counted, also with `fileScopedTs6`. */
const CONFIG_CODE = /^TS5\d{3}$/;
/**
 * TS6xxx codes about the project rather than a source file (file not found, unsupported
 * extension, rootDir, unresolvable paths, project references, build mode). The other TS6xxx
 * codes (unused declarations TS6133/6138/6192/6196/6198/6199/6205 …) belong to their file.
 */
const PROJECT_TS6_CODES: ReadonlySet<string> = new Set([
  "TS6053",
  "TS6054",
  "TS6059",
  "TS6231",
  "TS6304",
  "TS6305",
  "TS6306",
  "TS6307",
  "TS6308",
  "TS6309",
  "TS6310",
  "TS6369",
]);

/** `fileScopedTs6` (version strand): only TS5xxx and the project-level TS6xxx are always counted. */
function alwaysCounted(code: string, fileScopedTs6: boolean): boolean {
  if (!fileScopedTs6) return ALWAYS_COUNTED_CODE.test(code);
  return CONFIG_CODE.test(code) || PROJECT_TS6_CODES.has(code);
}
const TSCONFIG_FILE = /(?:^|\/)tsconfig[^/]*\.json$/;
const NODE_MODULES = /(?:^|\/)node_modules\//;
const MODULE_STEM = /\.(?:d\.ts|[cm]?tsx?|[cm]?jsx?|vue)$/;

export interface ScopedTypecheckDiagnostic {
  /** Workspace-relativer Pfad; liegt die Datei außerhalb, beginnt er mit `../`. */
  file: string;
  line: number;
  column: number;
  code: string;
  message: string;
}

export interface SolutionScopedTypecheck {
  /** Keine Diagnose in einer Lösungsdatei und keine ohne Dateizuordnung. */
  ok: boolean;
  /** Ausgabe ohne die Blöcke der ignorierten Diagnosen; Grundlage des Reparatur-Feedbacks. */
  output: string;
  ignored: ScopedTypecheckDiagnostic[];
  /** Nur bei `solutionLinked`: außerhalb der Lösungsdateien, aber mit Lösungsbezug gewertet. */
  linked: ScopedTypecheckDiagnostic[];
}

/** typecheckScope=solution-linked: Auflösung der Import-Specifier auf Lösungsdateien. */
export interface SolutionLinkOptions {
  /** Alias-Präfixe des Tasks (`response.importRewrite.aliases`), Ziel workspace-relativ. */
  aliases: ReadonlyArray<{ prefix: string; target: string }>;
}

function absoluteDiagnosticPath(file: string, workspace: string, packageRoot: string): string {
  const normalized = file.trim().replaceAll("\\", "/");
  return path.isAbsolute(normalized)
    ? path.resolve(normalized)
    : path.resolve(workspace, packageRoot, normalized);
}

/** Diagnosepfad (relativ zum Paketroot oder absolut) auf den Workspace-relativen Pfad abbilden. */
export function workspaceRelativeDiagnosticPath(
  file: string,
  workspace: string,
  packageRoot: string,
): string {
  const absolute = absoluteDiagnosticPath(file, workspace, packageRoot);
  return path.relative(path.resolve(workspace), absolute).split(path.sep).join("/");
}

function realPathOrNull(file: string): string | null {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
}

/**
 * harness.typecheckScope=solution-files: Typecheck-Diagnosen in Dateien, die das Modell nicht
 * schreibt (Testdateien, vorgegebene Dateien, node_modules), entscheiden weder über Bestehen noch
 * gehen sie ins Reparatur-Feedback; sie werden zurückgegeben, damit der Lauf sie protokolliert.
 * Konservativ: Ohne jede zuordenbare Diagnose oder mit einer Diagnose ohne Dateizuordnung gilt
 * der Typecheck weiter als gescheitert. Diagnosen in einer `tsconfig*.json` und Codes TS5xxx/TS6xxx
 * zählen immer (with `fileScopedTs6` only TS5xxx and project-level TS6xxx). Mit `solutionLinked`
 * (typecheckScope=solution-linked) zählen zusätzlich Diagnosen mit Lösungsbezug (`solutionLinkPredicate`); sie bleiben im Feedback und stehen in `linked`.
 */
export function scopeTypecheckToSolution(
  output: string,
  options: {
    workspace: string;
    packageRoot: string;
    solutionFiles: Iterable<string>;
    solutionLinked?: SolutionLinkOptions;
    /** Version strand: TS6xxx diagnostics with a file are scoped by that file (see `alwaysCounted`). */
    fileScopedTs6?: boolean;
  },
): SolutionScopedTypecheck {
  const solution = new Set(
    [...options.solutionFiles].map((file) => path.posix.normalize(file.replace(/^\.\//, ""))),
  );
  // Symlinks im Workspace-Pfad (etwa /var/tmp) oder in den Lösungsdateien: tsc meldet ggf. den
  // aufgelösten Pfad, der lexikalisch nicht zum Workspace passt.
  const solutionReal = new Set(
    [...solution]
      .map((file) => realPathOrNull(path.resolve(options.workspace, file)))
      .filter((file): file is string => file !== null),
  );
  const isSolutionFile = (file: string, rawPath: string): boolean => {
    if (solution.has(file)) return true;
    if (!solutionReal.size) return false;
    const real = realPathOrNull(
      absoluteDiagnosticPath(rawPath, options.workspace, options.packageRoot),
    );
    return real !== null && solutionReal.has(real);
  };
  const linkedTo = options.solutionLinked
    ? solutionLinkPredicate(options.workspace, solution, options.solutionLinked)
    : null;
  const ignored: ScopedTypecheckDiagnostic[] = [];
  const linked: ScopedTypecheckDiagnostic[] = [];
  const kept: string[] = [];
  let relevant = 0;
  let unattributed = false;
  let skipping = false;
  for (const raw of output.split("\n")) {
    const line = raw.replace(ANSI, "");
    const head = DIAGNOSTIC_HEAD.exec(line);
    if (head) {
      const file = workspaceRelativeDiagnosticPath(head[1], options.workspace, options.packageRoot);
      if (
        isSolutionFile(file, head[1]) ||
        alwaysCounted(head[6], options.fileScopedTs6 ?? false) ||
        TSCONFIG_FILE.test(file)
      ) {
        relevant += 1;
        skipping = false;
        kept.push(raw);
        continue;
      }
      const diagnostic: ScopedTypecheckDiagnostic = {
        file,
        line: Number(head[2] ?? head[4]),
        column: Number(head[3] ?? head[5]),
        code: head[6],
        message: head[7].trim().slice(0, MESSAGE_LIMIT),
      };
      if (linkedTo?.(diagnostic)) {
        linked.push(diagnostic);
        relevant += 1;
        skipping = false;
        kept.push(raw);
        continue;
      }
      ignored.push(diagnostic);
      skipping = true;
      continue;
    }
    if (UNATTRIBUTED_ERROR.test(line)) {
      unattributed = true;
      skipping = false;
    }
    if (skipping && CONTINUATION.test(line)) continue;
    skipping = false;
    kept.push(raw);
  }
  return {
    ok: relevant === 0 && !unattributed && ignored.length > 0,
    output: kept.join("\n"),
    ignored,
    linked,
  };
}

/** Every diagnostic head of a tsc/vue-tsc output plus the codes of errors without a file. */
export function typecheckDiagnostics(
  output: string,
  options: { workspace: string; packageRoot: string },
): { diagnostics: ScopedTypecheckDiagnostic[]; unattributedCodes: string[] } {
  const diagnostics: ScopedTypecheckDiagnostic[] = [];
  const unattributedCodes: string[] = [];
  for (const raw of output.split("\n")) {
    const line = raw.replace(ANSI, "");
    const head = DIAGNOSTIC_HEAD.exec(line);
    if (head) {
      diagnostics.push({
        file: workspaceRelativeDiagnosticPath(head[1], options.workspace, options.packageRoot),
        line: Number(head[2] ?? head[4]),
        column: Number(head[3] ?? head[5]),
        code: head[6],
        message: head[7].trim().slice(0, MESSAGE_LIMIT),
      });
      continue;
    }
    const code = /\berror\s+(TS\d+)\b/.exec(line);
    if (code) unattributedCodes.push(code[1]);
  }
  return { diagnostics, unattributedCodes };
}

/** Diagnostics that concern the project or its configuration rather than a source file. */
export function isTypecheckConfigDiagnostic(diagnostic: ScopedTypecheckDiagnostic): boolean {
  return (
    /^TS5\d{3}$|^TS18003$/.test(diagnostic.code) ||
    PROJECT_TS6_CODES.has(diagnostic.code) ||
    TSCONFIG_FILE.test(diagnostic.file)
  );
}

const moduleStem = (file: string): string => path.posix.normalize(file).replace(MODULE_STEM, "");

/**
 * Hängt eine Diagnose außerhalb der Lösungsdateien an der Lösung? Dieselbe Regel wie die
 * Typecheck-Vorbedingung der Portierung (`haengtAnStubSymbol`), mit den Lösungsdateien an Stelle
 * der Stub-Module: Import-Codes an einer Import-/Export-Deklaration, deren Specifier eine
 * Lösungsdatei ist, Nutzungs-Codes an einem daraus importierten Bezeichner. Specifier lösen
 * relativ oder über die Alias-Präfixe des Tasks auf, ohne Endung bzw. als Verzeichnis-`index`;
 * Barrels werden nicht verfolgt. node_modules und Dateien außerhalb des Workspace zählen nie.
 *
 * Version strand: there are no stub files, the "stub modules" are the task's closure files
 * (`allowedFiles`). Version tasks carry `importRewrite: null`, so there are no aliases and only
 * relative specifiers link. The rule does not reduce to solution-files: a diagnostic in a test or
 * an unchanged repository file still counts when it sits on an import from a closure file or on an
 * identifier imported from one, with the narrow codes above (e.g. a test that imports a name the
 * migrated module no longer exports, TS2305/TS2614/TS2724).
 */
function solutionLinkPredicate(
  workspace: string,
  solution: ReadonlySet<string>,
  options: SolutionLinkOptions,
): (diagnostic: ScopedTypecheckDiagnostic) => boolean {
  const stems = new Set([...solution].map(moduleStem));
  const contents = new Map<string, string | null>();
  const read = (file: string): string | null => {
    if (!contents.has(file)) {
      try {
        contents.set(file, fs.readFileSync(path.resolve(workspace, file), "utf8"));
      } catch {
        contents.set(file, null);
      }
    }
    return contents.get(file) ?? null;
  };
  return (diagnostic) => {
    if (diagnostic.file.startsWith("../") || NODE_MODULES.test(diagnostic.file)) return false;
    const content = read(diagnostic.file);
    if (content === null) return false;
    const isSolutionModule = (spec: string): boolean => {
      let base: string | null = null;
      if (spec.startsWith(".")) {
        base = path.posix.join(path.posix.dirname(diagnostic.file), spec);
      } else {
        const alias = options.aliases.find((candidate) => spec.startsWith(candidate.prefix));
        if (alias) base = path.posix.join(alias.target, spec.slice(alias.prefix.length));
      }
      if (base === null) return false;
      const stem = moduleStem(base);
      return stems.has(stem) || stems.has(`${stem}/index`);
    };
    return haengtAnStubSymbol(
      content,
      diagnostic.file,
      {
        line: diagnostic.line,
        column: diagnostic.column,
        code: Number(diagnostic.code.slice(2)),
      },
      isSolutionModule,
    );
  };
}
