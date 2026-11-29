/** Längenerhaltende Maskierung von Kommentaren und String-Inhalten (Positionen bleiben stabil). */
export function maskCommentsAndStrings(code: string): string {
  const chars = code.split("");
  let state: "code" | "line" | "block" | "single" | "double" | "template" = "code";
  for (let index = 0; index < chars.length; index++) {
    const char = chars[index];
    const next = chars[index + 1];
    if (state === "code") {
      if (char === "/" && next === "/") {
        chars[index] = chars[index + 1] = " ";
        state = "line";
        index++;
      } else if (char === "/" && next === "*") {
        chars[index] = chars[index + 1] = " ";
        state = "block";
        index++;
      } else if (char === "'") state = "single";
      else if (char === '"') state = "double";
      else if (char === "`") state = "template";
      continue;
    }
    if (state === "line") {
      if (char === "\n") state = "code";
      else chars[index] = " ";
      continue;
    }
    if (state === "block") {
      if (char === "*" && next === "/") {
        chars[index] = chars[index + 1] = " ";
        state = "code";
        index++;
      } else if (char !== "\n") chars[index] = " ";
      continue;
    }
    if (char === "\\") {
      chars[index] = " ";
      if (index + 1 < chars.length) chars[++index] = " ";
    } else if (
      (state === "single" && char === "'") ||
      (state === "double" && char === '"') ||
      (state === "template" && char === "`")
    ) {
      state = "code";
    } else if (char !== "\n") chars[index] = " ";
  }
  return chars.join("");
}

/** Index der schließenden Klammer zu `open` im maskierten Code (rundes, eckiges, geschweiftes Paar). */
export function matchingBracket(masked: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  const close = pairs[masked[open]];
  if (!close) return -1;
  let depth = 0;
  for (let index = open; index < masked.length; index++) {
    const char = masked[index];
    if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") {
      depth--;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** Zerlegt einen maskierten Bereich an Kommata der Tiefe 0; liefert [start, end)-Bereiche. */
export function splitTopLevel(masked: string, start: number, end: number): Array<[number, number]> {
  const parts: Array<[number, number]> = [];
  let depth = 0;
  let segmentStart = start;
  for (let index = start; index < end; index++) {
    const char = masked[index];
    if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") depth--;
    else if (char === "," && depth === 0) {
      parts.push([segmentStart, index]);
      segmentStart = index + 1;
    }
  }
  if (segmentStart < end) parts.push([segmentStart, end]);
  return parts;
}

/** Alle String-Literale (einfach, doppelt, Template ohne Interpolation) mit Zeichenpositionen. */
export function stringLiterals(code: string): Array<{ value: string; index: number }> {
  const found: Array<{ value: string; index: number }> = [];
  const masked = maskCommentsAndStrings(code);
  let index = 0;
  while (index < masked.length) {
    const char = masked[index];
    if (char === "'" || char === '"' || char === "`") {
      let end = index + 1;
      while (end < masked.length && masked[end] !== char) end++;
      if (end >= masked.length) break;
      const raw = code.slice(index + 1, end);
      // Nur Anführungszeichen entkommen; \\n, \\t bleiben roh, damit Literale mit dem Quelltext vergleichbar sind.
      const unescaped = raw.replace(/\\(['"`\\])/g, "$1");
      if (!(char === "`" && raw.includes("${"))) found.push({ value: unescaped, index });
      index = end + 1;
      continue;
    }
    index++;
  }
  return found;
}
