/**
 * Statische Testcode-Muster des Synth-Ports (nur auf Anforderung, wie `matcher-fehlt`): Formen,
 * an denen ein portierter Zusatztest unabhängig von der Lösung scheitert oder die Zielschnittstelle
 * verfehlt. Alle Prüfungen laufen auf maskiertem Code und sind bewusst eng gefasst; im Zweifel
 * kein Treffer.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  maskCommentsAndStrings,
  matchingBracket,
  splitTopLevel,
  stringLiterals,
} from "./code-mask.js";
import type { OptionalTestcodeMuster, OptionalTestcodeSignature } from "./testcode-signatures.js";
import { listTestCases } from "../../version-harness/src/test-synthesis/prune.js";

const IDENT = String.raw`[A-Za-z_$][\w$]*`;
const IDENT_CHAR = /[\w$]/;

interface Masked {
  code: string;
  masked: string;
}

function maskedOf(code: string): Masked {
  return { code, masked: maskCommentsAndStrings(code) };
}

function lineOf(code: string, index: number): number {
  return code.slice(0, index).split("\n").length;
}

function firstCodeIndex(masked: string, start: number, end: number): number {
  for (let index = start; index < end; index++) if (!/\s/.test(masked[index])) return index;
  return -1;
}

function escapeName(name: string): string {
  return name.replace(/\$/g, "\\$");
}

/** Position eines Schlüssels auf oberster Ebene des Objektliterals bei `open`, sonst -1. */
function topLevelKey({ code, masked }: Masked, open: number, key: string): number {
  const close = matchingBracket(masked, open);
  if (close < 0 || masked[open] !== "{") return -1;
  const pattern = new RegExp(String.raw`^\s*(?:${key}|(['"])${key}\1)\s*(?::|$)`);
  for (const [start, end] of splitTopLevel(masked, open + 1, close)) {
    if (!pattern.test(code.slice(start, end))) continue;
    return firstCodeIndex(masked, start, end);
  }
  return -1;
}

/** Öffnende Klammern der Objektliteral-Werte der genannten Schlüssel auf oberster Ebene. */
function topLevelObjectValues({ code, masked }: Masked, open: number, keys: string): number[] {
  const close = matchingBracket(masked, open);
  if (close < 0 || masked[open] !== "{") return [];
  const pattern = new RegExp(String.raw`^\s*(?:${keys})\s*:\s*\{`);
  const found: number[] = [];
  for (const [start, end] of splitTopLevel(masked, open + 1, close)) {
    const match = pattern.exec(code.slice(start, end));
    if (match) found.push(start + match[0].length - 1);
  }
  return found;
}

function childrenPropIndices(source: Masked): number[] {
  const { masked } = source;
  const hits: number[] = [];
  for (const match of masked.matchAll(/(?<![\w$.])(?:mount|shallowMount|render)\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const close = matchingBracket(masked, open);
    if (close < 0) continue;
    const options = splitTopLevel(masked, open + 1, close)[1];
    if (!options) continue;
    const optionsOpen = firstCodeIndex(masked, options[0], options[1]);
    if (optionsOpen < 0 || masked[optionsOpen] !== "{") continue;
    for (const props of topLevelObjectValues(source, optionsOpen, "props|propsData")) {
      const key = topLevelKey(source, props, "children");
      if (key >= 0) hits.push(key);
    }
  }
  for (const match of masked.matchAll(/(?<![\w$.])h\s*\(\s*[A-Z][\w$.]*\s*,\s*\{/g)) {
    const key = topLevelKey(source, match.index + match[0].length - 1, "children");
    if (key >= 0) hits.push(key);
  }
  return hits.sort((left, right) => left - right);
}

/**
 * `children-als-prop` (Vue-Ziel): React-`children` als Prop `children` in den Mount-Optionen oder
 * im Props-Objekt von `h(Komponente, {…})`. Übergibt ein Referenzport des Seals `children` selbst
 * als Prop, ist das die belegte Zielschnittstelle und kein Treffer.
 */
export function childrenAlsProp(
  code: string,
  referenzports: readonly string[] = [],
): OptionalTestcodeMuster[] {
  const hits = childrenPropIndices(maskedOf(code));
  if (!hits.length) return [];
  if (referenzports.some((port) => childrenPropIndices(maskedOf(port)).length > 0)) return [];
  return hits.map((index) => ({
    signature: "children-als-prop",
    line: lineOf(code, index),
    hinweis:
      "React-`children` als Prop `children` übergeben; im Vue-Ziel ist das der Default-Slot " +
      "(`slots: { default: … }` bzw. drittes Argument von `h`).",
  }));
}

function matchingOpenBackward(masked: string, close: number): number {
  const pairs: Record<string, string> = { ")": "(", "]": "[" };
  const open = pairs[masked[close]];
  if (!open) return -1;
  let depth = 0;
  for (let index = close; index >= 0; index--) {
    const char = masked[index];
    if (char === ")" || char === "]" || char === "}") depth++;
    else if (char === "(" || char === "[" || char === "{") {
      depth--;
      if (depth === 0) return char === open ? index : -1;
    }
  }
  return -1;
}

interface ChainRoot {
  root: string;
  start: number;
  /** Glieder zwischen Wurzel und Kettenende (Aufrufe, Indexzugriffe, Eigenschaften). */
  links: number;
}

/** Wurzelbezeichner der Zugriffskette, die bei `end` (exklusiv) endet: `a.b(c)[0]!` → `a`. */
export function chainRoot(masked: string, end: number): ChainRoot | null {
  let index = end - 1;
  let links = 0;
  for (;;) {
    while (index >= 0 && /\s/.test(masked[index])) index--;
    if (index < 0) return null;
    const char = masked[index];
    if (char === "!") {
      index--;
      continue;
    }
    if (char === ")" || char === "]") {
      const open = matchingOpenBackward(masked, index);
      if (open < 0) return null;
      index = open - 1;
      links++;
      continue;
    }
    if (!IDENT_CHAR.test(char)) return null;
    let start = index;
    while (start > 0 && IDENT_CHAR.test(masked[start - 1])) start--;
    const name = masked.slice(start, index + 1);
    let before = start - 1;
    while (before >= 0 && /\s/.test(masked[before])) before--;
    if (before >= 0 && masked[before] === ".") {
      index = masked[before - 1] === "?" ? before - 2 : before - 1;
      links++;
      continue;
    }
    return /^[A-Za-z_$]/.test(name) ? { root: name, start, links } : null;
  }
}

/** `mount`/`shallowMount` und lokale Helfer, die unmittelbar einen Mount-Wrapper zurückgeben. */
export function mountHelpers(masked: string): Set<string> {
  const helpers = new Set<string>(["mount", "shallowMount"]);
  const returnsMount = /\breturn\s+(?:await\s+)?(?:mount|shallowMount)\s*[(<]/;
  const mountExpression = /^\s*(?:await\s+)?(?:mount|shallowMount)\s*[(<]/;
  const bodyReturnsMount = (from: number): boolean => {
    const open = masked.indexOf("{", from);
    if (open < 0 || masked.slice(from, open).trim() !== "") return false;
    const close = matchingBracket(masked, open);
    return close > 0 && returnsMount.test(masked.slice(open, close));
  };
  for (const match of masked.matchAll(new RegExp(String.raw`\bfunction\s+(${IDENT})\s*\(`, "g"))) {
    const params = matchingBracket(masked, match.index + match[0].length - 1);
    if (params < 0) continue;
    const returnType = /^\s*(?::[^{=;]+)?/.exec(masked.slice(params + 1))![0].length;
    if (bodyReturnsMount(params + 1 + returnType)) helpers.add(match[1]);
  }
  const arrow = new RegExp(String.raw`\b(?:const|let|var)\s+(${IDENT})\s*=\s*(?:async\s*)?\(`, "g");
  for (const match of masked.matchAll(arrow)) {
    const params = matchingBracket(masked, match.index + match[0].length - 1);
    if (params < 0) continue;
    const head = /^\s*(?::[^=;{]+)?=>/.exec(masked.slice(params + 1));
    if (!head) continue;
    const body = params + 1 + head[0].length;
    if (mountExpression.test(masked.slice(body, body + 80)) || bodyReturnsMount(body))
      helpers.add(match[1]);
  }
  return helpers;
}

/** Bezeichner, denen ein Mount-Wrapper zugewiesen wird (`const w = mount(…)`, `w = helper(…)`). */
export function mountWrappers(masked: string, helpers: ReadonlySet<string>): Set<string> {
  const wrappers = new Set<string>();
  const assigned = new RegExp(
    String.raw`(?<![\w$.])(${IDENT})\s*(?::\s*[\w$.<>\[\], |]+?)?\s*=\s*(?:await\s+)?(?:${[...helpers].map(escapeName).join("|")})\s*[(<]`,
    "g",
  );
  for (const match of masked.matchAll(assigned)) wrappers.add(match[1]);
  return wrappers;
}

const WRAPPER_METHODS = ["text", "classes", "isVisible", "find", "attributes", "exists"];

/**
 * `element-abfrage` (Vue-Ziel): `wrapper.element.querySelector(All)(…)` unmittelbar auf einem
 * Mount-Wrapper (anders als RTL-`container` ist `wrapper.element` die Wurzel selbst und wird nicht
 * mitgesucht) sowie Wrapper-Methoden auf `.element` einer Kette, die bei einem Mount-Wrapper
 * beginnt (DOM-Elemente kennen sie nicht). Fragt ein Referenzport des Seals selbst über
 * `wrapper.element.querySelector(All)` ab, ist das die belegte Konvention und kein Treffer.
 */
export function elementAbfrage(
  code: string,
  referenzports: readonly string[] = [],
): OptionalTestcodeMuster[] {
  const hits = elementAbfragen(code);
  if (!hits.some((hit) => hit.query)) return hits.map(({ query: _query, ...hit }) => hit);
  const belegt = referenzports.some((port) => elementAbfragen(port).some((hit) => hit.query));
  return hits.filter((hit) => !(belegt && hit.query)).map(({ query: _query, ...hit }) => hit);
}

function elementAbfragen(code: string): Array<OptionalTestcodeMuster & { query: boolean }> {
  const masked = maskCommentsAndStrings(code);
  const helpers = mountHelpers(masked);
  const wrappers = mountWrappers(masked, helpers);
  const hits: Array<OptionalTestcodeMuster & { query: boolean }> = [];
  const access = new RegExp(
    String.raw`\.\s*element\s*\.\s*(querySelectorAll|querySelector|${WRAPPER_METHODS.join("|")})\s*\(`,
    "g",
  );
  for (const match of masked.matchAll(access)) {
    const chain = chainRoot(masked, match.index);
    if (!chain || !(wrappers.has(chain.root) || helpers.has(chain.root))) continue;
    const method = match[1];
    const query = method.startsWith("querySelector");
    if (query && (chain.links > 0 || !wrappers.has(chain.root))) continue;
    hits.push({
      query,
      signature: "element-abfrage",
      line: lineOf(code, match.index),
      hinweis: query
        ? `\`${chain.root}.element.${method}(X)\` sucht die Wurzel nicht mit (RTL-\`container\` ` +
          `ist ihr Elternelement); \`${chain.root}.${method === "querySelector" ? "find" : "findAll"}(X)\` verwenden.`
        : `\`.element.${method}(…)\`: \`${method}\` ist eine Wrapper-Methode und kein Member des ` +
          `DOM-Elements; auf dem Wrapper aufrufen.`,
    });
  }
  return hits;
}

const TEST_UTILITIES = new Set(["act", "render", "renderHook", "fireEvent", "waitFor", "screen"]);
const RUNNER_PACKAGES = new Set(["vitest", "@jest/globals", "jest"]);

/**
 * `test-utility-fremdimport` (React-Ziel): `act`, `render`, `renderHook`, `fireEvent`, `waitFor`
 * oder `screen` aus dem Runner-Paket importiert; dort gibt es diese Exporte nicht.
 */
export function testUtilityFremdimport(code: string): OptionalTestcodeMuster[] {
  const masked = maskCommentsAndStrings(code);
  const hits: OptionalTestcodeMuster[] = [];
  const statement = new RegExp(
    String.raw`\bimport\s+(type\s+)?(?:${IDENT}\s*,\s*)?\{([^}]*)\}\s*from\s*(['"])`,
    "g",
  );
  for (const match of masked.matchAll(statement)) {
    if (match[1]) continue;
    const quote = match.index + match[0].length - 1;
    const end = masked.indexOf(match[3], quote + 1);
    if (end < 0) continue;
    const source = code.slice(quote + 1, end);
    if (!RUNNER_PACKAGES.has(source)) continue;
    const names = match[2]
      .split(",")
      .map((specifier) => specifier.trim())
      .filter((specifier) => specifier && !/^type\s/.test(specifier))
      .map((specifier) => specifier.split(/\s+as\s+/)[0].trim())
      .filter((name) => TEST_UTILITIES.has(name));
    if (!names.length) continue;
    hits.push({
      signature: "test-utility-fremdimport",
      line: lineOf(code, match.index),
      hinweis:
        `${names.map((name) => `\`${name}\``).join(", ")} aus '${source}' importiert; dieses Paket ` +
        `exportiert sie nicht. Aus '@testing-library/react' importieren (bzw. wie in den Referenzports).`,
    });
  }
  return hits;
}

/** Ereignisse, die nativ nicht aufsteigen; für sie sagt ein fehlendes `bubbles` nichts aus. */
const NON_BUBBLING_EVENTS = new Set(
  (
    "focus blur mouseenter mouseleave pointerenter pointerleave scroll scrollend load error abort " +
    "resize toggle cancel close invalid loadstart loadeddata loadedmetadata canplay canplaythrough " +
    "play playing pause ended timeupdate volumechange waiting seeking seeked stalled suspend emptied " +
    "durationchange ratechange progress"
  ).split(" "),
);
const RTL_ORIGIN =
  /(?<![\w$])(?:container|baseElement)\b|(?<![.\w$])screen\b|\b(?:get|query)(?:All)?By[A-Z]\w*\s*\(/;

/** Position hinter dem `=` der letzten Deklaration von `name` vor `before`, sonst -1. */
function lastDeclaration(masked: string, name: string, before: number): number {
  const declaration = new RegExp(
    String.raw`\b(?:const|let|var)\s+${escapeName(name)}\s*(?::[^=;\n]+)?=\s*`,
    "g",
  );
  let found = -1;
  for (const match of masked.matchAll(declaration))
    if (match.index < before) found = match.index + match[0].length;
  return found;
}

function fromRtlQuery(masked: string, dispatchDot: number): boolean {
  const chain = chainRoot(masked, dispatchDot);
  if (!chain) return false;
  if (RTL_ORIGIN.test(masked.slice(chain.start, dispatchDot))) return true;
  if (chain.links > 0) return false;
  const init = lastDeclaration(masked, chain.root, chain.start);
  if (init < 0) return false;
  const end = masked.slice(init).search(/[;\n]/);
  return RTL_ORIGIN.test(masked.slice(init, end < 0 ? masked.length : init + end));
}

/**
 * `dispatch-ohne-bubbles` (React-Ziel): `dispatchEvent(new <X>Event(typ, …))` ohne `bubbles: true`
 * auf einem über RTL gefundenen Element. React hängt seine Handler an die Wurzel; ohne Aufsteigen
 * erreicht das Ereignis sie nicht. Nativ nicht aufsteigende Ereignistypen und Empfänger, die der
 * Test selbst erzeugt (`document.createElement`, `window`, `document`), bleiben außen vor.
 */
export function dispatchOhneBubbles(code: string): OptionalTestcodeMuster[] {
  const masked = maskCommentsAndStrings(code);
  const hits: OptionalTestcodeMuster[] = [];
  const constructor = /^\s*new\s+([A-Za-z]*Event)\s*\(/;
  const identifier = new RegExp(String.raw`^\s*${IDENT}\s*$`);
  for (const match of masked.matchAll(/\.\s*dispatchEvent\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const close = matchingBracket(masked, open);
    if (close < 0) continue;
    const argument = masked.slice(open + 1, close);
    let constructorAt = open + 1;
    let call = constructor.exec(argument);
    if (!call && identifier.test(argument)) {
      constructorAt = lastDeclaration(masked, argument.trim(), match.index);
      if (constructorAt < 0) continue;
      call = constructor.exec(masked.slice(constructorAt, constructorAt + 200));
    }
    if (!call) continue;
    const callOpen = constructorAt + call[0].length - 1;
    const callClose = matchingBracket(masked, callOpen);
    if (callClose < 0) continue;
    const args = splitTopLevel(masked, callOpen + 1, callClose);
    if (!args.length) continue;
    const type = /^\s*(['"`])([\w:.-]+)\1\s*$/.exec(code.slice(args[0][0], args[0][1]))?.[2];
    if (!type || NON_BUBBLING_EVENTS.has(type.toLowerCase())) continue;
    if (args[1]) {
      const options = masked.slice(args[1][0], args[1][1]);
      const literal = /^\s*\{/.test(options) && !options.includes("...");
      const bubbling = /\bbubbles\b/.test(options) && !/\bbubbles\s*:\s*false\b/.test(options);
      if (!literal || bubbling) continue;
    }
    if (!fromRtlQuery(masked, match.index)) continue;
    hits.push({
      signature: "dispatch-ohne-bubbles",
      line: lineOf(code, match.index),
      hinweis:
        `\`dispatchEvent(new ${call[1]}('${type}', …))\` ohne \`bubbles: true\` erreicht Reacts ` +
        `Handler an der Wurzel nicht; \`fireEvent\`/\`userEvent\` verwenden oder \`bubbles: true\` setzen.`,
    });
  }
  return hits;
}

/** Schlüsselbaum eines Objektliterals; `open`: weitere Schlüssel unbekannt (Spread, berechnet). */
export interface GlobalKeyTree {
  keys: Map<string, GlobalKeyTree | null>;
  open: boolean;
}

function skipParens(masked: string, start: number, end: number): number {
  let at = firstCodeIndex(masked, start, end);
  while (at >= 0 && masked[at] === "(") at = firstCodeIndex(masked, at + 1, end);
  return at;
}

function keyTree(source: Masked, open: number): GlobalKeyTree {
  const { code, masked } = source;
  const tree: GlobalKeyTree = { keys: new Map(), open: false };
  const close = matchingBracket(masked, open);
  if (close < 0) return { ...tree, open: true };
  const key = new RegExp(String.raw`^\s*(?:(['"])([^'"]+)\1|(${IDENT}))\s*(:|\(|$)`);
  for (const [start, end] of splitTopLevel(masked, open + 1, close)) {
    const raw = code.slice(start, end);
    if (!masked.slice(start, end).trim()) continue;
    const match = key.exec(raw);
    if (!match) {
      tree.open = true;
      continue;
    }
    let value: GlobalKeyTree | null = null;
    if (match[4] === ":") {
      const at = skipParens(masked, start + match[0].length, end);
      if (at >= 0 && masked[at] === "{") value = keyTree(source, at);
    }
    tree.keys.set(match[2] ?? match[3], value);
  }
  return tree;
}

export interface GlobalAssignment {
  name: string;
  index: number;
  /** Schlüsselbaum des zugewiesenen Werts, wenn er ein Objektliteral ist. */
  tree: GlobalKeyTree | null;
}

const GLOBAL_OBJECT = String.raw`(?:globalThis|global|window|self)`;

/**
 * Globale, die eine Datei setzt: `vi.stubGlobal('x', …)`, `globalThis.x = …` (auch `global`,
 * `window`, `self`, mit Typ-Cast) und `Object.defineProperty(window, 'x', { value: … })`.
 */
export function globalAssignments(code: string): GlobalAssignment[] {
  const source = maskedOf(code);
  const { masked } = source;
  const found: GlobalAssignment[] = [];
  const literalAt = (start: number, end: number): GlobalKeyTree | null => {
    const at = skipParens(masked, start, end);
    return at >= 0 && masked[at] === "{" ? keyTree(source, at) : null;
  };
  const stringAt = (start: number, end: number): string | null =>
    /^\s*(['"`])([\w$]+)\1\s*$/.exec(code.slice(start, end))?.[2] ?? null;

  for (const match of masked.matchAll(/\bstubGlobal\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const close = matchingBracket(masked, open);
    if (close < 0) continue;
    const args = splitTopLevel(masked, open + 1, close);
    const name = args[0] ? stringAt(args[0][0], args[0][1]) : null;
    if (!name) continue;
    found.push({
      name,
      index: match.index,
      tree: args[1] ? literalAt(args[1][0], args[1][1]) : null,
    });
  }
  const assignment = new RegExp(
    String.raw`(?:(?<![\w$.])${GLOBAL_OBJECT}|\(\s*${GLOBAL_OBJECT}\s+as\s+[^()]+\))\s*\.\s*(${IDENT})\s*=(?![=>])`,
    "g",
  );
  for (const match of masked.matchAll(assignment)) {
    const start = match.index + match[0].length;
    found.push({ name: match[1], index: match.index, tree: literalAt(start, masked.length) });
  }
  const globalObject = new RegExp(`^${GLOBAL_OBJECT}$`);
  for (const match of masked.matchAll(/\bObject\s*\.\s*defineProperty\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const close = matchingBracket(masked, open);
    if (close < 0) continue;
    const args = splitTopLevel(masked, open + 1, close);
    if (args.length < 3) continue;
    if (!globalObject.test(masked.slice(args[0][0], args[0][1]).trim())) continue;
    const name = stringAt(args[1][0], args[1][1]);
    const descriptor = firstCodeIndex(masked, args[2][0], args[2][1]);
    if (!name || descriptor < 0 || masked[descriptor] !== "{") continue;
    const value = topLevelObjectValues(source, descriptor, "value")[0];
    found.push({
      name,
      index: match.index,
      tree: value === undefined ? null : keyTree(source, value),
    });
  }
  return found.sort((left, right) => left.index - right.index);
}

const CONFIG_FILES = [
  "vitest.config.ts",
  "vitest.config.mts",
  "vitest.config.js",
  "vitest.config.mjs",
  "vite.config.ts",
  "vite.config.mts",
  "vite.config.js",
  "vite.config.mjs",
];

/** Globale mit Objektliteral-Wert, die die Setup-Dateien der Vitest-Konfiguration setzen. */
export function setupGlobals(scaffold: string): Map<string, GlobalKeyTree> {
  const globals = new Map<string, GlobalKeyTree>();
  for (const name of CONFIG_FILES) {
    const config = path.join(scaffold, name);
    if (!fs.existsSync(config)) continue;
    const list = /setupFiles\s*:\s*\[([^\]]*)\]/.exec(fs.readFileSync(config, "utf8"))?.[1] ?? "";
    for (const match of list.matchAll(/['"]([^'"]+)['"]/g)) {
      const file = path.join(scaffold, match[1]);
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
      for (const assignment of globalAssignments(fs.readFileSync(file, "utf8")))
        if (assignment.tree && !globals.has(assignment.name))
          globals.set(assignment.name, assignment.tree);
    }
  }
  return globals;
}

function missingKeys(setup: GlobalKeyTree, override: GlobalKeyTree, prefix = ""): string[] {
  if (override.open) return [];
  const missing: string[] = [];
  for (const [key, child] of setup.keys) {
    if (!override.keys.has(key)) {
      missing.push(prefix + key);
      continue;
    }
    const other = override.keys.get(key);
    if (child && other) missing.push(...missingKeys(child, other, `${prefix}${key}.`));
  }
  return missing;
}

/**
 * `setup-global-ueberschrieben`: Der Test überschreibt ein Global, das das Test-Setup des
 * Zielprojekts als Objekt stellt, mit einem Objektliteral, dem dort definierte Schlüssel fehlen.
 * Überschreibungen, deren Vollständigkeit sich nicht ablesen lässt (kein Objektliteral, Spread),
 * sind kein Treffer.
 */
export function setupGlobalUeberschrieben(
  code: string,
  setup: ReadonlyMap<string, GlobalKeyTree>,
): OptionalTestcodeMuster[] {
  if (!setup.size) return [];
  const hits: OptionalTestcodeMuster[] = [];
  for (const assignment of globalAssignments(code)) {
    const expected = setup.get(assignment.name);
    if (!expected || !assignment.tree) continue;
    const missing = missingKeys(expected, assignment.tree);
    if (!missing.length) continue;
    hits.push({
      signature: "setup-global-ueberschrieben",
      line: lineOf(code, assignment.index),
      hinweis:
        `Globales \`${assignment.name}\` stellt bereits das Test-Setup des Zielprojekts; die ` +
        `Überschreibung lässt dort definierte Schlüssel weg (${missing.join(", ")}). Mock des ` +
        `Setups verwenden oder alle seine Schlüssel erhalten.`,
    });
  }
  return hits;
}

/** Testblöcke mit eindeutigem, statischem Titel; nur sie lassen sich zwischen Quelltest und Port
 *  zuordnen. */
export function testsByTitle(code: string): Map<string, string> {
  const counts = new Map<string, number>();
  const cases = listTestCases(code);
  for (const test of cases)
    if (test.title !== null) counts.set(test.title, (counts.get(test.title) ?? 0) + 1);
  const unique = new Map<string, string>();
  for (const test of cases)
    if (test.title !== null && counts.get(test.title) === 1) unique.set(test.title, test.text);
  return unique;
}

const FIRE_CHANGE = /(?<![\w$.])fireEvent\s*\.\s*change\s*\(/g;
const NICHT_TEXTEINGABE = /select|option|checkbox|radio|switch|toggle/i;

/** Setzt der Testblock per `setValue` einen Wert auf eine Texteingabe, ohne `trigger('change')`? */
function setztTextwert(text: string): boolean {
  const masked = maskCommentsAndStrings(text);
  for (const match of masked.matchAll(/\.\s*trigger\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const close = matchingBracket(masked, open);
    if (close > 0 && /^\s*(['"`])change\1/.test(text.slice(open + 1, close))) return false;
  }
  for (const match of masked.matchAll(/\.\s*setValue\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const close = matchingBracket(masked, open);
    if (close < 0) continue;
    const argument = text.slice(open + 1, close).trim();
    if (!argument || /^(?:true|false)\b/.test(argument)) continue;
    const chain = chainRoot(masked, match.index);
    if (!chain) continue;
    let receiver = text.slice(chain.start, match.index);
    const init = lastDeclaration(masked, chain.root, chain.start);
    if (init >= 0) {
      const end = masked.slice(init).search(/[;\n]/);
      receiver += text.slice(init, end < 0 ? text.length : init + end);
    }
    // Nur Selektoren und Abfragemethoden zählen; der Komponentenname im Mount-Aufruf sagt nichts.
    const selectors = stringLiterals(receiver)
      .map((literal) => literal.value)
      .join(" ");
    if (!NICHT_TEXTEINGABE.test(selectors) && !/findComponent/.test(receiver)) return true;
  }
  return false;
}

/**
 * `setvalue-als-change` (React-Ziel): Der Quelltest setzt im selben Test (gleicher Titel) per
 * `setValue` einen Wert auf eine Texteingabe und löst kein `change` aus, der Port verwendet dafür
 * `fireEvent.change`. Vue-`setValue` löst auf Texteingaben `input` aus; ein Ziel, das wie die
 * Quelle auf `input` hört, erreicht `fireEvent.change` in React nur über `onChange`. Verwendet ein
 * Referenzport des Seals selbst `fireEvent.change`, ist das die belegte Zielschnittstelle und kein
 * Treffer; ebenso bleiben Empfänger außen vor, die nach Auswahl- oder Schalterfeld aussehen.
 */
export function setvalueAlsChange(
  code: string,
  quelltest: string | undefined,
  referenzports: readonly string[] = [],
): OptionalTestcodeMuster[] {
  if (!quelltest) return [];
  if (referenzports.some((port) => maskCommentsAndStrings(port).search(FIRE_CHANGE) >= 0))
    return [];
  const source = testsByTitle(quelltest);
  const hits: OptionalTestcodeMuster[] = [];
  for (const [title, text] of testsByTitle(code)) {
    const sourceText = source.get(title);
    if (sourceText === undefined || !setztTextwert(sourceText)) continue;
    const at = maskCommentsAndStrings(text).search(FIRE_CHANGE);
    if (at < 0) continue;
    hits.push({
      signature: "setvalue-als-change",
      line: lineOf(code, code.indexOf(text) + at),
      hinweis:
        `Test „${title}“: \`setValue(x)\` des Quelltests löst auf einer Texteingabe \`input\` aus; ` +
        `\`fireEvent.input(el, { target: { value: x } })\` statt \`fireEvent.change\` verwenden.`,
    });
  }
  return hits;
}

function expectRanges(masked: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const match of masked.matchAll(/(?<![\w$.])expect\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const close = matchingBracket(masked, open);
    if (close > 0) ranges.push([open, close]);
  }
  return ranges;
}

const CLASSNAME_SPLIT = /\.\s*className\s*(?:\?\.|\.)\s*split\s*\(/g;

function classnameSplits(code: string): number[] {
  const masked = maskCommentsAndStrings(code);
  const ranges = expectRanges(masked);
  return [...masked.matchAll(CLASSNAME_SPLIT)]
    .map((match) => match.index)
    .filter((index) => ranges.some(([open, close]) => open < index && index < close));
}

/**
 * `classname-split` (React-Ziel): `el.className.split(…)` als Subjekt einer Assertion. Das Ergebnis
 * hängt von Leerraum und Reihenfolge des Klassen-Strings ab; `wrapper.classes()` der Quelle
 * entspricht `classList`. Kein Treffer, wenn ein Referenzport des Seals dieselbe Form verwendet.
 */
export function classnameSplit(
  code: string,
  referenzports: readonly string[] = [],
): OptionalTestcodeMuster[] {
  const hits = classnameSplits(code);
  if (!hits.length || referenzports.some((port) => classnameSplits(port).length > 0)) return [];
  return hits.map((index) => ({
    signature: "classname-split",
    line: lineOf(code, index),
    hinweis:
      "`className.split(…)` in einer Assertion hängt von Leerraum und Reihenfolge des " +
      "Klassen-Strings ab; `Array.from(el.classList)` bzw. `toHaveClass` verwenden.",
  }));
}

const INNERSTES_ELEMENT = /childNodes|nodeType|childElementCount|children|firstElementChild/;

function textVorfahren(code: string): number[] {
  const masked = maskCommentsAndStrings(code);
  const ranges = expectRanges(masked);
  const hits: number[] = [];
  for (const match of masked.matchAll(/\.\s*findAll\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const close = matchingBracket(masked, open);
    if (close < 0 || !/^\s*(['"`])\*\1\s*$/.test(code.slice(open + 1, close))) continue;
    const next = /^\s*\.\s*(find|filter)\s*\(/.exec(masked.slice(close + 1));
    if (!next) continue;
    const callOpen = close + next[0].length;
    const callClose = matchingBracket(masked, callOpen);
    if (callClose < 0) continue;
    const callback = masked.slice(callOpen + 1, callClose);
    if (!/=>/.test(callback) || !/===/.test(callback)) continue;
    if (!/\.\s*text\s*\(\s*\)|\.\s*textContent\b/.test(callback)) continue;
    if (INNERSTES_ELEMENT.test(callback)) continue;
    // `filter` außerhalb von `expect` behebt die Transformation `vue-eigener-text`.
    if (
      next[1] === "filter" &&
      !ranges.some(([from, to]) => from < match.index && match.index < to)
    )
      continue;
    hits.push(match.index);
  }
  return hits;
}

/**
 * `vue-text-vorfahr` (Vue-Ziel): `findAll('*')` mit `.find` (bzw. `.filter` in einer Assertion)
 * über einen Gleichheitsvergleich von `text()` bzw. `textContent`, ohne Einschränkung auf das
 * innerste Element. Anders als `getByText` trifft das auch jeden Vorfahren, der nur diesen Text
 * enthält. `.some` bleibt außen vor: eine reine Existenzprüfung ändert ein Vorfahr nicht. Kein
 * Treffer, wenn ein Referenzport des Seals dieselbe Form verwendet.
 */
export function vueTextVorfahr(
  code: string,
  referenzports: readonly string[] = [],
): OptionalTestcodeMuster[] {
  const hits = textVorfahren(code);
  if (!hits.length || referenzports.some((port) => textVorfahren(port).length > 0)) return [];
  return hits.map((index) => ({
    signature: "vue-text-vorfahr",
    line: lineOf(code, index),
    hinweis:
      "`findAll('*')` mit Textvergleich trifft auch Vorfahren des gesuchten Elements; wie " +
      "`getByText` auf das innerste Element einschränken (eigene Textknoten vergleichen oder " +
      "`element.children.length === 0` verlangen).",
  }));
}

/** Öffnende runde Klammern, die `index` umschließen, von innen nach außen. */
function enclosingParens(masked: string, index: number): number[] {
  const opens: number[] = [];
  let depth = 0;
  for (let at = index - 1; at >= 0; at--) {
    const char = masked[at];
    if (char === ")" || char === "]" || char === "}") depth++;
    else if (char === "(" || char === "[" || char === "{") {
      if (depth > 0) depth--;
      else if (char === "(") opens.push(at);
    }
  }
  return opens;
}

const TEXTKNOTEN_VERGLEICH = /\.\s*(textContent|nodeValue)\s*===?\s*(['"`])/g;
const ALLE_ELEMENTE = /\.\s*(?:findAll|querySelectorAll)\s*\(\s*(['"`])\*\1\s*\)/;

function textOhneTrimIndices(code: string): number[] {
  const masked = maskCommentsAndStrings(code);
  const hits: number[] = [];
  for (const match of masked.matchAll(TEXTKNOTEN_VERGLEICH)) {
    const quote = match.index + match[0].length - 1;
    const end = masked.indexOf(match[2], quote + 1);
    if (end < 0) continue;
    const literal = code.slice(quote + 1, end);
    if (!literal || literal !== literal.trim() || literal.includes("${")) continue;
    const durchlauf = enclosingParens(masked, match.index).some((open) => {
      const start = chainRoot(masked, open)?.start ?? open;
      return (
        /\bchildNodes\b/.test(masked.slice(start, match.index)) ||
        ALLE_ELEMENTE.test(code.slice(start, match.index))
      );
    });
    if (durchlauf) hits.push(match.index);
  }
  return hits;
}

/**
 * `text-ohne-trim` (Vue-Ziel): exakter Vergleich von `textContent` bzw. `nodeValue` mit einem
 * Literal innerhalb eines Durchlaufs über `childNodes` bzw. `findAll('*')`, ohne dass der gelesene
 * Text getrimmt oder normalisiert wird. Vue-Templates liefern Textknoten samt Leerraum der
 * Vorlage; `getByText` der Quelle normalisiert ihn. `.text()` des Wrappers trimmt selbst und ist
 * kein Treffer. Kein Treffer, wenn ein Referenzport des Seals dieselbe Form verwendet.
 */
export function textOhneTrim(
  code: string,
  referenzports: readonly string[] = [],
): OptionalTestcodeMuster[] {
  const hits = textOhneTrimIndices(code);
  if (!hits.length || referenzports.some((port) => textOhneTrimIndices(port).length > 0)) return [];
  return hits.map((index) => ({
    signature: "text-ohne-trim",
    line: lineOf(code, index),
    hinweis:
      "Exakter Vergleich eines Textknotens ohne Normalisierung; Vue-Templates liefern Leerraum " +
      "mit. Eigentext als verkettete direkte Textknoten bilden und vor dem Vergleich mit " +
      "`replace(/\\s+/g, ' ').trim()` normalisieren.",
  }));
}

const HEX_FARBE = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const HEX_IM_TEXT = /['"`]#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})['"`]/i;

/** Hex-Schreibweise einer Farbe. jsdom gibt sie als `rgb(…)`/`rgba(…)` zurück; Farbnamen
 *  (`red`) bleiben dagegen unverändert und sind deshalb kein Treffer. */
export function istFarbliteral(value: string): boolean {
  return HEX_FARBE.test(value.trim());
}

const FARB_SUBJEKT = new RegExp(
  String.raw`(?:\.\s*style\s*(?:\?\s*\.|\.)\s*[A-Za-z]*[cC]olor[A-Za-z]*` +
    String.raw`|\bgetComputedStyle\s*\([^()]*\)\s*\.\s*[A-Za-z]*[cC]olor[A-Za-z]*)\s*!?\s*,?\s*$`,
);
const FARB_PROPERTY = /\.\s*getPropertyValue\s*\(\s*(['"`])[\w-]*color[\w-]*\1\s*\)\s*,?\s*$/i;
const STIL_GELESEN = /\.\s*style\b|\bgetComputedStyle\b|\bgetPropertyValue\b/;
const ZUGRIFFSKETTE = new RegExp(
  String.raw`^${IDENT}(?:\s*(?:\?\.|\.)\s*${IDENT}|\s*\[[^\[\]]*\])*$`,
);

function farbLiteralIndices(code: string): number[] {
  const masked = maskCommentsAndStrings(code);
  const hits: number[] = [];
  for (const [open, close] of expectRanges(masked)) {
    const subject = masked.slice(open + 1, close);
    if (!FARB_SUBJEKT.test(subject) && !FARB_PROPERTY.test(code.slice(open + 1, close))) continue;
    const matcher = /^\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(/.exec(masked.slice(close + 1));
    if (!matcher) continue;
    const argOpen = close + matcher[0].length;
    const argClose = matchingBracket(masked, argOpen);
    if (argClose < 0) continue;
    const literal = /^(['"`])([^'"`$]*)\1$/.exec(code.slice(argOpen + 1, argClose).trim());
    if (literal) {
      if (istFarbliteral(literal[2])) hits.push(open);
      continue;
    }
    const argument = masked.slice(argOpen + 1, argClose).trim();
    if (!ZUGRIFFSKETTE.test(argument) || STIL_GELESEN.test(argument)) continue;
    const root = /^[A-Za-z_$][\w$]*/.exec(argument)![0];
    if (root === "undefined" || root === "null") continue;
    const init = lastDeclaration(masked, root, open);
    if (init >= 0) {
      const length = masked.slice(init).search(/[;\n]/);
      const end = length < 0 ? masked.length : init + length;
      if (STIL_GELESEN.test(masked.slice(init, end))) continue;
      const value = /^\s*(['"`])([^'"`$]*)\1\s*$/.exec(code.slice(init, end));
      if (value && !istFarbliteral(value[2])) continue;
      const literal = /^\s*([{[])/.exec(masked.slice(init));
      if (literal) {
        const from = init + literal[0].length - 1;
        const to = matchingBracket(masked, from);
        if (to >= 0 && !HEX_IM_TEXT.test(code.slice(from, to + 1))) continue;
      }
    }
    hits.push(open);
  }
  return hits;
}

/**
 * `farbe-literal`: Ein über `el.style.<…color…>`, `getPropertyValue('…color…')` oder
 * `getComputedStyle(el).<…color…>` gelesener Farbwert wird exakt mit einem Hex-Literal oder mit
 * einem Wert verglichen, der nicht selbst aus einem Stil gelesen ist (Bezeichner bzw.
 * Zugriffskette; nicht, wenn er in der Datei als Literal ohne Hex-Farbe angelegt ist). jsdom gibt
 * Hex-Farben normalisiert zurück (`#903` → `rgb(153, 0, 51)`); der Vergleich scheitert unabhängig
 * von der Lösung. Farbnamen lässt jsdom unverändert. Kein Treffer, wenn ein Referenzport des Seals
 * dieselbe Form verwendet.
 */
export function farbeLiteral(
  code: string,
  referenzports: readonly string[] = [],
): OptionalTestcodeMuster[] {
  const hits = farbLiteralIndices(code);
  if (!hits.length || referenzports.some((port) => farbLiteralIndices(port).length > 0)) return [];
  return hits.map((index) => ({
    signature: "farbe-literal",
    line: lineOf(code, index),
    hinweis:
      "Farbwert eines Stils exakt mit einem nicht normalisierten Wert verglichen; jsdom gibt " +
      "Farben als `rgb(…)` zurück. Erwartung über ein Hilfselement normalisieren: `const probe = " +
      "document.createElement('div'); probe.style.color = <erwartet>; " +
      "expect(el.style.color).toBe(probe.style.color)`.",
  }));
}

const FIRE_EVENT_TYP = /(?<![\w$.])fireEvent\s*\.\s*([A-Za-z]\w*)\s*\(/g;
const EREIGNIS_KONSTRUKTOR = /^\s*new\s+([A-Za-z]*Event)\s*\(/;

/**
 * `fireevent-ereignisinstanz` (React-Ziel): `fireEvent.<typ>(el, x)`, wobei `x` eine mit
 * `new <…>Event(…)` erzeugte Instanz ist. Testing Library liest das zweite Argument als
 * Init-Objekt und löst ein neues Ereignis aus; die übergebene Instanz wird nie ausgelöst, Prüfungen
 * an ihr (`defaultPrevented`) scheitern unabhängig von der Lösung.
 */
export function fireeventEreignisinstanz(code: string): OptionalTestcodeMuster[] {
  const masked = maskCommentsAndStrings(code);
  const hits: OptionalTestcodeMuster[] = [];
  const identifier = new RegExp(String.raw`^\s*(${IDENT})\s*$`);
  for (const match of masked.matchAll(FIRE_EVENT_TYP)) {
    const open = match.index + match[0].length - 1;
    const close = matchingBracket(masked, open);
    if (close < 0) continue;
    const second = splitTopLevel(masked, open + 1, close)[1];
    if (!second) continue;
    const argument = masked.slice(second[0], second[1]);
    let constructor = EREIGNIS_KONSTRUKTOR.exec(argument);
    const name = identifier.exec(argument)?.[1];
    if (!constructor && name) {
      const init = lastDeclaration(masked, name, match.index);
      if (init >= 0) constructor = EREIGNIS_KONSTRUKTOR.exec(masked.slice(init, init + 200));
    }
    if (!constructor) continue;
    hits.push({
      signature: "fireevent-ereignisinstanz",
      line: lineOf(code, match.index),
      hinweis:
        `\`fireEvent.${match[1]}(el, ${name ?? `new ${constructor[1]}(…)`})\` löst nicht die ` +
        `übergebene ${constructor[1]}-Instanz aus, sondern ein neues Ereignis. Ereignis mit ` +
        `\`createEvent.${match[1]}(el, init)\` erzeugen und mit \`fireEvent(el, event)\` auslösen.`,
    });
  }
  return hits;
}

export interface SynthMusterKontext {
  /** Zieltests der Referenzports des Seals (Beleg der Zielschnittstelle). */
  referenzports?: readonly string[];
  setupGlobals?: ReadonlyMap<string, GlobalKeyTree>;
  /** Quelltest der geprüften Zieldatei (Zuordnung je Testtitel). */
  quelltest?: string;
}

export function synthPortMuster(
  code: string,
  targetFw: string,
  signatures: readonly OptionalTestcodeSignature[],
  kontext: SynthMusterKontext = {},
): OptionalTestcodeMuster[] {
  const wanted = (signature: OptionalTestcodeSignature) => signatures.includes(signature);
  return [
    ...(targetFw === "vue" && wanted("children-als-prop")
      ? childrenAlsProp(code, kontext.referenzports)
      : []),
    ...(targetFw === "vue" && wanted("element-abfrage")
      ? elementAbfrage(code, kontext.referenzports)
      : []),
    ...(targetFw === "react" && wanted("test-utility-fremdimport")
      ? testUtilityFremdimport(code)
      : []),
    ...(targetFw === "react" && wanted("dispatch-ohne-bubbles") ? dispatchOhneBubbles(code) : []),
    ...(targetFw === "react" && wanted("setvalue-als-change")
      ? setvalueAlsChange(code, kontext.quelltest, kontext.referenzports)
      : []),
    ...(targetFw === "react" && wanted("classname-split")
      ? classnameSplit(code, kontext.referenzports)
      : []),
    ...(targetFw === "vue" && wanted("vue-text-vorfahr")
      ? vueTextVorfahr(code, kontext.referenzports)
      : []),
    ...(targetFw === "vue" && wanted("text-ohne-trim")
      ? textOhneTrim(code, kontext.referenzports)
      : []),
    ...(wanted("farbe-literal") ? farbeLiteral(code, kontext.referenzports) : []),
    ...(targetFw === "react" && wanted("fireevent-ereignisinstanz")
      ? fireeventEreignisinstanz(code)
      : []),
    ...(wanted("setup-global-ueberschrieben") && kontext.setupGlobals
      ? setupGlobalUeberschrieben(code, kontext.setupGlobals)
      : []),
  ];
}
