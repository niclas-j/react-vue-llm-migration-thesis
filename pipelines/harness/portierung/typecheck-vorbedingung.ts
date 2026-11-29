/**
 * Typecheck-Vorbedingung der Portierung (seit framework-port-gates-v7, Protokoll 19 A4).
 *
 * Der Löser muss denselben Typecheck bestehen, den die Portierung hier ausführt, darf aber nur die
 * gekoppelten Module schreiben. Eine Diagnose in einer wörtlich übernommenen Datei ist für ihn
 * unbehebbar und macht die Aufgabe unbestehbar. Bis v6 galten solche Diagnosen als "nicht
 * bewertet"; ab v7 wird ein Symbol nur versiegelt, wenn keine davon übrig bleibt. Ab v8 nimmt die
 * Portierung betroffene TypeScript-Dateien vorher per `meta.scaffoldRepair.noCheckFiles` aus der
 * Typprüfung (dieselbe Reparatur wie im Datensatzbau) und schließt erst aus, wenn das nicht genügt.
 *
 * Ausnahme sind Diagnosen, die allein am Neutral-Stub hängen: der Stub exportiert jeden Namen als
 * `any` und kann weder Generik-Arität noch Typ-/Wert-Dualität der späteren Implementierung
 * nachbilden. Typ-neutrale Stubs (Exit 0) hätten die Typdeklarationen der Quelle in den Stub
 * kopieren müssen, also Quellcode des zu migrierenden Moduls. Stattdessen gilt eine eng gefasste
 * Zuordnung: der Fehlercode stammt aus einer kleinen Liste, und die Diagnose sitzt auf einem
 * Bezeichner, der aus einem Stub-Modul importiert ist (oder im Import selbst). Alles andere gilt
 * als echt.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "ts-parser";
import { portTargets, type BundleContext } from "../shared/bundle.js";
import { applyNoCheckFiles, resolveInScaffold } from "../shared/scaffold.js";

export const TYPECHECK_VORBEDINGUNG = "typecheck-vorbedingung";

export interface TypecheckDiagnostic {
  file: string;
  line: number;
  column: number;
  code: number;
  message: string;
}

export interface TypecheckVorbedingung {
  /** Keine echte Diagnose in nicht schreibbaren Nicht-Testdateien und Ausgabe auswertbar. */
  ok: boolean;
  /** Typecheck scheiterte, ohne dass sich Diagnosen zuordnen ließen (konservativ: nicht ok). */
  unstrukturiert: boolean;
  /** Nicht schreibbare Nicht-Testdateien, nicht stub-bedingt: für den Löser unbehebbar. */
  echt: TypecheckDiagnostic[];
  /** Nicht schreibbare Nicht-Testdateien, hängen an einem Symbol aus einem Stub-Modul. */
  stubBedingt: TypecheckDiagnostic[];
  /** In den Stubs selbst (vom Löser zu schreibende Module). */
  stubDateien: TypecheckDiagnostic[];
  tests: {
    /** Portierte Testdateien, hängen nur an Stub-Typen: kein Fehler, aber ausgewiesen. */
    stubBedingt: TypecheckDiagnostic[];
    sonstige: TypecheckDiagnostic[];
  };
}

const DIAGNOSTIC_LINE =
  /^(.+?)(?:\((\d+),(\d+)\)|:(\d+):(\d+))\s*:?[ \t]*-?[ \t]*error\s+TS(\d+):[ \t]*(.*)$/gim;

const normalize = (file: string): string => file.trim().replaceAll("\\", "/").replace(/^\.\//, "");

export function parseTypecheckDiagnostics(
  output: string,
  scaffold?: string,
): TypecheckDiagnostic[] {
  const root = scaffold ? normalize(path.resolve(scaffold)) + "/" : null;
  const out: TypecheckDiagnostic[] = [];
  for (const match of output.matchAll(DIAGNOSTIC_LINE)) {
    let file = normalize(match[1]);
    if (root && file.startsWith(root)) file = file.slice(root.length);
    out.push({
      file,
      line: Number(match[2] ?? match[4]),
      column: Number(match[3] ?? match[5]),
      code: Number(match[6]),
      message: match[7].trim(),
    });
  }
  return out;
}

/** Der Stub führt den importierten Namen nicht oder nicht in dieser Form (Typ statt Wert). */
const IMPORT_CODES = new Set([2305, 2614, 2724]);
/**
 * Nutzung eines `any`-Exports, die erst die echte Signatur trägt: Typargumente an einem nicht
 * generischen Typ (TS2315) bzw. einem untypisierten Aufruf (TS2347), Wert als Typ (TS2749).
 */
const USAGE_CODES = new Set([2315, 2347, 2749]);

const TS_MODULE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;

function scriptKind(rel: string): ts.ScriptKind {
  const ext = path.extname(rel);
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".jsx") return ts.ScriptKind.JSX;
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function innermostAt(sf: ts.SourceFile, pos: number): ts.Node {
  let current: ts.Node = sf;
  for (;;) {
    const next: ts.Node | undefined = current
      .getChildren(sf)
      .find((child) => pos >= child.getStart(sf) && pos < child.getEnd());
    if (!next) return current;
    current = next;
  }
}

function leftmostIdentifier(node: ts.Node): ts.Identifier | null {
  let current = node;
  for (;;) {
    if (ts.isIdentifier(current)) return current;
    if (ts.isPropertyAccessExpression(current)) current = current.expression;
    else if (ts.isQualifiedName(current)) current = current.left;
    else if (ts.isExpressionWithTypeArguments(current)) current = current.expression;
    else if (ts.isNonNullExpression(current) || ts.isParenthesizedExpression(current))
      current = current.expression;
    else return null;
  }
}

/**
 * Hängt die Diagnose an einem Symbol aus einem Stub-Modul? `isStubBinding` entscheidet je
 * Import-Specifier und importiertem Namen (`default`, Name, oder null für das ganze Modul).
 * Bewusst eng: unbekannter Code, unlesbare Position oder ein Bezeichner ohne Stub-Import ergeben
 * `false` (die Diagnose zählt dann als echt).
 */
export function haengtAnStubSymbol(
  content: string,
  rel: string,
  diagnostic: Pick<TypecheckDiagnostic, "line" | "column" | "code">,
  isStubBinding: (spec: string, importedName: string | null) => boolean,
): boolean {
  const importCode = IMPORT_CODES.has(diagnostic.code);
  if (!importCode && !USAGE_CODES.has(diagnostic.code)) return false;
  if (!TS_MODULE.test(rel)) return false;
  const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.Latest, true, scriptKind(rel));
  let pos: number;
  try {
    pos = sf.getPositionOfLineAndCharacter(diagnostic.line - 1, diagnostic.column - 1);
  } catch {
    return false;
  }
  const node = innermostAt(sf, pos);

  if (importCode) {
    let imported: string | null = null;
    for (let current: ts.Node | undefined = node; current; current = current.parent) {
      if (ts.isImportSpecifier(current) || ts.isExportSpecifier(current))
        imported = (current.propertyName ?? current.name).text;
      if (!ts.isImportDeclaration(current) && !ts.isExportDeclaration(current)) continue;
      const spec = current.moduleSpecifier;
      return Boolean(spec && ts.isStringLiteral(spec) && isStubBinding(spec.text, imported));
    }
    return false;
  }

  const stubLocals = new Set<string>();
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    const spec = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (clause?.name && isStubBinding(spec, "default")) stubLocals.add(clause.name.text);
    const bindings = clause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) {
      if (isStubBinding(spec, null)) stubLocals.add(bindings.name.text);
    } else if (bindings) {
      for (const element of bindings.elements)
        if (isStubBinding(spec, (element.propertyName ?? element.name).text))
          stubLocals.add(element.name.text);
    }
  }
  if (stubLocals.size === 0) return false;

  let subject: ts.Node = node;
  while (
    (ts.isPropertyAccessExpression(subject.parent) && subject.parent.name === subject) ||
    (ts.isQualifiedName(subject.parent) && subject.parent.right === subject)
  )
    subject = subject.parent;
  let root = leftmostIdentifier(subject);
  if (!root && diagnostic.code === 2347) {
    for (let current: ts.Node | undefined = node; current; current = current.parent) {
      if (ts.isCallExpression(current) || ts.isNewExpression(current)) {
        root = leftmostIdentifier(current.expression);
        break;
      }
      if (ts.isStatement(current)) break;
    }
  }
  return root !== null && stubLocals.has(root.text);
}

const MAX_BARREL_DEPTH = 5;

/**
 * Stammt `name` aus `spec` (gesehen von `fromRel`) letztlich aus einem Stub-Modul? Folgt
 * Re-Exporten wörtlich übernommener Barrels (`export { default as Size } from './Size/Size'`,
 * `export * from`, Import mit anschließender Exportliste). `name === null` meint das Modul selbst.
 */
export function stammtAusStub(
  fromRel: string,
  spec: string,
  name: string | null,
  resolve: (spec: string, fromRel: string) => string | null,
  isStub: (target: string) => boolean,
  read: (target: string) => string | null,
  depth = 0,
): boolean {
  const resolved = resolve(spec, fromRel);
  if (resolved === null) return false;
  const target = normalize(resolved);
  if (isStub(target)) return true;
  if (name === null || depth >= MAX_BARREL_DEPTH || !TS_MODULE.test(target)) return false;
  const content = read(target);
  if (content === null) return false;
  const sf = ts.createSourceFile(target, content, ts.ScriptTarget.Latest, true, scriptKind(target));
  const follow = (nextSpec: string, nextName: string | null): boolean =>
    stammtAusStub(target, nextSpec, nextName, resolve, isStub, read, depth + 1);
  const localImport = (local: string): boolean => {
    for (const statement of sf.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
        continue;
      const from = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      if (clause?.name?.text === local) return follow(from, "default");
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) {
        if (bindings.name.text === local) return follow(from, null);
      } else if (bindings) {
        const element = bindings.elements.find((candidate) => candidate.name.text === local);
        if (element) return follow(from, (element.propertyName ?? element.name).text);
      }
    }
    return false;
  };
  for (const statement of sf.statements) {
    if (!ts.isExportDeclaration(statement)) continue;
    const from =
      statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
        ? statement.moduleSpecifier.text
        : null;
    const clause = statement.exportClause;
    if (!clause) {
      if (from !== null && name !== "default" && follow(from, name)) return true;
    } else if (ts.isNamedExports(clause)) {
      const element = clause.elements.find((candidate) => candidate.name.text === name);
      if (!element) continue;
      const original = (element.propertyName ?? element.name).text;
      return from !== null ? follow(from, original) : localImport(original);
    } else if (clause.name.text === name) {
      return from !== null && follow(from, null);
    }
  }
  return false;
}

type VorbedingungContext = Pick<
  BundleContext,
  "scaffold" | "coupledFiles" | "srcToTarget" | "resolveTargetRel"
>;

/**
 * Bewertet einen Typecheck-Lauf des Stub-Arbeitsbereichs. `testTargets` sind die Zielpfade der
 * portierten Test- und Helferdateien; vor der Portierung ist die Liste leer.
 */
export function bewerteTypecheck(
  ctx: VorbedingungContext,
  typecheck: { ok: boolean; stderr: string },
  testTargets: readonly string[],
): TypecheckVorbedingung {
  const result: TypecheckVorbedingung = {
    ok: true,
    unstrukturiert: false,
    echt: [],
    stubBedingt: [],
    stubDateien: [],
    tests: { stubBedingt: [], sonstige: [] },
  };
  if (typecheck.ok) return result;
  const diagnostics = parseTypecheckDiagnostics(typecheck.stderr, ctx.scaffold);
  if (diagnostics.length === 0) return { ...result, ok: false, unstrukturiert: true };

  const stubs = new Set(ctx.coupledFiles.map((file) => normalize(ctx.srcToTarget(file.rel))));
  const tests = new Set(testTargets.map(normalize));
  const contents = new Map<string, string | null>();
  const read = (rel: string): string | null => {
    if (!contents.has(rel)) {
      try {
        contents.set(rel, fs.readFileSync(path.join(ctx.scaffold, rel), "utf8"));
      } catch {
        contents.set(rel, null);
      }
    }
    return contents.get(rel) ?? null;
  };
  for (const diagnostic of diagnostics) {
    if (stubs.has(diagnostic.file)) {
      result.stubDateien.push(diagnostic);
      continue;
    }
    const content = read(diagnostic.file);
    const stubCaused =
      content !== null &&
      haengtAnStubSymbol(content, diagnostic.file, diagnostic, (spec, name) =>
        stammtAusStub(
          diagnostic.file,
          spec,
          name,
          (inner, from) => ctx.resolveTargetRel(inner, from),
          (target) => stubs.has(target),
          read,
        ),
      );
    if (tests.has(diagnostic.file))
      (stubCaused ? result.tests.stubBedingt : result.tests.sonstige).push(diagnostic);
    else (stubCaused ? result.stubBedingt : result.echt).push(diagnostic);
  }
  result.ok = result.echt.length === 0;
  return result;
}

/** Wie `applyNoCheckFiles`: nur TypeScript-Dateien tragen `// @ts-nocheck`. */
const NOCHECK_FAEHIG = /\.[cm]?tsx?$/;

/**
 * Dateien, die ohne Typprüfung laufen müssten, damit die Vorbedingung besteht; `null`, wenn die
 * Reparatur nicht greift (keine zuordenbare Diagnose oder eine Nicht-TypeScript-Datei betroffen).
 */
export function noCheckKandidaten(result: TypecheckVorbedingung): string[] | null {
  if (result.unstrukturiert) return null;
  // Nur `echt`: Dateien mit ausschließlich stub-bedingten Diagnosen bleiben geprüft, denn diese
  // Diagnosen verschwinden mit der Implementierung des Lösers, und echte Folgefehler dort sollen
  // sichtbar bleiben.
  const files = [...new Set(result.echt.map((diagnostic) => diagnostic.file))].sort();
  return files.every((file) => NOCHECK_FAEHIG.test(file)) ? files : null;
}

export interface VorbedingungMitReparatur {
  /** Bewertung des Stands, mit dem die Portierung weiterarbeitet (nach einer Reparatur). */
  ergebnis: TypecheckVorbedingung;
  /** Bewertung vor der Reparatur; fehlt, wenn nichts repariert wurde. */
  vorReparatur?: TypecheckVorbedingung;
  /** Nach der Reparatur gesetzte `meta.scaffoldRepair.noCheckFiles`; leer ohne Reparatur. */
  noCheckFiles: string[];
}

/**
 * Bewertet den Stub-Arbeitsbereich vor der Portierung und nimmt Dateien mit echten Diagnosen aus
 * der Typprüfung, statt die Aufgabe auszuschließen. Die Reparatur steht danach in `ctx.meta` und
 * in `<bundleDir>/meta.json` und bleibt auch stehen, wenn sie nicht genügt.
 */
export async function pruefeMitReparatur(
  ctx: BundleContext,
  bundleDir: string,
  typecheck: () => Promise<{ ok: boolean; stderr: string }>,
): Promise<VorbedingungMitReparatur> {
  const erste = bewerteTypecheck(ctx, await typecheck(), []);
  if (erste.ok) return { ergebnis: erste, noCheckFiles: [] };
  const kandidaten = noCheckKandidaten(erste);
  // Port-Ziele überschreibt die Portierung; ein Eintrag dort träfe später die eingefrorenen Tests.
  const portZiele = new Set(portTargets(ctx).map((port) => normalize(port.target)));
  const reparierbar = (rel: string): boolean => {
    const onDisk = resolveInScaffold(ctx.scaffold, rel);
    return onDisk !== null && fs.existsSync(onDisk) && !portZiele.has(rel);
  };
  if (kandidaten === null || !kandidaten.every(reparierbar))
    return { ergebnis: erste, noCheckFiles: [] };

  const vorhanden = ctx.meta.scaffoldRepair ?? {};
  const noCheckFiles = [...new Set([...(vorhanden.noCheckFiles ?? []), ...kandidaten])].sort();
  ctx.meta.scaffoldRepair = { ...vorhanden, noCheckFiles };
  const metaPath = path.join(bundleDir, "meta.json");
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  fs.writeFileSync(
    metaPath,
    JSON.stringify({ ...meta, scaffoldRepair: ctx.meta.scaffoldRepair }, null, 2),
  );
  applyNoCheckFiles(ctx);
  return {
    ergebnis: bewerteTypecheck(ctx, await typecheck(), []),
    vorReparatur: erste,
    noCheckFiles,
  };
}

export function diagnoseKurzform(diagnostic: TypecheckDiagnostic): string {
  return `${diagnostic.file}(${diagnostic.line},${diagnostic.column}) TS${diagnostic.code}`;
}

/** Note für prepare-state/port-result: Fehlerklasse plus die ersten betroffenen Stellen. */
export function vorbedingungNote(result: TypecheckVorbedingung, limit = 6): string {
  if (result.unstrukturiert)
    return `${TYPECHECK_VORBEDINGUNG}: Typecheck scheitert ohne zuordenbare Diagnose`;
  const shown = result.echt.slice(0, limit).map(diagnoseKurzform).join(", ");
  const rest = result.echt.length > limit ? ` (+${result.echt.length - limit})` : "";
  return `${TYPECHECK_VORBEDINGUNG}: ${result.echt.length} Diagnose(n) in nicht schreibbaren Dateien: ${shown}${rest}`;
}

/** Note eines Ausschlusses; nennt eine Reparatur, die nicht genügt hat. */
export function vorbedingungNoteMitReparatur(pruefung: VorbedingungMitReparatur): string {
  const note = vorbedingungNote(pruefung.ergebnis);
  return pruefung.vorReparatur
    ? `${note}; Reparatur ohne Typprüfung für ${pruefung.noCheckFiles.length} Datei(en) genügt nicht`
    : note;
}

/** Diagnosezeilen (samt Folgezeilen) zu den gegebenen Diagnosen aus der Rohausgabe. */
export function diagnoseZeilen(
  output: string,
  keep: readonly TypecheckDiagnostic[],
  scaffold?: string,
): string {
  const wanted = new Set(keep.map((d) => `${d.file}:${d.line}:${d.column}:${d.code}`));
  const kept: string[] = [];
  let keeping = false;
  for (const line of output.split("\n")) {
    const [head] = parseTypecheckDiagnostics(line, scaffold);
    if (head) keeping = wanted.has(`${head.file}:${head.line}:${head.column}:${head.code}`);
    if (keeping) kept.push(line);
  }
  return kept.join("\n");
}
