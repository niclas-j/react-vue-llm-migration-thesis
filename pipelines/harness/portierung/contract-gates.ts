/**
 * Gate C4 (Vertragstreue des Test-Ports): deterministische Prüfungen, die C2/C3 nicht abdecken.
 *  - Schnittstellen-Erhalt: Der Port darf die Entry-Komponente nur über deklarierte Props/Events und
 *    über die im Quelltest verwendeten Props ansprechen; im Quelltest gesetzte Props dürfen nicht
 *    wegfallen.
 *  - Cast-Verbot: kein `as any`, `as unknown as`, `@ts-ignore`, `@ts-expect-error` im Port.
 *  - Literal-Provenienz: Literale in Orakel-Aufrufen (expect-Ketten, Queries, Selektoren) müssen aus
 *    Quelltests, Quell-Helfern oder Closure stammen; Orakel-Literale des Quelltests müssen im Port
 *    wieder vorkommen.
 * Alle Prüfungen arbeiten auf maskiertem Code (Kommentare/Strings positionsstabil ausgeblendet).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Logger } from "../shared/io.js";
import { BundleContext, portTargets, type PortPair } from "../shared/bundle.js";
import { REACT_DOM_ATTRIBUTES } from "../shared/test-transforms.js";
import {
  maskCommentsAndStrings,
  matchingBracket,
  splitTopLevel,
  stringLiterals,
} from "../shared/code-mask.js";
import { mountHelpers, mountWrappers, testsByTitle } from "../shared/synth-port-muster.js";

export interface DeclaredInterface {
  props: string[];
  emits: string[];
}

export interface OracleLiteral {
  value: string;
  index: number;
  call: string;
  kind: "string" | "regex";
}

export interface C4Result {
  ok: boolean;
  component: string | null;
  interfaceChecked: boolean;
  declared: DeclaredInterface;
  allowedProps: string[];
  sourceTestProps: string[];
  portedTestProps: string[];
  forbiddenCasts: string[];
  unknownProps: string[];
  droppedProps: string[];
  unprovenancedLiterals: string[];
  missingSourceLiterals: string[];
  /** Nur mit `C4Options.slots`: im Quelltest gesetzte Slots ohne Gegenstück im selben Test des Ports. */
  droppedSlots?: string[];
  notes: string[];
  violations: string[];
}

const IDENT = /^[A-Za-z_$][\w$]*$/;
const KEY_PATTERN =
  /^\s*(?:readonly\s+)?(?:(['"])([^'"]+)\1|([A-Za-z_$][\w$-]*(?::[\w$-]+)*))\s*\??\s*(?:[:(=,]|$)/;

const ALWAYS_ALLOWED_PROPS = new Set([
  "key",
  "ref",
  "children",
  "class",
  "className",
  "style",
  "id",
  "slot",
  "slots",
  "modelValue",
  "onUpdateModelValue",
  "vModel",
]);
const ALLOWED_PROP_PREFIXES = ["data-", "aria-"];

const ARIA_ROLES = new Set(
  (
    "alert alertdialog application article banner button cell checkbox columnheader combobox complementary " +
    "contentinfo definition dialog directory document feed figure form grid gridcell group heading img link " +
    "list listbox listitem log main marquee math menu menubar menuitem menuitemcheckbox menuitemradio " +
    "navigation none note option presentation progressbar radio radiogroup region row rowgroup rowheader " +
    "scrollbar search searchbox separator slider spinbutton status switch tab table tablist tabpanel term " +
    "textbox timer toolbar tooltip tree treegrid treeitem generic paragraph strong emphasis code time " +
    "blockquote caption deletion insertion meter subscript superscript"
  ).split(" "),
);
const HTML_ATTRIBUTES = new Set(
  (
    "href src alt title type value name placeholder disabled checked selected readonly required class id " +
    "role target rel for tabindex hidden style aria-label aria-current aria-disabled aria-hidden " +
    "aria-expanded aria-selected aria-checked aria-pressed aria-live aria-describedby aria-labelledby " +
    "data-testid data-test data-test-id action method autocomplete autofocus maxlength minlength min max " +
    "step pattern rows cols width height colspan rowspan open"
  ).split(" "),
);
const FRAMEWORK_COMPONENT_NAMES = new Set([
  "RouterLink",
  "RouterView",
  "router-link",
  "router-view",
  "Link",
  "NavLink",
  "Outlet",
  "Teleport",
  "Transition",
  "TransitionGroup",
  "KeepAlive",
  "Suspense",
  "Fragment",
]);
const ORACLE_CALL = new RegExp(
  String.raw`\b(expect|getBy\w+|getAllBy\w+|queryBy\w+|queryAllBy\w+|findBy\w+|findAllBy\w+|querySelector|querySelectorAll|closest|within|find|findAll|get|findComponent|findAllComponents|emitted|to(?:Have|Be|Equal|StrictEqual|Contain|Match|Throw|Return)\w*)\s*\(`,
  "g",
);

// ── Namensnormalisierung ───────────────────────────────────────────────────

const camel = (name: string): string =>
  name.replace(/[-_:.]+([a-zA-Z0-9])/g, (_m, char: string) => char.toUpperCase());
const pascal = (name: string): string => {
  const c = camel(name);
  return c.charAt(0).toUpperCase() + c.slice(1);
};

/** Vue-Template-/JSX-Attribut auf eine kanonische Prop-Schreibweise bringen (camelCase, Events → onX). */
export function normalizePropName(raw: string): string | null {
  let name = raw.trim();
  if (!name) return null;
  if (name.startsWith("v-on:")) name = "@" + name.slice(5);
  if (name.startsWith("v-bind:")) name = name.slice(7);
  if (name.startsWith(":")) name = name.slice(1);
  if (name.startsWith("@")) return "on" + pascal(name.slice(1).split(".")[0]);
  if (name.startsWith("v-")) return null;
  name = name.split(".")[0];
  if (!name) return null;
  if (/^(?:data|aria)-/.test(name)) return name;
  return camel(name);
}

export function emitToCallbackProp(emit: string): string {
  return "on" + pascal(emit);
}

// ── Strukturhelfer ─────────────────────────────────────────────────────────

function typeMembers(code: string, masked: string, open: number): string[] {
  const close = matchingBracket(masked, open);
  if (close < 0) return [];
  const members: string[] = [];
  let depth = 0;
  let start = open + 1;
  const flush = (end: number) => {
    const raw = code.slice(start, end);
    const match = KEY_PATTERN.exec(raw);
    if (match) members.push(match[2] ?? match[3]);
    start = end + 1;
  };
  for (let index = open + 1; index < close; index++) {
    const char = masked[index];
    if (char === "(" || char === "[" || char === "{" || char === "<") depth++;
    else if (char === ")" || char === "]" || char === "}" || char === ">") depth--;
    else if ((char === ";" || char === "," || char === "\n") && depth === 0) flush(index);
  }
  flush(close);
  return members.filter((m) => !m.startsWith("["));
}

function callSignatureEmits(code: string, masked: string, open: number): string[] {
  const close = matchingBracket(masked, open);
  if (close < 0) return [];
  const emits: string[] = [];
  let depth = 0;
  let start = open + 1;
  const flush = (end: number) => {
    const raw = code.slice(start, end);
    if (/^\s*\(/.test(raw)) {
      const literal = stringLiterals(raw)[0];
      if (literal) emits.push(literal.value);
    } else {
      const match = KEY_PATTERN.exec(raw);
      if (match) emits.push(match[2] ?? match[3]);
    }
    start = end + 1;
  };
  for (let index = open + 1; index < close; index++) {
    const char = masked[index];
    if (char === "(" || char === "[" || char === "{" || char === "<") depth++;
    else if (char === ")" || char === "]" || char === "}" || char === ">") depth--;
    else if ((char === ";" || char === "," || char === "\n") && depth === 0) flush(index);
  }
  flush(close);
  return emits;
}

interface ObjectKeys {
  keys: string[];
  spreads: string[];
}

function objectLiteralKeys(code: string, masked: string, open: number): ObjectKeys {
  const close = matchingBracket(masked, open);
  if (close < 0 || masked[open] !== "{") return { keys: [], spreads: [] };
  const result: ObjectKeys = { keys: [], spreads: [] };
  for (const [start, end] of splitTopLevel(masked, open + 1, close)) {
    const raw = code.slice(start, end);
    const spread = /^\s*\.\.\.\s*([A-Za-z_$][\w$.]*)/.exec(raw);
    if (spread) {
      result.spreads.push(spread[1]);
      continue;
    }
    if (/^\s*\.\.\.\s*\{/.test(raw)) {
      const inner = masked.indexOf("{", start);
      result.keys.push(...objectLiteralKeys(code, masked, inner).keys);
      continue;
    }
    const match = KEY_PATTERN.exec(raw);
    if (match) result.keys.push(match[2] ?? match[3]);
  }
  return result;
}

function genericArgEnd(masked: string, lt: number): number {
  let depth = 0;
  for (let index = lt; index < masked.length; index++) {
    const char = masked[index];
    if (char === "<") depth++;
    else if (char === ">" && masked[index - 1] !== "=") {
      depth--;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function namedTypeBody(code: string, masked: string, name: string): number {
  if (!IDENT.test(name)) return -1;
  const decl = new RegExp(String.raw`\b(?:interface|type)\s+${name}\b[^{=;]*[={]?\s*`, "g");
  const match = decl.exec(masked);
  if (!match) return -1;
  const open = masked.indexOf("{", match.index);
  return open;
}

function resolveTypeArg(code: string, masked: string, lt: number): { open: number; end: number } {
  const end = genericArgEnd(masked, lt);
  if (end < 0) return { open: -1, end: -1 };
  const arg = code.slice(lt + 1, end).trim();
  if (arg.startsWith("{")) return { open: masked.indexOf("{", lt), end };
  const base = arg
    .replace(/\s*\|.*$/, "")
    .replace(/\s*&.*$/, "")
    .trim();
  return { open: namedTypeBody(code, masked, base), end };
}

/** Const-Objektliteral `const name(: T)? = {…}` im selben File auflösen. */
function lookupObjectConst(code: string, masked: string, name: string): ObjectKeys | null {
  if (!IDENT.test(name)) return null;
  const decl = new RegExp(String.raw`\b(?:const|let|var)\s+${name}\b[^=;]*=\s*`, "g");
  const match = decl.exec(masked);
  if (!match) return null;
  const open = match.index + match[0].length;
  if (masked[open] !== "{") return null;
  return objectLiteralKeys(code, masked, open);
}

// ── Schnittstellen-Extraktion ──────────────────────────────────────────────

export function extractVueInterface(code: string): DeclaredInterface {
  const masked = maskCommentsAndStrings(code);
  const props = new Set<string>();
  const emits = new Set<string>();

  for (const match of masked.matchAll(/\bdefineProps\s*</g)) {
    const { open } = resolveTypeArg(code, masked, match.index + match[0].length - 1);
    if (open >= 0) typeMembers(code, masked, open).forEach((p) => props.add(p));
  }
  for (const match of masked.matchAll(/\bdefineProps\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const close = matchingBracket(masked, open);
    if (close < 0) continue;
    const firstNonSpace = masked.slice(open + 1, close).search(/\S/);
    if (firstNonSpace < 0) continue;
    const argStart = open + 1 + firstNonSpace;
    if (masked[argStart] === "{")
      objectLiteralKeys(code, masked, argStart).keys.forEach((p) => props.add(p));
    else if (masked[argStart] === "[")
      stringLiterals(code.slice(argStart, close)).forEach((l) => props.add(l.value));
  }
  for (const match of masked.matchAll(/\bprops\s*:\s*[{[]/g)) {
    const open = match.index + match[0].length - 1;
    if (masked[open] === "{")
      objectLiteralKeys(code, masked, open).keys.forEach((p) => props.add(p));
    else {
      const close = matchingBracket(masked, open);
      if (close > 0) stringLiterals(code.slice(open, close)).forEach((l) => props.add(l.value));
    }
  }

  for (const match of masked.matchAll(/\bdefineEmits\s*</g)) {
    const { open } = resolveTypeArg(code, masked, match.index + match[0].length - 1);
    if (open >= 0) callSignatureEmits(code, masked, open).forEach((e) => emits.add(e));
  }
  for (const match of masked.matchAll(/\b(?:defineEmits\s*\(|emits\s*:)\s*[{[]/g)) {
    const open = match.index + match[0].length - 1;
    if (masked[open] === "{")
      objectLiteralKeys(code, masked, open).keys.forEach((e) => emits.add(e));
    else {
      const close = matchingBracket(masked, open);
      if (close > 0) stringLiterals(code.slice(open, close)).forEach((l) => emits.add(l.value));
    }
  }
  for (const match of masked.matchAll(/\b(?:\$emit|emit)\s*\(\s*(['"])/g)) {
    const literal = stringLiterals(code.slice(match.index, match.index + 200))[0];
    if (literal) emits.add(literal.value);
  }
  if (/\bv-model\b/.test(masked) || props.has("modelValue")) {
    props.add("modelValue");
    emits.add("update:modelValue");
  }
  return { props: [...props], emits: [...emits] };
}

export function extractReactInterface(code: string): DeclaredInterface {
  const masked = maskCommentsAndStrings(code);
  const props = new Set<string>();
  for (const match of masked.matchAll(/\b(?:interface|type)\s+(\w*Props\w*)\b[^{=;]*[={]?\s*/g)) {
    const open = masked.indexOf("{", match.index);
    if (open >= 0 && open - (match.index + match[0].length) < 3)
      typeMembers(code, masked, open).forEach((p) => props.add(p));
  }
  for (const match of masked.matchAll(/\(\s*\{/g)) {
    const open = match.index + match[0].length - 1;
    const close = matchingBracket(masked, open);
    if (close < 0) continue;
    const after = masked.slice(close + 1, close + 40);
    if (!/^\s*(?::|\)\s*(?:=>|\{|:))/.test(after)) continue;
    for (const [start, end] of splitTopLevel(masked, open + 1, close)) {
      const raw = code.slice(start, end);
      if (/^\s*\.\.\./.test(raw)) continue;
      const key = /^\s*([A-Za-z_$][\w$]*)/.exec(raw);
      if (key) props.add(key[1]);
    }
  }
  const emits = [...props].filter((p) => /^on[A-Z]/.test(p));
  return { props: [...props], emits };
}

export function extractDeclaredInterface(fw: string, code: string): DeclaredInterface {
  return fw === "vue" ? extractVueInterface(code) : extractReactInterface(code);
}

// ── Prop-Verwendung in Tests ───────────────────────────────────────────────

export interface PropUsage {
  props: string[];
  notes: string[];
}

function addNormalized(target: Set<string>, raw: string): void {
  const normalized = normalizePropName(raw);
  if (normalized) target.add(normalized);
}

function jsxAttributes(
  code: string,
  masked: string,
  start: number,
  used: Set<string>,
  notes: string[],
): number {
  let index = start;
  while (index < masked.length) {
    const char = masked[index];
    if (/\s/.test(char)) {
      index++;
      continue;
    }
    if (char === ">" || (char === "/" && masked[index + 1] === ">")) return index;
    if (char === "{") {
      const close = matchingBracket(masked, index);
      if (close < 0) return index;
      const raw = code.slice(index + 1, close).trim();
      if (raw.startsWith("...")) {
        const expr = raw.slice(3).trim();
        if (expr.startsWith("{")) {
          const inner = masked.indexOf("{", index + 1);
          objectLiteralKeys(code, masked, inner).keys.forEach((k) => addNormalized(used, k));
        } else {
          const resolved = lookupObjectConst(code, masked, expr);
          if (resolved) resolved.keys.forEach((k) => addNormalized(used, k));
          else notes.push(`Spread \`...${expr}\` nicht auflösbar`);
        }
      }
      index = close + 1;
      continue;
    }
    const name = /^[^\s=/>{}]+/.exec(masked.slice(index));
    if (!name) return index;
    addNormalized(used, name[0]);
    index += name[0].length;
    const eq = /^\s*=\s*/.exec(masked.slice(index));
    if (!eq) continue;
    index += eq[0].length;
    const valueChar = masked[index];
    if (valueChar === "{") {
      const close = matchingBracket(masked, index);
      index = close < 0 ? masked.length : close + 1;
    } else if (valueChar === "'" || valueChar === '"') {
      const close = masked.indexOf(valueChar, index + 1);
      index = close < 0 ? masked.length : close + 1;
    }
  }
  return index;
}

/** Erweiterungen der C4-Prüfung, die nur ein Aufrufer mit eigenem Bedarf einschaltet (Synth-Port);
 *  ohne sie bleibt das Gate des Original-Ports unverändert. */
export interface C4Options {
  /** `propsData` (Mount-Option von Vue 2 bzw. @vue/test-utils 1) zählt wie `props` als gesetzte Props. */
  propsData?: boolean;
  /** Jeder Slot, den ein Quelltest am fokalen Symbol setzt, braucht im gleichnamigen Test des Ports
   *  ein Gegenstück (siehe `droppedSlots`). */
  slots?: boolean;
  /** Per `wrapper.setProps({…})` am Mount des fokalen Symbols gesetzte Props zählen wie
   *  Mount-Props (gesetzt, dürfen im Port nicht entfallen); Props, die ein Referenzport des Seals
   *  im Ziel setzt, gelten als bekannt. */
  setProps?: boolean;
}

/** Schlüssel aus `w.setProps({…})`, wenn `w` ein Mount-Wrapper ist und die Datei ausschließlich
 *  die genannten Symbole mountet (sonst ist nicht entscheidbar, wessen Props gesetzt werden). */
function setPropsKeys(code: string, masked: string, componentNames: readonly string[]): string[] {
  const mounted = [
    ...masked.matchAll(/(?<![\w$.])(?:mount|shallowMount)\s*\(\s*([A-Za-z_$][\w$.]*)/g),
  ].map((match) => match[1]);
  if (!mounted.length || !mounted.every((name) => componentNames.includes(name))) return [];
  const wrappers = mountWrappers(masked, mountHelpers(masked));
  const keys: string[] = [];
  const call = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*setProps\s*\(\s*\{/g;
  for (const match of masked.matchAll(call))
    if (wrappers.has(match[1]))
      keys.push(...objectLiteralKeys(code, masked, match.index + match[0].length - 1).keys);
  return keys;
}

/** Props, die ein Test an `component` übergibt (JSX-Attribute, `mount/render(C, { props })`, `h(C, {…})`). */
export function extractTestPropUsage(
  code: string,
  componentNames: string[],
  options: C4Options = {},
): PropUsage {
  const masked = maskCommentsAndStrings(code);
  const used = new Set<string>();
  const notes: string[] = [];
  if (options.setProps)
    for (const key of setPropsKeys(code, masked, componentNames)) addNormalized(used, key);
  for (const name of componentNames) {
    if (!IDENT.test(name)) continue;
    for (const match of masked.matchAll(new RegExp(String.raw`<${name}\b`, "g")))
      jsxAttributes(code, masked, match.index + match[0].length, used, notes);

    const call = new RegExp(String.raw`\b([A-Za-z_$][\w$.]*)\s*\(\s*${name}\s*,`, "g");
    for (const match of masked.matchAll(call)) {
      const open = match.index + match[0].indexOf("(");
      const close = matchingBracket(masked, open);
      if (close < 0) continue;
      const callee = match[1];
      const inner = masked.slice(open + 1, close);
      const secondArgOffset = match.index + match[0].length;
      const region = masked.slice(secondArgOffset, close);
      if (/(?:^|\.)(?:h|createElement)$/.test(callee)) {
        // `h(C, null, { default: … })`: das dritte Argument sind Slots, keine Props.
        const ohneProps = /^\s*(?:null|undefined)\s*(?:,|$)/.test(region);
        const braceIndex = ohneProps ? -1 : region.search(/\{/);
        if (braceIndex >= 0)
          objectLiteralKeys(code, masked, secondArgOffset + braceIndex).keys.forEach((k) =>
            addNormalized(used, k),
          );
        continue;
      }
      const propsKey = options.propsData
        ? /\b(?:props|attrs|propsData)\s*:\s*\{/g
        : /\b(?:props|attrs)\s*:\s*\{/g;
      let found = false;
      let propsEnd = -1;
      for (const propsMatch of region.matchAll(propsKey)) {
        const open2 = secondArgOffset + propsMatch.index + propsMatch[0].length - 1;
        // Ein `props:` innerhalb des schon gelesenen Props-Objekts ist der Wert einer Prop
        // dieses Namens, keine weitere Mount-Option.
        if (open2 < propsEnd) continue;
        found = true;
        propsEnd = Math.max(propsEnd, matchingBracket(masked, open2));
        const keys = objectLiteralKeys(code, masked, open2);
        keys.keys.forEach((k) => addNormalized(used, k));
        for (const spread of keys.spreads) {
          const resolved = lookupObjectConst(code, masked, spread);
          if (resolved) resolved.keys.forEach((k) => addNormalized(used, k));
          else notes.push(`Spread \`...${spread}\` in props nicht auflösbar`);
        }
      }
      const shorthand = /\bprops\s*[,}]/.exec(region);
      if (!found && shorthand) {
        const resolved = lookupObjectConst(code, masked, "props");
        if (resolved) {
          found = true;
          resolved.keys.forEach((k) => addNormalized(used, k));
        }
      }
      if (!found && inner.includes("{"))
        notes.push(`\`${callee}(${name}, …)\` ohne erkennbare props-Angabe`);
    }

    for (const literal of stringLiterals(code)) {
      const tag = new RegExp(String.raw`<${name}\b([^>]*)>`, "g");
      for (const match of literal.value.matchAll(tag)) {
        // Attributwerte ausblenden, sonst gilt jedes Wort eines mehrteiligen Werts als Attribut.
        const attrs = match[1].replace(/"[^"]*"|'[^']*'/g, '""');
        for (const attr of attrs.matchAll(/([:@A-Za-z][\w:.@-]*)(?:\s*=|(?=\s|\/|$))/g))
          addNormalized(used, attr[1]);
      }
    }
  }
  return { props: [...used].sort(), notes };
}

// ── Slots je Test ──────────────────────────────────────────────────────────

export function namePattern(names: readonly string[]): string | null {
  const valid = names.filter((name) => IDENT.test(name)).map((name) => name.replace(/\$/g, "\\$"));
  return valid.length ? `(?:${valid.join("|")})` : null;
}

/** Slot-Schlüssel aus `slots: {…}`/`scopedSlots: {…}` der Mount-Optionen eines der Symbole. */
export function vueSlotKeys(code: string, componentNames: readonly string[]): string[] {
  const names = namePattern(componentNames);
  if (!names) return [];
  const masked = maskCommentsAndStrings(code);
  const keys = new Set<string>();
  const mount = new RegExp(
    String.raw`(?<![\w$.])(?:mount|shallowMount|render)\s*\(\s*${names}\s*,`,
    "g",
  );
  for (const match of masked.matchAll(mount)) {
    const open = match.index + match[0].indexOf("(");
    const close = matchingBracket(masked, open);
    if (close < 0) continue;
    const options = splitTopLevel(masked, open + 1, close)[1];
    if (!options) continue;
    const offset = masked.slice(options[0], options[1]).search(/\S/);
    const optionsOpen = options[0] + Math.max(offset, 0);
    if (masked[optionsOpen] !== "{") continue;
    const optionsClose = matchingBracket(masked, optionsOpen);
    if (optionsClose < 0) continue;
    for (const [start, end] of splitTopLevel(masked, optionsOpen + 1, optionsClose)) {
      const slots = /^\s*(?:slots|scopedSlots)\s*:\s*\{/.exec(masked.slice(start, end));
      if (!slots) continue;
      for (const key of objectLiteralKeys(code, masked, start + slots[0].length - 1).keys)
        keys.add(key);
    }
  }
  return [...keys];
}

/** Hat ein JSX-Element eines der Symbole nicht-leere Kinder (`<C …>…</C>`)? */
export function hasJsxChildren(code: string, componentNames: readonly string[]): boolean {
  const names = namePattern(componentNames);
  if (!names) return false;
  const masked = maskCommentsAndStrings(code);
  for (const match of masked.matchAll(new RegExp(String.raw`<(${names})(?![\w$.-])`, "g"))) {
    const end = jsxAttributes(code, masked, match.index + match[0].length, new Set(), []);
    if (masked[end] !== ">") continue;
    const closing = masked.indexOf(`</${match[1]}`, end);
    if (closing > end && code.slice(end + 1, closing).trim()) return true;
  }
  return false;
}

const slotToken = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, "");

export interface SlotCheckSide {
  code: string;
  /** Bezeichner, unter denen die Datei das fokale Symbol importiert. */
  names: readonly string[];
}

export interface SlotCheckInput {
  sourceFw: string;
  targetFw: string;
  source: SlotCheckSide;
  ported: SlotCheckSide;
  /** Referenzports des Seals (Quelltest und Zieltest), Beleg für die Abbildung eines Slots. */
  references?: ReadonlyArray<{ source: SlotCheckSide; ported: SlotCheckSide }>;
  options?: C4Options;
}

export interface DroppedSlot {
  title: string;
  slot: string;
}

function sourceSlots(fw: string, text: string, names: readonly string[]): string[] {
  if (fw === "vue") return vueSlotKeys(text, names);
  const children =
    hasJsxChildren(text, names) ||
    extractTestPropUsage(text, [...names]).props.includes("children");
  return children ? ["default"] : [];
}

/** Kommt eines der Symbole als eigenständiger Bezeichner im Code vor? */
export function mentionsSymbol(text: string, names: readonly string[]): boolean {
  const pattern = namePattern(names);
  return (
    pattern !== null &&
    new RegExp(String.raw`(?<![\w$.])${pattern}(?![\w$])`).test(maskCommentsAndStrings(text))
  );
}

/** Maskierte Rümpfe der Mount-Helfer der Datei, die der Testblock aufruft: setzt der Helfer den
 *  Slot (wie in Referenzports üblich), steht das Gegenstück dort und nicht im Testblock. */
function aufgerufeneHelfer(code: string, maskedTest: string): string[] {
  const masked = maskCommentsAndStrings(code);
  const bodies: string[] = [];
  for (const name of mountHelpers(masked)) {
    if (name === "mount" || name === "shallowMount") continue;
    const escaped = name.replace(/\$/g, "\\$");
    if (!new RegExp(String.raw`(?<![\w$.])${escaped}\s*[(<]`).test(maskedTest)) continue;
    const declaration = new RegExp(
      String.raw`\b(?:function\s+${escaped}\s*\(|(?:const|let|var)\s+${escaped}\s*=)`,
    ).exec(masked);
    if (!declaration) continue;
    const next = /\n(?:export\s+)?(?:function|const|let|var|describe|it|test)\b/.exec(
      masked.slice(declaration.index + declaration[0].length),
    );
    bodies.push(
      masked.slice(
        declaration.index,
        next ? declaration.index + declaration[0].length + next.index : masked.length,
      ),
    );
  }
  return bodies;
}

/**
 * Slots, die ein Quelltest am fokalen Symbol setzt und für die der gleichnamige Test des Ports kein
 * Gegenstück hat. Gegenstück im React-Ziel: `children` bzw. JSX-Kinder (Default-Slot), sonst eine
 * im Quelltest nicht gesetzte Prop, deren Name den Slot-Namen enthält oder die ein Referenzport für
 * diesen Slot einführt (auch Kinder, wenn der Referenzport den Slot so abbildet); im Vue-Ziel `slots`, ein drittes Argument von `h` oder Kinder im Template.
 * Ruft der Testblock einen Mount-Helfer der Datei auf, zählt auch ein dort gesetzter Slot.
 * Tests ohne eindeutigen Titel, ohne gleichnamigen Test im Port oder mit Mount über einen Helfer
 * bleiben außen vor (nicht entscheidbar).
 */
export function droppedSlots(input: SlotCheckInput): DroppedSlot[] {
  const options = input.options ?? {};
  const sourceTests = testsByTitle(input.source.code);
  const portedTests = testsByTitle(input.ported.code);
  const referenceProps = (slot: string): Set<string> => {
    const props = new Set<string>();
    for (const reference of input.references ?? []) {
      if (!vueSlotKeys(reference.source.code, reference.source.names).includes(slot)) continue;
      const before = new Set(
        extractTestPropUsage(reference.source.code, [...reference.source.names], options).props,
      );
      for (const prop of extractTestPropUsage(
        reference.ported.code,
        [...reference.ported.names],
        options,
      ).props)
        if (!before.has(prop)) props.add(prop);
      if (hasJsxChildren(reference.ported.code, reference.ported.names)) props.add("children");
    }
    return props;
  };
  const portedNames = namePattern(input.ported.names);
  const dropped: DroppedSlot[] = [];
  for (const [title, sourceText] of sourceTests) {
    const slots = sourceSlots(input.sourceFw, sourceText, input.source.names);
    if (!slots.length) continue;
    const portedText = portedTests.get(title);
    if (portedText === undefined || !portedNames || !mentionsSymbol(portedText, input.ported.names))
      continue;
    const usage = extractTestPropUsage(portedText, [...input.ported.names], options);
    if (usage.notes.length) continue;
    const masked = maskCommentsAndStrings(portedText);
    const helfer = aufgerufeneHelfer(input.ported.code, masked);
    const children =
      usage.props.includes("children") || hasJsxChildren(portedText, input.ported.names);
    const sourceProps = new Set(
      extractTestPropUsage(sourceText, [...input.source.names], options).props,
    );
    for (const slot of slots) {
      let present: boolean;
      if (input.targetFw === "vue") {
        present =
          children ||
          /\b(?:slots|scopedSlots)\b/.test(masked) ||
          new RegExp(String.raw`\bh\s*\(\s*${portedNames}\s*,[^;]*?,`).test(masked) ||
          helfer.some(
            (body) =>
              /\b(?:slots|scopedSlots)\b/.test(body) ||
              new RegExp(String.raw`\bh\s*\(\s*${portedNames}\s*,[^;]*?,`).test(body),
          ) ||
          stringLiterals(portedText).some((literal) =>
            new RegExp(String.raw`<${portedNames}\b[^>]*[^/>]>|<${portedNames}>`).test(
              literal.value,
            ),
          );
      } else if (slot === "default") present = children;
      else {
        const token = slotToken(slot);
        const fromReference = referenceProps(slot);
        const key = slot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        present =
          usage.props.some(
            (prop) =>
              !sourceProps.has(prop) &&
              (slotToken(prop).includes(token) || fromReference.has(prop)),
          ) ||
          (children && fromReference.has("children")) ||
          (children && new RegExp(String.raw`(?<![\w$.])${key}['"]?\s*[:(]`).test(portedText));
      }
      if (!present) dropped.push({ title, slot });
    }
  }
  return dropped;
}

// ── Cast-Verbot ────────────────────────────────────────────────────────────

export function forbiddenCasts(code: string): string[] {
  const masked = maskCommentsAndStrings(code);
  const lineOf = (index: number) => code.slice(0, index).split("\n").length;
  const hits: string[] = [];
  for (const match of masked.matchAll(/\bas\s+any\b/g))
    hits.push(`Zeile ${lineOf(match.index)}: as any`);
  for (const match of masked.matchAll(/\bas\s+unknown\s+as\b/g))
    hits.push(`Zeile ${lineOf(match.index)}: as unknown as`);
  for (const match of code.matchAll(/@ts-(?:ignore|expect-error|nocheck)\b/g))
    hits.push(`Zeile ${lineOf(match.index)}: ${match[0]}`);
  return hits;
}

// ── Orakel-Literale ────────────────────────────────────────────────────────

export function extractOracleLiterals(code: string): OracleLiteral[] {
  const masked = maskCommentsAndStrings(code);
  const seen = new Set<number>();
  const literals: OracleLiteral[] = [];
  for (const match of masked.matchAll(ORACLE_CALL)) {
    const open = match.index + match[0].length - 1;
    const close = matchingBracket(masked, open);
    if (close < 0) continue;
    const segment = code.slice(open + 1, close);
    for (const literal of stringLiterals(segment)) {
      const absolute = open + 1 + literal.index;
      if (seen.has(absolute)) continue;
      seen.add(absolute);
      literals.push({ value: literal.value, index: absolute, call: match[1], kind: "string" });
    }
    const maskedSegment = masked.slice(open + 1, close);
    for (const regex of maskedSegment.matchAll(/(?:^|[(,\s])\/((?:\\.|[^/\n])+)\/[gimsuy]*/g)) {
      const absolute = open + 1 + regex.index;
      if (seen.has(absolute)) continue;
      seen.add(absolute);
      literals.push({ value: regex[1], index: absolute, call: match[1], kind: "regex" });
    }
  }
  return literals;
}

const collapse = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Testcode ohne die Argumente der Orakel-Aufrufe: Test-eigene Hilfskomponenten, Fixtures und
 *  Marker (z. B. `data-testid` einer Wrapper-Komponente) gelten als eigene Herkunft, solange sie
 *  nicht erst in der Assertion erfunden werden. */
export function nonOracleText(code: string): string {
  const masked = maskCommentsAndStrings(code);
  const chars = [...code];
  for (const match of masked.matchAll(ORACLE_CALL)) {
    const open = match.index + match[0].length - 1;
    const close = matchingBracket(masked, open);
    if (close < 0) continue;
    for (let index = open + 1; index < close; index++)
      if (chars[index] !== "\n") chars[index] = " ";
  }
  return chars.join("");
}

function regexTokens(body: string): string[] {
  return body
    .replace(/\\[dswDSWbBnrt]/g, " ")
    .replace(/\\(.)/g, "$1")
    .split(/[\^$.*+?()[\]{}|]/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3);
}

function importSpecifiers(code: string): Set<string> {
  const specs = new Set<string>();
  for (const match of code.matchAll(/\b(?:from|import|require)\s*\(?\s*(['"])([^'"]+)\1/g))
    specs.add(match[2]);
  return specs;
}

function isExemptLiteral(value: string, exempt: Set<string>): boolean {
  const v = collapse(value);
  if (v.length < 2) return true;
  if (ARIA_ROLES.has(v) || HTML_ATTRIBUTES.has(v)) return true;
  if (FRAMEWORK_COMPONENT_NAMES.has(v) || v.endsWith("-stub")) return true;
  if (exempt.has(v)) return true;
  if (/^(?:vue|react|@vue\/|@testing-library|vitest|\.\/|\.\.\/|src\/|@\/|~\/)/.test(v))
    return true;
  if (/\.(?:vue|tsx?|jsx?)$/.test(v)) return true;
  return false;
}

const HTML_TAGS = new Set(
  (
    "a abbr address article aside b bdi blockquote body br button caption cite code col colgroup dd del details " +
    "dfn dialog div dl dt em fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hgroup hr html i " +
    "iframe img input ins kbd label legend li main mark menu nav ol optgroup option output p picture pre progress " +
    "q s samp section select small span strong sub summary sup svg table tbody td template textarea tfoot th thead " +
    "time tr u ul var video audio canvas path g circle rect line polygon text use true false null undefined"
  ).split(" "),
);
const SELECTOR_PUNCTUATION = /[[\]=(),>+~*:.#]/;

/** Selektoren zerfallen in Tag-Namen (frei), Attribut-/Klassen-/ID-Namen und Werte (herkunftspflichtig). */
function selectorTokensPresent(value: string, corpus: string): boolean {
  if (!SELECTOR_PUNCTUATION.test(value)) return false;
  // Attributnamen sind frei: getByTestId('x') wird legitim zu '[data-testid="x"]', getByRole('r') zu
  // '[role="r"]' — herkunftspflichtig bleiben die Werte (x, r) sowie Klassen-/ID-Namen.
  const freeToken = (t: string): boolean =>
    HTML_TAGS.has(t.toLowerCase()) ||
    HTML_ATTRIBUTES.has(t.toLowerCase()) ||
    /^(?:data|aria)-[\w-]+$/i.test(t);
  const tokens = value
    .split(/[[\]="'(),>+~*:.#&?\/;\s]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !freeToken(t) && !/^\d+$/.test(t));
  return tokens.every((token) => corpus.includes(token));
}

function literalPresent(value: string, corpus: string): boolean {
  const v = collapse(value);
  if (corpus.includes(v)) return true;
  const decoded = collapse(v.replace(/\\[nrt]/g, " "));
  if (decoded !== v && corpus.includes(decoded)) return true;
  const alphabetic = collapse(v.replace(/\d+/g, " "));
  if (alphabetic.length >= 3 && /\d/.test(v) && corpus.includes(alphabetic)) return true;
  return selectorTokensPresent(v, corpus);
}

// ── Komponentenbezug ───────────────────────────────────────────────────────

function stripExt(rel: string): string {
  return rel.replace(/\.(?:vue|tsx?|jsx?|mjs|cjs)$/, "").replace(/\/index$/, "");
}

function resolveSpecifier(ctx: BundleContext, spec: string, fromRel: string): string | null {
  if (spec.startsWith("."))
    return stripExt(path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec)));
  for (const alias of ctx.aliases) {
    if (spec.startsWith(alias.prefix))
      return stripExt(
        path.posix.normalize(path.posix.join(alias.target, spec.slice(alias.prefix.length))),
      );
  }
  if (spec.startsWith("src/")) return stripExt(spec);
  return null;
}

/** Bezeichner, unter denen ein Testfile die Entry-Komponente importiert (Default- und Named-Importe). */
export function entryImportNames(ctx: BundleContext, testRel: string, code: string): string[] {
  const entryNoExt = stripExt(ctx.entryRel);
  const names = new Set<string>();
  const importRe =
    /import\s+(?:type\s+)?([A-Za-z_$][\w$]*)?\s*,?\s*(?:\{([^}]*)\})?\s*from\s*(['"])([^'"]+)\3/g;
  for (const match of code.matchAll(importRe)) {
    const resolved = resolveSpecifier(ctx, match[4], testRel);
    if (resolved !== entryNoExt) continue;
    if (match[1]) names.add(match[1]);
    for (const spec of (match[2] ?? "").split(",")) {
      const named = /^\s*(?:type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(
        spec,
      );
      if (named) names.add(named[2] ?? named[1]);
    }
  }
  if (names.size === 0 && typeof ctx.entryInfo?.symbol === "string")
    names.add(ctx.entryInfo.symbol);
  return [...names];
}

function entrySourceCode(ctx: BundleContext): string {
  const entry = ctx.closureBundle.find((f) => f.rel === ctx.entryRel);
  return entry?.content ?? "";
}

/** Deklarierte Schnittstelle der Entry-Komponente inklusive Options-API-Mixins/extends aus der Closure. */
export function entryDeclaredInterface(ctx: BundleContext): DeclaredInterface {
  const code = entrySourceCode(ctx);
  const declared = extractDeclaredInterface(ctx.sourceFw, code);
  if (ctx.sourceFw !== "vue") return declared;
  const masked = maskCommentsAndStrings(code);
  const names = new Set<string>();
  for (const match of masked.matchAll(/\bmixins\s*:\s*\[([^\]]*)\]/g))
    match[1]
      .split(",")
      .map((n) => n.trim())
      .filter(Boolean)
      .forEach((n) => names.add(n));
  for (const match of masked.matchAll(/\bextends\s*:\s*([A-Za-z_$][\w$]*)/g)) names.add(match[1]);
  if (names.size === 0) return declared;
  const props = new Set(declared.props);
  const emits = new Set(declared.emits);
  for (const match of code.matchAll(/import\s+([A-Za-z_$][\w$]*)\s+from\s*(['"])([^'"]+)\2/g)) {
    if (!names.has(match[1])) continue;
    const base = resolveSpecifier(ctx, match[3], ctx.entryRel);
    const file = base ? ctx.closureBundle.find((f) => stripExt(f.rel) === base) : undefined;
    if (!file) continue;
    const mixin = extractVueInterface(file.content);
    mixin.props.forEach((p) => props.add(p));
    mixin.emits.forEach((e) => emits.add(e));
  }
  return { props: [...props], emits: [...emits] };
}

/** Erlaubte Prop-Namen (kanonisch) für die Entry-Komponente im Port. */
export function allowedEntryProps(ctx: BundleContext, sourceTestProps: string[]): string[] {
  const declared = entryDeclaredInterface(ctx);
  const allowed = new Set<string>();
  for (const prop of declared.props) addNormalized(allowed, prop);
  for (const emit of declared.emits) {
    allowed.add(emitToCallbackProp(emit));
    addNormalized(allowed, emit);
  }
  for (const prop of sourceTestProps) allowed.add(prop);
  return [...allowed].sort();
}

function isAllowedProp(prop: string, allowed: Set<string>): boolean {
  if (allowed.has(prop) || ALWAYS_ALLOWED_PROPS.has(prop)) return true;
  return ALLOWED_PROP_PREFIXES.some(
    (prefix) => prop.startsWith(prefix) && prop.length > prefix.length,
  );
}

/** Prompt-Block: deklarierte Schnittstelle der Entry-Komponente und die im Quelltest gesetzten Props. */
export function describeEntryInterface(
  ctx: BundleContext,
  ports: PortPair[] = portTargets(ctx),
  options: C4Options = {},
): string {
  const entryCode = entrySourceCode(ctx);
  if (!entryCode || !ctx.isComponentFile(ctx.entryRel)) return "";
  const declared = entryDeclaredInterface(ctx);
  const sourceProps = new Set<string>();
  for (const port of ports.filter((p) => ctx.isTestRel(p.rel)))
    extractTestPropUsage(
      port.content,
      entryImportNames(ctx, port.rel, port.content),
      options,
    ).props.forEach((p) => sourceProps.add(p));
  if (declared.props.length === 0 && declared.emits.length === 0 && sourceProps.size === 0)
    return "";
  const symbol = typeof ctx.entryInfo?.symbol === "string" ? ctx.entryInfo.symbol : ctx.entryRel;
  const eventLine =
    declared.emits.length && ctx.targetFw === "react"
      ? `Events des Quellcodes → Callback-Props im Ziel: ${declared.emits.map((e) => `${e} → ${emitToCallbackProp(e)}`).join(", ")}\n`
      : declared.emits.length
        ? `Events/Callbacks: ${declared.emits.join(", ")}\n`
        : "";
  return (
    `Schnittstelle der Zielkomponente ${symbol} (${ctx.entryRel}) — verbindlich:\n` +
    `Deklarierte Props: ${declared.props.join(", ") || "(keine)"}\n` +
    eventLine +
    `Im Quelltest verwendete Props: ${[...sourceProps].sort().join(", ") || "(keine)"}\n` +
    `Verwende im Port AUSSCHLIESSLICH diese Namen (gleiche Schreibweise, Events als on<Event>-Callbacks). ` +
    `Benenne nichts um, erfinde keine Props, lasse keine im Quelltest gesetzte Prop weg.`
  );
}

// ── Gate C4 ────────────────────────────────────────────────────────────────

/** Kommt ein (kollabiertes) Quell-Orakel-Literal unter den Literalen des Ports vor? */
export function sourceLiteralCovered(value: string, portedLiteralValues: string[]): boolean {
  if (portedLiteralValues.some((candidate) => candidate.includes(value))) return true;
  // React-DOM-Propname im Quelltest, im Vue-Port als HTML-Attribut (attribut-kleinschreibung).
  const htmlName = Object.hasOwn(REACT_DOM_ATTRIBUTES, value)
    ? REACT_DOM_ATTRIBUTES[value]
    : undefined;
  if (htmlName && portedLiteralValues.includes(htmlName)) return true;
  // Mehrteilige Klassenlisten ('a b') dürfen im Port als Einzelliterale (toContain('a'), …) auftreten.
  const parts = value.split(" ");
  return (
    parts.length > 1 &&
    parts.every((part) => portedLiteralValues.some((candidate) => candidate.includes(part)))
  );
}

export function c4ContractPreserved(
  ctx: BundleContext,
  logger: Logger,
  ports: PortPair[] = portTargets(ctx),
  options: C4Options = {},
): C4Result {
  const notes: string[] = [];
  const readPorted = (target: string): string => {
    const file = path.join(ctx.scaffold, target);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  };
  const specPorts = ports.filter((p) => ctx.isTestRel(p.rel));
  const portedByTarget = new Map(ports.map((p) => [p.target, readPorted(p.target)] as const));

  // Cast-Verbot auf allen ausgegebenen Dateien (Specs und Helfer).
  const casts: string[] = [];
  for (const port of ports)
    for (const hit of forbiddenCasts(portedByTarget.get(port.target) ?? ""))
      casts.push(`${port.target} ${hit}`);

  // Schnittstellen-Erhalt für die Entry-Komponente.
  const entryCode = entrySourceCode(ctx);
  const declared = entryDeclaredInterface(ctx);
  const component = typeof ctx.entryInfo?.symbol === "string" ? ctx.entryInfo.symbol : null;
  const sourceTestProps = new Set<string>();
  const portedTestProps = new Set<string>();
  let portedUnresolved = false;
  for (const port of specPorts) {
    const sourceUsage = extractTestPropUsage(
      port.content,
      entryImportNames(ctx, port.rel, port.content),
      options,
    );
    sourceUsage.props.forEach((p) => sourceTestProps.add(p));
    sourceUsage.notes.forEach((n) => notes.push(`Quelle ${port.rel}: ${n}`));
    const portedCode = portedByTarget.get(port.target) ?? "";
    const portedUsage = extractTestPropUsage(
      portedCode,
      entryImportNames(ctx, port.target, portedCode),
      options,
    );
    portedUsage.props.forEach((p) => portedTestProps.add(p));
    portedUsage.notes.forEach((n) => notes.push(`Port ${port.target}: ${n}`));
    if (portedUsage.notes.some((n) => /nicht auflösbar|ohne erkennbare/.test(n)))
      portedUnresolved = true;
  }
  const interfaceChecked =
    ctx.isComponentFile(ctx.entryRel) &&
    (declared.props.length > 0 || declared.emits.length > 0 || sourceTestProps.size > 0);
  const allowed = new Set(allowedEntryProps(ctx, [...sourceTestProps]));
  if (options.setProps) {
    const selected = new Set(ports.map((port) => port.target));
    for (const port of portTargets(ctx)) {
      if (!ctx.isTestRel(port.rel) || selected.has(port.target)) continue;
      const code = readPorted(port.target);
      for (const prop of extractTestPropUsage(
        code,
        entryImportNames(ctx, port.target, code),
        options,
      ).props)
        allowed.add(prop);
    }
  }
  const unknownProps = interfaceChecked
    ? [...portedTestProps].filter((p) => !isAllowedProp(p, allowed)).sort()
    : [];
  // Reicht der Port Props über einen nicht auflösbaren Spread durch (z. B. Mount-Helfer mit Parameter),
  // ist "fehlt im Port" nicht entscheidbar; wie auf der Quellseite bleibt es dann bei einer Notiz.
  const droppedProps =
    interfaceChecked && !portedUnresolved
      ? [...sourceTestProps]
          .filter((p) => !portedTestProps.has(p) && !ALWAYS_ALLOWED_PROPS.has(p))
          .sort()
      : [];
  if (interfaceChecked && portedUnresolved)
    notes.push("Prüfung fehlender Props übersprungen (Spread im Port nicht auflösbar)");
  if (!interfaceChecked)
    notes.push("Schnittstellenprüfung übersprungen (keine Komponenten-Schnittstelle erkannt)");

  // Literal-Provenienz.
  const corpus = collapse(
    [
      ...specPorts.map((p) => p.content),
      ...ctx.testsBundle.map((f) => f.content),
      ...ctx.closureBundle.map((f) => f.content),
    ].join("\n"),
  );
  const emitVariants = new Set<string>();
  for (const emit of declared.emits) {
    emitVariants.add(emit);
    emitVariants.add(camel(emit));
    emitVariants.add(emitToCallbackProp(emit));
  }
  const unprovenanced: string[] = [];
  const missingSource: string[] = [];
  const portedLiteralValues = specPorts.flatMap((p) =>
    stringLiterals(portedByTarget.get(p.target) ?? "").map((l) => collapse(l.value)),
  );
  for (const port of specPorts) {
    const portedCode = portedByTarget.get(port.target) ?? "";
    const exempt = new Set([...emitVariants, ...importSpecifiers(portedCode)]);
    const portCorpus = `${corpus} ${collapse(nonOracleText(portedCode))}`;
    for (const literal of extractOracleLiterals(portedCode)) {
      if (literal.kind === "regex") {
        const missing = regexTokens(literal.value).filter((t) => !portCorpus.includes(t));
        if (missing.length)
          unprovenanced.push(
            `${port.target}: ${literal.call}(/${literal.value}/) — Fragment(e) ohne Herkunft: ${missing.join(", ")}`,
          );
        continue;
      }
      if (isExemptLiteral(literal.value, exempt)) continue;
      if (!literalPresent(literal.value, portCorpus))
        unprovenanced.push(
          `${port.target}: ${literal.call}(… '${collapse(literal.value)}' …) kommt weder in Quelltests, Closure noch im Testcode selbst vor`,
        );
    }
    const sourceExempt = new Set([...emitVariants, ...importSpecifiers(port.content)]);
    for (const literal of extractOracleLiterals(port.content)) {
      if (literal.kind === "regex") continue;
      if (isExemptLiteral(literal.value, sourceExempt)) continue;
      const v = collapse(literal.value);
      if (sourceLiteralCovered(v, portedLiteralValues)) continue;
      missingSource.push(
        `${port.rel}: ${literal.call}(… '${v}' …) fehlt als Literal im Port ${port.target}`,
      );
    }
  }

  const slotDrops: string[] = [];
  // Ohne Bedingung auf die Entry-Datei: Slots erkennt die Prüfung nur an einem Mount bzw.
  // JSX-Element des fokalen Symbols, auch bei Komponenten in `.tsx`/`.ts` (defineComponent).
  if (options.slots) {
    const side = (rel: string, code: string): SlotCheckSide => ({
      code,
      names: entryImportNames(ctx, rel, code),
    });
    const selected = new Set(ports.map((port) => port.target));
    const references = portTargets(ctx)
      .filter((port) => ctx.isTestRel(port.rel) && !selected.has(port.target))
      .map((port) => ({
        source: side(port.rel, port.content),
        ported: side(port.target, readPorted(port.target)),
      }));
    for (const port of specPorts)
      for (const drop of droppedSlots({
        sourceFw: ctx.sourceFw,
        targetFw: ctx.targetFw,
        source: side(port.rel, port.content),
        ported: side(port.target, portedByTarget.get(port.target) ?? ""),
        references,
        options,
      }))
        slotDrops.push(`'${drop.slot}' (${port.target}, Test „${drop.title}“)`);
  }

  const violations = [
    ...casts.map((c) => `Cast-Verbot: ${c}`),
    ...unknownProps.map(
      (p) =>
        `Unbekannte Prop an ${component ?? "Entry"}: '${p}' (erlaubt: ${[...allowed].join(", ") || "—"})`,
    ),
    ...droppedProps.map((p) => `Im Quelltest gesetzte Prop fehlt im Port: '${p}'`),
    ...slotDrops.map(
      (drop) =>
        `Im Quelltest gesetzter Slot fehlt im Port: ${drop} — Gegenstück wie in den Referenzports ` +
        "ergänzen; gibt es kein Vorbild, den Test als nicht portierbar melden (`kein-vorbild-slot`)",
    ),
    ...unprovenanced.map((l) => `Literal ohne Herkunft: ${l}`),
    ...missingSource.map((l) => `Quell-Literal fehlt: ${l}`),
  ];
  const ok = violations.length === 0;
  logger.log(
    `  C4 Vertragstreue: Casts ${casts.length} · unbekannte Props ${unknownProps.length} · fehlende Props ${droppedProps.length} · Literale ohne Herkunft ${unprovenanced.length} · fehlende Quell-Literale ${missingSource.length} -> ${ok ? "OK" : "VERLETZT"}${interfaceChecked ? "" : " (Schnittstelle nicht geprüft)"}`,
  );
  return {
    ok,
    component,
    interfaceChecked,
    declared,
    allowedProps: [...allowed].sort(),
    sourceTestProps: [...sourceTestProps].sort(),
    portedTestProps: [...portedTestProps].sort(),
    forbiddenCasts: casts,
    unknownProps,
    droppedProps,
    unprovenancedLiterals: unprovenanced,
    missingSourceLiterals: missingSource,
    ...(options.slots ? { droppedSlots: slotDrops } : {}),
    notes,
    violations,
  };
}
