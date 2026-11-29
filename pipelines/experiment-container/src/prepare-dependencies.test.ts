import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { stableJsonSha256 } from "../../experiment-core/src/index.js";
import type { DependencyDescriptor } from "./prepare-dependencies.js";
import {
  PREPARE_RECIPE_VERSION,
  PREWARMED_ARCHIVE_VERSION,
  dependencyCacheIdentity,
  listDependencyInputs,
  prepareDependencies,
  selectDependencyInputs,
} from "./prepare-dependencies.js";

const roots: string[] = [];

function temporary(name: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  roots.push(root);
  return root;
}

type LockedDescriptor = Extract<
  DependencyDescriptor,
  { schemaVersion: "migration-dependency-input-v3" }
>;

function descriptor(): LockedDescriptor {
  return {
    schemaVersion: "migration-dependency-input-v3",
    key: "workspace-fixture",
    mode: "locked-install",
    runtimeVersions: ["20"],
    workspaceLayerPath: "workspaces/fixture/tree",
    packageManager: "npm-ci",
    packageManagerRoot: ".",
    lockfilePath: "package-lock.json",
    lockfileSha256: "b".repeat(64),
    runtimeVersion: "20",
    label: "fixture/repo",
  };
}

function inputsRoot(): string {
  const root = temporary("prepare-dependencies");
  const target = path.join(root, descriptor().key);
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "dependency.json"), JSON.stringify(descriptor()));
  return root;
}

afterEach(() => {
  while (roots.length) fs.rmSync(roots.pop() as string, { recursive: true, force: true });
});

test("Cache-Identität haengt an der Rezeptversion", () => {
  const { label: _label, ...contract } = descriptor();
  assert.equal(
    dependencyCacheIdentity(descriptor()),
    stableJsonSha256({ recipe: PREPARE_RECIPE_VERSION, ...contract }),
  );
  assert.notEqual(
    dependencyCacheIdentity(descriptor()),
    stableJsonSha256({ recipe: PREPARE_RECIPE_VERSION + 1, ...contract }),
  );
  assert.notEqual(dependencyCacheIdentity(descriptor()), stableJsonSha256(contract));
});

test("Image-Hash traegt Rezept- und Archivversion, der Evidenz-Hash nicht", () => {
  const inputs = listDependencyInputs(inputsRoot());
  const imageHash = (recipe: number, archive: number) =>
    stableJsonSha256({ recipe, archive, descriptors: inputs.descriptors });
  assert.equal(inputs.sha256, stableJsonSha256(inputs.descriptors));
  assert.equal(inputs.imageSha256, imageHash(PREPARE_RECIPE_VERSION, PREWARMED_ARCHIVE_VERSION));
  assert.notEqual(inputs.imageSha256, inputs.sha256);
  assert.notEqual(
    inputs.imageSha256,
    imageHash(PREPARE_RECIPE_VERSION + 1, PREWARMED_ARCHIVE_VERSION),
  );
  assert.notEqual(
    inputs.imageSha256,
    imageHash(PREPARE_RECIPE_VERSION, PREWARMED_ARCHIVE_VERSION + 1),
  );
});

test("a key selection hashes only the selected descriptors; all keys keep the full hashes", () => {
  const root = inputsRoot();
  const second = { ...descriptor(), key: "workspace-second" };
  fs.mkdirSync(path.join(root, second.key));
  fs.writeFileSync(path.join(root, second.key, "dependency.json"), JSON.stringify(second));
  const full = listDependencyInputs(root);
  const subset = selectDependencyInputs(full, ["workspace-second"]);
  assert.deepEqual(
    subset.descriptors.map((entry) => entry.key),
    ["workspace-second"],
  );
  assert.equal(subset.sha256, stableJsonSha256([second]));
  assert.notEqual(subset.imageSha256, full.imageSha256);
  assert.deepEqual(selectDependencyInputs(full, ["workspace-second", descriptor().key]), full);
  assert.throws(() => selectDependencyInputs(full, ["workspace-unknown"]), /workspace-unknown/);
  assert.throws(() => selectDependencyInputs(full, []), /empty/);
});

test("npm-ci-Install sieht umgeschriebene Mirror-URLs, der Input behält die Commit-Fassung", async () => {
  const inputs = temporary("prepare-mirror-inputs");
  const tree = path.join(inputs, "framework-fixture", "tree");
  fs.mkdirSync(tree, { recursive: true });
  fs.writeFileSync(
    path.join(inputs, "framework-fixture", "dependency.json"),
    JSON.stringify({
      schemaVersion: "migration-dependency-input-v1",
      key: "framework-fixture",
      mode: "install",
      runtimeVersions: [],
    }),
  );
  fs.writeFileSync(path.join(tree, "package.json"), '{"name":"fixture"}\n');
  const lock =
    '{"lockfileVersion":3,"packages":{"node_modules/a":{"resolved":"https://registry.npm.taobao.org/a/download/a-1.0.0.tgz","integrity":"sha512-x"}}}\n';
  fs.writeFileSync(path.join(tree, "package-lock.json"), lock);
  const bin = temporary("prepare-mirror-bin");
  const seen = path.join(bin, "seen-lock.json");
  fs.writeFileSync(
    path.join(bin, "npm"),
    `#!/bin/sh\ncp package-lock.json "${seen}"\nmkdir -p node_modules\n`,
    { mode: 0o755 },
  );
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
  try {
    const output = temporary("prepare-mirror-output");
    await prepareDependencies({
      inputsRoot: inputs,
      outputRoot: path.join(output, "deps"),
      packageCacheRoot: path.join(output, "package-cache"),
      runtimeCacheRoot: path.join(output, "runtimes"),
      installedDependencyCacheRoot: path.join(output, "installed"),
    });
  } finally {
    process.env.PATH = originalPath;
  }
  assert.equal(
    JSON.parse(fs.readFileSync(seen, "utf8")).packages["node_modules/a"].resolved,
    "https://registry.npmjs.org/a/-/a-1.0.0.tgz",
  );
  assert.equal(fs.readFileSync(path.join(tree, "package-lock.json"), "utf8"), lock);
});
