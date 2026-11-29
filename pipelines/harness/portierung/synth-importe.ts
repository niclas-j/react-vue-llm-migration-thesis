/**
 * Importprüfungen des Synth-Ports (nur auf Anforderung): Der Zusatztest läuft später gegen
 * Lösungen, die das geprüfte Modell schreibt. Er darf deshalb nur laden, was auch die Originaltests
 * des Seals laden, und muss die Projektmodule verwenden, mit denen der Quelltest seine Eingaben
 * aufbaut.
 *  - `fremdimport-zusatz`: Paket außerhalb der Abhängigkeiten des Zielprojekts bzw. Projektmodul,
 *    über das eine modellgeschriebene Datei geladen wird, die kein Originaltest des Seals lädt.
 *  - `projektimport-fehlt`: benanntes Projektsymbol des Quelltests, das ein Referenzport im Ziel
 *    ebenfalls importiert, fehlt im Port oder bleibt dort unbenutzt.
 */
import * as fs from "node:fs";
import { builtinModules } from "node:module";
import * as path from "node:path";
import ts from "ts-parser";
import { migrateTargets, type BundleContext } from "../shared/bundle.js";
import { testsByTitle } from "../shared/synth-port-muster.js";
import { calleeChain, parse, type OptionalTestcodeMuster } from "../shared/testcode-signatures.js";

export interface Importbindung {
  /** Exportname im Modul (`default`, `*` oder der benannte Export). */
  imported: string;
  local: string;
}

export interface Laufzeitimport {
  spec: string;
  line: number;
  bindings: Importbindung[];
}

/** Importe, die zur Laufzeit ein Modul laden: `import … from`, `export … from`, `import('…')`;
 *  reine Typimporte zählen nicht. */
export function laufzeitImporte(code: string): Laufzeitimport[] {
  const source = parse(code);
  const found: Laufzeitimport[] = [];
  const line = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      if (clause?.isTypeOnly) return;
      const bindings: Importbindung[] = [];
      if (clause?.name) bindings.push({ imported: "default", local: clause.name.text });
      const named = clause?.namedBindings;
      if (named && ts.isNamespaceImport(named))
        bindings.push({ imported: "*", local: named.name.text });
      if (named && ts.isNamedImports(named))
        for (const element of named.elements)
          if (!element.isTypeOnly)
            bindings.push({
              imported: (element.propertyName ?? element.name).text,
              local: element.name.text,
            });
      if (clause && !bindings.length) return;
      found.push({ spec: node.moduleSpecifier.text, line: line(node), bindings });
      return;
    }
    if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      found.push({ spec: node.moduleSpecifier.text, line: line(node), bindings: [] });
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0])
    )
      found.push({ spec: node.arguments[0].text, line: line(node), bindings: [] });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Titel der Tests, in denen `name` als Wert verwendet wird; `null` steht für eine Verwendung
 *  außerhalb aller Tests (Modulebene, Hilfskomponente, Hook). */
export function wertverwendungen(code: string, name: string): Array<string | null> {
  const source = parse(code);
  const uses: Array<string | null> = [];
  const titleOf = (node: ts.Node): string | null => {
    for (let current = node.parent; current; current = current.parent) {
      if (!ts.isCallExpression(current)) continue;
      const chain = calleeChain(
        ts.isCallExpression(current.expression)
          ? current.expression.expression
          : current.expression,
      );
      if (!chain || (chain[0] !== "it" && chain[0] !== "test")) continue;
      const title = current.arguments[0];
      return title && ts.isStringLiteralLike(title) ? title.text : null;
    }
    return null;
  };
  const visit = (node: ts.Node, inType: boolean): void => {
    if (ts.isImportDeclaration(node)) return;
    const typeContext = inType || (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node));
    if (ts.isIdentifier(node) && node.text === name && !typeContext) {
      const parent = node.parent;
      const isName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isQualifiedName(parent) && parent.right === node) ||
        ((ts.isPropertyAssignment(parent) ||
          ts.isMethodDeclaration(parent) ||
          ts.isPropertyDeclaration(parent) ||
          ts.isPropertySignature(parent) ||
          ts.isJsxAttribute(parent)) &&
          parent.name === node);
      if (!isName) uses.push(titleOf(node));
    }
    ts.forEachChild(node, (child) => visit(child, typeContext));
  };
  visit(source, false);
  return uses;
}

export interface ProjektimportInput {
  code: string;
  quelltest: string;
  /** Zieltests der Referenzports des Seals. */
  referenzports: readonly string[];
  /** Ist der Specifier ein Projektmodul (relativ oder Alias), kein Paket? */
  istProjekt(spec: string): boolean;
}

function benannteProjektimporte(
  code: string,
  istProjekt: (spec: string) => boolean,
): Array<Importbindung & { line: number }> {
  return laufzeitImporte(code)
    .filter((entry) => istProjekt(entry.spec))
    .flatMap((entry) =>
      entry.bindings
        .filter((binding) => binding.imported !== "default" && binding.imported !== "*")
        .map((binding) => ({ ...binding, line: entry.line })),
    );
}

/**
 * `projektimport-fehlt`: Der Quelltest importiert ein benanntes Symbol aus einem Projektmodul und
 * verwendet es als Wert; ein Referenzport des Seals importiert dasselbe Symbol im Ziel (es gibt
 * dort also eine Entsprechung). Der Port muss es dann ebenfalls importieren und verwenden.
 * Verwendet der Quelltest das Symbol nur in Tests, die der Port nicht enthält (als nicht portierbar
 * gemeldet), ist das kein Treffer.
 */
export function projektimportFehlt(input: ProjektimportInput): OptionalTestcodeMuster[] {
  const portTitles = testsByTitle(input.code);
  if (!portTitles.size) return [];
  const belegt = new Set(
    input.referenzports.flatMap((port) =>
      benannteProjektimporte(port, input.istProjekt).map((binding) => binding.imported),
    ),
  );
  if (!belegt.size) return [];
  const ported = benannteProjektimporte(input.code, input.istProjekt);
  const hits: OptionalTestcodeMuster[] = [];
  const seen = new Set<string>();
  for (const binding of benannteProjektimporte(input.quelltest, input.istProjekt)) {
    if (!belegt.has(binding.imported) || seen.has(binding.imported)) continue;
    seen.add(binding.imported);
    const uses = wertverwendungen(input.quelltest, binding.local);
    if (!uses.some((title) => title === null || portTitles.has(title))) continue;
    const target = ported.find((other) => other.imported === binding.imported);
    if (target && wertverwendungen(input.code, target.local).length > 0) continue;
    hits.push({
      signature: "projektimport-fehlt",
      line: target?.line ?? 1,
      hinweis:
        `Der Quelltest verwendet \`${binding.imported}\` aus einem Projektmodul, die Referenzports ` +
        `importieren es im Ziel ebenfalls; der Port ${target ? "verwendet es nicht" : "importiert es nicht"}. ` +
        `Symbol wie in den Referenzports importieren und an derselben Stelle wie im Quelltest ` +
        `verwenden, nicht durch einen eigenen Ersatzwert ersetzen.`,
    });
  }
  return hits;
}

/** Zielumgebung für `fremdimport-zusatz`. */
export interface Zielimporte {
  /** Erstpartei-Pfad eines Specifiers aus Sicht der Datei `fromRel`, `null` bei Paketen. */
  projektpfad(spec: string, fromRel: string): string | null;
  /** Steht das Paket in den Abhängigkeiten des Zielprojekts, ist es dort installiert oder
   *  importiert es ein Originaltest des Seals? Ohne lesbare Abhängigkeiten gilt jedes als bekannt. */
  paketBekannt(name: string): boolean;
  /** Modellgeschriebene Dateien, die ein Projektmodul direkt oder über seine Importe lädt. */
  modellgeschrieben(projektpfad: string): readonly string[];
  /** Modellgeschriebene Dateien, die die Originaltests des Seals laden (samt fokalem Modul). */
  belegt: ReadonlySet<string>;
}

const BUILTINS = new Set(builtinModules);

export function paketname(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/**
 * `fremdimport-zusatz`: Der Port importiert ein Paket, das weder in den Abhängigkeiten des
 * Zielprojekts steht noch von einem Originaltest des Seals importiert wird, oder ein Projektmodul,
 * über das eine modellgeschriebene Datei geladen wird, die kein Originaltest lädt (z. B. ein
 * Barrel, das einen modellgeschriebenen Render-Helfer nachlädt). Ob eine solche Datei lädt, hängt
 * allein von der Lösung ab; scheitert sie, fällt die ganze Zusatzdatei aus.
 */
export function fremdimportZusatz(
  code: string,
  rel: string,
  ziel: Zielimporte,
): OptionalTestcodeMuster[] {
  const hits: OptionalTestcodeMuster[] = [];
  for (const entry of laufzeitImporte(code)) {
    const base = ziel.projektpfad(entry.spec, rel);
    if (base === null) {
      const name = paketname(entry.spec);
      if (name.startsWith("node:") || BUILTINS.has(name) || ziel.paketBekannt(name)) continue;
      hits.push({
        signature: "fremdimport-zusatz",
        line: entry.line,
        hinweis:
          `Paket '${name}' steht nicht in den Abhängigkeiten des Zielprojekts und wird von keinem ` +
          `Originaltest des Seals importiert; nur dort nachweislich vorhandene Pakete verwenden.`,
      });
      continue;
    }
    const fremd = ziel.modellgeschrieben(base).filter((file) => !ziel.belegt.has(file));
    if (!fremd.length) continue;
    hits.push({
      signature: "fremdimport-zusatz",
      line: entry.line,
      hinweis:
        `Import '${entry.spec}' lädt ${fremd.map((file) => `\`${file}\``).join(", ")}; diese ` +
        `Datei schreibt erst die geprüfte Lösung, und kein Originaltest des Seals lädt sie. Das ` +
        `Benötigte direkt aus dem Paket importieren bzw. wie in den Referenzports aufbauen.`,
    });
  }
  return hits;
}

const stripExt = (rel: string): string =>
  rel.replace(/\.(?:vue|[mc]?[jt]sx?)$/, "").replace(/\/index$/, "");

/**
 * Zielumgebung eines geladenen Bündels. Der Importgraph stammt aus den Quelldateien des Bündels
 * (Closure und Test-Helfer, auf Zielpfade abgebildet): Die modellgeschriebenen Zieldateien sind
 * beim Portieren Neutral-Stubs ohne Importe.
 */
export function zielimporteOf(
  ctx: BundleContext,
  referenzports: ReadonlyArray<{ target: string; ported: string }>,
): Zielimporte {
  const key = (base: string) => stripExt(path.posix.normalize(base.replaceAll("\\", "/")));
  const edges = new Map<string, string[]>();
  for (const file of [...ctx.closureBundle, ...ctx.helperBundle]) {
    const targets: string[] = [];
    for (const entry of laufzeitImporte(file.content)) {
      const base = ctx.resolveSourceBase(entry.spec, file.rel);
      if (base !== null) targets.push(key(base));
    }
    edges.set(key(ctx.srcToTarget(file.rel)), targets);
  }
  const display = new Map(
    migrateTargets(ctx).map((port) => [key(port.target), port.target] as const),
  );
  const reach = (start: string): string[] => {
    const seen = new Set<string>();
    const stack = [start];
    while (stack.length) {
      const current = stack.pop()!;
      if (seen.has(current)) continue;
      seen.add(current);
      stack.push(...(edges.get(current) ?? []));
    }
    return [...seen].filter((node) => display.has(node)).map((node) => display.get(node)!);
  };
  const belegt = new Set(reach(key(ctx.srcToTarget(ctx.entryRel))));
  const pakete = new Set<string>();
  const manifest = path.join(ctx.scaffold, "package.json");
  if (fs.existsSync(manifest)) {
    const json = JSON.parse(fs.readFileSync(manifest, "utf8"));
    for (const field of ["dependencies", "devDependencies", "peerDependencies"])
      for (const name of Object.keys(json[field] ?? {})) pakete.add(name);
  }
  const lesbar = pakete.size > 0;
  for (const port of referenzports)
    for (const entry of laufzeitImporte(port.ported)) {
      const base = ctx.resolveSourceBase(entry.spec, port.target);
      if (base === null) pakete.add(paketname(entry.spec));
      else for (const file of reach(key(base))) belegt.add(file);
    }
  return {
    projektpfad: (spec, fromRel) => ctx.resolveSourceBase(spec, fromRel),
    paketBekannt: (name) =>
      !lesbar ||
      pakete.has(name) ||
      fs.existsSync(path.join(ctx.scaffold, "node_modules", name, "package.json")),
    modellgeschrieben: (base) => reach(key(base)),
    belegt,
  };
}

/** Beide Importprüfungen für eine Zieldatei des Synth-Ports. */
export function importMuster(
  code: string,
  rel: string,
  quelltest: string,
  referenzports: readonly string[],
  ziel: Zielimporte,
): OptionalTestcodeMuster[] {
  return [
    ...projektimportFehlt({
      code,
      quelltest,
      referenzports,
      istProjekt: (spec) => ziel.projektpfad(spec, rel) !== null,
    }),
    ...fremdimportZusatz(code, rel, ziel),
  ];
}
