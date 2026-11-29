/**
 * Advisor (`harness.advisorModel`): when the check of the round-based conversation solver reports
 * the same result several times in a row, a second model is asked once per run for a prose
 * diagnosis that is prepended to the worker's next feedback. The worker keeps doing all edits.
 */

import { ADVISOR_RUNTIME_PLACEHOLDERS } from "../../experiment-core/src/migration-strategy.js";

/** Cap of the advice that reaches the worker. */
export const ADVICE_MAX_CHARS = 6000;
/** Cap of each worker answer shown to the advisor. */
export const ADVISOR_ATTEMPT_MAX_CHARS = 4000;
/** Cap of the error text in a repeat key without tsc diagnostics. */
const STATIC_KEY_TEXT_MAX_CHARS = 200;

/** tsc diagnostic line: `path(line,col): error TSxxxx: …`. */
const TSC_DIAGNOSTIC = /^(\S[^(\n]*)\(\d+,\d+\): error (TS\d+)/gm;

/**
 * Identity of a failing test run across rounds: which tests fail, not how. Messages, values and
 * stack frames change with every repair attempt although the same tests keep failing.
 */
export function testsRepeatKey(run: {
  failedTestFiles?: readonly string[];
  failedTitles?: readonly string[];
}): string {
  const identifiers = [
    ...(run.failedTestFiles ?? []).map((file) => `file:${file}`),
    ...(run.failedTitles ?? []).map((title) => `test:${title}`),
  ];
  return `tests:${[...new Set(identifiers)].sort().join("\n")}`;
}

/**
 * Identity of a static check failure across rounds. With tsc diagnostics the set of file and
 * error-code pairs, so that edits which only move the diagnostics keep the key; otherwise the
 * error text without digit runs (line numbers, durations, counts).
 */
export function staticRepeatKey(
  errorKind: string,
  message: string,
  /** Full output of the check when the message is only an excerpt of it. */
  output: string = message,
): string {
  const pairs = new Set<string>();
  for (const match of output.matchAll(TSC_DIAGNOSTIC)) {
    pairs.add(`${match[1].replace(/^\.\//, "")}(${match[2]})`);
  }
  const body = pairs.size
    ? [...pairs].sort().join("\n")
    : message.replace(/\d+/g, "").slice(0, STATIC_KEY_TEXT_MAX_CHARS);
  return `static:${errorKind}:${body}`;
}

export function renderAttemptsBlock(attempts: readonly string[]): string {
  return attempts
    .map((attempt, index) => {
      const text =
        attempt.length > ADVISOR_ATTEMPT_MAX_CHARS
          ? `${attempt.slice(0, ADVISOR_ATTEMPT_MAX_CHARS)}\n… (gekürzt)`
          : attempt;
      return `### Antwort ${index + 1}\n${text}`;
    })
    .join("\n\n");
}

const ADVISOR_REQUEST_PLACEHOLDER = new RegExp(
  `\\{\\{(${ADVISOR_RUNTIME_PLACEHOLDERS.advisorRequest.join("|")})\\}\\}`,
  "g",
);

/** One pass over the template: inserted code and test sources (Vue mustaches) are never searched
 *  for placeholders again. The bundle blocks were filled when the task was compiled. */
export function renderAdvisorRequest(
  template: string,
  values: {
    installedPackages: string;
    repeatCount: number;
    checkOutput: string;
    visibleTests: string;
    currentFiles: string;
    attempts: readonly string[];
  },
): string {
  const rendered: Record<string, () => string> = {
    INSTALLED_PACKAGES_BLOCK: () => values.installedPackages,
    REPEAT_COUNT: () => String(values.repeatCount),
    CHECK_OUTPUT: () => values.checkOutput,
    VISIBLE_TESTS_BLOCK: () => values.visibleTests,
    CURRENT_FILES: () => values.currentFiles,
    ATTEMPTS_BLOCK: () => renderAttemptsBlock(values.attempts),
  };
  return template.replace(ADVISOR_REQUEST_PLACEHOLDER, (_match, name: string) => rendered[name]());
}

export interface AdvisorHandover {
  text: string;
  adviceChars: number;
  truncated: boolean;
}

/** The hand-over block for the worker, or `null` when the advisor returned no text. */
export function renderAdvisorHandover(template: string, advice: string): AdvisorHandover | null {
  const trimmed = advice.trim();
  if (!trimmed) return null;
  const shown = trimmed.slice(0, ADVICE_MAX_CHARS);
  return {
    text: template.replace(/\{\{ADVICE\}\}/g, () => shown),
    adviceChars: trimmed.length,
    truncated: trimmed.length > ADVICE_MAX_CHARS,
  };
}
