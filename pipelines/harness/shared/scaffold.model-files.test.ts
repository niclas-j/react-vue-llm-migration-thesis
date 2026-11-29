import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import type { BundleContext } from "./bundle.js";
import { Logger } from "./io.js";
import { neutralStub, writeModelFiles } from "./scaffold.js";

test("entfernt eine in der Folgerunde nicht erneut gelieferte Style-Datei", () => {
  const scaffold = fs.mkdtempSync(path.join(os.tmpdir(), "model-files-"));
  const context = {
    scaffold,
    rewriteImports: (content: string) => content,
  } as unknown as BundleContext;
  const logger = new Logger();
  const component = "src/Widget.tsx";
  const style = "src/Widget.module.css";

  const firstRound = writeModelFiles(
    context,
    logger,
    new Map([
      [component, "export default function Widget() { return null; }"],
      [style, ".root {}"],
    ]),
    new Set([component]),
    true,
  );
  assert.equal(fs.existsSync(path.join(scaffold, style)), true);

  const secondRound = writeModelFiles(
    context,
    logger,
    new Map([[component, "export default function Widget() { return null; }"]]),
    new Set([component]),
    true,
    firstRound,
  );

  assert.deepEqual(secondRound, [component]);
  assert.equal(fs.existsSync(path.join(scaffold, style)), false);
});

test("neutralStub übernimmt bei const enums den tatsächlichen Exportnamen", () => {
  const context = {
    targetFw: "vue",
    isComponentFile: () => false,
  } as unknown as BundleContext;

  const stub = neutralStub(
    context,
    "src/types/carousel.ts",
    "export const enum CarouselDirection { Left, Right }\n",
  );

  assert.match(stub, /export const CarouselDirection:/);
  assert.match(stub, /export type CarouselDirection = any;/);
  assert.doesNotMatch(stub, /export const enum:/);
});

test("neutralStub erhält exportierte Type-Aliase", () => {
  const context = {
    targetFw: "vue",
    isComponentFile: () => false,
  } as unknown as BundleContext;

  const stub = neutralStub(
    context,
    "src/types/context.ts",
    [
      "type AppContextType = { open: boolean };",
      "type ThemeContextType = { theme: string };",
      "export type { AppContextType, ThemeContextType };",
    ].join("\n"),
  );

  assert.match(stub, /export type AppContextType = any;/);
  assert.match(stub, /export type ThemeContextType = any;/);
});
