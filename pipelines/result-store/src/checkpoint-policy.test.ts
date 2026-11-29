import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  checkpointDue,
  listCheckpoints,
  markCheckpointDue,
  planRetention,
  pruneCheckpoints,
} from "./checkpoint-policy";

const temporaryRoots: string[] = [];

function temporaryRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-policy-"));
  temporaryRoots.push(root);
  return root;
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function addCheckpoint(
  root: string,
  createdAt: string,
  remote: "verified" | "skipped" | "failed" | "pending" = "verified",
  completed = true,
): string {
  const id = `${createdAt.replaceAll(":", "-")}-4242`;
  const directory = path.join(root, id);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "results.sqlite"), Buffer.alloc(1024));
  fs.writeFileSync(
    path.join(directory, "checkpoint.json"),
    JSON.stringify({
      createdAt,
      completedAt: completed ? createdAt : null,
      remote: { status: remote },
    }),
  );
  return id;
}

describe("checkpointDue", () => {
  test("fällig ohne abgeschlossenen Checkpoint", () => {
    const root = temporaryRoot();
    expect(checkpointDue(root).due).toBe(true);
    addCheckpoint(root, "2026-10-07T10:00:00.000Z", "failed");
    expect(checkpointDue(root).due).toBe(true);
  });

  test("nicht fällig ohne vermerkte Ingestion", () => {
    const root = temporaryRoot();
    addCheckpoint(root, "2026-10-07T10:00:00.000Z");
    expect(checkpointDue(root).due).toBe(false);
  });

  test("fällig nach Ingestion seit dem Start des letzten verifizierten Checkpoints", () => {
    const root = temporaryRoot();
    addCheckpoint(root, "2026-10-07T10:00:00.000Z");
    markCheckpointDue(root, "ingest-bundle", new Date("2026-10-07T09:00:00.000Z"));
    expect(checkpointDue(root).due).toBe(false);
    markCheckpointDue(root, "ingest-bundle", new Date("2026-10-07T10:00:00.000Z"));
    expect(checkpointDue(root)).toMatchObject({ due: true });
    expect(checkpointDue(root).reason).toContain("ingest-bundle");
  });

  test("ein jüngerer Checkpoint mit fehlgeschlagenem Upload setzt die Fälligkeit nicht zurück", () => {
    const root = temporaryRoot();
    addCheckpoint(root, "2026-10-07T10:00:00.000Z");
    markCheckpointDue(root, "ingest-run", new Date("2026-10-07T11:00:00.000Z"));
    addCheckpoint(root, "2026-10-07T12:00:00.000Z", "failed");
    expect(checkpointDue(root).due).toBe(true);
  });

  test("lokale Checkpoints zählen nur für --local-only", () => {
    const root = temporaryRoot();
    addCheckpoint(root, "2026-10-07T10:00:00.000Z");
    markCheckpointDue(root, "ingest-run", new Date("2026-10-07T11:00:00.000Z"));
    addCheckpoint(root, "2026-10-07T12:00:00.000Z", "skipped");
    expect(checkpointDue(root).due).toBe(true);
    expect(checkpointDue(root, { localOnly: true }).due).toBe(false);
  });
});

describe("planRetention", () => {
  const now = new Date("2026-10-07T18:00:00.000Z");

  function ids(plan: ReturnType<typeof planRetention>, key: "keep" | "remove"): string[] {
    return plan[key].map(({ entry }) => entry.report!.createdAt).sort();
  }

  test("behält die neuesten 5 und je Tag den neuesten der letzten 30 Tage", () => {
    const root = temporaryRoot();
    const sameDay = [8, 9, 10, 11, 12, 13, 14].map(
      (hour) => `2026-10-07T${String(hour).padStart(2, "0")}:00:00.000Z`,
    );
    for (const createdAt of sameDay) addCheckpoint(root, createdAt);
    addCheckpoint(root, "2026-10-05T12:00:00.000Z");
    addCheckpoint(root, "2026-10-05T08:00:00.000Z");
    addCheckpoint(root, "2026-09-20T12:00:00.000Z");
    addCheckpoint(root, "2026-08-04T12:00:00.000Z");
    addCheckpoint(root, "2026-07-28T12:00:00.000Z");

    const plan = planRetention(listCheckpoints(root), now);

    expect(ids(plan, "keep")).toEqual([
      "2026-09-20T12:00:00.000Z",
      "2026-10-05T12:00:00.000Z",
      "2026-10-07T10:00:00.000Z",
      "2026-10-07T11:00:00.000Z",
      "2026-10-07T12:00:00.000Z",
      "2026-10-07T13:00:00.000Z",
      "2026-10-07T14:00:00.000Z",
    ]);
    expect(ids(plan, "remove")).toEqual([
      "2026-07-28T12:00:00.000Z",
      "2026-08-04T12:00:00.000Z",
      "2026-10-05T08:00:00.000Z",
      "2026-10-07T08:00:00.000Z",
      "2026-10-07T09:00:00.000Z",
    ]);
  });

  test("löscht nichts ohne verifizierten Upload oder lesbaren Report", () => {
    const root = temporaryRoot();
    for (const hour of [10, 11, 12, 13, 14, 15]) {
      addCheckpoint(root, `2026-10-07T${hour}:00:00.000Z`);
    }
    addCheckpoint(root, "2026-08-01T12:00:00.000Z", "failed");
    addCheckpoint(root, "2026-08-02T12:00:00.000Z", "skipped");
    addCheckpoint(root, "2026-08-03T12:00:00.000Z", "verified", false);
    const broken = path.join(root, "2026-08-04T12-00-00.000Z-1");
    fs.mkdirSync(broken);
    fs.mkdirSync(path.join(root, "manual"));
    fs.mkdirSync(path.join(root, "2026-08-05T12-00-00.000Z-1.tmp"));

    const plan = planRetention(listCheckpoints(root), now);

    expect(plan.remove.map(({ entry }) => entry.id)).toEqual(["2026-10-07T10-00-00.000Z-4242"]);
    expect(plan.keep.map(({ entry }) => entry.id)).toContain("2026-08-04T12-00-00.000Z-1");
    expect(listCheckpoints(root).map((entry) => entry.id)).not.toContain("manual");
  });

  test("behält den neuesten verifizierten, auch wenn die neuesten 5 nicht verifiziert sind", () => {
    const root = temporaryRoot();
    for (const hour of [10, 11, 12, 13, 14]) {
      addCheckpoint(root, `2026-10-07T${hour}:00:00.000Z`, "failed");
    }
    addCheckpoint(root, "2026-08-01T12:00:00.000Z");
    addCheckpoint(root, "2026-07-01T12:00:00.000Z");
    const plan = planRetention(listCheckpoints(root), now);
    expect(ids(plan, "remove")).toEqual(["2026-07-01T12:00:00.000Z"]);
  });
});

describe("pruneCheckpoints", () => {
  test("Dry-Run löscht nichts, echter Lauf nur die geplanten Verzeichnisse", () => {
    const root = temporaryRoot();
    for (const hour of [10, 11, 12, 13, 14, 15]) {
      addCheckpoint(root, `2026-10-07T${hour}:00:00.000Z`);
    }
    const old = addCheckpoint(root, "2026-07-01T12:00:00.000Z");
    const now = new Date("2026-10-07T18:00:00.000Z");

    const dry = pruneCheckpoints(root, { dryRun: true, now });
    expect(dry.plan.remove.map(({ entry }) => entry.id)).toEqual([
      "2026-10-07T10-00-00.000Z-4242",
      old,
    ]);
    expect(dry.removedBytes).toBeGreaterThan(2048);
    expect(listCheckpoints(root)).toHaveLength(7);

    pruneCheckpoints(root, { dryRun: false, now });
    expect(listCheckpoints(root)).toHaveLength(5);
    expect(fs.existsSync(path.join(root, old))).toBe(false);
    expect(fs.existsSync(path.join(root, ".checkpoint.lock"))).toBe(false);
  });

  test("respektiert die Sperre eines laufenden Checkpoints", () => {
    const root = temporaryRoot();
    fs.writeFileSync(path.join(root, ".checkpoint.lock"), "1\n");
    expect(() => pruneCheckpoints(root, { dryRun: true })).toThrow(/Sperre/);
  });
});
