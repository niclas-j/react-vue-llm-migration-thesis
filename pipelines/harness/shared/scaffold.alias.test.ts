import assert from "node:assert/strict";
import { test } from "vitest";
import { aliasPrefixMatches } from "./bundle.js";
import { aliasFindPattern } from "./scaffold.js";

test("Alias `@` schreibt `@/foo` um, Scoped-Pakete nicht", () => {
  const find = new RegExp(aliasFindPattern("@"));
  assert.equal("@/foo".replace(find, "/root"), "/root/foo");
  assert.equal("@".replace(find, "/root"), "/root");
  assert.equal(find.test("@testing-library/x"), false);
  assert.equal(find.test("@testing-library/jest-dom/vitest"), false);
});

test("übrige Präfixe behalten das bisherige Muster", () => {
  assert.equal(aliasFindPattern("@/"), "^@/");
  assert.equal(aliasFindPattern("~/"), "^~/");
  assert.equal(aliasFindPattern("@utils"), "^@utils");
});

test("Präfixabgleich im Bündel: `@` trifft nur `@` und `@/…`", () => {
  assert.equal(aliasPrefixMatches("@", "@/foo"), true);
  assert.equal(aliasPrefixMatches("@", "@"), true);
  assert.equal(aliasPrefixMatches("@", "@testing-library/x"), false);
  assert.equal(aliasPrefixMatches("@/", "@/foo"), true);
  assert.equal(aliasPrefixMatches("~/", "~/a"), true);
});
