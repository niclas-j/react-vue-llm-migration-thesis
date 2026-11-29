import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { renameJsxTsFiles } from "./jsx-extension-rename.js";

const roots: string[] = [];

function workspaceWith(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jsx-rename-test-"));
  roots.push(root);
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return root;
}

afterEach(() => {
  while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

const JSX_MODUL = 'export const Inner = () => <div className="x">hallo</div>;\n';

describe("renameJsxTsFiles", () => {
  it("benennt eine .ts-Datei mit JSX um und zieht explizite Importe nach", () => {
    const workspace = workspaceWith({
      "src/Inner.ts": JSX_MODUL,
      "src/App.tsx": 'import { Inner } from "./Inner.ts";\nimport "./plain";\n',
    });

    const renames = renameJsxTsFiles({
      workspace,
      round: 3,
      files: ["src/Inner.ts", "src/App.tsx"],
      importers: ["src/App.tsx", "src/Inner.ts"],
    });

    expect(renames).toEqual([{ round: 3, from: "src/Inner.ts", to: "src/Inner.tsx" }]);
    expect(fs.existsSync(path.join(workspace, "src/Inner.ts"))).toBe(false);
    expect(fs.readFileSync(path.join(workspace, "src/Inner.tsx"), "utf8")).toBe(JSX_MODUL);
    expect(fs.readFileSync(path.join(workspace, "src/App.tsx"), "utf8")).toBe(
      'import { Inner } from "./Inner";\nimport "./plain";\n',
    );
  });

  it("lässt endungslose Importe unverändert — sie lösen weiterhin auf", () => {
    const workspace = workspaceWith({
      "src/Inner.ts": JSX_MODUL,
      "src/App.tsx": 'import { Inner } from "./Inner";\n',
    });

    renameJsxTsFiles({
      workspace,
      round: 1,
      files: ["src/Inner.ts"],
      importers: ["src/App.tsx"],
    });

    expect(fs.readFileSync(path.join(workspace, "src/App.tsx"), "utf8")).toBe(
      'import { Inner } from "./Inner";\n',
    );
  });

  it("fasst .d.ts, JSX-freie Module und den Generics-Arrow nicht an", () => {
    const workspace = workspaceWith({
      "src/types.d.ts": "export declare const A: number;\n",
      "src/plain.ts": "export const n: number = 1;\n",
      "src/id.ts": "export const id = <T>(x: T): T => x;\n",
    });

    const renames = renameJsxTsFiles({
      workspace,
      round: 1,
      files: ["src/types.d.ts", "src/plain.ts", "src/id.ts"],
      importers: [],
    });

    expect(renames).toEqual([]);
    for (const file of ["src/types.d.ts", "src/plain.ts", "src/id.ts"]) {
      expect(fs.existsSync(path.join(workspace, file))).toBe(true);
    }
  });

  it("überschreibt eine bereits vorhandene .tsx-Fassung nicht", () => {
    const workspace = workspaceWith({
      "src/Inner.ts": JSX_MODUL,
      "src/Inner.tsx": "export const Inner = () => null;\n",
    });

    expect(
      renameJsxTsFiles({ workspace, round: 1, files: ["src/Inner.ts"], importers: [] }),
    ).toEqual([]);
    expect(fs.readFileSync(path.join(workspace, "src/Inner.tsx"), "utf8")).toBe(
      "export const Inner = () => null;\n",
    );
  });

  it("zieht auch Importe zwischen zwei umbenannten Dateien nach", () => {
    const workspace = workspaceWith({
      "src/Inner.ts": JSX_MODUL,
      "src/App.ts": 'import { Inner } from "./Inner.ts";\nexport const App = () => <Inner />;\n',
    });

    const renames = renameJsxTsFiles({
      workspace,
      round: 1,
      files: ["src/App.ts", "src/Inner.ts"],
      importers: ["src/App.ts", "src/Inner.ts"],
    });

    expect(renames.map((rename) => rename.to)).toEqual(["src/App.tsx", "src/Inner.tsx"]);
    expect(fs.readFileSync(path.join(workspace, "src/App.tsx"), "utf8")).toContain(
      'from "./Inner"',
    );
  });
});
