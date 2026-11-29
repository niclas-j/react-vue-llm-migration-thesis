import assert from "node:assert/strict";
import { test } from "vitest";
import { countTestCases } from "./prune.js";
import { removeSnapshotTests } from "./snapshot.js";

function candidate(body: string): string {
  return [
    'import { describe, expect, it } from "vitest";',
    'describe("Widget", () => {',
    '  it("adds", () => {',
    "    expect(1 + 1).toBe(2);",
    "  });",
    body,
    "});",
    "",
  ].join("\n");
}

test("a file without snapshot calls stays unchanged", () => {
  const code = candidate("");
  assert.deepEqual(removeSnapshotTests(code), { code, removedTitles: [], rejected: null });
});

test("tests with snapshot calls are removed, the rest stays", () => {
  const code = candidate(
    [
      '  it("renders", () => {',
      "    expect(render()).toMatchSnapshot();",
      "  });",
      '  it("renders inline", () => {',
      "    expect(render()).toMatchInlineSnapshot(`<div />`);",
      "  });",
      '  it("throws", () => {',
      "    expect(() => boom()).toThrowErrorMatchingInlineSnapshot();",
      "  });",
    ].join("\n"),
  );
  const filtered = removeSnapshotTests(code);
  assert.equal(filtered.rejected, null);
  assert.deepEqual(filtered.removedTitles, ["renders", "renders inline", "throws"]);
  assert.equal(countTestCases(filtered.code), 1);
  assert.doesNotMatch(filtered.code, /Snapshot/);
});

test("a snapshot call outside a test block rejects the file", () => {
  const filtered = removeSnapshotTests(
    `afterEach(() => {\n  expect(document.body).toMatchSnapshot();\n});\n${candidate("")}`,
  );
  assert.match(filtered.rejected ?? "", /outside removable test blocks/);
});

test("a snapshot call in a test with a dynamic title rejects the file", () => {
  const filtered = removeSnapshotTests(
    candidate("  it(`case ${n}`, () => {\n    expect(n).toMatchSnapshot();\n  });"),
  );
  assert.match(filtered.rejected ?? "", /dynamic title/);
});

test("a file of snapshot tests only is rejected", () => {
  const filtered = removeSnapshotTests(
    [
      'describe("Widget", () => {',
      '  it("renders", () => {',
      "    expect(render()).toMatchSnapshot();",
      "  });",
      "});",
      "",
    ].join("\n"),
  );
  assert.match(filtered.rejected ?? "", /snapshot tests only/);
  assert.deepEqual(filtered.removedTitles, ["renders"]);
});
