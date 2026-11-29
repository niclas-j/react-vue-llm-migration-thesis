import assert from "node:assert/strict";
import { test } from "vitest";
import { repositoryCloneArgs } from "./repository-clone.js";

test("klont grosse Kandidaten ohne historische Blobs und ohne ungenutzten Checkout", () => {
  assert.deepEqual(repositoryCloneArgs("refinedev/refine", "/work/refine/repo"), [
    "clone",
    "--filter=blob:none",
    "--no-checkout",
    "https://github.com/refinedev/refine.git",
    "/work/refine/repo",
  ]);
});
