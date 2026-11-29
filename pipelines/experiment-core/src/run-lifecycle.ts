export type RunResumeDisposition = "complete" | "retryable";
export type RunOutcomeKind = "pass" | "fail" | "not-evaluable";

export interface RunTerminal {
  state: "finalized";
  resume: RunResumeDisposition;
  outcome: RunOutcomeKind;
  reason: string;
}

export function runTerminal(options: {
  resume?: RunResumeDisposition;
  outcome: RunOutcomeKind;
  reason: string;
}): RunTerminal {
  return {
    state: "finalized",
    resume: options.resume ?? "complete",
    outcome: options.outcome,
    reason: options.reason,
  };
}

export function isRunTerminal(value: unknown): value is RunTerminal {
  if (!value || typeof value !== "object") return false;
  const terminal = value as Partial<RunTerminal>;
  return (
    terminal.state === "finalized" &&
    (terminal.resume === "complete" || terminal.resume === "retryable") &&
    ["pass", "fail", "not-evaluable"].includes(String(terminal.outcome)) &&
    typeof terminal.reason === "string" &&
    terminal.reason.length > 0
  );
}

export function finalizedRunDisposition(result: unknown): RunResumeDisposition | null {
  if (!result || typeof result !== "object") return null;
  const terminal = (result as { terminal?: unknown }).terminal;
  return isRunTerminal(terminal) ? terminal.resume : null;
}
