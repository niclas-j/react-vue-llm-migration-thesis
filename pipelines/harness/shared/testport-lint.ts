/**
 * Kontext der Testtransformationen und des Code-Lints für ein geladenes Bündel: Portal-Beleg aus
 * Quell-Closure und dem Quelltest der jeweiligen Datei, `enableAutoUnmount` im Test-Setup des Gerüsts.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { BundleContext } from "./bundle.js";
import { modulMockUnvollstaendig } from "./testport-vertraege.js";
import {
  enzymePortalEvidence,
  portalEvidence,
  SOURCE_STORE_RESET,
  type TestTransformContext,
} from "./test-transforms.js";

const CONFIG_FILES = ["vite.config.ts", "vitest.config.ts", "vite.config.js", "vitest.config.js"];

/** Ruft eine der in der Vitest-Konfiguration eingebundenen Setup-Dateien `enableAutoUnmount` auf? */
export function setupCallsAutoUnmount(scaffold: string): boolean {
  for (const name of CONFIG_FILES) {
    const config = path.join(scaffold, name);
    if (!fs.existsSync(config)) continue;
    const list = /setupFiles\s*:\s*\[([^\]]*)\]/.exec(fs.readFileSync(config, "utf8"))?.[1] ?? "";
    for (const match of list.matchAll(/['"]([^'"]+)['"]/g)) {
      const file = path.join(scaffold, match[1]);
      if (fs.existsSync(file) && /\benableAutoUnmount\s*\(/.test(fs.readFileSync(file, "utf8")))
        return true;
    }
  }
  return false;
}

/** Kontext je portierter Testdatei (Ziel-Pfad): der Portal-Beleg gilt nur für die Datei, deren
 *  Quelltest dokumentweit sucht. */
export type FileTransformContext = (targetRel: string) => TestTransformContext;

export function transformContextFor(ctx: BundleContext): FileTransformContext {
  const base = {
    sourceFw: ctx.sourceFw,
    targetFw: ctx.targetFw,
    autoUnmountInSetup: setupCallsAutoUnmount(ctx.scaffold),
  };
  const closure = ctx.closureBundle.map((file) => file.content);
  const sourceTestingPinia = ctx.testsBundle.some((file) =>
    /\bcreateTestingPinia\s*\(/.test(file.content),
  );
  const sourceTests = new Map(
    ctx.testsBundle.map((file) => [
      ctx.targetTestRel(file.rel).replaceAll("\\", "/"),
      file.content,
    ]),
  );
  return (targetRel) => {
    const sourceTest = sourceTests.get(targetRel.replaceAll("\\", "/"));
    return {
      ...base,
      portalEvidence: portalEvidence(closure, sourceTest),
      sourceStoreReset: sourceTest !== undefined && SOURCE_STORE_RESET.test(sourceTest),
      enzymePortalEvidence: enzymePortalEvidence(closure, sourceTest),
      sourceTest,
      sourceTestingPinia,
      unvollstaendigeMocks: () => {
        const file = path.join(ctx.scaffold, targetRel);
        if (!fs.existsSync(file)) return new Set<string>();
        const content = fs.readFileSync(file, "utf8");
        return new Set(
          modulMockUnvollstaendig(ctx, { rel: targetRel, content }).flatMap((hit) =>
            hit.mockSpec ? [hit.mockSpec] : [],
          ),
        );
      },
    };
  };
}
