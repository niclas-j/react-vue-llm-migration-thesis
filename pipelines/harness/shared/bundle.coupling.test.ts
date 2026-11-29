import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadBundle, type ThirdPartyDep } from "./bundle.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function makeBundle(options: {
  sourceFramework: "vue" | "react";
  targetFramework: "vue" | "react";
  entry: string;
  files: Record<string, string>;
  deps: ThirdPartyDep[] | null;
  installed?: string[];
}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-coupling-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "tests"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "meta.json"),
    JSON.stringify({
      sourceFramework: options.sourceFramework,
      targetFramework: options.targetFramework,
      stufe: "S1",
      aliases: [],
    }),
  );
  fs.writeFileSync(
    path.join(root, "entry.json"),
    JSON.stringify({ file: options.entry, symbol: "entry" }),
  );
  for (const [rel, content] of Object.entries(options.files)) {
    const abs = path.join(root, "closure", rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  if (options.deps !== null) {
    fs.writeFileSync(path.join(root, "thirdparty.json"), JSON.stringify({ deps: options.deps }));
  }
  if (options.installed) {
    fs.mkdirSync(path.join(root, "target_scaffold"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "target_scaffold", "package.json"),
      JSON.stringify({
        dependencies: Object.fromEntries(options.installed.map((name) => [name, "1.0.0"])),
      }),
    );
  }
  return loadBundle(root);
}

const dep = (name: string, frameworkCoupled: boolean): ThirdPartyDep => ({
  name,
  version: "1.0.0",
  source: "package.json",
  frameworkCoupled,
});

describe("Kopplung über gekoppelte Third-Party-Deps", () => {
  it("stuft eine Vue-Datei mit reinem vue-router-Import als gekoppelt ein", () => {
    const bundle = makeBundle({
      sourceFramework: "vue",
      targetFramework: "react",
      entry: "src/entry.ts",
      files: {
        "src/entry.ts": "export const entry = 1;\n",
        "src/router.ts":
          "import { createRouter } from 'vue-router';\nexport const r = createRouter;\n",
      },
      deps: [dep("vue-router", true), dep("vitest", false)],
    });

    expect(bundle.coupledFiles.map((f) => f.rel)).toContain("src/router.ts");
    expect(bundle.agnosticFiles.map((f) => f.rel)).not.toContain("src/router.ts");
  });

  it("stuft eine React-Datei mit reinem react-router-dom-Import als gekoppelt ein", () => {
    const bundle = makeBundle({
      sourceFramework: "react",
      targetFramework: "vue",
      entry: "src/entry.ts",
      files: {
        "src/entry.ts": "export const entry = 1;\n",
        "src/nav.ts":
          "import { useNavigate } from 'react-router-dom';\nexport const n = useNavigate;\n",
      },
      deps: [dep("react-router-dom", true)],
    });

    expect(bundle.coupledFiles.map((f) => f.rel)).toContain("src/nav.ts");
  });

  it("erkennt bare Imports, require und Unterpfade", () => {
    const bundle = makeBundle({
      sourceFramework: "vue",
      targetFramework: "react",
      entry: "src/entry.ts",
      files: {
        "src/entry.ts": "export const entry = 1;\n",
        "src/bare.ts": "import 'pinia';\nexport const a = 1;\n",
        "src/req.ts": "const p = require('pinia');\nexport const b = p;\n",
        "src/sub.ts": "import { shared } from '@vue/shared/dist/x';\nexport const c = shared;\n",
      },
      deps: [dep("pinia", true), dep("@vue/shared", true)],
    });

    const coupled = bundle.coupledFiles.map((f) => f.rel);
    expect(coupled).toContain("src/bare.ts");
    expect(coupled).toContain("src/req.ts");
    expect(coupled).toContain("src/sub.ts");
  });

  it("lässt Dateien mit ausschliesslich agnostischen Deps agnostisch", () => {
    const bundle = makeBundle({
      sourceFramework: "vue",
      targetFramework: "react",
      entry: "src/entry.ts",
      files: {
        "src/entry.ts": "export const entry = 1;\n",
        "src/util.ts": "import groupBy from 'lodash/groupBy';\nexport const g = groupBy;\n",
      },
      deps: [dep("lodash", false), dep("vue-router", true)],
    });

    expect(bundle.agnosticFiles.map((f) => f.rel)).toContain("src/util.ts");
    expect(bundle.coupledFiles.map((f) => f.rel)).not.toContain("src/util.ts");
  });

  it("koppelt ohne thirdparty.json über den Frameworknamen, wenn das Paket im Ziel fehlt", () => {
    const bundle = makeBundle({
      sourceFramework: "vue",
      targetFramework: "react",
      entry: "src/entry.ts",
      files: {
        "src/entry.ts": "export const entry = 1;\n",
        "src/router.ts":
          "import { createRouter } from 'vue-router';\nexport const r = createRouter;\n",
      },
      deps: null,
    });

    expect(bundle.thirdParty).toBeNull();
    expect(bundle.coupledFiles.map((f) => f.rel)).toContain("src/router.ts");
  });

  it("koppelt nicht bei blossem Namenspräfix eines gekoppelten Pakets, das im Ziel installiert ist", () => {
    const bundle = makeBundle({
      sourceFramework: "vue",
      targetFramework: "react",
      entry: "src/entry.ts",
      files: {
        "src/entry.ts": "export const entry = 1;\n",
        "src/extra.ts": "import { x } from 'vue-router-extra';\nexport const e = x;\n",
      },
      deps: [dep("vue-router", true)],
      installed: ["vue-router-extra"],
    });

    expect(bundle.agnosticFiles.map((f) => f.rel)).toContain("src/extra.ts");
  });

  it("koppelt React-benannte Pakete, die im Vue-Ziel fehlen, und den globalen React-Namespace", () => {
    const bundle = makeBundle({
      sourceFramework: "react",
      targetFramework: "vue",
      entry: "src/entry.ts",
      files: {
        "src/entry.ts": "export const entry = 1;\n",
        "src/native.ts": "import { Platform } from 'react-native';\nexport const p = Platform;\n",
        "src/strap.ts": "export { Row } from 'reactstrap';\n",
        "src/types.ts": "export type Props = { children: React.ReactNode };\n",
        "src/comment.ts": "// React.ReactNode wird nicht genutzt\nexport const c = 1;\n",
        "src/numbers.ts": "import isNumber from 'is-number';\nexport const n = isNumber;\n",
      },
      deps: [dep("react-native", false)],
      installed: ["vue", "is-number"],
    });

    expect(bundle.coupledFiles.map((f) => f.rel).sort()).toEqual([
      "src/entry.ts",
      "src/native.ts",
      "src/strap.ts",
      "src/types.ts",
    ]);
  });
});
