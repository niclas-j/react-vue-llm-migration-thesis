import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { copyBundleTree } from "./bundle.js";
import { FRAMEWORK_PORT_GATE_VERSION } from "../portierung/port.js";
import { resealBundle, RESEAL_KIND, type ResealDeps } from "../portierung/reseal.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.chmodSync(root, 0o755);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const SEAL_ID = "owner__repo__useThing__react-to-vue";
const TEST_REL = "src/useThing.test.ts";
const TEST_BYTES =
  "import { useThing } from './useThing'\r\ntest('x', () => { expect(useThing()).toBe(1) })  \n";
const OLD_PORT = {
  provider: "deepseek",
  model: "deepseek-v4-flash",
  portedAt: "2026-09-01T10:00:00.000Z",
  sealedAt: "2026-09-01T10:05:00.000Z",
  budgetA: { attempts: 2, costUsd: 0.012 },
  gateVersion: "framework-port-gates-v4",
};

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function fixture(): { root: string; sealDir: string; outRoot: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "reseal-"));
  roots.push(root);
  const sealDir = path.join(root, "sealed-alt", SEAL_ID);
  write(
    path.join(sealDir, "meta.json"),
    JSON.stringify({
      sealStatus: "sealed",
      sourceFramework: "react",
      targetFramework: "vue",
      stufe: "S1",
      frameworkPortGateVersion: "framework-port-gates-v4",
      provenance: { repo: "owner__repo", repoCommit: "abc", port: OLD_PORT },
    }),
  );
  write(
    path.join(sealDir, "entry.json"),
    JSON.stringify({ file: "src/useThing.ts", symbol: "useThing" }),
  );
  write(path.join(sealDir, "closure/src/useThing.ts"), "export const useThing = () => 1\n");
  write(path.join(sealDir, "tests/src/useThing.test.ts"), "test('x', () => {})\n");
  write(path.join(sealDir, "raw/portierung/llm/call-1.json"), "{}");
  write(path.join(sealDir, "target_scaffold", TEST_REL), TEST_BYTES);
  fs.chmodSync(path.join(sealDir, "target_scaffold", TEST_REL), 0o444);
  write(
    path.join(sealDir, "freeze.json"),
    JSON.stringify({
      sealId: SEAL_ID,
      gateVersion: "framework-port-gates-v4",
      sealedAt: OLD_PORT.sealedAt,
      testsFrozenHashes: { [TEST_REL]: "alt" },
    }),
  );
  return { root, sealDir, outRoot: path.join(root, "sealed-neu") };
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of fs.readdirSync(dir, { recursive: true }) as string[]) {
    const full = path.join(dir, rel);
    if (fs.statSync(full).isFile()) out[rel] = fs.readFileSync(full).toString("base64");
  }
  return out;
}

/** Bildet sealBundle nach: Kopie in sealedRoot, Port-Herkunft überschrieben, neue freeze.json. */
function fakeDeps(overrides: Partial<ResealDeps> = {}): ResealDeps {
  return {
    rederive: () => {
      throw new Error("rederive nicht erwartet");
    },
    backfill: (bundleDir) => {
      write(path.join(bundleDir, "test_setup/files/jest.setup.ts"), "import 'whatwg-fetch'\n");
      return { sideEffectImports: ["whatwg-fetch"] } as any;
    },
    prepareScaffold: (ctx) => {
      write(path.join(ctx.scaffold, "vite.config.ts"), "export default {}\n");
      return { setupFiles: ["src/__harness__/setup-imports.ts"], jestDom: false };
    },
    seal: (ctx, opts) => {
      const sealedDir = path.join(opts.sealedRoot!, "neu-id");
      copyBundleTree(ctx.bundleDir, sealedDir, new Set());
      const meta = {
        ...ctx.meta,
        sealStatus: "sealed",
        frameworkPortGateVersion: FRAMEWORK_PORT_GATE_VERSION,
      };
      meta.provenance = {
        ...meta.provenance,
        port: { model: opts.model, portedAt: null, budgetA: null },
      };
      write(path.join(sealedDir, "meta.json"), JSON.stringify(meta));
      write(
        path.join(sealedDir, "freeze.json"),
        JSON.stringify({
          sealId: "neu-id",
          gateVersion: FRAMEWORK_PORT_GATE_VERSION,
          testsFrozenHashes: { [TEST_REL]: "neu" },
        }),
      );
      return { ok: true, sealId: "neu-id", sealedDir, c2: { ok: true } as any };
    },
    ...overrides,
  };
}

test("Neuversiegelung hält die Testdateien byte-identisch und lässt das Eingangsbündel unberührt", () => {
  const { sealDir, outRoot } = fixture();
  const before = snapshot(sealDir);
  const res = resealBundle(sealDir, "/repo", { outRoot, cacheRoot: "/cache" }, fakeDeps());
  assert.equal(res.ok, true, res.error);
  assert.equal(res.sealedDir, path.join(outRoot, SEAL_ID));
  assert.equal(
    fs.readFileSync(path.join(res.sealedDir!, "target_scaffold", TEST_REL), "utf8"),
    TEST_BYTES,
  );
  assert.ok(fs.existsSync(path.join(res.sealedDir!, "test_setup/files/jest.setup.ts")));
  assert.deepEqual(snapshot(sealDir), before);
  assert.deepEqual(fs.readdirSync(outRoot), [SEAL_ID]);
});

test("Veränderte Testdatei bricht ab und schreibt nichts", () => {
  const { sealDir, outRoot } = fixture();
  const res = resealBundle(
    sealDir,
    "/repo",
    { outRoot, cacheRoot: "/cache" },
    fakeDeps({
      prepareScaffold: (ctx) => {
        fs.chmodSync(path.join(ctx.scaffold, TEST_REL), 0o644);
        fs.writeFileSync(path.join(ctx.scaffold, TEST_REL), TEST_BYTES.replace("\r\n", "\n"));
        return { setupFiles: [], jestDom: false };
      },
    }),
  );
  assert.equal(res.ok, false);
  assert.match(res.error!, /Testdateien vor dem Versiegeln verändert: src\/useThing\.test\.ts/);
  assert.equal(fs.existsSync(outRoot), false);
});

test("Port-Herkunft bleibt erhalten, Reseal-Vermerk kommt hinzu", () => {
  const { sealDir, outRoot } = fixture();
  const res = resealBundle(sealDir, "/repo", { outRoot, cacheRoot: "/cache" }, fakeDeps());
  assert.equal(res.ok, true, res.error);
  const meta = JSON.parse(fs.readFileSync(path.join(res.sealedDir!, "meta.json"), "utf8"));
  assert.deepEqual(meta.provenance.port, OLD_PORT);
  assert.equal(meta.provenance.repoCommit, "abc");
  assert.equal(meta.frameworkPortGateVersion, FRAMEWORK_PORT_GATE_VERSION);
  assert.equal(meta.provenance.reseal.length, 1);
  const [vermerk] = meta.provenance.reseal;
  assert.equal(vermerk.kind, RESEAL_KIND);
  assert.equal(vermerk.gateVersion, FRAMEWORK_PORT_GATE_VERSION);
  assert.equal(vermerk.previousGateVersion, "framework-port-gates-v4");
  assert.equal(vermerk.previousSealedAt, OLD_PORT.sealedAt);
  assert.deepEqual(vermerk.testSetupTransfer.sideEffectImports, ["whatwg-fetch"]);
  assert.ok(!Number.isNaN(Date.parse(vermerk.resealedAt)));
  const freeze = JSON.parse(fs.readFileSync(path.join(res.sealedDir!, "freeze.json"), "utf8"));
  assert.equal(freeze.sealId, SEAL_ID);
  assert.equal(freeze.reseal.kind, RESEAL_KIND);
  assert.ok(fs.existsSync(path.join(res.sealedDir!, "raw/portierung/llm/call-1.json")));
});

test("Gate-Fehlschlag schreibt nichts", () => {
  const { sealDir, outRoot } = fixture();
  const before = snapshot(sealDir);
  const res = resealBundle(
    sealDir,
    "/repo",
    { outRoot, cacheRoot: "/cache" },
    fakeDeps({ seal: () => ({ ok: false, error: "C2 verletzt", c2: { ok: false } as any }) }),
  );
  assert.equal(res.ok, false);
  assert.match(res.error!, /Gate fehlgeschlagen, nichts geschrieben: C2 verletzt/);
  assert.equal(fs.existsSync(outRoot), false);
  assert.deepEqual(snapshot(sealDir), before);
});

test("Gate-Fehlschlag lässt einen vorhandenen Ausgabe-Root leer", () => {
  const { sealDir, outRoot } = fixture();
  fs.mkdirSync(outRoot);
  const res = resealBundle(
    sealDir,
    "/repo",
    { outRoot, cacheRoot: "/cache" },
    fakeDeps({ seal: () => ({ ok: false, error: "C4 verletzt" }) }),
  );
  assert.equal(res.ok, false);
  assert.deepEqual(fs.readdirSync(outRoot), []);
});

test("Ausgabe in den Seal-Root des Eingangsbündels wird abgelehnt", () => {
  const { sealDir } = fixture();
  assert.throws(
    () =>
      resealBundle(
        sealDir,
        "/repo",
        { outRoot: path.dirname(sealDir), cacheRoot: "/cache" },
        fakeDeps(),
      ),
    /Seal-Root des Eingangsbündels/,
  );
});

test("Testtransformation schreibt die Umformung mit Vorher-/Nachher-Hash in den Vermerk", () => {
  const { sealDir, outRoot } = fixture();
  const file = path.join(sealDir, "target_scaffold", TEST_REL);
  fs.chmodSync(file, 0o644);
  fs.writeFileSync(file, "test('x', (done) => { expect(1).toBe(1); done() })\n");
  fs.chmodSync(file, 0o444);
  const res = resealBundle(
    sealDir,
    "/repo",
    { outRoot, cacheRoot: "/cache", transforms: ["done-promise"] },
    fakeDeps(),
  );
  assert.equal(res.ok, true, res.error);
  const sealed = fs.readFileSync(path.join(res.sealedDir!, "target_scaffold", TEST_REL), "utf8");
  assert.match(sealed, /new Promise<void>/);
  const meta = JSON.parse(fs.readFileSync(path.join(res.sealedDir!, "meta.json"), "utf8"));
  const [vermerk] = meta.provenance.reseal;
  assert.equal(vermerk.kind, "test-transform");
  assert.equal(vermerk.testsByteIdentical, false);
  assert.deepEqual(vermerk.testTransforms[0].applied, [{ kind: "done-promise", count: 1 }]);
  assert.notEqual(vermerk.testTransforms[0].sha256Before, vermerk.testTransforms[0].sha256After);
});

test("Nicht anwendbare Testtransformation schreibt nichts", () => {
  const { sealDir, outRoot } = fixture();
  const res = resealBundle(
    sealDir,
    "/repo",
    { outRoot, cacheRoot: "/cache", transforms: ["done-promise"] },
    fakeDeps(),
  );
  assert.equal(res.ok, false);
  assert.match(res.error!, /Keine Testtransformation anwendbar/);
  assert.equal(fs.existsSync(outRoot), false);
});

test("Standard-Transformation ohne Treffer versiegelt trotzdem neu und vermerkt die Bereitstellung", () => {
  const { sealDir, outRoot } = fixture();
  const provisioning = {
    installed: [],
    packageStubs: [{ name: "vue-i18n", reason: "nur per vi.mock ersetzt", references: ["x"] }],
  };
  let manifestSeen = false;
  const res = resealBundle(
    sealDir,
    "/repo",
    {
      outRoot,
      cacheRoot: "/cache",
      transforms: ["done-promise", "vue-attach-to"],
      allowNoTransform: true,
    },
    fakeDeps({
      prepareScaffold: (ctx, _cache, _logger, options) => {
        manifestSeen = options?.sourceManifest !== undefined;
        write(path.join(ctx.scaffold, "vite.config.ts"), "export default {}\n");
        return { setupFiles: [], jestDom: false, provisioning };
      },
    }),
  );
  assert.equal(res.ok, true, res.error);
  assert.equal(manifestSeen, true);
  const meta = JSON.parse(fs.readFileSync(path.join(res.sealedDir!, "meta.json"), "utf8"));
  const [vermerk] = meta.provenance.reseal;
  assert.equal(vermerk.kind, RESEAL_KIND);
  assert.equal(vermerk.testsByteIdentical, true);
  assert.equal(vermerk.testTransforms, undefined);
  assert.deepEqual(vermerk.provisioning, provisioning);
});

test("Closure-Neuableitung baut den Scaffold neu auf und vermerkt den Bericht", () => {
  const { sealDir, outRoot } = fixture();
  let rebuildTree: boolean | undefined;
  const report = {
    discoverySha256: "d",
    closureBefore: ["src/useThing.ts"],
    closureAfter: ["src/useThing.ts", "src/lazy.ts"],
    added: ["src/lazy.ts"],
    removed: [],
    aliasesBefore: [],
    aliasesAfter: [],
    transplanted: [TEST_REL],
  };
  const res = resealBundle(
    sealDir,
    "/repo",
    { outRoot, cacheRoot: "/cache", rederiveFrom: "/discovery.json" },
    fakeDeps({
      rederive: (work) => {
        write(path.join(work, "closure/src/lazy.ts"), "export const lazy = 1\n");
        return report;
      },
      prepareScaffold: (ctx, _cache, _logger, options) => {
        rebuildTree = options?.rebuildTree;
        return { setupFiles: [], jestDom: false };
      },
    }),
  );
  assert.equal(res.ok, true, res.error);
  assert.equal(rebuildTree, true);
  assert.ok(fs.existsSync(path.join(res.sealedDir!, "closure/src/lazy.ts")));
  const meta = JSON.parse(fs.readFileSync(path.join(res.sealedDir!, "meta.json"), "utf8"));
  assert.equal(meta.provenance.reseal[0].kind, "closure-rederive");
  assert.deepEqual(meta.provenance.reseal[0].closureRederive, report);
  assert.equal(meta.provenance.reseal[0].testsByteIdentical, true);
});

test("Zielform setzt meta.targetForm, ersetzt den Stub und zieht Testimporte nach", () => {
  const { sealDir, outRoot } = fixture();
  write(path.join(sealDir, "closure/src/types.tsx"), "export type T = number\n");
  write(path.join(sealDir, "closure/src/Thing.tsx"), "export const Thing = () => <div />\n");
  write(
    path.join(sealDir, "target_scaffold/src/types.vue"),
    '<script lang="ts">export type T = any</script>\n',
  );
  write(
    path.join(sealDir, "tests/src/useThing.test.ts"),
    "import type { T } from './types'\ntest('x', () => {})\n",
  );
  const file = path.join(sealDir, "target_scaffold", TEST_REL);
  fs.chmodSync(file, 0o644);
  fs.writeFileSync(file, "import type { T } from './types.vue'\n" + TEST_BYTES);
  fs.chmodSync(file, 0o444);
  const res = resealBundle(
    sealDir,
    "/repo",
    { outRoot, cacheRoot: "/cache", targetForm: true },
    fakeDeps(),
  );
  assert.equal(res.ok, true, res.error);
  const scaffold = path.join(res.sealedDir!, "target_scaffold");
  assert.equal(fs.existsSync(path.join(scaffold, "src/types.vue")), false);
  assert.equal(fs.existsSync(path.join(scaffold, "src/types.ts")), true);
  assert.match(fs.readFileSync(path.join(scaffold, TEST_REL), "utf8"), /from '\.\/types'\n/);
  const meta = JSON.parse(fs.readFileSync(path.join(res.sealedDir!, "meta.json"), "utf8"));
  assert.deepEqual(meta.targetForm.modules, ["src/types.tsx"]);
  const [vermerk] = meta.provenance.reseal;
  assert.equal(vermerk.kind, "target-form");
  assert.equal(vermerk.testsByteIdentical, false);
  assert.deepEqual(vermerk.targetForm.stubsReplaced, [
    { from: "src/types.vue", to: "src/types.ts" },
  ]);
  assert.equal(vermerk.targetForm.retargeted[0].file, TEST_REL);
});

test("Zielform ohne Änderung schreibt nichts", () => {
  const { sealDir, outRoot } = fixture();
  const res = resealBundle(
    sealDir,
    "/repo",
    { outRoot, cacheRoot: "/cache", targetForm: true },
    fakeDeps(),
  );
  assert.equal(res.ok, false);
  assert.match(res.error!, /Keine Zielform-Änderung/);
});
