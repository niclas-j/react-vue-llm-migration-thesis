import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import {
  killProcessesUnder,
  parseProcessStat,
  processTableSummary,
  readProcessTable,
} from "./process-sweep.js";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilDead(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!alive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !alive(pid);
}

test.skipIf(process.platform !== "linux")(
  "killProcessesUnder beendet Prozesse per cwd und cmdline, fremde bleiben am Leben",
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "process-sweep-"));
    const children: ChildProcess[] = [];
    const start = (command: string, args: string[], cwd: string): ChildProcess => {
      const child = spawn(command, args, { cwd, detached: true, stdio: "ignore" });
      child.unref();
      children.push(child);
      return child;
    };
    try {
      const inside = start("sleep", ["300"], root);
      const outside = start("sleep", ["300"], os.tmpdir());
      const byCmdline = start("sh", ["-c", `sleep 300; echo ${root}/marker`], os.tmpdir());
      assert(inside.pid && outside.pid && byCmdline.pid);
      // /proc füllt sich erst mit dem exec des Kindes.
      await new Promise((resolve) => setTimeout(resolve, 250));

      const swept = killProcessesUnder(root);

      assert(swept.killed.includes(inside.pid), "Prozess mit cwd unter root muss getroffen werden");
      assert(swept.killed.includes(byCmdline.pid), "Prozess mit root in der cmdline fehlt");
      assert(!swept.killed.includes(outside.pid), "Fremder Prozess darf nicht getroffen werden");
      assert(await waitUntilDead(inside.pid));
      assert(await waitUntilDead(byCmdline.pid));
      assert(alive(outside.pid));
    } finally {
      for (const child of children) {
        if (child.pid) {
          try {
            process.kill(child.pid, "SIGKILL");
          } catch {
            // bereits beendet
          }
        }
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "killProcessesUnder verschont ausgeschlossene PIDs",
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "process-sweep-exclude-"));
    const child = spawn("sleep", ["300"], { cwd: root, detached: true, stdio: "ignore" });
    child.unref();
    try {
      assert(child.pid);
      await new Promise((resolve) => setTimeout(resolve, 250));
      const swept = killProcessesUnder(root, { exclude: [child.pid] });
      assert.deepEqual(swept.killed, []);
      assert(alive(child.pid));
    } finally {
      if (child.pid) {
        try {
          process.kill(child.pid, "SIGKILL");
        } catch {
          // bereits beendet
        }
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test("parseProcessStat liest Zustand, Elternprozess und Threadzahl trotz Klammern im Namen", () => {
  const felder = Array.from({ length: 49 }, (_, index) => String(index + 5));
  felder[14] = "7";
  const stat = `4711 (sh -c) Z 4710 4711 ${felder.join(" ")}\n`;

  const parsed = parseProcessStat(stat);

  assert.deepEqual(parsed, { pid: 4711, ppid: 4710, state: "Z", threads: 7 });
});

test("parseProcessStat verträgt Leerzeichen und Klammern im Prozessnamen", () => {
  const rest = ["1", "42", ...Array.from({ length: 40 }, () => "0")];
  rest[17] = "3";
  const parsed = parseProcessStat(`9 (node (worker) x) S ${rest.slice(1).join(" ")}\n`);

  assert.equal(parsed?.pid, 9);
  assert.equal(parsed?.state, "S");
});

test("parseProcessStat lehnt unbrauchbare Zeilen ab", () => {
  assert.equal(parseProcessStat(""), null);
  assert.equal(parseProcessStat("4711"), null);
});

test("processTableSummary zählt Prozesse, Zombies und Threads", () => {
  const summary = processTableSummary([
    { pid: 1, ppid: 0, state: "S", threads: 4, cwd: "/", cmdline: "tini" },
    { pid: 2, ppid: 1, state: "Z", threads: 1, cwd: null, cmdline: null },
    { pid: 3, ppid: 1, state: "Z", threads: 1, cwd: null, cmdline: null },
    { pid: 4, ppid: 1, state: "R", threads: 11, cwd: "/work", cmdline: "node cli.ts" },
  ]);

  assert.deepEqual(summary, { processes: 4, zombies: 2, threads: 17 });
});

test.skipIf(process.platform !== "linux")("readProcessTable liest den eigenen Prozess", () => {
  const table = readProcessTable();
  const self = table.find((entry) => entry.pid === process.pid);

  assert(self, "der eigene Prozess muss in der Tabelle stehen");
  assert.equal(self.ppid, process.ppid);
  assert(self.threads >= 1);
  assert.equal(self.cwd, process.cwd());
  assert(self.cmdline !== null && self.cmdline.length > 0);
});
