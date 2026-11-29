import assert from "node:assert/strict";
import { test } from "vitest";
import { frameworkSpec, migrationLabel } from "./framework-spec.js";

test("löst Vue 2→3 und React 17→18 zentral auf", () => {
  const vue = frameworkSpec("vue");
  const react = frameworkSpec("react");
  assert.deepEqual([vue.dependency, vue.fromMajor, vue.toMajor], ["vue", 2, 3]);
  assert.deepEqual([react.dependency, react.fromMajor, react.toMajor], ["react", 17, 18]);
  assert.deepEqual(react.searchLanguages, ["TypeScript", "JavaScript"]);
  assert.ok(react.prQueries.includes("react migration"));
  assert.ok(react.prQueries.includes('"update react from 17 to 18"'));
  assert.equal(migrationLabel(react), "react 17→18");
});

test("führt Erweiterungsphrasen getrennt von den Basisphrasen", () => {
  for (const spec of [frameworkSpec("vue"), frameworkSpec("react")]) {
    assert.ok(spec.prQueriesExtension.length > 0);
    assert.equal(
      spec.prQueriesExtension.filter((phrase) => spec.prQueries.includes(phrase)).length,
      0,
    );
    assert.deepEqual(spec.prQueriesExtension, [...new Set(spec.prQueriesExtension)]);
  }
  assert.ok(frameworkSpec("vue").prQueriesExtension.includes('"composition api"'));
  assert.ok(frameworkSpec("react").prQueriesExtension.includes('"react 18"'));
});

test("markiert nur Erweiterungsphrasen für den Bot-Ausschluss", () => {
  for (const spec of [frameworkSpec("vue"), frameworkSpec("react")]) {
    assert.ok(
      spec.prQueriesBotExcluded.every((phrase) => spec.prQueriesExtension.includes(phrase)),
    );
    assert.equal(
      spec.prQueriesBotExcluded.filter((phrase) => spec.prQueries.includes(phrase)).length,
      0,
    );
  }
  assert.deepEqual(frameworkSpec("vue").prQueriesBotExcluded, ['"vue 3"']);
  assert.deepEqual(frameworkSpec("react").prQueriesBotExcluded, ['"react 18"']);
});

test("lehnt unbekannte Frameworks ab", () => {
  assert.throws(() => frameworkSpec("angular"), /vue\|react/);
});
