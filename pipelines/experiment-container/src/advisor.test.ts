import { strict as assert } from "node:assert";
import { test } from "vitest";
import {
  ADVICE_MAX_CHARS,
  ADVISOR_ATTEMPT_MAX_CHARS,
  renderAdvisorHandover,
  renderAdvisorRequest,
  renderAttemptsBlock,
  staticRepeatKey,
  testsRepeatKey,
} from "./advisor.js";

test("the key of a failing test run names the failing tests, in any order and once each", () => {
  const key = testsRepeatKey({
    failedTestFiles: ["tests/b.spec.ts", "tests/a.spec.ts"],
    failedTitles: ["list renders rows", "form submits", "list renders rows"],
  });
  assert.equal(
    key,
    "tests:file:tests/a.spec.ts\nfile:tests/b.spec.ts\ntest:form submits\ntest:list renders rows",
  );
  assert.equal(
    testsRepeatKey({
      failedTestFiles: ["tests/a.spec.ts", "tests/b.spec.ts"],
      failedTitles: ["form submits", "list renders rows"],
    }),
    key,
  );
  assert.notEqual(
    testsRepeatKey({ failedTestFiles: ["tests/a.spec.ts"], failedTitles: ["form submits"] }),
    key,
  );
  assert.equal(testsRepeatKey({}), "tests:");
});

test("tsc diagnostics key on file and error code, not on position or wording", () => {
  const first = [
    "src/List.tsx(12,5): error TS2339: Property 'rows' does not exist on type 'Props'.",
    "./src/form.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.",
    "src/List.tsx(40,9): error TS2339: Property 'items' does not exist on type 'Props'.",
  ].join("\n");
  const moved = [
    "src/form.ts(8,14): error TS2322: Type 'null' is not assignable to type 'number'.",
    "src/List.tsx(19,2): error TS2339: Property 'rows' does not exist on type 'State'.",
  ].join("\n");
  const key = staticRepeatKey("typecheck", first);
  assert.equal(key, "static:typecheck:src/List.tsx(TS2339)\nsrc/form.ts(TS2322)");
  assert.equal(staticRepeatKey("typecheck", moved), key);
  assert.notEqual(staticRepeatKey("typecheck", `${moved}\nsrc/x.ts(1,1): error TS2304: x`), key);
  assert.notEqual(staticRepeatKey("build", first), key);
  // The diagnostics come from the full output even when the message is only an excerpt of it.
  assert.equal(staticRepeatKey("typecheck", "excerpt without diagnostics", first), key);
});

test("without tsc diagnostics the key is the error text without digit runs, cut to 200 characters", () => {
  assert.equal(
    staticRepeatKey("test-collection", "Failed to resolve import in 3 files after 1250 ms"),
    "static:test-collection:Failed to resolve import in  files after  ms",
  );
  assert.equal(
    staticRepeatKey("test-collection", "Failed to resolve import in 7 files after 90 ms"),
    staticRepeatKey("test-collection", "Failed to resolve import in 3 files after 1250 ms"),
  );
  const long = staticRepeatKey("build", "x".repeat(500));
  assert.equal(long, `static:build:${"x".repeat(200)}`);
});

test("the attempts block numbers the answers oldest first and cuts each one", () => {
  assert.equal(
    renderAttemptsBlock(["first", "second"]),
    "### Antwort 1\nfirst\n\n### Antwort 2\nsecond",
  );
  const cut = renderAttemptsBlock(["y".repeat(ADVISOR_ATTEMPT_MAX_CHARS + 10)]);
  assert.equal(cut, `### Antwort 1\n${"y".repeat(ADVISOR_ATTEMPT_MAX_CHARS)}\n… (gekürzt)`);
  assert.equal(renderAttemptsBlock([]), "");
});

test("the request is rendered in one pass: inserted code is not searched for placeholders", () => {
  const rendered = renderAdvisorRequest(
    "{{INSTALLED_PACKAGES_BLOCK}}{{REPEAT_COUNT}}x\n{{CHECK_OUTPUT}}\n{{VISIBLE_TESTS_BLOCK}}{{CURRENT_FILES}}\n{{ATTEMPTS_BLOCK}}\n{{UNKNOWN}}",
    {
      installedPackages: "PACKAGES\n",
      repeatCount: 3,
      checkOutput: "expected {{CURRENT_FILES}}",
      visibleTests: "TESTS\n",
      currentFiles: "<p>{{ATTEMPTS_BLOCK}} {{ count }}</p>",
      attempts: ["{{CHECK_OUTPUT}}"],
    },
  );
  assert.equal(
    rendered,
    "PACKAGES\n3x\nexpected {{CURRENT_FILES}}\nTESTS\n<p>{{ATTEMPTS_BLOCK}} {{ count }}</p>\n### Antwort 1\n{{CHECK_OUTPUT}}\n{{UNKNOWN}}",
  );
});

test("the hand-over trims the advice, cuts it to the cap and reports both lengths", () => {
  assert.deepEqual(
    renderAdvisorHandover("Diagnose:\n{{ADVICE}}\n\n", "  fix $1 in {{ADVICE}} \n"),
    {
      text: "Diagnose:\nfix $1 in {{ADVICE}}\n\n",
      adviceChars: 20,
      truncated: false,
    },
  );
  const long = renderAdvisorHandover("{{ADVICE}}|", "z".repeat(ADVICE_MAX_CHARS + 5));
  assert.deepEqual(long, {
    text: `${"z".repeat(ADVICE_MAX_CHARS)}|`,
    adviceChars: ADVICE_MAX_CHARS + 5,
    truncated: true,
  });
  assert.equal(renderAdvisorHandover("{{ADVICE}}", " \n\t"), null);
});
