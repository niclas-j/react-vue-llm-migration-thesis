import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifySealedSourceEligibility } from "./source-eligibility.js";

const roots: string[] = [];

function temporaryBundle(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sealed-source-eligibility-"));
  roots.push(root);
  return root;
}

function sha256(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

afterEach(() => {
  while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("verifySealedSourceEligibility", () => {
  it("lässt alte Bündel ohne additives Eligibility-Feld unverändert zu", () => {
    const root = temporaryBundle();
    fs.writeFileSync(path.join(root, "meta.json"), JSON.stringify({ artifactId: "old" }));
    expect(verifySealedSourceEligibility(root)).toBe(false);
  });

  it("prüft bei neuen Bündeln Artefakthash, Status und Fingerprint", () => {
    const root = temporaryBundle();
    const artifactPath = path.join(root, "source-eligibility.json");
    fs.writeFileSync(
      artifactPath,
      JSON.stringify({
        schemaVersion: "framework-source-eligibility-v1",
        status: "eligible",
        eligibility: { eligible: true },
        input: { fingerprintSha256: "fingerprint" },
      }),
    );
    fs.writeFileSync(
      path.join(root, "meta.json"),
      JSON.stringify({
        sourceEligibility: {
          schemaVersion: "framework-source-eligibility-v1",
          artifact: "source-eligibility.json",
          sha256: sha256(artifactPath),
          fingerprintSha256: "fingerprint",
        },
      }),
    );
    expect(verifySealedSourceEligibility(root)).toBe(true);

    fs.appendFileSync(artifactPath, "\n");
    expect(() => verifySealedSourceEligibility(root)).toThrow(/Hash weicht ab/);
  });
});
