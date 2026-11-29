import assert from "node:assert/strict";
import { test } from "vitest";
import { declaredMajor, installedDependencyRange } from "./version-range.js";

test("liest nur die führende Hauptversion", () => {
  assert.equal(declaredMajor("^2.7.16"), 2);
  assert.equal(declaredMajor("^3.2.47"), 3);
  assert.equal(declaredMajor("~3.3.8"), 3);
  assert.equal(declaredMajor(">= 2.6.14"), 2);
});

test("unterstützt verbreitete Alias- und Platzhalterformen", () => {
  assert.equal(declaredMajor("v2-latest"), 2);
  assert.equal(declaredMajor("2.x"), 2);
  assert.equal(declaredMajor("npm:vue@^3.5.0"), 3);
  assert.equal(declaredMajor("workspace:^2.7.0"), 2);
});

test("lehnt nicht-versionierte Quellen ab", () => {
  assert.equal(declaredMajor("latest"), null);
  assert.equal(declaredMajor("github:vuejs/core"), null);
  assert.equal(declaredMajor(null), null);
});

test("bevorzugt die installierte Framework-Version vor einer breiten Peer-Spanne", () => {
  assert.equal(
    installedDependencyRange(
      {
        devDependencies: { react: "18.3.1" },
        peerDependencies: { react: ">=17.0.0 || >=18.3.1" },
      },
      "react",
    ),
    "18.3.1",
  );
  assert.equal(
    installedDependencyRange({ peerDependencies: { vue: "^2.7.16" } }, "vue"),
    "^2.7.16",
  );
});
