import { ts } from "ts-morph";

/**
 * Erkennt JSX, das in einer `.ts`-Datei steht. `language-class.ts` klassifiziert nur nach Endung;
 * für Modellausgabe mit Ziel react braucht es die Inhaltsprüfung, weil eine `.ts`-Datei mit JSX
 * eine Syntaxfehler-Kaskade im Typecheck auslöst.
 *
 * Beide Bedingungen zusammen schließen den Generics-Arrow-False-Positive aus: `<T>(x) => …` parst
 * unter TSX als JSX-Element, aber unter TS fehlerfrei — dann greift die erste Bedingung nicht.
 */
interface ParsedSourceFile extends ts.SourceFile {
  /** Interne Parserdiagnosen; die öffentliche API liefert sie nur über ein Program. */
  parseDiagnostics?: readonly unknown[];
}

function parse(content: string, fileName: string, scriptKind: ts.ScriptKind): ParsedSourceFile {
  return ts.createSourceFile(
    fileName,
    content,
    ts.ScriptTarget.Latest,
    false,
    scriptKind,
  ) as ParsedSourceFile;
}

function parseErrorCount(source: ParsedSourceFile): number {
  return source.parseDiagnostics?.length ?? 0;
}

function containsJsx(source: ts.SourceFile): boolean {
  let found = false;
  const walk = (node: ts.Node): void => {
    if (found) return;
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) {
      found = true;
      return;
    }
    ts.forEachChild(node, walk);
  };
  ts.forEachChild(source, walk);
  return found;
}

/** Wahr, wenn der Inhalt unter `ScriptKind.TS` Parse-Fehler hat, unter `ScriptKind.TSX` JSX-Knoten
 *  enthält und dort nachweislich sauberer parst. */
export function isJsxInTypeScript(content: string, fileName: string): boolean {
  const asTs = parseErrorCount(parse(content, fileName, ts.ScriptKind.TS));
  if (asTs === 0) return false;
  const asTsx = parse(content, fileName, ts.ScriptKind.TSX);
  return containsJsx(asTsx) && parseErrorCount(asTsx) < asTs;
}
