const ERROR_HEAD = /^\s*(?:(?:\w+\.)?\w*(?:Error|Exception)\b|UnhandledPromiseRejection\w*\b).*$/;
const RUNNER_HEAD = ["FAIL ", "⎯⎯ Failed", "● "];
/** Build-Gates: tsc-Diagnosen und webpack-Fehlerblöcke tragen kein `…Error`-Präfix. */
const TS_DIAGNOSTIC_HEAD = /^\S.*\(\d+,\d+\): error TS\d+/;
const WEBPACK_HEAD = /^ERROR in /;
const STACK_LINE = /^\s+at\s/;
const VUE_WARN = /^\s*\[Vue warn\]/;
const MAX_BLOCK_LINES = 60;
const MAX_CONTEXT_LINES = 5;
const MAX_HEAD_CHARS = 1500;

function isRunnerHead(line: string): boolean {
  return RUNNER_HEAD.some((marker) => line.includes(marker)) && !VUE_WARN.test(line);
}

function isErrorHead(line: string): boolean {
  if (VUE_WARN.test(line)) return false;
  return ERROR_HEAD.test(line) || TS_DIAGNOSTIC_HEAD.test(line) || WEBPACK_HEAD.test(line);
}

function isHead(line: string): boolean {
  return isErrorHead(line) || isRunnerHead(line);
}

function blockEnd(lines: string[], start: number): number {
  let end = start;
  let sawStack = false;
  for (let index = start + 1; index < lines.length && index - start < MAX_BLOCK_LINES; index++) {
    const line = lines[index];
    if (STACK_LINE.test(line)) {
      sawStack = true;
      end = index;
      continue;
    }
    if (line.trim() === "") {
      const next = lines[index + 1] ?? "";
      if (STACK_LINE.test(next)) continue;
      if (!sawStack && next.trim() !== "" && !VUE_WARN.test(next) && !isHead(next)) continue;
      break;
    }
    if (sawStack || VUE_WARN.test(line) || isHead(line)) break;
    end = index;
  }
  return end;
}

/** Ein Runner-Kopf ohne Fehlertext (etwa eine reine Zusammenfassungszeile) hilft dem Modell nicht. */
function containsErrorText(lines: string[], start: number, end: number): boolean {
  for (let index = start; index <= end; index++) {
    if (isErrorHead(lines[index]) || /\berror\b/i.test(lines[index])) return true;
  }
  return false;
}

function blockStart(lines: string[], head: number): number {
  let start = head;
  while (start > 0 && head - start < MAX_CONTEXT_LINES) {
    const previous = lines[start - 1];
    if (!previous.trim() || VUE_WARN.test(previous) || STACK_LINE.test(previous)) break;
    start--;
  }
  return start;
}

/**
 * Runner-Crashs schreiben den entscheidenden Fehler ans Ende der Ausgabe; ein reiner
 * Präfixausschnitt zeigt dem Modell bei geschwätzigen Frameworks nur Warnungen.
 */
export function fatalErrorExcerpt(output: string, limit = 6000): string {
  const lines = output.split("\n");
  let head = -1;
  let end = -1;
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    if (isErrorHead(line)) {
      head = index;
      end = blockEnd(lines, index);
      break;
    }
    if (isRunnerHead(line)) {
      const runnerEnd = blockEnd(lines, index);
      if (containsErrorText(lines, index, runnerEnd)) {
        head = index;
        end = runnerEnd;
        break;
      }
    }
  }
  if (head < 0) return output.slice(0, limit);
  const start = blockStart(lines, head);
  const trimmedBlock = lines
    .slice(start, end + 1)
    .join("\n")
    .slice(0, limit);
  const separator = "\n…\n";
  const headLimit = Math.min(MAX_HEAD_CHARS, limit - trimmedBlock.length - separator.length);
  const prefix = headLimit > 0 ? output.slice(0, headLimit) : "";
  let blockOffset = 0;
  for (let index = 0; index < start; index++) blockOffset += lines[index].length + 1;
  if (!prefix) return trimmedBlock;
  if (blockOffset <= prefix.length) return `${output.slice(0, blockOffset)}${trimmedBlock}`;
  return `${prefix}${separator}${trimmedBlock}`;
}
