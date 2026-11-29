import { strict as assert } from "node:assert";
import { test } from "vitest";
import { isJsxInTypeScript } from "./jsx-detection.js";

test("erkennt JSX-Elemente, Fragmente und selbstschließende Knoten in einer .ts-Datei", () => {
  for (const content of [
    'export const App = () => <div className="x">hallo</div>;\n',
    "export const App = () => <><Inner /></>;\n",
    "export function App() {\n  return <Inner prop={1} />;\n}\n",
  ]) {
    assert.equal(isJsxInTypeScript(content, "src/App.ts"), true, content);
  }
});

test("hält den Generics-Arrow für kein JSX", () => {
  // `<T>(x) => …` parst unter TSX als JSX-Element, unter TS aber fehlerfrei — genau der
  // False-Positive, den die TS-Fehlerbedingung ausschließt.
  assert.equal(isJsxInTypeScript("export const id = <T>(x: T): T => x;\n", "src/id.ts"), false);
  assert.equal(
    isJsxInTypeScript("const map = <K, V>(m: Map<K, V>) => [...m.keys()];\n", "src/map.ts"),
    false,
  );
});

test("lässt fehlerfreie und ohnehin kaputte .ts-Dateien in Ruhe", () => {
  assert.equal(
    isJsxInTypeScript(
      "export const n: number = 1;\nexport const f = (a: string) => a.length;\n",
      "src/n.ts",
    ),
    false,
  );
  // Syntaktisch kaputt, aber ohne JSX: die Umbenennung würde nichts heilen.
  assert.equal(isJsxInTypeScript("export const f = () => { return ( ;\n", "src/f.ts"), false);
});

test("erkennt JSX auch neben einem Generics-Arrow in derselben Datei", () => {
  const content = "const id = <T,>(x: T) => x;\nexport const App = () => <div>{id(1)}</div>;\n";
  assert.equal(isJsxInTypeScript(content, "src/App.ts"), true);
});
