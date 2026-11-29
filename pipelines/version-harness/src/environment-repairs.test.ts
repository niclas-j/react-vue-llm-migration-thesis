import assert from "node:assert/strict";
import { test } from "vitest";
import {
  activeEnvironmentRepairs,
  needsEngineStrictOverride,
  needsOpensslLegacyProvider,
  nodeMajorOf,
  nodeMajorRetrySignature,
  runWithEnvironmentRepairs,
  withEngineStrictDisabled,
  withOpensslLegacyProvider,
} from "./environment-repairs.js";

const OPENSSL_FAILURE = [
  "Error: error:0308010C:digital envelope routines::unsupported",
  "    at new Hash (node:internal/crypto/hash:69:19)",
  "  code: 'ERR_OSSL_EVP_UNSUPPORTED'",
].join("\n");

test("Legacy-Provider nur bei OpenSSL-3-Signatur unter Node >= 17 und nur einmal", () => {
  assert.equal(needsOpensslLegacyProvider(OPENSSL_FAILURE, 18), true);
  assert.equal(needsOpensslLegacyProvider(OPENSSL_FAILURE, 17), true);
  // Node 16 kennt OpenSSL 3 nicht und lehnt das Flag in NODE_OPTIONS ab.
  assert.equal(needsOpensslLegacyProvider(OPENSSL_FAILURE, 16), false);
  assert.equal(needsOpensslLegacyProvider(OPENSSL_FAILURE, undefined), false);
  assert.equal(needsOpensslLegacyProvider("Module build failed: SyntaxError", 20), false);
  assert.equal(
    needsOpensslLegacyProvider(OPENSSL_FAILURE, 20, {
      NODE_OPTIONS: "--max-old-space-size=5120 --openssl-legacy-provider",
    }),
    false,
  );
});

test("Legacy-Provider ergänzt NODE_OPTIONS idempotent und erhält bestehende Optionen", () => {
  const base = { NODE_OPTIONS: "--max-old-space-size=5120 --require /x/preload.cjs", CI: "true" };
  const repaired = withOpensslLegacyProvider(base);
  assert.equal(
    repaired.NODE_OPTIONS,
    "--max-old-space-size=5120 --require /x/preload.cjs --openssl-legacy-provider",
  );
  assert.equal(repaired.CI, "true");
  assert.equal(base.NODE_OPTIONS, "--max-old-space-size=5120 --require /x/preload.cjs");
  assert.equal(withOpensslLegacyProvider(repaired).NODE_OPTIONS, repaired.NODE_OPTIONS);
  assert.equal(withOpensslLegacyProvider({}).NODE_OPTIONS, "--openssl-legacy-provider");
});

test("engine-strict-Override nur bei einem Engine-Abbruch, nicht bei Warnungen", () => {
  assert.equal(
    needsEngineStrictOverride(
      'npm error code EBADENGINE\nnpm error engine Unsupported engine\nnpm error notsup Required: {"node":"~18.12.0"}',
    ),
    true,
  );
  assert.equal(
    needsEngineStrictOverride("npm ERR! code EBADENGINE\nnpm ERR! engine Unsupported"),
    true,
  );
  assert.equal(
    needsEngineStrictOverride(" ERR_PNPM_UNSUPPORTED_ENGINE  Unsupported environment"),
    true,
  );
  assert.equal(
    needsEngineStrictOverride("npm warn EBADENGINE Unsupported engine {\nnpm error code ERESOLVE"),
    false,
  );
  assert.equal(
    needsEngineStrictOverride("npm error code EBADENGINE", { npm_config_engine_strict: "false" }),
    false,
  );
});

test("aktive Reparaturen werden aus der Umgebung abgelesen", () => {
  assert.deepEqual(activeEnvironmentRepairs({ NODE_OPTIONS: "--max-old-space-size=5120" }), []);
  assert.deepEqual(
    activeEnvironmentRepairs(withOpensslLegacyProvider(withEngineStrictDisabled({}))),
    ["engine-strict-override", "openssl-legacy-provider"],
  );
});

test("liest die Node-Major aus Marker-, npx- und Prozessschreibweisen", () => {
  assert.equal(nodeMajorOf("node@18 (npx)"), 18);
  assert.equal(nodeMajorOf("node@16.19.1 (npx)"), 16);
  assert.equal(nodeMajorOf("v22.4.0"), 22);
  assert.equal(nodeMajorOf("20"), 20);
  assert.equal(nodeMajorOf(24), 24);
  assert.equal(nodeMajorOf(undefined), undefined);
  assert.equal(nodeMajorOf("lts/gallium"), undefined);
});

test("Retry-Kette: grüner Erstlauf bleibt ohne Reparatur, jede Reparatur höchstens einmal", () => {
  const green = runWithEnvironmentRepairs(() => ({ status: 0, stdout: "" }), {}, 20, [
    "engine-strict-override",
    "openssl-legacy-provider",
  ]);
  assert.deepEqual(green.repairs, []);
  assert.deepEqual(green.env, {});

  const environments: NodeJS.ProcessEnv[] = [];
  const outputs = ["npm error code EBADENGINE", OPENSSL_FAILURE, OPENSSL_FAILURE];
  const repaired = runWithEnvironmentRepairs(
    (env) => {
      environments.push(env);
      return { status: 1, stderr: outputs.shift() ?? "" };
    },
    { NODE_OPTIONS: "--max-old-space-size=5120" },
    18,
    ["engine-strict-override", "openssl-legacy-provider"],
  );
  assert.equal(environments.length, 3);
  assert.deepEqual(repaired.repairs, ["engine-strict-override", "openssl-legacy-provider"]);
  assert.equal(repaired.env.npm_config_engine_strict, "false");
  assert.equal(repaired.env.NODE_OPTIONS, "--max-old-space-size=5120 --openssl-legacy-provider");
  assert.equal(repaired.result.status, 1);
});

test("Retry-Kette wendet nur erlaubte Reparaturen an", () => {
  let calls = 0;
  const result = runWithEnvironmentRepairs(
    () => {
      calls += 1;
      return { status: 1, stderr: OPENSSL_FAILURE };
    },
    {},
    18,
    ["engine-strict-override"],
  );
  assert.equal(calls, 1);
  assert.deepEqual(result.repairs, []);
});

test("Node-Major-Signaturen erkennen schreibgeschütztes performance und fehlendes fetch", () => {
  assert.equal(
    nodeMajorRetrySignature(
      "TypeError: Cannot assign to read only property 'performance' of object '[object global]'",
    ),
    "read-only-performance",
  );
  for (const name of ["fetch", "Response", "Headers", "Request"]) {
    assert.equal(
      nodeMajorRetrySignature(
        `    ReferenceError: ${name} is not defined\n      at Object.<anonymous>`,
      ),
      "missing-fetch-global",
    );
  }
  assert.equal(nodeMajorRetrySignature("ReferenceError: window is not defined"), undefined);
  assert.equal(nodeMajorRetrySignature("Tests: 1 failed, 20 passed"), undefined);
});
