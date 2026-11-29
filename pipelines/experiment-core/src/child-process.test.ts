import * as fs from "node:fs";
import { describe, expect, it } from "vitest";
import { spawnCollect } from "./child-process.js";

describe("spawnCollect", () => {
  it("liefert stdout und Exitstatus wie spawnSync", async () => {
    const result = await spawnCollect("sh", ["-c", "echo hi; exit 3"]);

    expect(result.stdout).toBe("hi\n");
    expect(result.status).toBe(3);
    expect(result.signal).toBeNull();
    expect(result.error).toBeUndefined();
  });

  it("killt beim Timeout die Prozessgruppe und meldet ETIMEDOUT", async () => {
    const started = Date.now();
    const result = await spawnCollect("sh", ["-c", "sleep 5"], {
      timeoutMs: 200,
      killSignal: "SIGKILL",
    });

    expect((result.error as NodeJS.ErrnoException | undefined)?.code).toBe("ETIMEDOUT");
    expect(result.status).toBeNull();
    expect(result.signal).toBe("SIGKILL");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("meldet ein fehlendes Kommando als ENOENT", async () => {
    const result = await spawnCollect("kommando-gibt-es-nicht", []);

    expect((result.error as NodeJS.ErrnoException | undefined)?.code).toBe("ENOENT");
    expect(result.status).toBeNull();
  });

  it("meldet Ausgabeüberlauf als ENOBUFS", async () => {
    const result = await spawnCollect("sh", ["-c", "head -c 100000 /dev/zero | tr '\\0' a"], {
      maxBuffer: 64,
      killSignal: "SIGKILL",
    });

    expect((result.error as NodeJS.ErrnoException | undefined)?.code).toBe("ENOBUFS");
    expect(result.status).toBeNull();
  });

  it("blockiert den Event-Loop nicht", async () => {
    const ticks: string[] = [];
    const timer = new Promise<void>((resolve) =>
      setTimeout(() => {
        ticks.push("timer");
        resolve();
      }, 100),
    );
    const child = spawnCollect("sh", ["-c", "sleep 1"]).then(() => ticks.push("child"));

    await Promise.all([timer, child]);

    expect(ticks).toEqual(["timer", "child"]);
  });
});

describe("spawnCollect räumt die Prozessgruppe ab", () => {
  /** Ohne eigene Umleitung hielte der Hintergrundprozess die Pipes offen und `close` bliebe aus. */
  const ORPHAN = "sleep 30 >/dev/null 2>&1 </dev/null & echo $!";

  function processState(pid: number): string | null {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      return (
        stat
          .slice(stat.lastIndexOf(")") + 1)
          .trim()
          .split(/\s+/)[0] ?? null
      );
    } catch {
      return null;
    }
  }

  async function waitUntilGone(pid: number, timeoutMs = 5_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const state = processState(pid);
      if (state === null || state === "Z") return true;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  it.skipIf(process.platform !== "linux")(
    "beendet einen überlebenden Enkel nach regulärem Exit",
    async () => {
      const result = await spawnCollect("sh", ["-c", ORPHAN]);
      const orphan = Number(result.stdout.trim());

      expect(result.status).toBe(0);
      expect(Number.isInteger(orphan)).toBe(true);
      expect(await waitUntilGone(orphan)).toBe(true);
    },
  );

  it.skipIf(process.platform !== "linux")(
    "lässt die Gruppe mit reapGroupOnExit=false stehen",
    async () => {
      const result = await spawnCollect("sh", ["-c", ORPHAN], { reapGroupOnExit: false });
      const orphan = Number(result.stdout.trim());
      try {
        expect(processState(orphan)).not.toBeNull();
      } finally {
        try {
          process.kill(orphan, "SIGKILL");
        } catch {
          // bereits beendet
        }
      }
    },
  );
});
