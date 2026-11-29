import { parseExpression, parse as parseScript } from "@babel/parser";
import { parse as parseSfc } from "@vue/compiler-sfc";

export interface AstArtifact {
  sourcePath: string;
  role: "model" | "source" | "test";
  content: string;
}

export interface AstNode {
  type: string;
  loc?: { start: { line: number; column: number } } | null;
  [key: string]: any;
}

export interface TemplateNode {
  type: number;
  loc?: { start: { line: number; column: number } } | null;
  [key: string]: any;
}

export type ScriptBlockKind = "SETUP" | "SCRIPT" | "MODULE";

export interface ScriptBlock {
  kind: ScriptBlockKind;
  program: AstNode;
  lineOffset: number;
}

export interface ParsedArtifact {
  sourcePath: string;
  isSfc: boolean;
  blocks: ScriptBlock[];
  templateContent: string | null;
  /** Template-AST von @vue/compiler-sfc; Zeilennummern sind bereits absolut zur SFC-Datei. */
  templateAst: TemplateNode | null;
}

export interface AstHit {
  line: number;
  detail: string;
}

export type ParseCache = Map<string, ParsedArtifact | null>;

export function createParseCache(): ParseCache {
  return new Map();
}

const JSX_EXTENSIONS = new Set([".jsx", ".tsx", ".js", ".mjs", ".cjs"]);

function extensionOf(sourcePath: string): string {
  const match = /\.[^./\\]+$/.exec(sourcePath);
  return match ? match[0].toLowerCase() : "";
}

function parseProgram(code: string, jsx: boolean): AstNode | null {
  for (const withJsx of [jsx, !jsx]) {
    try {
      const file = parseScript(code, {
        sourceType: "module",
        allowReturnOutsideFunction: true,
        plugins: withJsx ? ["typescript", "jsx"] : ["typescript"],
      }) as unknown as { program: AstNode };
      return file.program;
    } catch {
      continue;
    }
  }
  return null;
}

function lineOffsetOf(content: string, offset: number): number {
  let lines = 0;
  for (let index = 0; index < offset && index < content.length; index += 1) {
    if (content[index] === "\n") lines += 1;
  }
  return lines;
}

function parseSingleFileComponent(artifact: AstArtifact): ParsedArtifact | null {
  let descriptor;
  try {
    descriptor = parseSfc(artifact.content, { filename: artifact.sourcePath }).descriptor;
  } catch {
    return null;
  }
  const blocks: ScriptBlock[] = [];
  const candidates: Array<{ block: any; kind: ScriptBlockKind }> = [];
  if (descriptor.script) candidates.push({ block: descriptor.script, kind: "SCRIPT" });
  if (descriptor.scriptSetup) candidates.push({ block: descriptor.scriptSetup, kind: "SETUP" });
  for (const { block, kind } of candidates) {
    const lang = String(block.lang ?? "js").toLowerCase();
    const program = parseProgram(block.content, lang === "jsx" || lang === "tsx");
    if (!program) return null;
    blocks.push({
      kind,
      program,
      lineOffset: lineOffsetOf(artifact.content, block.loc.start.offset),
    });
  }
  return {
    sourcePath: artifact.sourcePath,
    isSfc: true,
    blocks,
    templateContent: descriptor.template?.content ?? null,
    templateAst: (descriptor.template?.ast as TemplateNode | undefined) ?? null,
  };
}

/** Parsefehler sind hier kein Abbruch, sondern Abwesenheit von Evidenz: die Regeln sehen `null`. */
export function parseArtifact(artifact: AstArtifact, cache: ParseCache): ParsedArtifact | null {
  const key = `${artifact.role}\u0000${artifact.sourcePath}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const extension = extensionOf(artifact.sourcePath);
  let parsed: ParsedArtifact | null;
  if (extension === ".vue") {
    parsed = parseSingleFileComponent(artifact);
  } else {
    const program = parseProgram(artifact.content, JSX_EXTENSIONS.has(extension));
    parsed = program
      ? {
          sourcePath: artifact.sourcePath,
          isSfc: false,
          blocks: [{ kind: "MODULE", program, lineOffset: 0 }],
          templateContent: null,
          templateAst: null,
        }
      : null;
  }
  cache.set(key, parsed);
  return parsed;
}

/**
 * Modellautorschaft: Ein Modellartefakt zählt nur dann als vom Modell geschrieben, wenn es kein
 * Quellartefakt mit identischem Pfad gibt oder sein Inhalt vom Quellgegenstück abweicht.
 * Unveränderte Kontextdateien des Repositories scheiden damit als Ursachenbeleg aus.
 */
export function modelAuthoredArtifacts<
  T extends { role: string; sourcePath: string; content: string },
>(artifacts: readonly T[]): T[] {
  const sources = new Map<string, string>();
  for (const artifact of artifacts) {
    if (artifact.role === "source") sources.set(artifact.sourcePath, artifact.content.trim());
  }
  return artifacts.filter((artifact) => {
    if (artifact.role !== "model") return true;
    const source = sources.get(artifact.sourcePath);
    return source === undefined || source !== artifact.content.trim();
  });
}

const IGNORED_KEYS = new Set([
  "loc",
  "start",
  "end",
  "range",
  "extra",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "comments",
  "tokens",
]);

function isNode(value: unknown): value is AstNode {
  return Boolean(value) && typeof value === "object" && typeof (value as any).type === "string";
}

function childNodes(node: AstNode): AstNode[] {
  const children: AstNode[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (IGNORED_KEYS.has(key)) continue;
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) children.push(item);
    } else if (isNode(value)) {
      children.push(value);
    }
  }
  return children;
}

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
]);

const NON_ARROW_FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
]);

interface WalkContext {
  parent: AstNode | null;
  ancestors: AstNode[];
  shadowed: (name: string) => boolean;
  functionDepth: number;
}

function patternNames(node: AstNode | null | undefined, target: Set<string>): void {
  if (!node) return;
  switch (node.type) {
    case "Identifier":
      target.add(node.name);
      break;
    case "ObjectPattern":
      for (const property of node.properties ?? []) {
        patternNames(property.type === "RestElement" ? property.argument : property.value, target);
      }
      break;
    case "ArrayPattern":
      for (const element of node.elements ?? []) patternNames(element, target);
      break;
    case "AssignmentPattern":
      patternNames(node.left, target);
      break;
    case "RestElement":
      patternNames(node.argument, target);
      break;
    case "TSParameterProperty":
      patternNames(node.parameter, target);
      break;
    default:
      break;
  }
}

/** Funktionsweite Sammlung lokaler Bindungen; verschachtelte Funktionen bleiben ausgespart. */
function scopeDeclaredNames(node: AstNode, target: Set<string>): void {
  for (const child of childNodes(node)) {
    if (FUNCTION_TYPES.has(child.type)) {
      if (child.type === "FunctionDeclaration" && child.id) target.add(child.id.name);
      continue;
    }
    if (child.type === "VariableDeclarator") patternNames(child.id, target);
    if (child.type === "ClassDeclaration" && child.id) target.add(child.id.name);
    if (child.type === "CatchClause") patternNames(child.param, target);
    scopeDeclaredNames(child, target);
  }
}

function walk(root: AstNode, visit: (node: AstNode, context: WalkContext) => void): void {
  const scopes: Set<string>[] = [];
  const ancestors: AstNode[] = [];
  let functionDepth = 0;
  const shadowed = (name: string): boolean => scopes.some((scope) => scope.has(name));
  const step = (node: AstNode): void => {
    const isFunction = FUNCTION_TYPES.has(node.type);
    if (isFunction) {
      const bound = new Set<string>();
      for (const parameter of node.params ?? []) patternNames(parameter, bound);
      if (node.id?.name) bound.add(node.id.name);
      if (node.body?.type === "BlockStatement") scopeDeclaredNames(node.body, bound);
      scopes.push(bound);
      if (NON_ARROW_FUNCTION_TYPES.has(node.type)) functionDepth += 1;
    }
    visit(node, {
      parent: ancestors.at(-1) ?? null,
      ancestors,
      shadowed,
      functionDepth,
    });
    ancestors.push(node);
    for (const child of childNodes(node)) step(child);
    ancestors.pop();
    if (isFunction) {
      scopes.pop();
      if (NON_ARROW_FUNCTION_TYPES.has(node.type)) functionDepth -= 1;
    }
  };
  step(root);
}

function lineOf(node: AstNode, lineOffset: number): number {
  return lineOffset + (node.loc?.start.line ?? 1);
}

function propertyKeyName(node: AstNode): string | null {
  if (node.computed) return node.key?.type === "StringLiteral" ? node.key.value : null;
  if (node.key?.type === "Identifier") return node.key.name;
  if (node.key?.type === "StringLiteral") return node.key.value;
  return null;
}

// ---------------------------------------------------------------------------
// Emit-Literale (R1)
// ---------------------------------------------------------------------------

export function emittedEvents(parsed: ParsedArtifact): Set<string> {
  const events = new Set<string>();
  const addString = (node: AstNode | undefined): void => {
    if (node?.type === "StringLiteral" && typeof node.value === "string") events.add(node.value);
  };
  for (const block of parsed.blocks) {
    walk(block.program, (node) => {
      if (node.type === "CallExpression") {
        const callee = node.callee;
        const calleeName =
          callee?.type === "Identifier"
            ? callee.name
            : callee?.type === "MemberExpression" && !callee.computed
              ? (callee.property?.name ?? null)
              : null;
        if (calleeName === "emit" || calleeName === "$emit") addString(node.arguments?.[0]);
        if (calleeName === "defineEmits") {
          const first = node.arguments?.[0];
          if (first?.type === "ArrayExpression") {
            for (const element of first.elements ?? []) addString(element);
          }
          const typeParameters = node.typeParameters ?? node.typeArguments;
          if (typeParameters) {
            walk(typeParameters, (typeNode) => {
              if (
                typeNode.type === "TSPropertySignature" ||
                typeNode.type === "TSMethodSignature"
              ) {
                const name = propertyKeyName(typeNode);
                if (name) events.add(name);
              }
              if (typeNode.type === "TSLiteralType") addString(typeNode.literal);
            });
          }
        }
      }
      if (node.type === "ObjectProperty" && propertyKeyName(node) === "emits") {
        const value = node.value;
        if (value?.type === "ArrayExpression") {
          for (const element of value.elements ?? []) addString(element);
        }
        if (value?.type === "ObjectExpression") {
          for (const property of value.properties ?? []) {
            const name = propertyKeyName(property);
            if (name) events.add(name);
          }
        }
      }
    });
  }
  return events;
}

// ---------------------------------------------------------------------------
// Analysebereiche für script setup / setup() / Composables (R2, R3)
// ---------------------------------------------------------------------------

interface SetupRegion {
  root: AstNode;
  statements: AstNode[];
  lineOffset: number;
}

function setupFunctionBodies(program: AstNode): AstNode[] {
  const bodies: AstNode[] = [];
  walk(program, (node) => {
    if (node.type === "ObjectMethod" && propertyKeyName(node) === "setup") {
      if (node.body?.type === "BlockStatement") bodies.push(node.body);
    }
    if (
      node.type === "ObjectProperty" &&
      propertyKeyName(node) === "setup" &&
      FUNCTION_TYPES.has(node.value?.type ?? "") &&
      node.value.body?.type === "BlockStatement"
    ) {
      bodies.push(node.value.body);
    }
  });
  return bodies;
}

// ---------------------------------------------------------------------------
// this in setup (R3)
// ---------------------------------------------------------------------------

export function thisInSetupOccurrences(parsed: ParsedArtifact): AstHit[] {
  const hits: AstHit[] = [];
  for (const block of parsed.blocks) {
    const regions: SetupRegion[] = [];
    if (block.kind === "SETUP") {
      regions.push({
        root: block.program,
        statements: block.program.body ?? [],
        lineOffset: block.lineOffset,
      });
    } else {
      for (const body of setupFunctionBodies(block.program)) {
        regions.push({ root: body, statements: body.body ?? [], lineOffset: block.lineOffset });
      }
    }
    for (const region of regions) {
      walk(region.root, (node, context) => {
        if (node.type !== "ThisExpression" || context.functionDepth !== 0) return;
        hits.push({
          line: lineOf(node, region.lineOffset),
          detail: "this ohne Komponenteninstanz im setup-Kontext",
        });
      });
    }
  }
  return dedupeHits(hits);
}

// ---------------------------------------------------------------------------
// Entfernte Vue-2-Instanz-APIs (R4)
// ---------------------------------------------------------------------------

export function removedInstanceApiOccurrences(parsed: ParsedArtifact, api: string): AstHit[] {
  const hits: AstHit[] = [];
  const record = (node: AstNode, block: ScriptBlock): void => {
    hits.push({ line: lineOf(node, block.lineOffset), detail: `Zugriff auf ${api}` });
  };
  for (const block of parsed.blocks) {
    walk(block.program, (node) => {
      if (api === "new Vue") {
        if (
          node.type === "NewExpression" &&
          node.callee?.type === "Identifier" &&
          node.callee.name === "Vue"
        ) {
          record(node, block);
        }
        return;
      }
      if (api === "filters") {
        if (
          (node.type === "ObjectProperty" || node.type === "ObjectMethod") &&
          propertyKeyName(node) === "filters" &&
          node.value?.type === "ObjectExpression"
        ) {
          record(node, block);
        }
        return;
      }
      if (node.type !== "MemberExpression" || node.computed) return;
      const property = node.property?.name ?? null;
      if (!property) return;
      if (api.startsWith("Vue.")) {
        if (
          node.object?.type === "Identifier" &&
          node.object.name === "Vue" &&
          `Vue.${property}` === api
        ) {
          record(node, block);
        }
        return;
      }
      if (property === api) record(node, block);
    });
  }
  return dedupeHits(hits);
}

// ---------------------------------------------------------------------------
// Fehlendes Import-/Top-Level-Binding (R5)
// ---------------------------------------------------------------------------

export const SFC_COMPILER_MACROS = new Set([
  "defineProps",
  "defineEmits",
  "defineExpose",
  "withDefaults",
  "defineModel",
  "defineOptions",
  "defineSlots",
]);

export const AMBIENT_GLOBALS = new Set([
  "window",
  "document",
  "globalThis",
  "console",
  "process",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "queueMicrotask",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "fetch",
  "navigator",
  "location",
  "history",
  "localStorage",
  "sessionStorage",
  "URL",
  "URLSearchParams",
  "Event",
  "CustomEvent",
  "Promise",
  "Symbol",
  "Math",
  "JSON",
  "Date",
  "Array",
  "Object",
  "String",
  "Number",
  "Boolean",
  "Error",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "RegExp",
  "Intl",
  "require",
  "module",
  "exports",
  "__dirname",
  "__filename",
  "Buffer",
  "structuredClone",
  "ResizeObserver",
  "IntersectionObserver",
  "MutationObserver",
  "matchMedia",
  "getComputedStyle",
  "requestIdleCallback",
  "alert",
  "confirm",
  "prompt",
  "crypto",
  "performance",
  "AbortController",
  "XMLHttpRequest",
  "WebSocket",
  "FormData",
  "FileReader",
  "Blob",
  "File",
  "Headers",
  "Request",
  "Response",
  "DOMParser",
  "Image",
  "Node",
  "Element",
  "HTMLElement",
  "SVGElement",
  "MouseEvent",
  "KeyboardEvent",
  "PointerEvent",
]);

const TYPE_ANCESTOR_TYPES = new Set([
  "TSTypeReference",
  "TSTypeAnnotation",
  "TSTypeAliasDeclaration",
  "TSInterfaceDeclaration",
  "TSTypeParameterDeclaration",
  "TSTypeParameterInstantiation",
  "TSQualifiedName",
  "TSTypeQuery",
]);

function boundNames(parsed: ParsedArtifact): Set<string> {
  const names = new Set<string>();
  for (const block of parsed.blocks) {
    walk(block.program, (node) => {
      if (node.type === "ImportDeclaration") {
        for (const specifier of node.specifiers ?? []) patternNames(specifier.local, names);
      }
      if (node.type === "VariableDeclarator") patternNames(node.id, names);
      if (
        (node.type === "FunctionDeclaration" ||
          node.type === "ClassDeclaration" ||
          node.type === "FunctionExpression" ||
          node.type === "ClassExpression") &&
        node.id
      ) {
        names.add(node.id.name);
      }
      if (FUNCTION_TYPES.has(node.type)) {
        for (const parameter of node.params ?? []) patternNames(parameter, names);
      }
      if (node.type === "CatchClause") patternNames(node.param, names);
    });
  }
  return names;
}

export function unboundIdentifierOccurrences(parsed: ParsedArtifact, name: string): AstHit[] {
  if (SFC_COMPILER_MACROS.has(name) || AMBIENT_GLOBALS.has(name)) return [];
  if (boundNames(parsed).has(name)) return [];
  const hits: AstHit[] = [];
  for (const block of parsed.blocks) {
    walk(block.program, (node, context) => {
      if (node.type !== "Identifier" || node.name !== name) return;
      const parent = context.parent;
      if (!parent) return;
      if (parent.type === "MemberExpression" && parent.property === node && !parent.computed)
        return;
      if (
        (parent.type === "ObjectProperty" || parent.type === "ObjectMethod") &&
        parent.key === node &&
        !parent.computed
      ) {
        return;
      }
      if (
        parent.type === "ImportSpecifier" ||
        parent.type === "ImportDefaultSpecifier" ||
        parent.type === "ImportNamespaceSpecifier" ||
        parent.type === "ExportSpecifier" ||
        parent.type === "LabeledStatement" ||
        parent.type === "BreakStatement" ||
        parent.type === "ContinueStatement" ||
        parent.type === "JSXAttribute"
      ) {
        return;
      }
      if (context.ancestors.some((ancestor) => TYPE_ANCESTOR_TYPES.has(ancestor.type))) return;
      hits.push({
        line: lineOf(node, block.lineOffset),
        detail: `Referenz auf ${name} ohne Import- oder Top-Level-Bindung`,
      });
    });
  }
  return dedupeHits(hits);
}

// ---------------------------------------------------------------------------
// Legacy-React-Root-API (R6)
// ---------------------------------------------------------------------------

export function legacyReactRootCalls(parsed: ParsedArtifact): AstHit[] {
  const hits: AstHit[] = [];
  for (const block of parsed.blocks) {
    const namespaces = new Set<string>(["ReactDOM"]);
    const direct = new Set<string>();
    walk(block.program, (node) => {
      if (node.type !== "ImportDeclaration" || node.source?.value !== "react-dom") return;
      for (const specifier of node.specifiers ?? []) {
        if (
          specifier.type === "ImportDefaultSpecifier" ||
          specifier.type === "ImportNamespaceSpecifier"
        ) {
          namespaces.add(specifier.local.name);
        } else if (
          specifier.type === "ImportSpecifier" &&
          ["render", "hydrate"].includes(specifier.imported?.name ?? specifier.imported?.value)
        ) {
          direct.add(specifier.local.name);
        }
      }
    });
    walk(block.program, (node) => {
      if (node.type !== "CallExpression") return;
      const callee = node.callee;
      if (callee?.type === "Identifier" && direct.has(callee.name)) {
        hits.push({
          line: lineOf(node, block.lineOffset),
          detail: `Aufruf von ${callee.name} aus react-dom`,
        });
        return;
      }
      if (
        callee?.type === "MemberExpression" &&
        !callee.computed &&
        callee.object?.type === "Identifier" &&
        namespaces.has(callee.object.name) &&
        ["render", "hydrate"].includes(callee.property?.name ?? "")
      ) {
        hits.push({
          line: lineOf(node, block.lineOffset),
          detail: `Aufruf von ${callee.object.name}.${callee.property.name}`,
        });
      }
    });
  }
  return dedupeHits(hits);
}

// ---------------------------------------------------------------------------
// Template-Analyse (Vue-SFC)
// ---------------------------------------------------------------------------

const TEMPLATE_ELEMENT = 1;
const TEMPLATE_INTERPOLATION = 5;
const TEMPLATE_ATTRIBUTE = 6;
const TEMPLATE_DIRECTIVE = 7;

function walkTemplate(
  node: TemplateNode | null,
  visit: (node: TemplateNode, parent: TemplateNode | null) => void,
  parent: TemplateNode | null = null,
): void {
  if (!node) return;
  visit(node, parent);
  if (node.type === TEMPLATE_ELEMENT) {
    for (const prop of node.props ?? []) visit(prop, node);
  }
  for (const child of node.children ?? []) walkTemplate(child, visit, node);
}

export interface TemplateExpression {
  content: string;
  line: number;
  owner: TemplateNode | null;
}

export function templateExpressions(parsed: ParsedArtifact): TemplateExpression[] {
  const expressions: TemplateExpression[] = [];
  walkTemplate(parsed.templateAst, (node, parent) => {
    if (node.type === TEMPLATE_INTERPOLATION && node.content?.content) {
      expressions.push({
        content: node.content.content,
        line: node.loc?.start.line ?? 1,
        owner: parent,
      });
    }
    if (node.type === TEMPLATE_DIRECTIVE && node.exp?.content) {
      expressions.push({
        content: node.exp.content,
        line: node.loc?.start.line ?? 1,
        owner: parent,
      });
    }
  });
  return expressions;
}

function parseTemplateExpression(content: string): AstNode | null {
  try {
    return parseExpression(content, { plugins: ["typescript"] }) as unknown as AstNode;
  } catch {
    return null;
  }
}

/** d: alte Slot-Syntax `slot-scope` / `slot="…"`. */
export function templateLegacySlotAttributes(parsed: ParsedArtifact): AstHit[] {
  const hits: AstHit[] = [];
  walkTemplate(parsed.templateAst, (node) => {
    if (node.type !== TEMPLATE_ATTRIBUTE) return;
    if (node.name !== "slot-scope" && node.name !== "slot" && node.name !== "scope") return;
    hits.push({ line: node.loc?.start.line ?? 1, detail: `Attribut ${node.name}` });
  });
  return dedupeHits(hits);
}

export const REMOVED_TEMPLATE_INSTANCE_PROPERTIES = ["$listeners", "$scopedSlots", "$children"];

/** e: entfernte Instanzeigenschaften in Template-Ausdruecken. */
export function templateRemovedInstanceProperties(parsed: ParsedArtifact): AstHit[] {
  const hits: AstHit[] = [];
  for (const expression of templateExpressions(parsed)) {
    for (const property of REMOVED_TEMPLATE_INSTANCE_PROPERTIES) {
      if (
        new RegExp(`(?<![\\w$])${property.replace("$", "\\$")}(?![\\w$])`).test(expression.content)
      ) {
        hits.push({
          line: expression.line,
          detail: `${property} in "${expression.content.trim()}"`,
        });
      }
    }
  }
  return dedupeHits(hits);
}

const REF_FACTORIES = new Set(["ref", "shallowRef", "computed", "toRef"]);

function refFactoryName(node: AstNode | null | undefined): string | null {
  if (node?.type !== "CallExpression") return null;
  const callee = node.callee;
  if (callee?.type === "Identifier") return callee.name;
  if (callee?.type === "MemberExpression" && !callee.computed) return callee.property?.name ?? null;
  return null;
}

const VALUE_FREE_LITERALS = new Set([
  "ArrayExpression",
  "StringLiteral",
  "NumericLiteral",
  "BooleanLiteral",
  "NullLiteral",
  "BigIntLiteral",
  "TemplateLiteral",
  "RegExpLiteral",
]);

/**
 * Nach dem Auto-Unwrapping ist `x.value` im Template nur dann sicher falsch, wenn der Ref-Inhalt
 * nachweislich keinen eigenen `value`-Schluessel traegt. Undurchsichtige Initialisierungen
 * (Funktionsaufrufe, Bezeichner) bleiben deshalb aussen vor.
 */
function refPayloadIsValueFree(init: AstNode): boolean {
  const argument = (init.arguments ?? [])[0];
  if (!argument) return true;
  if (VALUE_FREE_LITERALS.has(argument.type)) return true;
  if (
    argument.type === "UnaryExpression" &&
    VALUE_FREE_LITERALS.has(argument.argument?.type ?? "")
  ) {
    return true;
  }
  if (argument.type === "ObjectExpression") {
    return !(argument.properties ?? []).some(
      (property: AstNode) =>
        (property.type === "ObjectProperty" || property.type === "ObjectMethod") &&
        propertyKeyName(property) === "value",
    );
  }
  return false;
}

function topLevelRefNames(statements: AstNode[], requireValueFree = false): Set<string> {
  const names = new Set<string>();
  for (const statement of statements) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration") continue;
    if (declaration.kind !== "const" && declaration.kind !== "let") continue;
    for (const declarator of declaration.declarations ?? []) {
      if (declarator.id?.type !== "Identifier") continue;
      const factory = refFactoryName(declarator.init);
      if (!factory || !REF_FACTORIES.has(factory)) continue;
      if (requireValueFree && !refPayloadIsValueFree(declarator.init)) continue;
      names.add(declarator.id.name);
    }
  }
  return names;
}

/**
 * Im Template sichtbare Ref-Bindungen: Top-Level-Refs aus `<script setup>` sowie die von
 * `setup()` zurueckgegebenen Refs. Beide werden beim Rendern automatisch entpackt.
 */
export function templateRefBindings(parsed: ParsedArtifact, requireValueFree = false): Set<string> {
  const names = new Set<string>();
  for (const block of parsed.blocks) {
    if (block.kind === "SETUP") {
      for (const name of topLevelRefNames(block.program.body ?? [], requireValueFree)) {
        names.add(name);
      }
      continue;
    }
    for (const body of setupFunctionBodies(block.program)) {
      const local = topLevelRefNames(body.body ?? [], requireValueFree);
      for (const statement of body.body ?? []) {
        if (
          statement.type !== "ReturnStatement" ||
          statement.argument?.type !== "ObjectExpression"
        ) {
          continue;
        }
        for (const property of statement.argument.properties ?? []) {
          if (property.type !== "ObjectProperty") continue;
          const exposed = propertyKeyName(property);
          const value = property.value;
          if (!exposed || value?.type !== "Identifier") continue;
          if (local.has(value.name)) names.add(exposed);
        }
      }
    }
  }
  return names;
}

/** f: `.value` im Template, obwohl das Auto-Unwrapping den Wert bereits liefert. */
export function templateRefValueAccess(parsed: ParsedArtifact): AstHit[] {
  const bindings = templateRefBindings(parsed, true);
  if (bindings.size === 0) return [];
  const hits: AstHit[] = [];
  for (const expression of templateExpressions(parsed)) {
    const ast = parseTemplateExpression(expression.content);
    if (!ast) continue;
    walk(ast, (node) => {
      if (
        node.type !== "MemberExpression" ||
        node.computed ||
        node.property?.name !== "value" ||
        node.object?.type !== "Identifier" ||
        !bindings.has(node.object.name)
      ) {
        return;
      }
      hits.push({
        line: expression.line,
        detail: `${node.object.name}.value im Template trotz Auto-Unwrapping`,
      });
    });
  }
  return dedupeHits(hits);
}

function dedupeHits(hits: AstHit[]): AstHit[] {
  const unique = new Map<string, AstHit>();
  for (const hit of hits) unique.set(`${hit.line}\u0000${hit.detail}`, hit);
  return [...unique.values()].sort((left, right) => left.line - right.line);
}
