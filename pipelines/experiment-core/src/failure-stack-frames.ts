/**
 * Stack frames of working-tree files for the failure feedback (`harness.failureStackFrames=workspace`).
 * The runners report V8 stack strings in `failureMessages` (`    at symbol (path:line:col)` or
 * `    at path:line:col`, paths absolute or as `file://` URL, already source-mapped by vitest); the
 * cleaned failure text drops them all. This module keeps the frames that point into the task's
 * working tree and are neither test files nor dependencies. See decisions/failure-stack-frames.md.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const FAILURE_STACK_FRAME_LIMIT = 5;

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;
const FRAME_WITH_SYMBOL = /^\s*at\s+(.+?)\s+\((.+):(\d+):(\d+)\)\s*$/;
const FRAME_WITHOUT_SYMBOL = /^\s*at\s+(.+):(\d+):(\d+)\s*$/;

/** Safety net next to the task's own list of test files: helpers that a test imports are not
 *  always sealed (version strand), but they live in test directories or carry a test infix. */
const TEST_PATH =
  /(?:^|\/)(?:__tests__|__mocks__|__snapshots__|__fixtures__|tests?|specs?|e2e|cypress)\/|\.(?:test|spec|e2e|cy)\.[^/]+$|(?:^|\/)(?:setup-?tests?|(?:vitest|jest)[.-]setup)\.[^/]+$/i;

export function isTestPath(relativePath: string): boolean {
  return TEST_PATH.test(relativePath);
}

function frameFilePath(location: string): string | null {
  const withoutQuery = location.replace(/[?#].*$/, "");
  if (withoutQuery.startsWith("file://")) {
    try {
      return fileURLToPath(withoutQuery);
    } catch {
      return null;
    }
  }
  return path.isAbsolute(withoutQuery) ? withoutQuery : null;
}

function relativeInside(root: string, absolute: string): string | null {
  const relative = path.relative(root, absolute);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return relative.split(path.sep).join("/");
}

export interface StackFrameOptions {
  /** Root of the task's working tree; frame paths are reported relative to it. */
  workspace: string;
  /** Workspace-relative POSIX paths that must never be named (target tests, sealed test helpers). */
  excluded: ReadonlySet<string>;
  limit?: number;
}

/**
 * Frames of one failed test in their original order (innermost first), without duplicates, at most
 * `limit`. Frames outside the working tree, under `node_modules` and in test files are dropped.
 */
export function extractWorkspaceStackFrames(
  messages: readonly string[],
  options: StackFrameOptions,
): string[] {
  const limit = options.limit ?? FAILURE_STACK_FRAME_LIMIT;
  const roots = [path.resolve(options.workspace)];
  try {
    // Runners report real paths; the working tree may be reached through a symlink.
    const real = fs.realpathSync(roots[0]);
    if (real !== roots[0]) roots.push(real);
  } catch {
    // A missing working tree simply matches no frame.
  }
  const frames: string[] = [];
  for (const rawLine of messages.join("\n").replace(ANSI, "").split(/\r?\n/)) {
    if (frames.length >= limit) break;
    const withSymbol = FRAME_WITH_SYMBOL.exec(rawLine);
    const withoutSymbol = withSymbol ? null : FRAME_WITHOUT_SYMBOL.exec(rawLine);
    if (!withSymbol && !withoutSymbol) continue;
    const symbol = withSymbol ? withSymbol[1] : null;
    const [location, line, column] = withSymbol
      ? [withSymbol[2], withSymbol[3], withSymbol[4]]
      : [withoutSymbol![1], withoutSymbol![2], withoutSymbol![3]];
    const absolute = frameFilePath(location);
    if (absolute === null) continue;
    let relative: string | null = null;
    for (const root of roots) {
      relative = relativeInside(root, path.resolve(absolute));
      if (relative !== null) break;
    }
    if (relative === null) continue;
    if (/(?:^|\/)node_modules\//.test(relative)) continue;
    if (options.excluded.has(relative) || isTestPath(relative)) continue;
    const position = `${relative}:${line}:${column}`;
    const frame = symbol === null ? `    at ${position}` : `    at ${symbol} (${position})`;
    if (!frames.includes(frame)) frames.push(frame);
  }
  return frames;
}

/** Failure text as the model reads it; without frames exactly the text of the default. */
export function appendStackFrames(failure: string, frames: readonly string[] | undefined): string {
  return frames?.length ? `${failure}\n${frames.join("\n")}` : failure;
}
