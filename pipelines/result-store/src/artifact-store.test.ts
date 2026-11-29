import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { storeFile } from "./artifact-store";
import { artifactRelativePath } from "./paths";

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "artifact-store-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("Artifact-Store", () => {
  test("entkoppelt das gespeicherte Blob von einer später veränderten Quelle", async () => {
    const workspace = temporaryDirectory();
    const source = path.join(workspace, "corpus.json");
    const artifactRoot = path.join(workspace, "artifacts");
    const original = Buffer.from('{"corpus":"vorher"}\n');
    const changed = Buffer.from('{"corpus":"danach"}\n');
    expect(changed.length).toBe(original.length);
    fs.writeFileSync(source, original);

    const stored = await storeFile(source, artifactRoot);
    fs.writeFileSync(source, changed);

    expect(fs.readFileSync(path.join(artifactRoot, stored.storagePath))).toEqual(original);
    expect(fs.statSync(source).ino).not.toBe(
      fs.statSync(path.join(artifactRoot, stored.storagePath)).ino,
    );
  });

  test("lehnt ein vorhandenes Blob mit gleicher Größe aber anderem Hash ab", async () => {
    const workspace = temporaryDirectory();
    const source = path.join(workspace, "corpus.json");
    const artifactRoot = path.join(workspace, "artifacts");
    const expected = Buffer.from("richtiger-inhalt");
    const corrupted = Buffer.from("verdorben-inhalt");
    expect(corrupted.length).toBe(expected.length);
    fs.writeFileSync(source, expected);
    const sha256 = createHash("sha256").update(expected).digest("hex");
    const target = path.join(artifactRoot, artifactRelativePath(sha256));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, corrupted);

    await expect(storeFile(source, artifactRoot)).rejects.toThrow("Hash");
    expect(fs.readFileSync(target)).toEqual(corrupted);
  });
});
