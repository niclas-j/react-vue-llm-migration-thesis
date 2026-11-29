/**
 * API-/Quellcode-Extraktion für framework-gekoppelte Third-Party-Deps (F6-Fix, Nutzerentscheid
 * 2026-07-09).
 *
 * Regel: gekoppelte Deps werden im Ziel NICHT installiert und NICHT durch eine Äquivalenz-Lib
 * ersetzt — der Migrations-Prompt weist das LLM an, die tatsächlich genutzte API selbst nachzubauen.
 * Signaturen allein sagen nichts über das Verhalten (z. B. Return-Typ `JSX.Element`), daher sammelt
 * dieses Modul über alle Closure-Dateien des Bündels (Entry + Closure, ohne Tests) die genutzten
 * Symbole der gekoppelten Pakete und extrahiert — zusätzlich zur Signatur — den ORIGINALCODE der
 * Symbol-Implementierung: liegt die Deklaration in einer .d.ts, wird die zugehörige JS/TS-Quelldatei
 * im Paket (package.json exports/main/module bzw. .js/.mjs/.cjs neben dem d.ts) geladen und die
 * gleichnamige Deklaration daraus gedruckt.
 *
 * Robustheit (Protokoll 03 Amendment): Typauflösung/Quellcodesuche kann scheitern (kein .d.ts, `any`,
 * minifizierter Bundle). Dann Fallback: Signatur `<nicht auflösbar>` bzw. sourceCode entfällt, die
 * rohen Import-Statements landen in rawImports. Keine Exception verlässt dieses Modul — die
 * Extraktion darf Materialize nie brechen.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ImportDeclaration, Node, SourceFile, Type } from "ts-morph";
import { SyntaxKind } from "ts-morph";
import type { RepoModel } from "./repo.js";
import { packageName } from "./closure.js";

export interface UsedApiEntry {
  importedName: string;
  kind: "function" | "component" | "class" | "value" | "type" | "namespace-member";
  signature: string;
  /** Originalcode der Symbol-Implementierung (Nachbau-Referenz); fehlt, wenn nicht auffindbar
   *  (kein Impl-File, minifiziert, Deps-Cap erreicht) — dann dient die Signatur als Referenz. */
  sourceCode?: string;
  usedIn: string[];
}

export interface UsedApiResult {
  usedApi: UsedApiEntry[];
  rawImports: string[];
}

const MAX_SIG = 1000;
const MAX_ENTRIES = 30;
const MAX_SRC_PER_SYMBOL = 4000;
const MAX_SRC_PER_DEP = 20000;
const UNRESOLVED = "<nicht auflösbar>";

function capSig(s: string): string {
  // TypeChecker druckt Typreferenzen als `import("<absoluter node_modules-Pfad>").Name` — der
  // Pfad ist Rauschen für den Prompt und würde lokale Pfade ins versiegelte Bündel schreiben.
  // Auf den bloßen Typnamen reduzieren.
  const one = s
    .replace(/import\("[^"]*"\)\./g, "")
    .replace(/\s+/g, " ")
    .trim();
  return one.length > MAX_SIG ? one.slice(0, MAX_SIG) + " …" : one;
}

/** Minifizierter/gebündelter Code: keine sinnvolle Nachbau-Referenz -> nicht mitgeben. */
function looksMinified(text: string): boolean {
  return text.split("\n").some((l) => l.length > 500);
}

function sourceFileFor(repo: RepoModel, rel: string): SourceFile | undefined {
  const abs = path.join(repo.root, rel);
  if (rel.endsWith(".vue")) return repo.vueVirtual.get(abs);
  return repo.project.getSourceFile(abs);
}

/** Signatur eines aufgelösten Typs drucken; wirft nie, meldet Unauflösbarkeit über `resolved`. */
function describeType(
  name: string,
  type: Type,
  at: Node,
): { kind: UsedApiEntry["kind"]; signature: string; resolved: boolean } {
  const callSigs = type.getCallSignatures();
  if (callSigs.length) {
    const printed = callSigs
      .map((sig) => {
        const params = sig
          .getParameters()
          .map((p) => `${p.getName()}: ${p.getTypeAtLocation(at).getText(at)}`)
          .join(", ");
        return `${name}(${params}): ${sig.getReturnType().getText(at)}`;
      })
      .join("; ");
    // Heuristik: PascalCase-Funktion = Komponente (React FC / Vue defineComponent), sonst Funktion.
    const kind = /^[A-Z]/.test(name) ? "component" : "function";
    return { kind, signature: capSig(printed), resolved: true };
  }
  if (type.getConstructSignatures().length) {
    return { kind: "class", signature: capSig(`class ${name}`), resolved: true };
  }
  const text = type.getText(at);
  if (!text || text === "any" || text === "error") {
    return { kind: "value", signature: UNRESOLVED, resolved: false };
  }
  return { kind: "value", signature: capSig(`${name}: ${text}`), resolved: true };
}

/** Paket-Wurzel (erster Ordner mit package.json) über einer Datei. */
function findPackageDir(p: string): string | undefined {
  let dir = path.dirname(p);
  for (let i = 0; i < 12; i++) {
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/** Alle String-Leaves aus einem package.json-exports-Wert (string | bedingtes Objekt) sammeln. */
function collectExportPaths(exp: unknown, pkgDir: string, out: string[]) {
  if (!exp) return;
  if (typeof exp === "string") {
    out.push(path.resolve(pkgDir, exp));
  } else if (typeof exp === "object") {
    for (const v of Object.values(exp as Record<string, unknown>))
      collectExportPaths(v, pkgDir, out);
  }
}

/** Implementierungs-Quelltext eines Symbols; folgt Re-Exports und sucht bei .d.ts die JS/TS-Impl. */
function resolveImplText(node: Node, name: string, repo: RepoModel): string | undefined {
  let symbol = node.getSymbol();
  if (!symbol) return undefined;
  const aliased = symbol.getAliasedSymbol();
  if (aliased) symbol = aliased;
  const decls = symbol.getDeclarations();
  if (!decls.length) return undefined;

  // Deklaration NICHT in .d.ts (First-Party oder untypisiertes Paket): direkt der Deklarationstext.
  const nonDts = decls.find((d) => !d.getSourceFile().getFilePath().endsWith(".d.ts"));
  if (nonDts) {
    const text = nonDts.getText();
    return looksMinified(text) ? undefined : text;
  }

  const dtsPath = decls[0].getSourceFile().getFilePath();
  const bases: string[] = [
    dtsPath.replace(/\.d\.ts$/, ".js"),
    dtsPath.replace(/\.d\.ts$/, ".mjs"),
    dtsPath.replace(/\.d\.ts$/, ".cjs"),
    dtsPath.replace(/\.d\.mts$/, ".mjs"),
    dtsPath.replace(/\.d\.cts$/, ".cjs"),
  ];
  const pkgDir = findPackageDir(dtsPath);
  if (pkgDir) {
    try {
      const pj = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
      for (const k of ["module", "main"])
        if (typeof pj[k] === "string") bases.push(path.resolve(pkgDir, pj[k]));
      collectExportPaths(pj.exports?.["."] ?? pj.exports, pkgDir, bases);
    } catch {
      /* package.json defekt -> nur die .js/.mjs-Nachbarn probieren */
    }
  }

  for (const impl of bases) {
    if (!impl.endsWith(".js") && !impl.endsWith(".mjs") && !impl.endsWith(".cjs")) continue;
    if (!fs.existsSync(impl)) continue;
    try {
      const existing = repo.project.getSourceFile(impl);
      const sf = existing ?? repo.project.addSourceFileAtPath(impl);
      if (!existing) repo.resolveCache.clear();
      const full = sf.getFullText();
      if (!full.includes("\n") && full.length > 2000) continue; // einzeilig+groß = gebündelt/minifiziert
      const decl =
        sf.getVariableStatement((v) => v.getDeclarations().some((d) => d.getName() === name)) ??
        sf.getFunction(name) ??
        sf.getClass(name);
      if (decl) {
        const text = decl.getText();
        if (!looksMinified(text)) return text;
      }
    } catch {
      /* Datei nicht parsebar -> nächster Kandidat */
    }
  }
  return undefined;
}

interface Acc {
  entries: Map<string, UsedApiEntry>;
  raw: Set<string>;
  srcTotal: number;
}

function collectImport(
  imp: ImportDeclaration,
  sf: SourceFile,
  repo: RepoModel,
  bundlePath: string,
  acc: Acc,
) {
  const declTypeOnly = imp.isTypeOnly();
  const raw = imp.getText();

  const addUsedIn = (key: string, bp: string): boolean => {
    const existing = acc.entries.get(key);
    if (!existing) return false;
    if (!existing.usedIn.includes(bp)) existing.usedIn.push(bp);
    return true;
  };

  const pushResolved = (name: string, node: Node, forceTypeOnly: boolean) => {
    try {
      if (declTypeOnly || forceTypeOnly) {
        const key = `type:${name}`;
        if (addUsedIn(key, bundlePath)) return;
        const t = node.getType().getText(node);
        acc.entries.set(key, {
          importedName: name,
          kind: "type",
          signature: capSig(`type ${name} = ${t}`),
          usedIn: [bundlePath],
        });
        return;
      }
      const { kind, signature, resolved } = describeType(name, node.getType(), node);
      const key = `${kind}:${name}`;
      if (addUsedIn(key, bundlePath)) return;
      if (!resolved) acc.raw.add(raw);
      let sourceCode: string | undefined;
      if (acc.srcTotal < MAX_SRC_PER_DEP) {
        try {
          const impl = resolveImplText(node, name, repo);
          if (impl) {
            sourceCode =
              impl.length > MAX_SRC_PER_SYMBOL
                ? impl.slice(0, MAX_SRC_PER_SYMBOL) + "\n/* … gekürzt */"
                : impl;
            acc.srcTotal += sourceCode.length;
          }
        } catch {
          /* Quellcodesuche best-effort */
        }
      }
      acc.entries.set(key, {
        importedName: name,
        kind,
        signature,
        sourceCode,
        usedIn: [bundlePath],
      });
    } catch {
      acc.raw.add(raw);
      const key = `value:${name}`;
      if (!addUsedIn(key, bundlePath))
        acc.entries.set(key, {
          importedName: name,
          kind: "value",
          signature: UNRESOLVED,
          usedIn: [bundlePath],
        });
    }
  };

  const def = imp.getDefaultImport();
  if (def) pushResolved(def.getText(), def, false);

  for (const ni of imp.getNamedImports()) {
    pushResolved(ni.getName(), ni.getNameNode(), ni.isTypeOnly());
  }

  const ns = imp.getNamespaceImport();
  if (ns) {
    const nsName = ns.getText();
    const accessed = new Map<string, Node>();
    for (const pae of sf.getDescendantsOfKind(SyntaxKind.PropertyAccessExpression)) {
      try {
        if (pae.getExpression().getText() === nsName) accessed.set(pae.getName(), pae);
      } catch {
        /* Ausdruck nicht lesbar -> überspringen */
      }
    }
    if (accessed.size === 0) acc.raw.add(raw);
    for (const [member, node] of accessed) {
      const key = `nsm:${nsName}.${member}`;
      if (addUsedIn(key, bundlePath)) continue;
      try {
        const { signature, resolved } = describeType(member, node.getType(), node);
        if (!resolved) acc.raw.add(raw);
        acc.entries.set(key, {
          importedName: `${nsName}.${member}`,
          kind: "namespace-member",
          signature,
          usedIn: [bundlePath],
        });
      } catch {
        acc.raw.add(raw);
      }
    }
  }
}

/**
 * Genutzte API + Originalcode der gekoppelten Pakete über alle Closure-Dateien (ohne Tests).
 * @param closureRel repo-relative Pfade der Closure-Dateien (rec.closureFiles)
 * @param coupledPkgs gekoppelte Paketnamen (rec.flags.frameworkCoupledDeps)
 */
export function extractUsedApi(
  repo: RepoModel,
  closureRel: string[],
  coupledPkgs: string[],
  log: (s: string) => void,
): Record<string, UsedApiResult> {
  const accs = new Map<string, Acc>();
  for (const pkg of coupledPkgs) accs.set(pkg, { entries: new Map(), raw: new Set(), srcTotal: 0 });

  for (const rel of closureRel) {
    const sf = sourceFileFor(repo, rel);
    if (!sf) continue;
    const bundlePath = `closure/${rel}`;
    let imports: ImportDeclaration[];
    try {
      imports = sf.getImportDeclarations();
    } catch {
      continue;
    }
    for (const imp of imports) {
      let pkg: string;
      try {
        pkg = packageName(imp.getModuleSpecifierValue());
      } catch {
        continue;
      }
      const acc = accs.get(pkg);
      if (!acc) continue;
      try {
        collectImport(imp, sf, repo, bundlePath, acc);
      } catch (e) {
        log(`[materialize] WARN: Signatur-Extraktion für ${pkg} in ${rel} fehlgeschlagen: ${e}`);
        try {
          acc.raw.add(imp.getText());
        } catch {
          /* ignore */
        }
      }
    }
  }

  const out: Record<string, UsedApiResult> = {};
  for (const [pkg, acc] of accs) {
    let usedApi = [...acc.entries.values()];
    if (usedApi.length > MAX_ENTRIES) {
      const rest = usedApi.length - MAX_ENTRIES;
      usedApi = usedApi.slice(0, MAX_ENTRIES);
      usedApi.push({
        importedName: "…",
        kind: "value",
        signature: `(+${rest} weitere genutzte Symbole ausgelassen)`,
        usedIn: [],
      });
    }
    out[pkg] = { usedApi, rawImports: [...acc.raw] };
  }
  return out;
}
