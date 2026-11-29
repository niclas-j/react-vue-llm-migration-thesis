import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadBundle } from "./bundle.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function makeBundle(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-extension-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "tests"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "meta.json"),
    JSON.stringify({
      sourceFramework: "vue",
      targetFramework: "react",
      stufe: "S1",
      aliases: [{ prefix: "@/", target: "src" }],
    }),
  );
  fs.writeFileSync(
    path.join(root, "entry.json"),
    JSON.stringify({ file: "src/entry.ts", symbol: "entry" }),
  );
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, "closure", rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return loadBundle(root);
}

const FILES = {
  "src/entry.ts":
    'import { ref } from "vue";\nimport { store } from "./store";\nexport const entry = () => ref(0);\n',
  "src/store.ts": 'import { reactive } from "vue";\nexport const store = reactive({});\n',
  "src/plain.ts": "export const plain = () => 1;\n",
  "src/Widget.vue": "<template><div /></template>\n",
};

describe("target extensions", () => {
  it("maps only .vue to .tsx for coupled modules", () => {
    const ctx = makeBundle(FILES);

    expect(ctx.srcToTarget("src/entry.ts")).toBe("src/entry.ts");
    expect(ctx.srcToTarget("src/Widget.vue")).toBe("src/Widget.tsx");
  });
});
