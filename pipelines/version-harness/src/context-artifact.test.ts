import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { sha256Bytes as sha256 } from "../../experiment-core/src/fs.js";
import { loadContextArtifact } from "./context-artifact.js";

function fixture(): { root: string; content: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "version-context-test-"));
  const dir = path.join(root, "contexts", "guide-v1");
  const content = "offizieller Kontext\n";
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "context.md"), content);
  fs.writeFileSync(
    path.join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: "version-context-v1",
      id: "guide-v1",
      contentFile: "context.md",
      contentSha256: sha256(content),
      source: { repository: "https://example.test/guide", commit: "abc" },
      snippets: [{ id: "one", sha256: sha256("one") }],
    }),
  );
  return { root, content };
}

test("lädt und verifiziert ein Kontextartefakt", () => {
  const { root, content } = fixture();
  const loaded = loadContextArtifact("guide-v1", "initial-only", root);
  assert.equal(loaded?.content, content);
  assert.equal(loaded?.configuration.sha256, sha256(content));
  assert.deepEqual(loaded?.configuration.snippetIds, ["one"]);
});

test("lehnt manipulierten Kontext ab", () => {
  const { root } = fixture();
  fs.appendFileSync(path.join(root, "contexts", "guide-v1", "context.md"), "manipuliert");
  assert.throws(() => loadContextArtifact("guide-v1", undefined, root), /Kontext-Hash weicht ab/);
});
