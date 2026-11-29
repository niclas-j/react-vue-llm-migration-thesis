import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import {
  HISTORICAL_NODE_FALLBACKS,
  cappedNodeResolution,
  installedNodeMajor,
  installedNodeRuntimePrefix,
  managedPackageManagerCommand,
  markerNodeSpecifier,
  nodeAttemptLadder,
  nodeManagerPrefix,
  nodePrefixFor,
  nodeSassNodeCeiling,
  pnpmPackageSpecifier,
  resolvePnpmMajor,
  unmanagedPackageManagerCommand,
} from "./node-runtime.js";
import {
  HOST_NPM_IDENTITY_VARIABLES,
  validationProcessEnvironment,
} from "./validation-environment.js";

function pnpmTree(lockfileVersion?: string, packageJson: unknown = {}): string {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), "version-pnpm-"));
  fs.writeFileSync(path.join(tree, "package.json"), JSON.stringify(packageJson));
  if (lockfileVersion !== undefined) {
    fs.writeFileSync(
      path.join(tree, "pnpm-lock.yaml"),
      `lockfileVersion: ${lockfileVersion}\n\nspecifiers:\n  vue: ^2.6.14\n`,
    );
  }
  return tree;
}

test("leitet die pnpm-Major aus dem Lockfile-Format ab", () => {
  assert.equal(resolvePnpmMajor(pnpmTree("'9.0'"), "20"), "9");
  assert.equal(resolvePnpmMajor(pnpmTree("6.0"), "18"), "8");
  assert.equal(resolvePnpmMajor(pnpmTree("5.4"), "16"), "7");
  assert.equal(resolvePnpmMajor(pnpmTree("5.3"), "14"), "7");
  assert.equal(resolvePnpmMajor(pnpmTree(undefined), "20"), "9");
});

test("senkt die pnpm-Major auf die von der gewählten Node-Major tragbare Version", () => {
  // Ein pnpm-9-Lockfile unter Node 16: pnpm 9 verlangt >=18.12, also bleibt nur die ältere Major.
  assert.equal(resolvePnpmMajor(pnpmTree("'9.0'"), "16"), "8");
  assert.equal(resolvePnpmMajor(pnpmTree("'9.0'"), "14"), "7");
  assert.equal(resolvePnpmMajor(pnpmTree("6.0"), "14"), "7");
});

test("gibt dem deklarierten packageManager-Feld Vorrang vor der Lockfile-Ableitung", () => {
  const tree = pnpmTree("5.4", { packageManager: "pnpm@8.15.4" });
  assert.equal(pnpmPackageSpecifier(tree, "18"), "pnpm@8.15.4");
  assert.deepEqual(unmanagedPackageManagerCommand("pnpm", tree), ["npx", "-y", "pnpm@8.15.4"]);
  assert.deepEqual(unmanagedPackageManagerCommand("pnpm", pnpmTree("5.4")), [
    "npx",
    "-y",
    "pnpm@7",
  ]);
});

test("historische Node-Sass-Repositories erhalten alte ABI-kompatible Fallbacks", () => {
  assert.deepEqual(HISTORICAL_NODE_FALLBACKS.slice(-2), ["12", "10"]);
});

test("übernimmt die bei der Validation installierte historische Node-Runtime", () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), "version-node-runtime-"));
  try {
    fs.writeFileSync(path.join(tree, "package.json"), "{}\n");
    fs.writeFileSync(path.join(tree, "yarn.lock"), "# yarn lockfile v1\n");
    fs.writeFileSync(path.join(tree, ".vh-installed"), JSON.stringify({ node: "node@12 (npx)" }));

    const prefix = installedNodeRuntimePrefix(tree, tree, "yarn");
    assert.equal(
      prefix.some((argument) => argument.includes("node@12")),
      true,
    );
    assert.deepEqual(managedPackageManagerCommand("yarn", tree), ["yarn"]);
  } finally {
    fs.rmSync(tree, { recursive: true, force: true });
  }
});

test("bevorzugt eine vollständig vorinstallierte Container-Runtime", () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), "version-node-runtime-"));
  const runtimes = fs.mkdtempSync(path.join(os.tmpdir(), "migration-runtimes-"));
  const previous = process.env.MIGRATION_RUNTIME_ROOT;
  try {
    fs.writeFileSync(path.join(tree, "package.json"), "{}\n");
    fs.writeFileSync(path.join(tree, ".vh-installed"), JSON.stringify({ node: "node@20 (npx)" }));
    const binaries = path.join(runtimes, "node-20", "node_modules", ".bin");
    fs.mkdirSync(binaries, { recursive: true });
    fs.writeFileSync(path.join(binaries, "node"), "");
    fs.writeFileSync(path.join(binaries, "npm"), "");
    process.env.MIGRATION_RUNTIME_ROOT = runtimes;

    const prefix = installedNodeRuntimePrefix(tree, tree, "npm");
    assert.equal(prefix[0], "env");
    assert.match(
      prefix[1],
      new RegExp(`^PATH=${binaries.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:`),
    );
    assert.equal(
      prefix.some((argument) => argument === "npx"),
      false,
    );
  } finally {
    if (previous === undefined) delete process.env.MIGRATION_RUNTIME_ROOT;
    else process.env.MIGRATION_RUNTIME_ROOT = previous;
    fs.rmSync(tree, { recursive: true, force: true });
    fs.rmSync(runtimes, { recursive: true, force: true });
  }
});

test("npx-Runtime-Prefix entfernt die npm-Identität des äußeren npx", () => {
  // kqito/use-tus: npm-run-all folgte npm_execpath zum globalen npm 11 statt zum gepinnten npm 6.
  const tree = pnpmTree(undefined);
  try {
    const prefix = nodeManagerPrefix("14", "npm", tree);
    if (prefix?.[0] !== "npx") return;
    const unset = prefix
      .map((argument, index) => (prefix[index - 1] === "-u" ? argument : undefined))
      .filter(Boolean);
    for (const name of [
      "npm_package_json",
      "npm_execpath",
      "npm_node_execpath",
      "npm_config_user_agent",
    ]) {
      assert.equal(unset.includes(name), true, name);
    }
    assert.equal(prefix.indexOf("env") > prefix.indexOf("npm@6"), true);
  } finally {
    fs.rmSync(tree, { recursive: true, force: true });
  }
});

test("Validierungsumgebung reicht die npm-Identität des Hosts nicht weiter", () => {
  const env = validationProcessEnvironment({
    PATH: "/bin",
    npm_execpath: "/usr/lib/node_modules/npm/bin/npm-cli.js",
    npm_node_execpath: "/usr/bin/node",
    npm_config_user_agent: "npm/11.19.0 node/v22.0.0 linux x64",
  });
  for (const name of HOST_NPM_IDENTITY_VARIABLES) assert.equal(name in env, false, name);
});

test("kappt die Node-Leiter auf die Prebuilt-Obergrenze von node-sass", () => {
  assert.equal(nodeSassNodeCeiling("^4.14.1"), 14);
  assert.equal(nodeSassNodeCeiling("6.0.1"), 16);
  assert.equal(nodeSassNodeCeiling("~9.0.0"), 20);
  assert.equal(nodeSassNodeCeiling(undefined), undefined);
  assert.equal(nodeSassNodeCeiling("11.0.0"), undefined);

  // CI meldet Node 20; node-sass 4 liefert dafür kein Binding und node-gyp 3.8 braucht python2.
  const ciSelection = { major: "20", source: "workspace-ci" } as const;
  const ladder = nodeAttemptLadder(ciSelection, undefined, 2, nodeSassNodeCeiling("^4.14.1"));
  assert.equal(ladder.includes("14"), true);
  assert.equal(
    ladder.every((major) => Number(major) <= 14),
    true,
  );
  assert.deepEqual(cappedNodeResolution(ciSelection, 14), {
    major: "14",
    source: "package-native-binding-ceiling",
  });
});

test("lässt eine bereits konforme Node-Wahl unverändert", () => {
  const selection = { major: "12", source: "workspace-nvmrc" } as const;
  assert.deepEqual(cappedNodeResolution(selection, 14), selection);
  assert.deepEqual(nodeAttemptLadder(selection, ">=10", 1, 14), ["12", "10"]);
  assert.deepEqual(nodeAttemptLadder(undefined, undefined, 2), []);
});

test("reicht den Node-Pin eines Marker-Treffers an Build und Tests weiter", () => {
  const tree = fs.mkdtempSync(path.join("/var/tmp", "vh-marker-"));
  try {
    fs.writeFileSync(path.join(tree, "package.json"), "{}\n");
    fs.writeFileSync(path.join(tree, "yarn.lock"), "# yarn lockfile v1\n");
    const marker = { policyVersion: "x", packageManagerRoot: "", node: "node@14 (npx)" };
    const node = markerNodeSpecifier(marker);
    assert.equal(node, "node@14 (npx)");
    assert.equal(installedNodeMajor(node), "14");
    assert.equal(
      nodePrefixFor({ node: node! }, "yarn", tree).some((argument) => argument.includes("node@14")),
      true,
    );

    // Marker ohne belastbares Feld: die Umgebungswahl rekonstruiert den Pin, statt ihn zu verlieren.
    const rekonstruiert = markerNodeSpecifier(
      { policyVersion: "x", node: "" },
      { major: "16", source: "workspace-ci" },
    );
    assert.equal(installedNodeMajor(rekonstruiert), "16");
    assert.equal(markerNodeSpecifier({ node: "" }), undefined);
    assert.deepEqual(nodePrefixFor({ node: process.version }, "yarn", tree), []);
  } finally {
    fs.rmSync(tree, { recursive: true, force: true });
  }
});
