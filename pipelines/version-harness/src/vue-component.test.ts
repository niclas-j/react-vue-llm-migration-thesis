import assert from "node:assert/strict";
import { test } from "vitest";
import { exportedVueComponentName } from "./vue-component.js";

test("erkennt benannte defineComponent-Exporte", () => {
  assert.equal(
    exportedVueComponentName("export const Image = defineComponent({ render() {} })", "index"),
    "Image",
  );
});

test("erkennt Default-Komponenten und verwendet den Dateinamen", () => {
  assert.equal(exportedVueComponentName("export default defineComponent({})", "Widget"), "Widget");
  assert.equal(
    exportedVueComponentName(
      "const LineChart = defineComponent<Props>({ setup() {} })\nexport default LineChart",
      "index",
    ),
    "LineChart",
  );
});

test("lehnt nicht exportierte und kleingeschriebene Hilfswerte ab", () => {
  assert.equal(exportedVueComponentName("const Image = defineComponent({})", "index"), null);
  assert.equal(
    exportedVueComponentName("export const helper = defineComponent({})", "index"),
    null,
  );
});
