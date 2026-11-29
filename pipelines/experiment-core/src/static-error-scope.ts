/** Diagnosezeile von tsc/vue-tsc im nicht-pretty Format: `pfad(zeile,spalte): error TS1234: …`.
 *  Eingerückte Folgezeilen sind Zusatzinformation zur vorigen Diagnose und tragen keinen Pfad. */
const DIAGNOSTIC_LINE = /^(\S.*?)\((\d+),(\d+)\): error TS\d+/;

/**
 * Reduziert einen statischen Fehlertext auf die Fehler der ersten betroffenen Datei
 * (harness.staticErrorScope=first-file). Zeilen vor der ersten Diagnose — npm-Header und
 * Ähnliches — bleiben erhalten, ebenso die Originalreihenfolge. Bleibt der Text ohne erkennbare
 * Dateizuordnung oder betrifft er nur eine Datei, wird er unverändert zurückgegeben.
 */
export function scopeStaticErrors(detail: string): string {
  const lines = detail.split("\n");
  const files = lines.map((line) => line.match(DIAGNOSTIC_LINE)?.[1] ?? null);
  const firstFile = files.find((file) => file !== null) ?? null;
  if (firstFile === null) return detail;
  const suppressed = new Set<string>();
  const kept: string[] = [];
  let current: string | null = null;
  for (const [index, line] of lines.entries()) {
    const file = files[index];
    if (file !== null) current = file;
    if (current === null || current === firstFile) {
      kept.push(line);
      continue;
    }
    suppressed.add(current);
  }
  if (!suppressed.size) return detail;
  return [...kept, `… weitere Fehler in ${suppressed.size} anderen Dateien unterdrückt.`].join(
    "\n",
  );
}
