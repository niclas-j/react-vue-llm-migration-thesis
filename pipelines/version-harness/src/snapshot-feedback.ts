/**
 * Anreicherung von Assertion-Meldungen um den Snapshot-Diff des Testlaufs.
 *
 * vitest meldet einen Snapshot-Mismatch im JSON-Report nur als „Snapshot `<name>` mismatched"; der
 * Expected/Received-Block steht ausschließlich im stderr des Laufs und erreicht die Reparaturrunde
 * bisher nicht. jest trägt den Diff bereits in `failureMessages` und bleibt unberührt.
 *
 * Der Diff-Deckel von 2500 Zeichen ist auf den FAILURES-Deckel des Reparaturprompts abgestimmt
 * (`migration-prompt.ts`: 6000 Zeichen über alle Meldungen zusammen) — ein angereicherter Diff
 * verdrängt damit nicht die übrigen Meldungen.
 */

/** SGR-Sequenzen der Runner-Ausgabe; auch von `run.ts` verwendet. */
export const ANSI = /\x1b\[[0-9;]*m/g;

export const SNAPSHOT_DIFF_CAP = 2500;

const SNAPSHOT_MISMATCH = /Snapshot `([^`]+)` mismatched/;
/** jest liefert den Diff bereits mit; diese Marker verhindern eine zweite Anreicherung. */
const JEST_DIFF = /^\s*[-+] (Snapshot|Received)\b/m;

const DIFF_START = "- Expected";
/** vitest meldet kurze Snapshots ohne Diffblock, nur als `Expected:`/`Received:`-Zeilenpaar. */
const SHORT_DIFF_START = "Expected:";

function istBlockStart(line: string): boolean {
  const trimmed = line.trim();
  return trimmed === DIFF_START || trimmed.startsWith(SHORT_DIFF_START);
}

/** Stack-Frame (`❯ …`) oder Trennlinie (`⎯⎯⎯`) beenden den Diffblock. */
function istBlockEnde(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith("❯") || (trimmed.length > 0 && /^⎯+$/.test(trimmed));
}

export function extractVitestSnapshotDiff(stderr: string, snapshotName: string): string | null {
  const marker = `Snapshot \`${snapshotName}\` mismatched`;
  const lines = stderr.replace(ANSI, "").split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (!line.includes(marker)) continue;
    let start = -1;
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      if (istBlockEnde(lines[cursor]) || lines[cursor].includes(marker)) break;
      if (istBlockStart(lines[cursor])) {
        start = cursor;
        break;
      }
    }
    if (start === -1) continue;
    const block: string[] = [];
    for (let cursor = start; cursor < lines.length; cursor += 1) {
      if (istBlockEnde(lines[cursor])) break;
      block.push(lines[cursor]);
    }
    const text = block.join("\n").replace(/^\n+/, "").replace(/\s+$/, "");
    if (!text) continue;
    return text.length > SNAPSHOT_DIFF_CAP ? `${text.slice(0, SNAPSHOT_DIFF_CAP)}…` : text;
  }
  return null;
}

export function enrichSnapshotFailures(failures: readonly string[], stderr: string): string[] {
  return failures.map((failure) => {
    if (JEST_DIFF.test(failure)) return failure;
    const name = SNAPSHOT_MISMATCH.exec(failure)?.[1];
    if (name === undefined) return failure;
    const diff = extractVitestSnapshotDiff(stderr, name);
    return diff === null
      ? failure
      : `${failure}\n\nSnapshot-Diff (- Expected / + Received):\n${diff}`;
  });
}
