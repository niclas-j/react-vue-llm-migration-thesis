import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { hashFile, sha256 } from "../../experiment-core/src/index.js";

export type FrameworkDirection = "react->vue" | "vue->react";

export interface FrameworkSealFixture {
  sealId: string;
  sealedDir: string;
  direction: FrameworkDirection;
  repository: string;
  symbolId: string;
  frozenTestPath: string;
}

function write(root: string, relative: string, content: string): string {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
  return target;
}

/**
 * Minimales versiegeltes Bündel für Plan-, Preflight- und Prompt-Tests. Der Quelltext trägt
 * absichtlich Mustache-Klammern, damit Tests belegen können, dass eingesetzter Bündelinhalt nicht
 * erneut als Promptvorlage gelesen wird.
 */
export function writeFrameworkSeal(options: {
  sealedRoot: string;
  sealId: string;
  direction: FrameworkDirection;
  repository: string;
  withSourceEligibility?: boolean;
  /** Wie die echten Seals bringt nur ein Teil der Bündel ein eigenes Lockfile mit. */
  withPackageLock?: boolean;
}): FrameworkSealFixture {
  const sealedDir = path.join(options.sealedRoot, options.sealId);
  const reactToVue = options.direction === "react->vue";
  const entryRel = reactToVue ? "src/Card.tsx" : "src/Card.vue";
  const symbolId = `S2:${entryRel}#Card`;
  const frozenTestPath = `src/Card.spec.${reactToVue ? "ts" : "tsx"}`;

  write(
    sealedDir,
    `closure/${entryRel}`,
    reactToVue
      ? 'import { useState } from "react";\nimport { label } from "./label";\n' +
          "// Mustaches im Quelltext: {{ count }} und {{FILE_SPECS}}\n" +
          "export const Card = () => { const [count] = useState(0); return <p>{label(count)}</p>; };\n"
      : "<template><p>{{ label(count) }} {{FILE_SPECS}}</p></template>\n" +
          '<script setup lang="ts">\nimport { ref } from "vue";\nimport { label } from "./label";\nconst count = ref(0);\n</script>\n',
  );
  write(sealedDir, "closure/src/label.ts", "export const label = (n: number) => `Nr. ${n}`;\n");
  write(
    sealedDir,
    "tests/src/Card.spec.ts",
    'import { expect, test } from "vitest";\ntest("Card", () => expect(true).toBe(true));\n',
  );
  write(
    sealedDir,
    "target_scaffold/package.json",
    '{"scripts":{"typecheck":"tsc --noEmit","test":"vitest run"},"dependencies":{},"devDependencies":{}}\n',
  );
  if (options.withPackageLock ?? true) {
    write(
      sealedDir,
      "target_scaffold/package-lock.json",
      '{"name":"fixture","lockfileVersion":3,"requires":true,"packages":{"":{"name":"fixture"}}}\n',
    );
  }
  const frozenTest = write(
    sealedDir,
    `target_scaffold/${frozenTestPath}`,
    'import { expect, test } from "vitest";\ntest("Card", () => expect(true).toBe(true));\n',
  );

  const fingerprintSha256 = sha256(`${options.repository}\0${symbolId}`);
  let sourceEligibility: Record<string, unknown> | undefined;
  if (options.withSourceEligibility) {
    const artifact = write(
      sealedDir,
      "source-eligibility.json",
      `${JSON.stringify({
        schemaVersion: "framework-source-eligibility-v1",
        status: "eligible",
        eligibility: { eligible: true },
        input: { fingerprintSha256, sourceFiles: [entryRel] },
        evidence: { gates: { tokenBudget: true } },
      })}\n`,
    );
    sourceEligibility = {
      schemaVersion: "framework-source-eligibility-v1",
      runId: "fixture",
      artifact: "source-eligibility.json",
      sha256: hashFile(artifact),
      fingerprintSha256,
    };
  }

  write(
    sealedDir,
    "meta.json",
    `${JSON.stringify({
      artifactId: symbolId,
      stufe: "S2",
      direction: options.direction,
      sourceFramework: reactToVue ? "react" : "vue",
      targetFramework: reactToVue ? "vue" : "react",
      aliases: [{ prefix: "@/", target: "src" }],
      kovariaten: { locBundle: 12 },
      features: { locBundle: 12 },
      provenance: { repo: options.repository, repoCommit: "a".repeat(40) },
      sealStatus: "sealed",
      ...(sourceEligibility ? { sourceEligibility } : {}),
    })}\n`,
  );
  write(sealedDir, "entry.json", `${JSON.stringify({ file: entryRel, symbol: "Card" })}\n`);
  write(
    sealedDir,
    "freeze.json",
    `${JSON.stringify({
      sealId: options.sealId,
      sealedAt: "2026-08-18T10:00:00.000Z",
      testsFrozenHashes: { [frozenTestPath]: sha256(readFileSync(frozenTest, "utf8")) },
      gateResults: ["c2", "c3"],
    })}\n`,
  );
  return {
    sealId: options.sealId,
    sealedDir,
    direction: options.direction,
    repository: options.repository,
    symbolId,
    frozenTestPath,
  };
}
