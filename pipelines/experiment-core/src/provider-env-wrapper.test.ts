import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WRAPPER = path.resolve(HERE, "..", "..", "tools", "run_with_provider_env.sh");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function testEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    EXPERIMENT_RUNNER_MANAGED: "1",
  };
  delete env.OPENCODE_GO_API_KEY;
  delete env.OPENCODE_GO_BASE_URL;
  delete env.OPENCODE_ZEN_API_KEY;
  delete env.OPENCODE_ZEN_BASE_URL;
  delete env.EXPERIMENT_RUNNER_OPENCODE_GO_ENV;
  return env;
}

function temporaryRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "provider-env-opencode-go-"));
  roots.push(root);
  return root;
}

test("Wrapper lädt OpenCode Go aus der expliziten sicheren Env-Datei", () => {
  const envFile = path.join(temporaryRoot(), "opencode-go.env");
  fs.writeFileSync(
    envFile,
    "OPENCODE_GO_API_KEY=fake-test-key\nOPENCODE_GO_BASE_URL=https://example.invalid/go/v1\n",
    { mode: 0o600 },
  );

  const result = spawnSync(
    WRAPPER,
    [
      `--opencode-go-env=${envFile}`,
      "--require=opencode-go",
      "--",
      "bash",
      "-c",
      'test "$OPENCODE_GO_API_KEY" = fake-test-key && test "$OPENCODE_GO_BASE_URL" = https://example.invalid/go/v1',
    ],
    { encoding: "utf8", env: testEnvironment() },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.doesNotMatch(result.stderr, /fake-test-key/);
});

test("Wrapper stellt OpenCode Zen mit demselben sicheren Account-Key bereit", () => {
  const envFile = path.join(temporaryRoot(), "opencode-go.env");
  fs.writeFileSync(envFile, "OPENCODE_GO_API_KEY=fake-shared-key\n", { mode: 0o600 });

  const result = spawnSync(
    WRAPPER,
    [
      `--opencode-go-env=${envFile}`,
      "--require=opencode-zen",
      "--",
      "bash",
      "-c",
      'test "$OPENCODE_GO_API_KEY" = fake-shared-key',
    ],
    { encoding: "utf8", env: testEnvironment() },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.doesNotMatch(result.stderr, /fake-shared-key/);
});

test("Wrapper blockiert eine fehlende OpenCode-Go-Env-Datei vor dem Befehl", () => {
  const marker = path.join(temporaryRoot(), "command-ran");
  const missing = path.join(path.dirname(marker), "missing.env");
  const result = spawnSync(
    WRAPPER,
    [`--opencode-go-env=${missing}`, "--require=opencode-go", "--", "touch", marker],
    { encoding: "utf8", env: testEnvironment() },
  );

  assert.equal(result.status, 78);
  assert.match(result.stderr, /OpenCode-Go-Env-Datei fehlt/);
  assert.equal(fs.existsSync(marker), false);
});

test("Wrapper blockiert gruppen- oder weltlesbare OpenCode-Go-Credentials", () => {
  const root = temporaryRoot();
  const envFile = path.join(root, "unsafe.env");
  const marker = path.join(root, "command-ran");
  fs.writeFileSync(envFile, "OPENCODE_GO_API_KEY=fake-unsafe-key\n", { mode: 0o644 });
  fs.chmodSync(envFile, 0o644);

  const result = spawnSync(
    WRAPPER,
    [`--opencode-go-env=${envFile}`, "--require=opencode-go", "--", "touch", marker],
    { encoding: "utf8", env: testEnvironment() },
  );

  assert.equal(result.status, 70);
  assert.match(result.stderr, /Unsichere Eigentums-\/Dateirechte/);
  assert.doesNotMatch(result.stderr, /fake-unsafe-key/);
  assert.equal(fs.existsSync(marker), false);
});
