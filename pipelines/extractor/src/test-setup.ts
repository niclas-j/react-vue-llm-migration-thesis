import * as fs from "node:fs";
import * as path from "node:path";

export interface TestSetup {
  clearMocks: boolean;
  mockReset: boolean;
  restoreMocks: boolean;
  /** Relative Pfade der Dateien, aus denen die Flags stammen (Nachvollziehbarkeit). */
  sources: string[];
}

const CONFIG_NAMES = [
  "vitest.config.ts",
  "vitest.config.mts",
  "vitest.config.js",
  "vitest.config.mjs",
  "vite.config.ts",
  "vite.config.mts",
  "vite.config.js",
  "vite.config.mjs",
  "jest.config.js",
  "jest.config.cjs",
  "jest.config.mjs",
  "jest.config.ts",
  "jest.config.json",
];

const DEFAULT_SETUP_FILES = [
  "vitest.setup.ts",
  "vitest.setup.tsx",
  "vitest.setup.js",
  "jest.setup.ts",
  "jest.setup.tsx",
  "jest.setup.js",
  "src/setupTests.ts",
  "src/setupTests.tsx",
  "src/setupTests.js",
];

const CONFIG_FLAGS: [keyof Omit<TestSetup, "sources">, RegExp][] = [
  ["clearMocks", /\bclearMocks"?\s*:\s*true/],
  ["mockReset", /\bmockReset"?\s*:\s*true/],
  ["restoreMocks", /\brestoreMocks"?\s*:\s*true/],
];

const SETUP_CALLS: [keyof Omit<TestSetup, "sources">, RegExp][] = [
  ["clearMocks", /\b(?:vi|jest)\s*\.\s*clearAllMocks\s*\(/g],
  ["mockReset", /\b(?:vi|jest)\s*\.\s*resetAllMocks\s*\(/g],
  ["restoreMocks", /\b(?:vi|jest)\s*\.\s*restoreAllMocks\s*\(/g],
];

const HOOK = /\b(?:beforeEach|afterEach)\s*\(/g;
const BLOCK = /\b(?:describe|it|test)\s*\(/g;

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function lastIndexBefore(text: string, pattern: RegExp, limit: number): number {
  const re = new RegExp(pattern.source, "g");
  let found = -1;
  for (let m = re.exec(text); m && m.index < limit; m = re.exec(text)) found = m.index;
  return found;
}

/** Steht der Aufruf in einem beforeEach/afterEach-Block? Heuristik: der nächstgelegene
 *  vorangehende Hook liegt näher als der nächstgelegene vorangehende describe/it/test. */
function inHook(text: string, at: number): boolean {
  const hook = lastIndexBefore(text, HOOK, at);
  if (hook < 0) return false;
  return hook > lastIndexBefore(text, BLOCK, at);
}

function setupFilesFromConfig(text: string): string[] {
  const out: string[] = [];
  const field =
    /\b(?:setupFiles|setupFilesAfterEach|setupFilesAfterEnv)"?\s*:\s*(\[[^\]]*\]|['"`][^'"`]*['"`])/g;
  for (let m = field.exec(text); m; m = field.exec(text)) {
    const literal = m[1];
    const strings = literal.match(/['"`][^'"`]*['"`]/g) ?? [];
    for (const s of strings) out.push(s.slice(1, -1));
  }
  return out;
}

function normalizeSetupPath(spec: string): string | null {
  if (spec.startsWith("@")) return null;
  const rel = spec.replace(/^<rootDir>\/?/, "").replace(/^\.\//, "");
  // Nur Dateiverweise auflösen; bare Specifier wie '@testing-library/jest-dom' sind Pakete.
  if (!/\.(?:tsx?|jsx?|mjs|cjs)$/.test(rel)) return null;
  return rel;
}

export function detectTestSetup(repoRoot: string, workspaceRoot: string = repoRoot): TestSetup {
  const result: TestSetup = {
    clearMocks: false,
    mockReset: false,
    restoreMocks: false,
    sources: [],
  };
  const sources = new Set<string>();
  const roots = [...new Set([path.resolve(repoRoot), path.resolve(workspaceRoot)])];

  const applyConfigFlags = (text: string, rel: string) => {
    for (const [flag, re] of CONFIG_FLAGS) {
      if (!re.test(text)) continue;
      result[flag] = true;
      sources.add(rel);
    }
  };

  const applySetupFile = (abs: string) => {
    const text = readText(abs);
    if (text === null) return;
    const rel = path.relative(repoRoot, abs).split(path.sep).join("/");
    for (const [flag, pattern] of SETUP_CALLS) {
      const re = new RegExp(pattern.source, "g");
      for (let m = re.exec(text); m; m = re.exec(text)) {
        if (!inHook(text, m.index)) continue;
        result[flag] = true;
        sources.add(rel);
        break;
      }
    }
  };

  for (const root of roots) {
    const pkgPath = path.join(root, "package.json");
    const pkgText = readText(pkgPath);
    if (pkgText !== null) {
      let jest: unknown;
      try {
        jest = (JSON.parse(pkgText) as { jest?: unknown }).jest;
      } catch {
        jest = undefined;
      }
      if (jest && typeof jest === "object") {
        const jestText = JSON.stringify(jest);
        const rel = path.relative(repoRoot, pkgPath).split(path.sep).join("/") || "package.json";
        applyConfigFlags(jestText, rel);
        for (const spec of setupFilesFromConfig(jestText)) {
          const norm = normalizeSetupPath(spec);
          if (norm) applySetupFile(path.resolve(root, norm));
        }
      }
    }

    for (const name of CONFIG_NAMES) {
      const abs = path.join(root, name);
      const text = readText(abs);
      if (text === null) continue;
      const rel = path.relative(repoRoot, abs).split(path.sep).join("/");
      applyConfigFlags(text, rel);
      for (const spec of setupFilesFromConfig(text)) {
        const norm = normalizeSetupPath(spec);
        if (norm) applySetupFile(path.resolve(root, norm));
      }
    }

    for (const name of DEFAULT_SETUP_FILES) applySetupFile(path.join(root, name));
  }

  result.sources = [...sources].sort();
  return result;
}
