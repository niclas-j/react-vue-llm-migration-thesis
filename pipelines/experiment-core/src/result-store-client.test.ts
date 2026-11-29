import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { resolveBunExecutable } from "./result-store-client.js";

test("verwendet BUN_BIN explizit, wenn der Provider-Wrapper PATH einschränkt", () => {
  assert.equal(
    resolveBunExecutable({ BUN_BIN: "/opt/bun/bin/bun" }, "/nicht-verwendet"),
    "/opt/bun/bin/bun",
  );
});

test("findet die benutzerlokale Bun-Installation ohne PATH", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "result-store-bun-"));
  try {
    const bun = path.join(home, ".bun", "bin", "bun");
    fs.mkdirSync(path.dirname(bun), { recursive: true });
    fs.writeFileSync(bun, "");
    assert.equal(resolveBunExecutable({}, home), bun);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
