import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "vitest";
import { directionDataRoot, symbolIdentityHash } from "./dataset.js";
import { eligibilityArtifactName } from "../eligibility.js";

test("Registry-Hash entspricht dem Fingerabdruck im Eligibility-Artefaktnamen", () => {
  const repo = "Sitecore/jss";
  const symbolId =
    "S2:packages/sitecore-jss-vue/src/components/MissingComponent.ts#MissingComponent";
  const hash = symbolIdentityHash(repo, symbolId);
  assert.equal(hash.length, 24);
  assert.ok(eligibilityArtifactName(repo, symbolId).includes(hash.slice(0, 12)));
});

test("Migrationsrichtungen bilden auf ihre Kandidatenverzeichnisse ab", () => {
  assert.equal(path.basename(directionDataRoot("vue@2->vue@3")), "vue-2-to-3");
  assert.equal(path.basename(directionDataRoot("react@17->react@18")), "react-17-to-18");
  assert.throws(() => directionDataRoot("vue@3->react@18"), /Unbekannte Migrationsrichtung/);
});
