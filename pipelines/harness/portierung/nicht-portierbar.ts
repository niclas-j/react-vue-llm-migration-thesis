/**
 * Meldung „nicht portierbar“ im Synth-Port: Nutzt ein Quelltest ein Schnittstellenelement, für das
 * weder Gerüst noch Referenzports ein Vorbild zeigen, lässt das Modell ihn weg und meldet ihn mit
 * einer Kommentarzeile am Dateianfang. Die Meldung richtet sich allein nach Quelltest und
 * Zielschnittstelle, nie nach dem Ergebnis einer Lösung.
 */
import {
  listTestCases,
  pruneFailingTests,
} from "../../version-harness/src/test-synthesis/prune.js";

export const NICHT_PORTIERBAR_GRUENDE = [
  "kein-vorbild-ereignis",
  "kein-vorbild-rueckgabe",
  "kein-vorbild-setter",
  "kein-vorbild-attribut",
  "kein-vorbild-ereignisobjekt",
  "kein-vorbild-store",
  "kein-vorbild-slot",
  "rerender-nicht-reaktiv",
  "provider-ohne-entsprechung",
] as const;
export type NichtPortierbarGrund = (typeof NICHT_PORTIERBAR_GRUENDE)[number];

export interface NichtPortierbar {
  title: string;
  reason: NichtPortierbarGrund;
}

/**
 * Test, den der Port melden muss, weil sich deterministisch aus Quelltest und Zielschnittstelle
 * ergibt, dass ein Vorbild fehlt. Portiert der Port ihn trotzdem, ist das ein Testcode-Fehler.
 */
export interface Pflichtmeldung {
  title: string;
  reason: NichtPortierbarGrund;
  /** Anlass in einem Halbsatz, z. B. „Ereignis `update:open` ohne Vorbild“. */
  anlass: string;
  /** Zulässiger Ausweg neben der Meldung, z. B. die Bereitstellung im Port nachziehen. */
  alternative?: string;
}

export interface NichtPortierbarMeldung {
  entries: NichtPortierbar[];
  /** Verstöße gegen das Meldeformat; nicht leer heißt: Testcode-Fehler, nächste Runde. */
  errors: string[];
  /** Quelltest ohne die gemeldeten Tests (Bezug für C3 und C4). */
  remainingSource: string;
  remainingTests: number;
  sourceTests: number;
  /** Mehr als die Hälfte der Quelltests gemeldet (nur Kennzeichen, keine Ablehnung). */
  shareHigh: boolean;
}

const MARKER = /^[ \t]*\/\/[ \t]*NICHT-PORTIERBAR\b(.*)$/gm;
// Beinahe-Meldezeile (verschriebenes Kennwort, etwa mit formgleichen Zeichen eines anderen
// Alphabets): bliebe sie unerkannt, fehlte der Test ohne Meldung und ohne verwertbare Rückmeldung.
const BEINAHE_MARKER = /^[ \t]*\/\/[ \t]*NICHT-PORT(?!IERBAR\b).*$/gm;
const MARKER_BODY = /^:\s*"(.*)"\s*(?:—|–|-{1,2})\s*(\S+)\s*$/;

function unescapeTitle(raw: string): string {
  return raw.replace(/\\(["'`\\])/g, "$1");
}

/**
 * Liest die Meldezeilen `// NICHT-PORTIERBAR: "<Testtitel>" — <grund-code>` der portierten Datei
 * und prüft sie gegen den Quelltest: Titel muss exakt ein Quelltest sein, Grund aus der festen
 * Liste, und ein gemeldeter Test darf nicht zugleich portiert sein.
 */
export function leseNichtPortierbar(
  ported: string,
  source: string,
  pflicht: readonly Pflichtmeldung[] = [],
): NichtPortierbarMeldung {
  const sourceTitles = listTestCases(source).map((test) => test.title);
  const known = new Set(sourceTitles.filter((title): title is string => title !== null));
  const portedTitles = new Set(listTestCases(ported).map((test) => test.title));
  const entries: NichtPortierbar[] = [];
  const errors: string[] = [];
  for (const match of ported.matchAll(MARKER)) {
    const body = MARKER_BODY.exec(match[1].trim());
    if (!body) {
      errors.push(
        `Meldezeile nicht im Format \`// NICHT-PORTIERBAR: "<exakter Testtitel der Quelle>" — <grund-code>\`: ${match[0].trim()}`,
      );
      continue;
    }
    const title = known.has(body[1]) ? body[1] : unescapeTitle(body[1]);
    const reason = body[2] as NichtPortierbarGrund;
    if (!NICHT_PORTIERBAR_GRUENDE.includes(reason)) {
      errors.push(
        `Unbekannter Grund-Code „${body[2]}“ für „${title}“; erlaubt: ${NICHT_PORTIERBAR_GRUENDE.join(", ")}.`,
      );
      continue;
    }
    if (!known.has(title)) {
      errors.push(`Gemeldeter Titel „${title}“ ist kein Testtitel der Quelle (exakt übernehmen).`);
      continue;
    }
    if (entries.some((entry) => entry.title === title)) {
      errors.push(`Test „${title}“ ist mehrfach als nicht portierbar gemeldet.`);
      continue;
    }
    if (portedTitles.has(title)) {
      errors.push(
        `Test „${title}“ ist als nicht portierbar gemeldet und zugleich portiert; entweder melden oder portieren.`,
      );
      continue;
    }
    entries.push({ title, reason });
  }
  for (const match of ported.matchAll(BEINAHE_MARKER))
    errors.push(
      `Meldezeile mit verschriebenem Kennwort (exakt \`NICHT-PORTIERBAR\` in lateinischen Großbuchstaben): ${match[0].trim()}`,
    );
  const pflichtTitel = new Set<string>();
  for (const vorgabe of pflicht) {
    if (pflichtTitel.has(vorgabe.title) || !known.has(vorgabe.title)) continue;
    pflichtTitel.add(vorgabe.title);
    const gemeldet = entries.find((entry) => entry.title === vorgabe.title);
    const erlaubt = pflicht
      .filter((other) => other.title === vorgabe.title)
      .map((other) => other.reason);
    if (gemeldet && erlaubt.includes(gemeldet.reason)) continue;
    const anlass = pflicht
      .filter((other) => other.title === vorgabe.title)
      .map((other) => other.anlass)
      .join("; ");
    const melden = `weglassen und mit \`// NICHT-PORTIERBAR: "${vorgabe.title}" — ${erlaubt[0]}\` melden`;
    errors.push(
      gemeldet
        ? `Test „${vorgabe.title}“ ist mit „${gemeldet.reason}“ gemeldet; zutreffend ist \`${erlaubt[0]}\` (${anlass}).`
        : vorgabe.alternative
          ? `Test „${vorgabe.title}“: ${anlass} — ${vorgabe.alternative} oder den Test ${melden}.`
          : `Test „${vorgabe.title}“ hat kein Vorbild der Zielschnittstelle (${anlass}) und ist nicht zu portieren: ${melden}.`,
    );
  }
  const pruned = pruneFailingTests(
    source,
    entries.map((entry) => entry.title),
  );
  const remainingTests = listTestCases(pruned.code).length;
  return {
    entries,
    errors,
    remainingSource: pruned.code,
    remainingTests,
    sourceTests: sourceTitles.length,
    shareHigh: (sourceTitles.length - remainingTests) * 2 > sourceTitles.length,
  };
}

export function nichtPortierbarFehlertext(errors: readonly string[]): string {
  return (
    `Ungültige Meldung „nicht portierbar“ (Meldezeilen korrigieren oder den Test portieren):\n` +
    errors.map((error) => `- ${error}`).join("\n")
  );
}

/** Zusatz der Retry-Prompts im Synth-Port: die Meldung ist kein Ausweg aus Testcode-Fehlern. */
export const NICHT_PORTIERBAR_RETRY_HINWEIS =
  `Bereits mit \`// NICHT-PORTIERBAR: …\` gemeldete Tests bleiben gemeldet und weggelassen; die ` +
  `Meldezeilen stehen weiter am Dateianfang. Die genannten Fehler sind im Testcode zu beheben: ` +
  `„nicht portierbar“ gilt ausschließlich für die in den Zusatzregeln genannten Schnittstellenfälle ` +
  `ohne Vorbild und ist kein Ausweg für Tests, die nicht kompilieren, werfen oder ein Gate verletzen.`;

/** Prompt-Block (erste Runde und Retries) mit den Tests, die zu melden sind. */
export function pflichtmeldungBlock(pflicht: readonly Pflichtmeldung[]): string {
  if (!pflicht.length) return "";
  return (
    `Für diese Tests gibt es kein Vorbild der Zielschnittstelle; melde sie als nicht portierbar:\n` +
    pflicht
      .map((vorgabe) => `- "${vorgabe.title}" — ${vorgabe.reason} (${vorgabe.anlass})`)
      .join("\n")
  );
}
