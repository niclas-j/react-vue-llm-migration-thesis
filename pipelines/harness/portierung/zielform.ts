/**
 * Zielform react→vue: Welche Closure-Module bekommen ein `.ts`-Ziel statt einer SFC?
 *
 * Kriterium (deterministisch, TypeScript-AST der Quelldatei `.tsx`/`.jsx`): die Datei enthält
 * - kein JSX-Element, kein selbstschließendes JSX-Element und kein JSX-Fragment,
 * - keinen Aufruf einer aus `react`/`react-dom` importierten Element- oder Komponentenfabrik
 *   (`createElement`, `cloneElement`, `forwardRef`, `memo`, `lazy`, `createPortal`, `Children.*`,
 *   auch als `React.…`; `document.createElement` zählt nicht),
 * - kein Konstrukt eines importierten `styled` (styled-components, Emotion, Stitches, goober,
 *   Linaria, MUI oder ein lokal als `styled` importierter Re-Export: `styled.div\`…\``,
 *   `styled(X)(…)`) und
 * - keine Klasse, die von `Component`/`PureComponent` (auch `React.…`) erbt, und
 * - keine Funktion mit Großbuchstaben-Namen, die `null`/`children` zurückgibt oder einen Rendertyp
 *   (`null`, `ReactElement`, `ReactNode`, `JSX.Element`) deklariert (renderlose Komponente).
 * Solche Module (Typen, Context-Objekte, Hooks, Themes, Barrels) sind keine Komponenten; als
 * `.vue`-Ziel müssten sie in `<script lang="ts">` verpackt werden, was der Prompt nicht verlangt.
 * Gemischte Module (JSX plus Hooks/Typ-Exporte) bleiben `.vue`, ebenso Module, deren `.ts`-Ziel
 * mit einer vorhandenen Zieldatei kollidierte. Test-Helfer sind nicht betroffen.
 *
 * Die Liste steht als `meta.targetForm` im Seal (shared/bundle.ts liest sie); Seals ohne das Feld
 * behalten das Altverhalten. `retargetImports` zieht Importe eingefrorener Tests und agnostischer
 * Module beim Reseal nach (portierung/reseal.ts, Art `target-form`).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "ts-parser";
import {
  EXTENSIONLESS_ORDER,
  IMPORT_SPECIFIER,
  TARGET_FORM_SCHEMA,
  type BundleContext,
  type TargetForm,
} from "../shared/bundle.js";

const COMPONENT_BASES = new Set(["Component", "PureComponent"]);
const ELEMENT_FACTORIES = new Set([
  "createElement",
  "cloneElement",
  "forwardRef",
  "memo",
  "lazy",
  "createPortal",
  "Children",
]);
const REACT_MODULES = /^(?:react|react-dom(?:\/[\w-]+)?|preact(?:\/compat)?)$/;
const STYLED_MODULES =
  /^(?:styled-components(?:\/[\w-]+)?|@emotion\/styled(?:\/[\w-]+)?|@stitches\/react|goober|@linaria\/react|@mui\/(?:material|system)(?:\/styles)?)$/;

function rootIdentifier(expr: ts.Expression): string | null {
  let current: ts.Expression = expr;
  for (;;) {
    if (ts.isIdentifier(current)) return current.text;
    if (ts.isPropertyAccessExpression(current) || ts.isCallExpression(current))
      current = current.expression;
    else if (ts.isTaggedTemplateExpression(current)) current = current.tag;
    else return null;
  }
}

/** Lokale Namen der React- und styled-Importe einer Datei. */
function componentBindings(sf: ts.SourceFile) {
  const namespaces = new Set<string>();
  const factories = new Set<string>();
  const styled = new Set<string>();
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    const from = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (!clause || clause.isTypeOnly) continue;
    const isReact = REACT_MODULES.test(from);
    const isStyled = STYLED_MODULES.test(from);
    const bindings = clause.namedBindings;
    // Re-Export aus einem eigenen Theme-Modul (`import styled from "../theme"`).
    if (clause.name?.text === "styled") styled.add("styled");
    if (bindings && ts.isNamedImports(bindings))
      for (const element of bindings.elements)
        if (!element.isTypeOnly && element.name.text === "styled") styled.add("styled");
    if (!isReact && !isStyled) continue;
    if (clause.name) (isReact ? namespaces : styled).add(clause.name.text);
    if (bindings && ts.isNamespaceImport(bindings))
      (isReact ? namespaces : styled).add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings))
      for (const element of bindings.elements) {
        if (element.isTypeOnly) continue;
        const imported = (element.propertyName ?? element.name).text;
        if (isReact && ELEMENT_FACTORIES.has(imported)) factories.add(element.name.text);
        if (isStyled && imported === "styled") styled.add(element.name.text);
      }
  }
  return { namespaces, factories, styled };
}

function heritageIsComponent(expr: ts.Expression, namespaces: ReadonlySet<string>): boolean {
  if (ts.isIdentifier(expr)) return COMPONENT_BASES.has(expr.text);
  return (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    namespaces.has(expr.expression.text) &&
    COMPONENT_BASES.has(expr.name.text)
  );
}

/** Aufruf einer React-Element-/Komponentenfabrik (`createElement`, `React.memo`,
 *  `Children.map`, `React.Children.map`); `document.createElement` zählt nicht. */
function isFactoryCall(
  callee: ts.Expression,
  bindings: ReturnType<typeof componentBindings>,
): boolean {
  if (ts.isIdentifier(callee)) return bindings.factories.has(callee.text);
  if (!ts.isPropertyAccessExpression(callee)) return false;
  const owner = callee.expression;
  if (ts.isIdentifier(owner))
    return (
      (bindings.namespaces.has(owner.text) && ELEMENT_FACTORIES.has(callee.name.text)) ||
      bindings.factories.has(owner.text)
    );
  return (
    ts.isPropertyAccessExpression(owner) &&
    ts.isIdentifier(owner.expression) &&
    bindings.namespaces.has(owner.expression.text) &&
    owner.name.text === "Children"
  );
}

const RENDER_RESULT_TYPES =
  /^(?:null|(?:React\.)?(?:ReactElement|ReactNode|JSX\.Element)(?:<.*>)?)$/;

/** Funktion mit Komponentennamen (Großbuchstabe), die nichts rendert (`return null`,
 *  `return children`) oder einen Rendertyp deklariert: renderlose Komponente wie `Head`. */
function isRenderlessComponent(node: ts.Node): boolean {
  let name: string | undefined;
  let fn: ts.FunctionLikeDeclaration | undefined;
  if (ts.isFunctionDeclaration(node) && node.name && node.body) {
    name = node.name.text;
    fn = node;
  } else if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.initializer &&
    (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
  ) {
    name = node.name.text;
    fn = node.initializer;
  }
  if (!name || !fn || !/^[A-Z]/.test(name)) return false;
  if (fn.type && RENDER_RESULT_TYPES.test(fn.type.getText().replace(/\s+/g, ""))) return true;
  let renderless = false;
  const visit = (child: ts.Node): void => {
    if (renderless || (child !== fn && ts.isFunctionLike(child))) return;
    if (ts.isReturnStatement(child) && child.expression) {
      const text = child.expression.getText().replace(/\s+/g, "");
      if (/^(?:null|children|props\.children)$/.test(text)) renderless = true;
    }
    ts.forEachChild(child, visit);
  };
  if (fn.body) visit(fn.body);
  return renderless;
}

/** true, wenn die Quelldatei nach dem Kriterium oben ein reines TS-Modul ist. */
export function isTsModuleSource(rel: string, content: string): boolean {
  const sf = ts.createSourceFile(
    rel,
    content,
    ts.ScriptTarget.Latest,
    true,
    rel.endsWith(".jsx") ? ts.ScriptKind.JSX : ts.ScriptKind.TSX,
  );
  const bindings = componentBindings(sf);
  let component = false;
  const visit = (node: ts.Node): void => {
    if (component) return;
    if (
      ts.isJsxElement(node) ||
      ts.isJsxSelfClosingElement(node) ||
      ts.isJsxFragment(node) ||
      (ts.isCallExpression(node) &&
        (isFactoryCall(node.expression, bindings) ||
          bindings.styled.has(rootIdentifier(node.expression) ?? ""))) ||
      (ts.isTaggedTemplateExpression(node) &&
        bindings.styled.has(rootIdentifier(node.tag) ?? "")) ||
      isRenderlessComponent(node) ||
      ((ts.isClassDeclaration(node) || ts.isClassExpression(node)) &&
        node.heritageClauses?.some(
          (clause) =>
            clause.token === ts.SyntaxKind.ExtendsKeyword &&
            clause.types.some((type) => heritageIsComponent(type.expression, bindings.namespaces)),
        ))
    ) {
      component = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return !component;
}

/** Leitet die Zielform aus der Closure ab; `null` außerhalb von react→vue oder ohne Treffer. */
export function deriveTargetForm(ctx: BundleContext): TargetForm | null {
  if (ctx.sourceFw !== "react" || ctx.targetFw !== "vue") return null;
  const occupied = new Set(
    [...ctx.closureBundle, ...ctx.helperBundle]
      .filter((file) => !/\.[jt]sx$/.test(file.rel))
      .map((file) => ctx.srcToTarget(file.rel)),
  );
  const modules = ctx.closureBundle
    .filter((file) => /\.[jt]sx$/.test(file.rel))
    .filter((file) => !occupied.has(file.rel.replace(/\.[jt]sx$/, ".ts")))
    .filter((file) => isTsModuleSource(file.rel, file.content))
    .map((file) => file.rel)
    .sort();
  return modules.length
    ? { schemaVersion: TARGET_FORM_SCHEMA, rule: "tsx-ohne-jsx-und-komponente-als-ts", modules }
    : null;
}

const MOCK_SPECIFIER =
  /((?:vi|jest)\.(?:mock|doMock|unmock|importActual|importMock|requireActual)\s*(?:<[^>()]*>)?\s*\(\s*|require\s*\(\s*)(['"])([^'"]+)\2/g;

const STEM = /\.(?:[mc]?[jt]sx?|vue)$/;
const specStem = (spec: string): string => spec.replace(STEM, "");

/** Zieldatei, auf die Vite einen Spezifizierer im Ziel-Scaffold auflöst (explizite Endung nur,
 *  wenn die Datei existiert; ohne Endung in Vite-Reihenfolge, Verzeichnisse über index). */
export function viteTarget(ctx: BundleContext, spec: string, fromRel: string): string | null {
  const base = ctx.resolveSourceBase(spec, fromRel);
  if (base === null) return null;
  if (ctx.allTargetRels.has(base)) return base;
  if (STEM.test(base)) return null;
  for (const ext of EXTENSIONLESS_ORDER) if (ctx.allTargetRels.has(base + ext)) return base + ext;
  for (const ext of EXTENSIONLESS_ORDER)
    if (ctx.allTargetRels.has(`${base}/index${ext}`)) return `${base}/index${ext}`;
  return null;
}

function rewrittenSpec(ctx: BundleContext, spec: string, fromRel: string): string {
  const quoted = ctx.rewriteImports(`import x from "${spec}"`, fromRel);
  return /"([^"]+)"/.exec(quoted)![1];
}

function relativeSpec(fromRel: string, toRel: string): string {
  const rel = path.posix.relative(path.posix.dirname(fromRel), toRel);
  return rel.startsWith(".") ? rel : `./${rel}`;
}

export interface RetargetChange {
  from: string;
  to: string;
  target: string;
  /** `quelle`: Ziel aus dem Import gleichen Stamms in der Quellfassung (Quelltest bzw.
   *  Closure-Quelle); `zielform`: altes Ziel über die Quelldatei auf das neue Ziel abgebildet. */
  basis: "quelle" | "zielform";
}

/**
 * Zieht relative bzw. Alias-Importe einer Zieldatei auf die Ziele von `next` nach. Maßgeblich ist
 * zuerst der Import gleichen Stamms in der Quellfassung (Quelltest bzw. Closure-Quelle, also die
 * Intention des Originals), sonst die Quelldatei
 * hinter dem bisherigen Ziel in `prev`. Geändert wird nur, wenn der Spezifizierer in Vite heute
 * eine andere (oder keine) Datei träfe; der neue Spezifizierer folgt `next.rewriteImports`.
 */
export function retargetImports(
  prev: BundleContext,
  next: BundleContext,
  fromRel: string,
  content: string,
  intentSource?: string,
): { content: string; changes: RetargetChange[] } {
  const sourceByTarget = new Map<string, string>();
  for (const file of [...prev.closureBundle, ...prev.helperBundle])
    sourceByTarget.set(prev.srcToTarget(file.rel), file.rel);
  const sourceSpecs = new Map<string, string>();
  for (const match of (intentSource ?? "").matchAll(IMPORT_SPECIFIER))
    if (!sourceSpecs.has(specStem(match[3]))) sourceSpecs.set(specStem(match[3]), match[3]);

  const changes: RetargetChange[] = [];
  const replace = (full: string, pre: string, q: string, spec: string): string => {
    if (next.resolveSourceBase(spec, fromRel) === null) return full;
    const sourceSpec = sourceSpecs.get(specStem(spec));
    let desired: string | null = null;
    let candidates: string[] = [];
    let basis: RetargetChange["basis"] = "quelle";
    if (sourceSpec !== undefined) {
      desired = next.resolveTargetRel(sourceSpec, fromRel);
      candidates = [sourceSpec];
    }
    if (desired === null) {
      const previous = prev.resolveTargetRel(spec, fromRel);
      const sourceRel = previous === null ? undefined : sourceByTarget.get(previous);
      if (sourceRel === undefined) return full;
      desired = next.srcToTarget(sourceRel);
      // Schreibweise des Ports (Alias, Verzeichnis-Import) bleibt, wo sie das Ziel trifft.
      candidates = [
        specStem(spec),
        specStem(spec) + path.posix.extname(sourceRel),
        relativeSpec(fromRel, sourceRel),
      ];
      basis = "zielform";
    }
    if (viteTarget(next, spec, fromRel) === desired) return full;
    const to = candidates
      .map((candidate) => rewrittenSpec(next, candidate, fromRel))
      .find((candidate) => viteTarget(next, candidate, fromRel) === desired);
    if (to === undefined)
      throw new Error(`${fromRel}: Import ${spec} nicht eindeutig auf ${desired} umstellbar`);
    changes.push({ from: spec, to, target: desired, basis });
    return `${pre}${q}${to}${q}`;
  };
  const out = content.replace(IMPORT_SPECIFIER, replace).replace(MOCK_SPECIFIER, replace);
  return { content: out, changes };
}

/** Schreibt `meta.targetForm` in ein Bündelverzeichnis (ohne Treffer: Feld entfernen). */
export function writeTargetForm(bundleDir: string, form: TargetForm | null): void {
  const metaPath = path.join(bundleDir, "meta.json");
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  if (form) meta.targetForm = form;
  else delete meta.targetForm;
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
}
