/**
 * Typdiagnosen des Runners (ts-jest) im Kandidaten. Ein einziger Typfehler verhindert das Laden der
 * ganzen Datei, der Report nennt dann keinen Testtitel und das Pruning der Triage greift nicht.
 * Dieses Modul ordnet die gemeldeten Stellen Testblöcken zu, damit nur die betroffenen Tests
 * entfallen, und entfernt Importnamen, die nach dem Pruning unbenutzt sind.
 */
import * as path from "node:path";
import ts from "ts-parser";
import { pruneFailingTests } from "../../version-harness/src/test-synthesis/prune.js";

export interface TypeDiagnostic {
  line: number;
  column: number;
  code: number;
}

export interface ParsedTypeDiagnostics {
  /** Diagnosen in der Kandidatendatei. */
  own: TypeDiagnostic[];
  /** Diagnosen in anderen Dateien; sie lassen sich im Kandidaten nicht beheben. */
  foreign: number;
}

const ANSI = /\u001b\[[0-9;]*m/g;
const DIAGNOSTIC = /(?:^|\s)([^\s:()]+\.[cm]?[jt]sx?):(\d+):(\d+) - error TS(\d+):/g;

/** Liest `<datei>:<zeile>:<spalte> - error TS<code>:` aus der Runner-Meldung. */
export function parseTypeDiagnostics(output: string, candidatePath: string): ParsedTypeDiagnostics {
  const wanted = path.posix.basename(candidatePath.replaceAll("\\", "/"));
  const own = new Map<string, TypeDiagnostic>();
  let foreign = 0;
  for (const match of output.replace(ANSI, "").matchAll(DIAGNOSTIC)) {
    const file = path.posix.basename(match[1].replaceAll("\\", "/"));
    // Die Meldung ist vorn gekürzt: ein angeschnittener Pfad am Anfang ist keine fremde Datei.
    if (match.index === 0 && file !== wanted && wanted.endsWith(file)) continue;
    if (file !== wanted) {
      foreign++;
      continue;
    }
    const diagnostic = { line: Number(match[2]), column: Number(match[3]), code: Number(match[4]) };
    own.set(`${diagnostic.line}:${diagnostic.column}:${diagnostic.code}`, diagnostic);
  }
  return { own: [...own.values()], foreign };
}

export interface TypeRepair {
  code: string;
  removedTitles: string[];
  removedImports: string[];
  /** Diagnosecodes der Runde, aufsteigend und ohne Dubletten (`TS2339`). */
  codes: string[];
}

/** TS6133: Name deklariert, aber nie gelesen; TS6192: alle Importe einer Deklaration unbenutzt. */
const UNUSED_CODES = new Set([6133, 6192]);

function scriptKindOf(fileName: string): ts.ScriptKind {
  if (/\.tsx$/i.test(fileName)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(fileName)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/i.test(fileName)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function contains(source: ts.SourceFile, node: ts.Node, position: number): boolean {
  return node.getStart(source) <= position && position < node.getEnd();
}

type TestBlock = { title: string | null };

/** Äußerster `it(…)`/`test(…)`-Aufruf um die Position; dieselben Blöcke, die das Pruning kennt. */
function enclosingTest(source: ts.SourceFile, position: number): TestBlock | null {
  let found: TestBlock | null = null;
  const visit = (node: ts.Node): void => {
    if (found || !contains(source, node, position)) return;
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (node.expression.text === "it" || node.expression.text === "test")
    ) {
      const first = node.arguments[0];
      found = {
        title:
          first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))
            ? first.text
            : null,
      };
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

type ImportDrop = { declaration: ts.ImportDeclaration; nodes: Set<ts.Node>; all: boolean };

function importBindings(clause: ts.ImportClause): ts.Node[] {
  const bindings: ts.Node[] = [];
  if (clause.name) bindings.push(clause.name);
  const named = clause.namedBindings;
  if (named && ts.isNamespaceImport(named)) bindings.push(named);
  if (named && ts.isNamedImports(named)) bindings.push(...named.elements);
  return bindings;
}

function rebuiltImport(source: ts.SourceFile, drop: ImportDrop): string {
  const clause = drop.declaration.importClause;
  if (!clause || drop.all) return "";
  const parts: string[] = [];
  if (clause.name && !drop.nodes.has(clause.name)) parts.push(clause.name.text);
  const named = clause.namedBindings;
  if (named && ts.isNamespaceImport(named) && !drop.nodes.has(named)) {
    parts.push(named.getText(source));
  }
  if (named && ts.isNamedImports(named)) {
    const kept = named.elements.filter((element) => !drop.nodes.has(element));
    if (kept.length) parts.push(`{ ${kept.map((element) => element.getText(source)).join(", ")} }`);
  }
  // Ohne verbleibenden Namen entfällt die Deklaration: der Compiler hätte sie ebenso ausgelassen.
  if (!parts.length) return "";
  const module = drop.declaration.moduleSpecifier.getText(source);
  return `import ${clause.isTypeOnly ? "type " : ""}${parts.join(", ")} from ${module};`;
}

function spliceImports(code: string, source: ts.SourceFile, drops: ImportDrop[]): string {
  let result = code;
  const ordered = [...drops].sort(
    (a, b) => b.declaration.getStart(source) - a.declaration.getStart(source),
  );
  for (const drop of ordered) {
    const start = drop.declaration.getStart(source);
    let end = drop.declaration.getEnd();
    const replacement = rebuiltImport(source, drop);
    if (!replacement) {
      if (result[end] === "\r") end++;
      if (result[end] === "\n") end++;
    }
    result = result.slice(0, start) + replacement + result.slice(end);
  }
  return result;
}

/**
 * [DECISION] Ein Test, dessen Code der Runner nicht übersetzt, ist gegen den Quellcode nicht grün
 * und entfällt wie ein roter Test der Triage; die übrigen Tests durchlaufen Triage und Gate
 * unverändert. Entfernt wird nur, was sich eindeutig zuordnen lässt: Diagnosen in einem
 * `it`/`test`-Block mit festem Titel und unbenutzte Importnamen (TS6133/TS6192). Jede andere
 * Diagnose (gemeinsamer Aufbau, Hilfsfunktion, fremde Datei) lässt den Kandidaten unverändert:
 * `null`, der Kandidat bleibt `collection-failed`.
 */
export function repairTypeDiagnostics(
  code: string,
  fileName: string,
  diagnostics: ParsedTypeDiagnostics,
): TypeRepair | null {
  if (!diagnostics.own.length || diagnostics.foreign > 0) return null;
  const source = ts.createSourceFile(
    fileName,
    code,
    ts.ScriptTarget.Latest,
    true,
    scriptKindOf(fileName),
  );
  const lineStarts = source.getLineStarts();
  const titles = new Set<string>();
  const drops = new Map<ts.ImportDeclaration, ImportDrop>();
  const removedImports: string[] = [];
  for (const diagnostic of diagnostics.own) {
    if (diagnostic.line < 1 || diagnostic.line > lineStarts.length) return null;
    const position = lineStarts[diagnostic.line - 1] + diagnostic.column - 1;
    if (position >= code.length) return null;
    const test = enclosingTest(source, position);
    if (test) {
      if (test.title === null) return null;
      titles.add(test.title);
      continue;
    }
    if (!UNUSED_CODES.has(diagnostic.code)) return null;
    const declaration = source.statements.find(
      (statement): statement is ts.ImportDeclaration =>
        ts.isImportDeclaration(statement) && contains(source, statement, position),
    );
    const clause = declaration?.importClause;
    if (!declaration || !clause) return null;
    const drop = drops.get(declaration) ?? { declaration, nodes: new Set(), all: false };
    const binding = importBindings(clause).find((node) => contains(source, node, position));
    if (binding) {
      if (!drop.nodes.has(binding)) removedImports.push(binding.getText(source));
      drop.nodes.add(binding);
    } else if (position === declaration.getStart(source)) {
      if (!drop.all) removedImports.push(clause.getText(source));
      drop.all = true;
    } else {
      return null;
    }
    drops.set(declaration, drop);
  }
  const withoutImports = spliceImports(code, source, [...drops.values()]);
  const pruned = pruneFailingTests(withoutImports, [...titles]);
  if (pruned.unmatched.length) return null;
  return {
    code: pruned.code,
    removedTitles: pruned.removed,
    removedImports,
    codes: [...new Set(diagnostics.own.map((entry) => entry.code))]
      .sort((a, b) => a - b)
      .map((entry) => `TS${entry}`),
  };
}
