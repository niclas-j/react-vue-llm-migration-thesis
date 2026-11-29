export type LanguageClass = "ts" | "js" | "mixed";

const TS_EXT = new Set([".ts", ".tsx"]);
const JS_EXT = new Set([".js", ".jsx", ".mjs", ".cjs"]);

function extension(rel: string): string {
  const index = rel.lastIndexOf(".");
  return index < 0 ? "" : rel.slice(index).toLowerCase();
}

/** Sprache einer ausgeführten First-Party-Implementierungsdatei. */
export function implementationLanguage(rel: string, content: string): LanguageClass {
  const ext = extension(rel);
  if (TS_EXT.has(ext)) return "ts";
  if (JS_EXT.has(ext)) return "js";
  if (ext !== ".vue") return "mixed";

  const scripts = [...content.matchAll(/<script\b([^>]*)>/gi)].map((match) => match[1]);
  if (scripts.length === 0) return "js";
  const scriptLanguages = scripts.map((attrs) =>
    /\blang\s*=\s*["'](?:ts|typescript)["']/i.test(attrs) ? "ts" : "js",
  );
  return scriptLanguages.every((language) => language === "ts")
    ? "ts"
    : scriptLanguages.every((language) => language === "js")
      ? "js"
      : "mixed";
}

export function combineLanguages(languages: LanguageClass[]): LanguageClass {
  if (languages.length === 0) return "mixed";
  return languages.every((language) => language === "ts")
    ? "ts"
    : languages.every((language) => language === "js")
      ? "js"
      : "mixed";
}

export function symbolLanguage(before: LanguageClass, after: LanguageClass): LanguageClass {
  return before === after ? before : "mixed";
}
