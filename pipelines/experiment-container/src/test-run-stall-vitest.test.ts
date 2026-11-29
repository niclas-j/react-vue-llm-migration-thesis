import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runScopedAsync } from "../../version-harness/src/run.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const FILES: Record<string, string> = {
  "package.json": `${JSON.stringify({ name: "stall", private: true, type: "module" })}\n`,
  "vitest.config.ts": 'export default { test: { pool: "forks" } };\n',
  "src/effect.ts": [
    "export function settle(start: number): number {",
    "  let value = start;",
    "  while (value !== 0) value = value > 0 ? value : 1;",
    "  return value;",
    "}",
    "",
  ].join("\n"),
  "tests/blocked.test.ts": [
    'import { expect, test, vi } from "vitest";',
    'import { settle } from "../src/effect";',
    "",
    'test("never settles", () => {',
    "  vi.useFakeTimers();",
    "  expect(settle(1)).toBe(0);",
    "});",
    "",
  ].join("\n"),
  "tests/settled.test.ts": [
    'import { expect, test } from "vitest";',
    'import { settle } from "../src/effect";',
    "",
    'test("settles", () => {',
    "  expect(settle(0)).toBe(0);",
    "});",
    "",
  ].join("\n"),
};

/** Job layout of the runner: the working tree next to the place of the heartbeat directories. */
function job(): { work: string; workspace: string } {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "stall-vitest-")));
  roots.push(work);
  const workspace = path.join(work, "workspace");
  for (const [file, content] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true });
    fs.writeFileSync(path.join(workspace, file), content);
  }
  fs.symlinkSync(
    path.resolve(import.meta.dirname, "..", "node_modules"),
    path.join(workspace, "node_modules"),
  );
  return { work, workspace };
}

const PLAN = { runner: "vitest", scriptName: "test", reportScriptName: "test", directScoped: true };
const STALL_MS = 5_000;
const LIMIT_MS = 120_000;

function workspaceFiles(workspace: string): string[] {
  return (fs.readdirSync(workspace, { recursive: true }) as string[])
    .filter((file) => !file.startsWith("node_modules"))
    .sort();
}

describe("stall rule on a real vitest run with fork workers", () => {
  it("ends a blocked worker long before the limit and reports a timeout", async () => {
    const { work, workspace } = job();
    const before = workspaceFiles(workspace);
    const started = Date.now();
    const run = await runScopedAsync(
      workspace,
      PLAN as any,
      ["tests/blocked.test.ts"],
      LIMIT_MS,
      ".",
      undefined,
      undefined,
      { stall: { stallMs: STALL_MS, workDir: work } },
    );

    expect(Date.now() - started).toBeLessThan(LIMIT_MS / 2);
    expect(run.ok).toBe(false);
    expect(run.execError).toBe(true);
    expect(run.execErrorKind).toBe("test-timeout");
    expect(run.telemetry.timedOut).toBe(true);
    expect(run.telemetry.spawnErrorCode).toBe("ETIMEDOUT");
    expect(run.stallMs).toBe(STALL_MS);
    expect(run.stall!.silentMs).toBeGreaterThan(STALL_MS);
    expect(run.maxHeartbeatGapMs).toBe(run.stall!.silentMs);
    expect(run.stall!.pid).toBeGreaterThan(0);
    // Nothing of the mechanism stays behind, and nothing of it ever lay in the tested tree.
    expect(fs.readdirSync(work)).toEqual(["workspace"]);
    expect(workspaceFiles(workspace).filter((file) => !before.includes(file))).toEqual([]);
  }, 180_000);

  it("leaves a passing run alone and reports the calibration values", async () => {
    const { work, workspace } = job();
    const run = await runScopedAsync(
      workspace,
      PLAN as any,
      ["tests/settled.test.ts"],
      LIMIT_MS,
      ".",
      undefined,
      undefined,
      { stall: { stallMs: STALL_MS, workDir: work } },
    );

    expect(run.ok).toBe(true);
    expect(run.stallMs).toBe(STALL_MS);
    expect("stall" in run).toBe(false);
    expect(run.maxHeartbeatGapMs).toBeLessThan(STALL_MS);
    expect(fs.readdirSync(work)).toEqual(["workspace"]);
  }, 180_000);

  it("reports as before without the option", async () => {
    const { work, workspace } = job();
    const run = await runScopedAsync(workspace, PLAN as any, ["tests/settled.test.ts"], LIMIT_MS);

    expect(run.ok).toBe(true);
    for (const key of ["stallMs", "maxHeartbeatGapMs", "stall"]) expect(key in run).toBe(false);
    expect(fs.readdirSync(work)).toEqual(["workspace"]);
  }, 180_000);

  it("refuses a heartbeat directory inside the tested tree", async () => {
    const { workspace } = job();
    await expect(
      runScopedAsync(
        workspace,
        PLAN as any,
        ["tests/settled.test.ts"],
        LIMIT_MS,
        ".",
        undefined,
        undefined,
        {
          stall: { stallMs: STALL_MS, workDir: path.join(workspace, "tmp") },
        },
      ),
    ).rejects.toThrow(/heartbeat directory must lie outside the tested tree/);
  });
});
