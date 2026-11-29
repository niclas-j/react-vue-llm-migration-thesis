import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import type { BundleContext } from "./bundle.js";
import { sha256 } from "./io.js";
import { makeSealId, resolveSealId } from "../portierung/seal.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const ctx = (artifactId: string) =>
  ({
    meta: { artifactId, provenance: { repo: "pdsuwwz__vite-ts-starter" } },
    entryInfo: { symbol: "index" },
    sourceFw: "vue",
    targetFw: "react",
  }) as unknown as BundleContext;

test("Seal-ID bleibt ohne Kollision und für dasselbe Artefakt unverändert", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "seal-id-"));
  roots.push(root);
  const icon = ctx("S2:src/components/IconFont/index.vue#index");
  assert.equal(resolveSealId(icon, root), "pdsuwwz__vite-ts-starter__index__vue-to-react");
  fs.mkdirSync(path.join(root, makeSealId(icon)));
  fs.writeFileSync(
    path.join(root, makeSealId(icon), "meta.json"),
    JSON.stringify({ artifactId: "S2:src/components/IconFont/index.vue#index" }),
  );
  assert.equal(resolveSealId(icon, root), "pdsuwwz__vite-ts-starter__index__vue-to-react");
});

test("anderes Artefakt mit gleichem Symbolnamen bekommt eine eindeutige Seal-ID", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "seal-id-"));
  roots.push(root);
  const icon = ctx("S2:src/components/IconFont/index.vue#index");
  fs.mkdirSync(path.join(root, makeSealId(icon)));
  fs.writeFileSync(
    path.join(root, makeSealId(icon), "meta.json"),
    JSON.stringify({ artifactId: "S2:src/components/IconFont/index.vue#index" }),
  );
  const hello = ctx("S2:src/components/HelloWorld/index.vue#index");
  const hash = sha256("S2:src/components/HelloWorld/index.vue#index").slice(0, 8);
  assert.equal(resolveSealId(hello, root), `pdsuwwz__vite-ts-starter__index-${hash}__vue-to-react`);
  assert.deepEqual(resolveSealId(hello, root).split("__").slice(0, 2), [
    "pdsuwwz",
    "vite-ts-starter",
  ]);
});
