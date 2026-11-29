/**
 * Deterministische Vorgaben des Synth-Ports für die Meldung „nicht portierbar“: Welche Tests ein
 * Schnittstellenelement verwenden, für das weder die Referenzports noch die deklarierte
 * Schnittstelle ein Vorbild zeigen, und welche Tests einen Provider der Quelle ohne Entsprechung
 * portieren. Beides richtet sich allein nach Quelltest, Referenzports und Schnittstelle, nie nach
 * dem Ergebnis einer Lösung, und ist bewusst eng gefasst: im Zweifel keine Vorgabe.
 */
import type { BundleContext } from "../shared/bundle.js";
import { maskCommentsAndStrings, matchingBracket, splitTopLevel } from "../shared/code-mask.js";
import {
  chainRoot,
  mountHelpers,
  mountWrappers,
  testsByTitle,
} from "../shared/synth-port-muster.js";
import {
  allowedEntryProps,
  emitToCallbackProp,
  mentionsSymbol,
  namePattern,
  normalizePropName,
  vueSlotKeys,
} from "./contract-gates.js";
import type { Pflichtmeldung } from "./nicht-portierbar.js";

export interface InterfaceGap {
  title: string;
  element: string;
  kind: "ereignis" | "slot";
}

export interface ReferenceTests {
  source: string;
  ported: string;
}

/** Native DOM-Ereignisse: ihr Gegenstück im Ziel (`onClick` …) ist Konvention, kein Vorbildfall. */
const NATIVE_EVENTS = new Set(
  (
    "click dblclick mousedown mouseup mouseenter mouseleave mouseover mouseout mousemove " +
    "contextmenu keydown keyup keypress focus blur focusin focusout input change submit reset " +
    "scroll wheel touchstart touchend touchmove pointerdown pointerup pointermove pointerenter " +
    "pointerleave drag dragstart dragend dragover dragenter dragleave drop select load error " +
    "copy cut paste compositionstart compositionend animationend transitionend"
  ).split(" "),
);

/** Ereignisnamen, die ein Vue-Testblock am Mount-Wrapper über `emitted` abfragt. */
export function emittedEvents(text: string, wrappers: ReadonlySet<string>): string[] {
  const masked = maskCommentsAndStrings(text);
  const events = new Set<string>();
  for (const match of masked.matchAll(/\.\s*emitted\s*\(/g)) {
    const chain = chainRoot(masked, match.index);
    if (!chain || chain.links > 0 || !wrappers.has(chain.root)) continue;
    const open = match.index + match[0].length - 1;
    const close = matchingBracket(masked, open);
    if (close < 0) continue;
    const argument = /^\s*(['"`])([\w:.-]+)\1\s*$/.exec(text.slice(open + 1, close))?.[2];
    if (argument) {
      events.add(argument);
      continue;
    }
    if (masked.slice(open + 1, close).trim()) continue;
    const rest = text.slice(close + 1);
    const member =
      /^\s*!?\s*\??\.\s*([A-Za-z_$][\w$]*)/.exec(rest)?.[1] ??
      /^\s*!?\s*(?:\?\.)?\s*\[\s*(['"`])([\w:.-]+)\1\s*\]/.exec(rest)?.[2];
    if (member && !(member in Object.prototype)) events.add(member);
  }
  return [...events];
}

/**
 * Deklariert die Komponente ihre Ereignisse über etwas, das sich nicht als Namensliste lesen lässt
 * (Konstante, Spread, importierte Liste)? Dann ist „nicht deklariert“ nicht entscheidbar.
 */
export function emitsUnresolved(entry: string): boolean {
  const masked = maskCommentsAndStrings(entry);
  for (const match of masked.matchAll(/\bemits\s*:\s*|\bdefineEmits\s*\(\s*/g)) {
    const at = match.index + match[0].length;
    if (masked[at] === ")") continue;
    if (masked[at] !== "[" && masked[at] !== "{") return true;
    const close = matchingBracket(masked, at);
    if (close < 0) return true;
    for (const [start, end] of splitTopLevel(masked, at + 1, close)) {
      const item = masked.slice(start, end).trim();
      if (!item) continue;
      if (masked[at] === "[" ? !/^(['"`])\s*\1$/.test(item) : /^(?:\.\.\.|\[)/.test(item))
        return true;
    }
  }
  return false;
}

function mentions(code: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(String.raw`(?<![\w$-])${escaped}(?![\w$-]|:[\w$])`).test(code);
}

/**
 * Tests des Quelltests (Vue-Quelle, Komponente), die ein Ereignis über `emitted` abfragen oder
 * einen benannten Slot setzen, für den es kein Vorbild gibt. Vorbild ist jedes Vorkommen des Namens
 * im Quelltest eines Referenzports, die zugehörige Callback-Prop in einem Referenzport oder die
 * Deklaration in der Schnittstelle, wie C4 sie bestimmt (`update:open` ↔ `onUpdateOpen`).
 */
export function interfaceGaps(
  ctx: BundleContext,
  source: { rel: string; content: string; names: readonly string[] },
  references: readonly ReferenceTests[],
): InterfaceGap[] {
  if (ctx.sourceFw !== "vue") return [];
  const allowed = new Set(allowedEntryProps(ctx, []));
  const entry = ctx.closureBundle.find((file) => file.rel === ctx.entryRel)?.content ?? "";
  const emitsOpen = emitsUnresolved(entry);
  const masked = maskCommentsAndStrings(source.content);
  const wrappers = mountWrappers(masked, mountHelpers(masked));
  const shown = (name: string): boolean =>
    references.some((reference) => mentions(reference.source, name));
  const eventKnown = (event: string): boolean => {
    const callback = emitToCallbackProp(event);
    return (
      emitsOpen ||
      NATIVE_EVENTS.has(event.toLowerCase()) ||
      allowed.has(callback) ||
      shown(event) ||
      references.some((reference) => mentions(reference.ported, callback))
    );
  };
  const slotKnown = (slot: string): boolean => {
    const prop = normalizePropName(slot);
    return slot === "default" || (prop !== null && allowed.has(prop)) || shown(slot);
  };
  const gaps: InterfaceGap[] = [];
  for (const [title, text] of testsByTitle(source.content)) {
    for (const event of emittedEvents(text, wrappers))
      if (!eventKnown(event)) gaps.push({ title, element: event, kind: "ereignis" });
    for (const slot of vueSlotKeys(text, source.names))
      if (!slotKnown(slot)) gaps.push({ title, element: slot, kind: "slot" });
  }
  return gaps;
}

export function gapPflicht(gaps: readonly InterfaceGap[]): Pflichtmeldung[] {
  return gaps.map((gap) =>
    gap.kind === "ereignis"
      ? {
          title: gap.title,
          reason: "kein-vorbild-ereignis",
          anlass: `Ereignis \`${gap.element}\` ohne Vorbild`,
        }
      : {
          title: gap.title,
          reason: "kein-vorbild-slot",
          anlass: `Slot \`${gap.element}\` ohne Vorbild`,
        },
  );
}

const PROVIDER_OPEN = /<([A-Z][\w$.]*Provider)\s+[A-Za-z_$]/g;
const GLOBAL_PROVISION = /^\s*(?:provide|plugins|config|mocks)\s*(?::|,|$)/;

/** Provider mit mindestens einer Prop, die im Testblock das fokale Symbol umschließen. */
export function wrappingProviders(text: string, names: readonly string[]): string[] {
  const focal = namePattern(names);
  if (!focal) return [];
  const masked = maskCommentsAndStrings(text);
  const found = new Set<string>();
  for (const match of masked.matchAll(PROVIDER_OPEN)) {
    if (names.includes(match[1])) continue;
    const closing = masked.indexOf(`</${match[1]}`, match.index);
    if (closing < 0) continue;
    if (new RegExp(String.raw`<${focal}(?![\w$.-])`).test(masked.slice(match.index + 1, closing)))
      found.add(match[1]);
  }
  return [...found];
}

/** Stellt der Vue-Testblock erkennbar etwas bereit, oder ist das nicht entscheidbar? */
function providesOrUnclear(text: string): boolean {
  const masked = maskCommentsAndStrings(text);
  if (/(?<![\w$])provide\s*\(/.test(masked)) return true;
  for (const match of masked.matchAll(/(?<![\w$.])global\s*(:\s*)?/g)) {
    const at = match.index + match[0].length;
    if (!match[1] || masked[at] !== "{") return true;
    const close = matchingBracket(masked, at);
    if (close < 0) return true;
    for (const [start, end] of splitTopLevel(masked, at + 1, close)) {
      const entry = masked.slice(start, end);
      if (GLOBAL_PROVISION.test(entry) || /^\s*\.\.\./.test(entry)) return true;
    }
  }
  return false;
}

/**
 * React → Vue: Der Quelltest rendert das fokale Symbol in einem Provider mit Props, der
 * gleichnamige Test des Ports mountet es unmittelbar und stellt nichts bereit (`global.provide`,
 * `plugins`, `config`, `mocks`, `provide(…)`). Mount über Helfer oder Wrapper-Komponente und eine
 * dateiweite Bereitstellung (`config.global`) sind nicht entscheidbar und bleiben außen vor.
 */
export function providerPflicht(
  sourceFw: string,
  targetFw: string,
  source: { content: string; names: readonly string[] },
  ported: { content: string; names: readonly string[] },
): Pflichtmeldung[] {
  if (sourceFw !== "react" || targetFw !== "vue") return [];
  const focal = namePattern(ported.names);
  if (!focal) return [];
  if (/\bconfig\s*\.\s*global\b/.test(maskCommentsAndStrings(ported.content))) return [];
  const portedTests = testsByTitle(ported.content);
  const direct = new RegExp(String.raw`(?<![\w$.])(?:mount|shallowMount)\s*\(\s*${focal}\s*[,)]`);
  const pflicht: Pflichtmeldung[] = [];
  for (const [title, text] of testsByTitle(source.content)) {
    const providers = wrappingProviders(text, source.names);
    if (!providers.length) continue;
    const portedText = portedTests.get(title);
    if (portedText === undefined || !mentionsSymbol(portedText, ported.names)) continue;
    if (!direct.test(maskCommentsAndStrings(portedText)) || providesOrUnclear(portedText)) continue;
    pflicht.push({
      title,
      reason: "provider-ohne-entsprechung",
      anlass: `der Quelltest rendert in \`<${providers[0]} …>\`, der Port stellt nichts bereit`,
      alternative:
        "die Bereitstellung wie in den Referenzports nachziehen (`global: { provide | plugins }`)",
    });
  }
  return pflicht;
}
