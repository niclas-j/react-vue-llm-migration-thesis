/**
 * Ergänzt fehlende Runner-Funktionen im vorhandenen Runner-Import des Kandidaten. Repositories ohne
 * Test-Globals importieren `describe`, `it` oder `expect` explizit; vergisst das Modell einen Namen,
 * scheitert sonst die ganze Datei an der Kollektion. Bewusst eng: nur bekannte Namen und nur, wenn
 * der Kandidat bereits aus dem Runner-Paket importiert.
 */
import { maskCommentsAndStrings } from "../shared/code-mask.js";

const SHARED_NAMES = [
  "describe",
  "it",
  "test",
  "expect",
  "beforeEach",
  "afterEach",
  "beforeAll",
  "afterAll",
];

const RUNNER_NAMES: Record<string, string[]> = {
  vitest: [...SHARED_NAMES, "vi"],
  "@jest/globals": [...SHARED_NAMES, "jest"],
};

const NAMED_IMPORT = /import\s+(type\s+)?(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]*)\}\s*from\s*(['"])/g;
const ANY_IMPORT = /import\s+(?:type\s+)?([^;'"]*?)\s*from\s*['"]/g;

function localNames(specifiers: string): string[] {
  return specifiers
    .split(",")
    .map((entry) => entry.trim().replace(/^type\s+/, ""))
    .filter(Boolean)
    .map((entry) => entry.split(/\s+as\s+/).at(-1) as string);
}

function isDeclared(masked: string, name: string): boolean {
  for (const match of masked.matchAll(ANY_IMPORT)) {
    if (new RegExp(`(?<![\\w$])${name}(?![\\w$])`).test(match[1])) return true;
  }
  return (
    new RegExp(`(?:const|let|var|function|class)\\s+${name}(?![\\w$])`).test(masked) ||
    new RegExp(`(?:const|let|var)\\s*\\{[^}]*(?<![\\w$])${name}(?![\\w$:])[^}]*\\}\\s*=`).test(
      masked,
    )
  );
}

function isUsedFree(masked: string, name: string): boolean {
  return new RegExp(`(?<![.\\w$])${name}\\s*[.(]`).test(masked);
}

export interface ImportNormalization {
  code: string;
  added: string[];
}

export function normalizeRunnerImports(code: string): ImportNormalization {
  const masked = maskCommentsAndStrings(code);
  for (const match of masked.matchAll(NAMED_IMPORT)) {
    if (match[1]) continue;
    const start = match.index ?? 0;
    const quoteAt = start + match[0].length - 1;
    const closing = code.indexOf(match[3], quoteAt + 1);
    if (closing < 0) continue;
    const names = RUNNER_NAMES[code.slice(quoteAt + 1, closing)];
    if (!names) continue;
    const braceOpen = masked.indexOf("{", start);
    const braceClose = masked.indexOf("}", braceOpen);
    const specifiers = code.slice(braceOpen + 1, braceClose);
    const imported = new Set(localNames(specifiers));
    const added = names.filter(
      (name) => !imported.has(name) && isUsedFree(masked, name) && !isDeclared(masked, name),
    );
    if (!added.length) return { code, added: [] };
    const kept = specifiers.replace(/[\s,]+$/, "");
    const multiline = specifiers.includes("\n");
    const merged = multiline
      ? `${kept},\n${added.map((name) => `  ${name},`).join("\n")}\n`
      : `${kept}, ${added.join(", ")} `;
    return { code: `${code.slice(0, braceOpen + 1)}${merged}${code.slice(braceClose)}`, added };
  }
  return { code, added: [] };
}
