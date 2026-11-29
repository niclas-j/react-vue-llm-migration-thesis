import * as path from "node:path";
import { Node, SourceFile, SyntaxKind } from "ts-morph";
import { parse as parseSfc } from "@vue/compiler-sfc";
import { resolveClosure } from "./closure.js";
import type { Framework, Marker, SymbolStage } from "./types.js";
import { RepoModel, SFC_SUFFIX, displayPath, isTestFile, resolveSpecifier } from "./repo.js";
import { VUE_RUNTIME_MODULE, exportedVueComponentNames } from "./vue-component.js";

/** Framework-Primitive je Marker-Kategorie (Protokoll 02 C). */
const PRIMITIVES: Record<Framework, Record<Marker, string[]>> = {
  react: {
    reaktivitaet: ["useState", "useReducer", "useSyncExternalStore", "useMemo", "useCallback"],
    "effekte-lifecycle": ["useEffect", "useLayoutEffect", "useInsertionEffect"],
    context: ["useContext", "createContext"],
    "dom-refs": ["useRef", "useImperativeHandle", "forwardRef"],
    "props-events": [],
  },
  vue: {
    reaktivitaet: [
      "ref",
      "reactive",
      "computed",
      "shallowRef",
      "shallowReactive",
      "toRef",
      "toRefs",
      "unref",
    ],
    "effekte-lifecycle": [
      "watch",
      "watchEffect",
      "onMounted",
      "onUnmounted",
      "onBeforeMount",
      "onBeforeUnmount",
      "onUpdated",
      "onBeforeUpdate",
      "onActivated",
      "onDeactivated",
    ],
    context: ["provide", "inject"],
    "dom-refs": ["useTemplateRef"],
    "props-events": ["defineProps", "defineEmits", "withDefaults"],
  },
};

const FRAMEWORK_MODULES: Record<Framework, RegExp> = {
  react: /^react(\/|$)/,
  vue: /^(vue|@vue\/(reactivity|runtime-core|runtime-dom))(\/|$)/,
};

export interface EntryCandidate {
  stufe: SymbolStage;
  symbolName: string;
  entrySf: SourceFile;
  markers: Marker[];
  symbolText: string;
}

/** Im File aus dem Framework importierte Namen (für `<script setup>` zählen Compiler-Makros immer). */
function frameworkImports(sf: SourceFile, fw: Framework): Set<string> {
  const names = new Set<string>();
  for (const imp of sf.getImportDeclarations()) {
    if (!FRAMEWORK_MODULES[fw].test(imp.getModuleSpecifierValue())) continue;
    for (const n of imp.getNamedImports()) names.add(n.getName());
  }
  if (fw === "vue") for (const m of ["defineProps", "defineEmits", "withDefaults"]) names.add(m);
  return names;
}

function markersInText(text: string, fwNames: Set<string>, fw: Framework): Marker[] {
  const found = new Set<Marker>();
  for (const [marker, prims] of Object.entries(PRIMITIVES[fw]) as [Marker, string[]][]) {
    for (const p of prims) {
      if (fwNames.has(p) && new RegExp(`\\b${p}\\s*\\(`).test(text)) {
        found.add(marker);
        break;
      }
    }
  }
  return [...found];
}

function isComponentName(name: string) {
  return /^[A-Z]/.test(name);
}
function isHookName(name: string) {
  return /^use[A-Z0-9]/.test(name);
}

function declText(decl: Node): string {
  // bei VariableDeclaration die ganze Statement-Zeile, sonst die Deklaration selbst
  const stmt = decl.getFirstAncestorByKind(SyntaxKind.VariableStatement);
  return (stmt ?? decl).getText();
}

function hasJsx(decl: Node): boolean {
  return (
    decl.getDescendantsOfKind(SyntaxKind.JsxElement).length > 0 ||
    decl.getDescendantsOfKind(SyntaxKind.JsxSelfClosingElement).length > 0 ||
    decl.getDescendantsOfKind(SyntaxKind.JsxFragment).length > 0
  );
}

function wrappedComponentDeclaration(sf: SourceFile, decl: Node): Node | undefined {
  if (!Node.isVariableDeclaration(decl)) return undefined;
  const init = decl.getInitializer();
  if (!init || !Node.isCallExpression(init)) return undefined;
  const callee = init.getExpression().getText().split(".").pop();
  if (callee !== "memo" && callee !== "forwardRef") return undefined;
  const argument = init.getArguments()[0];
  if (!argument) return undefined;
  if (Node.isArrowFunction(argument) || Node.isFunctionExpression(argument)) return argument;
  if (!Node.isIdentifier(argument)) return undefined;
  return sf.getFunction(argument.getText()) ?? sf.getVariableDeclaration(argument.getText());
}

function isReactComponentClass(decl: Node): boolean {
  if (!Node.isClassDeclaration(decl)) return false;
  const base = decl.getExtends()?.getExpression().getText() ?? "";
  return /^(?:React\.)?(?:Pure)?Component$/.test(base);
}

function isFunctionLike(decl: Node): boolean {
  if (Node.isFunctionDeclaration(decl) || Node.isClassDeclaration(decl)) return true;
  if (Node.isVariableDeclaration(decl)) {
    const init = decl.getInitializer();
    return (
      !!init &&
      (Node.isArrowFunction(init) ||
        Node.isFunctionExpression(init) ||
        // memo(...)/forwardRef(...)-umhüllte Komponenten
        Node.isCallExpression(init))
    );
  }
  return false;
}

/** S1 + S2(React) aus einer TS/TSX-Datei. */
function classifyTsFile(repo: RepoModel, sf: SourceFile): EntryCandidate[] {
  const out: EntryCandidate[] = [];
  const fw = repo.framework;
  const fwNames = frameworkImports(sf, fw);
  // `export const useX = ...` + `export default useX` liefert dieselbe Deklaration unter zwei
  // Export-Namen — nur einmal klassifizieren, sonst entstehen Duplikat-Records (Befund A5).
  // Named exports zuerst, damit der Symbolname nicht aus dem default-Fallback stammt.
  const seenDecls = new Set<Node>();
  const exportEntries = [...sf.getExportedDeclarations()].sort(
    ([a], [b]) => Number(a === "default") - Number(b === "default"),
  );
  for (const [exportName, decls] of exportEntries) {
    const decl = decls.find((d) => d.getSourceFile() === sf && isFunctionLike(d));
    if (!decl || seenDecls.has(decl)) continue;
    seenDecls.add(decl);
    // bei `export default` den effektiven Namen aus Deklaration oder Dateiname ableiten
    let name = exportName;
    if (name === "default") {
      const declName =
        Node.isFunctionDeclaration(decl) || Node.isClassDeclaration(decl)
          ? decl.getName()
          : Node.isVariableDeclaration(decl)
            ? decl.getName()
            : undefined;
      name = declName ?? path.basename(sf.getFilePath()).replace(/\.\w+$/, "");
    }
    const wrapped = wrappedComponentDeclaration(sf, decl);
    const text = [declText(decl), wrapped ? declText(wrapped) : ""].filter(Boolean).join("\n");
    if (isHookName(name)) {
      const markers = markersInText(text, fwNames, fw);
      if (markers.length > 0)
        out.push({ stufe: "S1", symbolName: name, entrySf: sf, markers, symbolText: text });
    } else if (
      fw === "react" &&
      isComponentName(name) &&
      (hasJsx(decl) || Boolean(wrapped && hasJsx(wrapped))) &&
      (!Node.isClassDeclaration(decl) || isReactComponentClass(decl))
    ) {
      const markers = markersInText(text, fwNames, fw);
      const params = (wrapped ?? decl).getDescendantsOfKind(SyntaxKind.Parameter);
      if (params.length > 0 || /\bon[A-Z]\w*=/.test(text)) markers.push("props-events");
      if (Node.isClassDeclaration(decl)) {
        if (/\bthis\.(?:state|setState)\b/.test(text)) markers.push("reaktivitaet");
        if (
          /\bcomponentDidMount\b|\bcomponentWillUnmount\b|\bcomponentDidUpdate\b|\bgetSnapshotBeforeUpdate\b/.test(
            text,
          )
        )
          markers.push("effekte-lifecycle");
        if (/\b(?:this\.)?context\b|\bcontextType\b/.test(text)) markers.push("context");
        if (/\bthis\.props\b/.test(text)) markers.push("props-events");
        if (/\bcreateRef\s*\(|\bthis\.\w*ref\b/i.test(text)) markers.push("dom-refs");
      }
      if (markers.length > 0)
        out.push({
          stufe: "S2",
          symbolName: name,
          entrySf: sf,
          markers: [...new Set(markers)],
          symbolText: text,
        });
    }
  }
  if (fw === "vue") {
    const text = sf.getFullText();
    const fallback = path.basename(sf.getFilePath()).replace(/\.[^.]+$/, "");
    // Lokale Fabrikmodule (Stencils `./vue-component-lib/utils`) gelten als Vue-Modul, wenn sie
    // selbst aus der Vue-Laufzeit importieren.
    const isVueModule = (specifier: string): boolean => {
      if (VUE_RUNTIME_MODULE.test(specifier)) return true;
      const target = resolveSpecifier(repo, sf.getFilePath(), specifier);
      return (
        !!target &&
        target
          .getImportDeclarations()
          .some((imp) => VUE_RUNTIME_MODULE.test(imp.getModuleSpecifierValue()))
      );
    };
    const names = exportedVueComponentNames(text, fallback, {
      isVueModule,
      fileName: sf.getFilePath(),
    });
    for (const name of names) {
      const markers = markersInText(text, fwNames, "vue");
      if (/\bprops\s*:|\bemits\s*:|\bemit\s*\(/.test(text)) markers.push("props-events");
      if (/\b(data\s*\(\)|computed\s*:|methods\s*:|watch\s*:)/.test(text))
        markers.push("reaktivitaet");
      out.push({
        stufe: "S2",
        symbolName: name,
        entrySf: sf,
        markers: [...new Set(markers)],
        symbolText: text,
      });
    }
  }
  return out;
}

/** S2(Vue): jede SFC ist eine Komponente; Marker aus Script + Template. */
function classifyVueSfc(repo: RepoModel, vuePath: string): EntryCandidate | undefined {
  const sf = repo.vueVirtual.get(vuePath)!;
  const fwNames = frameworkImports(sf, "vue");
  const scriptText = sf.getFullText();
  const markers = new Set<Marker>(markersInText(scriptText, fwNames, "vue"));

  const { descriptor } = parseSfc(repo.vueContent.get(vuePath)!, { filename: vuePath });
  const tpl = descriptor.template?.content ?? "";
  if (/@[a-z]+(\.[a-z]+)*=|v-on:/.test(tpl) || /\$emit\(/.test(scriptText))
    markers.add("props-events");
  if (/\bref="/.test(tpl)) markers.add("dom-refs");
  // Options-API-Komponenten (data/computed/methods) tragen Reaktivität ohne Imports
  if (
    descriptor.script &&
    /\b(data\s*\(\)|computed\s*:|methods\s*:|watch\s*:)/.test(descriptor.script.content)
  ) {
    markers.add("reaktivitaet");
  }
  const name = vuePath
    .split("/")
    .pop()!
    .replace(/\.vue$/, "");
  return {
    stufe: "S2",
    symbolName: name,
    entrySf: sf,
    markers: [...markers],
    symbolText: repo.vueContent.get(vuePath)!,
  };
}

/** S3: Barrel mit >=2 lokalen Reexports und S1/S2-Kind oder Framework-Semantik in der Closure. */
function classifyBarrels(repo: RepoModel, qualified: EntryCandidate[]): EntryCandidate[] {
  const qualifyingFiles = new Set(qualified.map((c) => c.entrySf.getFilePath() as string));
  const out: EntryCandidate[] = [];
  for (const sf of repo.project.getSourceFiles()) {
    const p = sf.getFilePath();
    if (!/\/index\.(ts|tsx|js)$/.test(p) || isTestFile(sf)) continue;
    const reexports = new Set<string>();
    let touchesQualifying = false;
    const collect = (spec: string) => {
      const target = resolveSpecifier(repo, p, spec);
      if (!target) return;
      reexports.add(target.getFilePath());
      if (qualifyingFiles.has(target.getFilePath())) touchesQualifying = true;
    };
    for (const ex of sf.getExportDeclarations()) {
      const spec = ex.getModuleSpecifierValue();
      if (spec?.startsWith(".")) collect(spec);
    }
    // auch `import X ...; export { X }`-Barrels
    for (const imp of sf.getImportDeclarations()) {
      const spec = imp.getModuleSpecifierValue();
      if (spec.startsWith(".") || spec.endsWith(".vue")) {
        const names = [
          imp.getDefaultImport()?.getText(),
          ...imp.getNamedImports().map((n) => n.getName()),
        ];
        const exported = new Set(sf.getExportedDeclarations().keys());
        if (names.some((n) => n && exported.has(n))) collect(spec);
      }
    }
    const closureHasFrameworkSemantics =
      repo.framework === "vue" &&
      reexports.size >= 2 &&
      resolveClosure(repo, [sf]).files.some((file) => {
        const names = frameworkImports(file, repo.framework);
        return markersInText(file.getFullText(), names, repo.framework).length > 0;
      });
    if (reexports.size >= 2 && (touchesQualifying || closureHasFrameworkSemantics)) {
      const dir = displayPath(repo, sf).replace(/\/index\.\w+$/, "");
      out.push({
        stufe: "S3",
        symbolName: dir.split("/").pop() ?? dir,
        entrySf: sf,
        markers: [],
        symbolText: sf.getFullText(),
      });
    }
  }
  return out;
}

/** S4: App-Roots (createRoot/render bzw. createApp().mount). */
function classifyAppRoots(repo: RepoModel): EntryCandidate[] {
  const out: EntryCandidate[] = [];
  const pattern =
    repo.framework === "react"
      ? /\bcreateRoot\s*\(|\bReactDOM\.render\s*\(|\bhydrateRoot\s*\(/
      : /\bcreateApp\s*\(/;
  for (const sf of repo.project.getSourceFiles()) {
    if (isTestFile(sf) || sf.getFilePath().endsWith(SFC_SUFFIX)) continue;
    const text = sf.getFullText();
    if (pattern.test(text) && (repo.framework === "react" || /\.mount\s*\(/.test(text))) {
      out.push({ stufe: "S4", symbolName: "app", entrySf: sf, markers: [], symbolText: text });
    }
  }
  return out;
}

export function discoverEntries(repo: RepoModel): EntryCandidate[] {
  const s1s2: EntryCandidate[] = [];
  for (const sf of repo.project.getSourceFiles()) {
    if (isTestFile(sf) || sf.getFilePath().endsWith(SFC_SUFFIX)) continue;
    s1s2.push(...classifyTsFile(repo, sf));
  }
  for (const vuePath of repo.vueVirtual.keys()) {
    const v = repo.vueVirtual.get(vuePath)!;
    if (isTestFile(v)) continue;
    // S1-Composables können auch in .vue-nahen .ts-Dateien liegen — bereits oben abgedeckt
    const c = classifyVueSfc(repo, vuePath);
    if (c) s1s2.push(c);
  }
  const s3 = classifyBarrels(repo, s1s2);
  const s4 = classifyAppRoots(repo);
  return [...s1s2, ...s3, ...s4];
}
