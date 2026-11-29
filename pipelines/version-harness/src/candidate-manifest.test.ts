import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "vitest";
import { candidateManifestPath } from "./candidate-manifest.js";

test("verwendet ohne Override das kanonische Vue-Kandidatenmanifest", () => {
  assert.equal(
    path.relative(process.cwd(), candidateManifestPath()),
    path.join(
      "..",
      "..",
      "decisions",
      "candidates",
      "version-migrations",
      "vue-2-to-3",
      "candidates.json",
    ),
  );
});

test("löst explizite Kandidatenmanifeste relativ zur Repositorywurzel auf", () => {
  assert.equal(
    path.relative(
      process.cwd(),
      candidateManifestPath(
        "decisions/candidates/version-migrations/react-17-to-18/candidates.json",
      ),
    ),
    path.join(
      "..",
      "..",
      "decisions",
      "candidates",
      "version-migrations",
      "react-17-to-18",
      "candidates.json",
    ),
  );
});
