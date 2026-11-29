import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { ArtifactHashCache, fileIdentity } from "./artifact-hash-cache";

const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function setup(): { root: string; cacheFile: string; artifact: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "artifact-hash-cache-"));
  temporaryRoots.push(root);
  const artifact = path.join(root, "ab", "cd", "abcd");
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  fs.writeFileSync(artifact, "inhalt");
  return { root, cacheFile: path.join(root, ".artifact-hash-cache.json"), artifact };
}

const SHA = "a".repeat(64);
const DAY = 24 * 60 * 60 * 1000;

describe("ArtifactHashCache", () => {
  test("bestätigt unveränderte Artefakte aus dem Cache und schreibt nur bestätigte Einträge", () => {
    const { cacheFile, artifact } = setup();
    const first = ArtifactHashCache.load(cacheFile, { nowMs: 1_000 * DAY });
    const identity = fileIdentity(fs.statSync(artifact));
    expect(first.verifiedFromCache("ab/cd/abcd", SHA, identity)).toBe(false);
    first.recordHashed("ab/cd/abcd", SHA, identity);
    first.recordHashed("ef/gh/entfernt", SHA, identity);
    first.save();

    const second = ArtifactHashCache.load(cacheFile, { nowMs: 1_001 * DAY });
    expect(second.verifiedFromCache("ab/cd/abcd", SHA, identity)).toBe(true);
    expect(second.hits).toBe(1);
    second.save();
    const saved = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    expect(Object.keys(saved.entries)).toEqual(["ab/cd/abcd"]);
  });

  test("verwirft Einträge bei geänderter Datei, anderem Hash oder abgelaufener Frist", () => {
    const { cacheFile, artifact } = setup();
    const identity = fileIdentity(fs.statSync(artifact));
    const cache = ArtifactHashCache.load(cacheFile, { nowMs: 1_000 * DAY });
    cache.recordHashed("ab/cd/abcd", SHA, identity);
    cache.save();

    const load = (nowMs: number) => ArtifactHashCache.load(cacheFile, { nowMs });
    expect(load(1_000 * DAY).verifiedFromCache("ab/cd/abcd", "b".repeat(64), identity)).toBe(false);
    expect(
      load(1_000 * DAY).verifiedFromCache("ab/cd/abcd", SHA, {
        ...identity,
        mtimeMs: identity.mtimeMs + 1,
      }),
    ).toBe(false);
    expect(load(1_000 * DAY).verifiedFromCache("ab/cd/abcd", SHA, { ...identity, size: 99 })).toBe(
      false,
    );
    expect(
      load(1_000 * DAY).verifiedFromCache("ab/cd/abcd", SHA, {
        ...identity,
        ino: identity.ino + 1,
      }),
    ).toBe(false);
    expect(load(1_008 * DAY).verifiedFromCache("ab/cd/abcd", SHA, identity)).toBe(false);
    expect(
      ArtifactHashCache.load(cacheFile, {
        nowMs: 1_000 * DAY,
        ignorePrevious: true,
      }).verifiedFromCache("ab/cd/abcd", SHA, identity),
    ).toBe(false);
  });

  test("echte Dateiänderung ändert die Identität", () => {
    const { artifact } = setup();
    const before = fileIdentity(fs.statSync(artifact));
    fs.writeFileSync(artifact, "anders!");
    const after = fileIdentity(fs.statSync(artifact));
    expect(after).not.toEqual(before);
  });

  test("beschädigter oder fremder Cache führt zu vollständigem Neuhashen", () => {
    const { cacheFile, artifact } = setup();
    const identity = fileIdentity(fs.statSync(artifact));
    fs.writeFileSync(cacheFile, "{kaputt");
    expect(ArtifactHashCache.load(cacheFile).verifiedFromCache("ab/cd/abcd", SHA, identity)).toBe(
      false,
    );
    fs.writeFileSync(cacheFile, JSON.stringify({ schemaVersion: "x", entries: {} }));
    expect(ArtifactHashCache.load(cacheFile).verifiedFromCache("ab/cd/abcd", SHA, identity)).toBe(
      false,
    );
  });
});
