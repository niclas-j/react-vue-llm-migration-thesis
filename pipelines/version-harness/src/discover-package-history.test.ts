import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import type { Candidate } from "./types.js";
import {
  crossStrandRepositories,
  dropMirrorPairs,
  isTransientRejection,
  metadataRejection,
  summarizePackageReasons,
} from "./discover-package-history.js";

const META = {
  full_name: "o/r",
  url: "https://github.com/o/r",
  stars: 10,
  license: "ISC",
  defaultBranch: "main",
  fork: false,
  archived: false,
};

test("Metadatengate mit den Ablehnungstexten des PR-Pfads", () => {
  assert.equal(metadataRejection(META), null);
  assert.equal(metadataRejection(null), "Repository nicht abrufbar");
  assert.equal(metadataRejection({ ...META, fork: true }), "Fork");
  assert.equal(metadataRejection({ ...META, archived: true }), "archiviert");
  assert.equal(metadataRejection({ ...META, stars: 9 }), "weniger als 10 Stars");
  assert.equal(metadataRejection({ ...META, license: "GPL-3.0" }), "Lizenz GPL-3.0");
});

test("Repository-Grund ist der am weitesten gekommene Paketgrund", () => {
  assert.equal(
    summarizePackageReasons([
      { reason: "nie Major 2 deklariert" },
      { reason: "Build oder strukturierter Test-Runner fehlt in mindestens einem Stand" },
    ]),
    "Build oder strukturierter Test-Runner fehlt in mindestens einem Stand",
  );
  assert.equal(
    summarizePackageReasons([
      { reason: "nie Major 3 deklariert" },
      { reason: "nie Major 2 deklariert" },
      { reason: "nie Major 2 deklariert" },
    ]),
    "nie Major 2 deklariert",
  );
});

test("technische Fehler werden beim Resume erneut geprüft", () => {
  assert.equal(isTransientRejection("Analysefehler: Blob-Fetch fehlgeschlagen"), true);
  assert.equal(isTransientRejection("Klon fehlgeschlagen: timeout"), true);
  assert.equal(isTransientRejection("nie Major 2 deklariert"), false);
});

test("Eingabeliste vereinigt Shortlists und Qualifikationsindizes ohne Groß-/Kleinschreibungsdubletten", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pkg-history-"));
  try {
    fs.writeFileSync(
      path.join(root, "shortlist-a.json"),
      JSON.stringify([
        { full_name: "Owner/One", framework: "vue" },
        { full_name: "owner/react-only", framework: "react" },
      ]),
    );
    fs.mkdirSync(path.join(root, "q"));
    fs.writeFileSync(
      path.join(root, "q", "qualification-index.json"),
      JSON.stringify({
        repositories: [
          { repo: "owner__one", framework: "vue" },
          { repo: "other__two", framework: "vue" },
        ],
      }),
    );
    const registry = {
      datasets: [
        {
          direction: "vue->react",
          artifacts: [{ kind: "qualification", path: "q/qualification-index.json" }],
        },
        { direction: "vue@2->vue@3", artifacts: [{ kind: "corpus", path: "x.json" }] },
      ],
    };
    const repos = crossStrandRepositories(root, registry, "vue");
    assert.deepEqual(
      repos.map((r) => r.full_name),
      ["other/two", "Owner/One"],
    );
    assert.deepEqual(repos.find((r) => r.full_name === "Owner/One")?.sources, [
      "shortlist-a.json",
      "q/qualification-index.json",
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("SHA-identische Spiegelpaare werden auf das Repository mit den meisten Stars reduziert", () => {
  const pair = (full_name: string, stars: number, after = "b") =>
    ({ full_name, stars, before: { sha: "a" }, after: { sha: after } }) as Candidate;
  const result = dropMirrorPairs(
    [pair("mirror/x", 5), pair("origin/x", 500), pair("other/y", 7, "c"), pair("copy/z", 9, "d")],
    [pair("canonical/z", 900, "d")],
  );
  assert.deepEqual(
    result.kept.map((c) => c.full_name),
    ["origin/x", "other/y"],
  );
  assert.deepEqual(
    result.dropped.map((r) => r.reason),
    [
      "SHA-identisches Paar wie canonical/z (Spiegel)",
      "SHA-identisches Paar wie origin/x (Spiegel)",
    ],
  );
});
