import * as fs from "node:fs";
import * as path from "node:path";
import type { DependencyInterfaceFeedback } from "../../experiment-core/src/index.js";

export const DEPENDENCY_INTERFACES_INTRO =
  "Schnittstellen importierter First-Party-Komponenten außerhalb der Closure (aktueller Stand im Arbeitsbaum, nicht editierbar):";

const AUFLOESUNGSENDUNGEN = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".vue"];
const MAX_KOMPONENTEN = 8;
const MAX_NAMEN = 24;

const IMPORT_ANWEISUNG =
  /\bimport\s+(?<bindings>[^'"();]*?)\s*from\s*(?<quote>['"])(?<specifier>[^'"]+)\k<quote>/g;
const VUE_SCRIPT = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;

export interface DependencyInterface {
  name: string;
  file: string;
  props: string[];
  emits: string[];
}

interface Pfadabbildung {
  basis: string;
  muster: Array<{ praefix: string; suffix: string; platzhalter: boolean; ziele: string[] }>;
}

function skript(datei: string, inhalt: string): string {
  if (!datei.endsWith(".vue")) return inhalt;
  return [...inhalt.matchAll(VUE_SCRIPT)].map((treffer) => treffer[1]).join("\n");
}

function ohneJsonKommentare(text: string): string {
  let aus = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const zeichen = text[i]!;
    if (inString) {
      aus += zeichen;
      if (zeichen === "\\") {
        aus += text[i + 1] ?? "";
        i += 1;
      } else if (zeichen === '"') inString = false;
      continue;
    }
    if (zeichen === '"') {
      inString = true;
      aus += zeichen;
    } else if (zeichen === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      aus += "\n";
    } else if (zeichen === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 1;
    } else aus += zeichen;
  }
  return aus.replace(/,(\s*[}\]])/g, "$1");
}

function leseKonfiguration(
  datei: string,
  tiefe = 0,
): { basis?: string; paths?: Record<string, string[]> } {
  if (tiefe > 5 || !fs.existsSync(datei)) return {};
  let json: {
    extends?: unknown;
    compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
  };
  try {
    json = JSON.parse(ohneJsonKommentare(fs.readFileSync(datei, "utf8")));
  } catch {
    return {};
  }
  const verzeichnis = path.dirname(datei);
  const erweiterungen = (Array.isArray(json.extends) ? json.extends : [json.extends]).filter(
    (eintrag): eintrag is string => typeof eintrag === "string" && eintrag.startsWith("."),
  );
  let ergebnis: { basis?: string; paths?: Record<string, string[]> } = {};
  for (const eintrag of erweiterungen) {
    const ziel = path.resolve(verzeichnis, eintrag.endsWith(".json") ? eintrag : `${eintrag}.json`);
    ergebnis = { ...ergebnis, ...leseKonfiguration(ziel, tiefe + 1) };
  }
  const optionen = json.compilerOptions ?? {};
  if (optionen.baseUrl !== undefined) ergebnis.basis = path.resolve(verzeichnis, optionen.baseUrl);
  if (optionen.paths !== undefined) {
    ergebnis.paths = optionen.paths;
    ergebnis.basis ??= verzeichnis;
  }
  return ergebnis;
}

function pfadabbildung(workspace: string, datei: string): Pfadabbildung | null {
  let verzeichnis = path.dirname(path.join(workspace, datei));
  const wurzel = path.resolve(workspace);
  while (verzeichnis.startsWith(wurzel)) {
    for (const name of ["tsconfig.json", "jsconfig.json"]) {
      const kandidat = path.join(verzeichnis, name);
      if (!fs.existsSync(kandidat)) continue;
      const konfiguration = leseKonfiguration(kandidat);
      if (!konfiguration.paths || !konfiguration.basis) return null;
      return {
        basis: konfiguration.basis,
        muster: Object.entries(konfiguration.paths).map(([schluessel, ziele]) => {
          const [praefix, suffix = ""] = schluessel.split("*");
          return { praefix: praefix!, suffix, platzhalter: schluessel.includes("*"), ziele };
        }),
      };
    }
    if (verzeichnis === wurzel) break;
    verzeichnis = path.dirname(verzeichnis);
  }
  return null;
}

function alsDatei(absolut: string): string | null {
  if (fs.existsSync(absolut) && fs.statSync(absolut).isFile()) return absolut;
  for (const endung of AUFLOESUNGSENDUNGEN) {
    if (fs.existsSync(`${absolut}${endung}`)) return `${absolut}${endung}`;
  }
  for (const endung of AUFLOESUNGSENDUNGEN) {
    const index = path.join(absolut, `index${endung}`);
    if (fs.existsSync(index)) return index;
  }
  return null;
}

function aufloesen(
  workspace: string,
  von: string,
  spezifizierer: string,
  abbildung: Pfadabbildung | null,
): string | null {
  const wurzel = path.resolve(workspace);
  const innerhalb = (absolut: string | null): string | null =>
    absolut &&
    absolut.startsWith(`${wurzel}${path.sep}`) &&
    !absolut.includes(`${path.sep}node_modules${path.sep}`)
      ? path.relative(wurzel, absolut).split(path.sep).join("/")
      : null;
  if (spezifizierer.startsWith(".")) {
    return innerhalb(alsDatei(path.resolve(path.dirname(path.join(wurzel, von)), spezifizierer)));
  }
  if (!abbildung) return null;
  for (const eintrag of abbildung.muster) {
    const passt = eintrag.platzhalter
      ? spezifizierer.startsWith(eintrag.praefix) && spezifizierer.endsWith(eintrag.suffix)
      : spezifizierer === eintrag.praefix;
    if (!passt) continue;
    const mitte = spezifizierer.slice(
      eintrag.praefix.length,
      spezifizierer.length - eintrag.suffix.length,
    );
    for (const ziel of eintrag.ziele) {
      const treffer = innerhalb(alsDatei(path.resolve(abbildung.basis, ziel.replace("*", mitte))));
      if (treffer) return treffer;
    }
  }
  return null;
}

function bindungen(klausel: string): Array<{ lokal: string; original: string }> {
  const ergebnis: Array<{ lokal: string; original: string }> = [];
  const bereinigt = klausel.replace(/^type\s+/, "").trim();
  const klammern = bereinigt.match(/\{([\s\S]*)\}/);
  if (klammern) {
    for (const teil of klammern[1]!.split(",")) {
      const [original, lokal] = teil
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/);
      if (original) ergebnis.push({ original: original.trim(), lokal: (lokal ?? original).trim() });
    }
  }
  const standard = bereinigt.split("{")[0]!.replace(/,\s*$/, "").trim();
  if (standard && !standard.startsWith("*"))
    ergebnis.push({ original: "default", lokal: standard });
  return ergebnis;
}

function reExportZiel(workspace: string, index: string, name: string): string | null {
  const inhalt = fs.readFileSync(path.join(workspace, index), "utf8");
  for (const treffer of inhalt.matchAll(/\bexport\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    for (const teil of treffer[1]!.split(",")) {
      const [original, alias] = teil.trim().split(/\s+as\s+/);
      if ((alias ?? original)?.trim() === name) {
        return aufloesen(workspace, index, treffer[2]!, null);
      }
    }
  }
  return null;
}

function balancierterBlock(text: string, start: number): string | null {
  const oeffnend = text[start];
  const schliessend = oeffnend === "{" ? "}" : oeffnend === "[" ? "]" : null;
  if (!schliessend) return null;
  let tiefe = 0;
  for (let i = start; i < text.length; i += 1) {
    const zeichen = text[i];
    if (zeichen === "{" || zeichen === "[" || zeichen === "(") tiefe += 1;
    else if (zeichen === "}" || zeichen === "]" || zeichen === ")") {
      tiefe -= 1;
      if (tiefe === 0) return text.slice(start + 1, i);
    }
  }
  return null;
}

function obersteSchluessel(block: string): string[] {
  let flach = "";
  let tiefe = 0;
  for (const zeichen of block) {
    if (zeichen === "{" || zeichen === "[" || zeichen === "(") tiefe += 1;
    else if (zeichen === "}" || zeichen === "]" || zeichen === ")") tiefe -= 1;
    else if (tiefe === 0) flach += zeichen;
  }
  const namen = new Set<string>();
  for (const treffer of flach.matchAll(
    /(?:^|[,;])\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*['"]?([A-Za-z_$][\w$:-]*?)['"]?\??\s*(?=[:,(]|$)/g,
  )) {
    namen.add(treffer[1]!);
  }
  for (const treffer of flach.matchAll(/\.\.\.\s*([A-Za-z_$][\w$.]*)/g))
    namen.add(`...${treffer[1]}`);
  return [...namen];
}

function zeichenketten(block: string): string[] {
  return [...block.matchAll(/['"`]([^'"`]+)['"`]/g)].map((treffer) => treffer[1]!);
}

function deklaration(text: string, muster: RegExp): string[] {
  const treffer = muster.exec(text);
  if (!treffer) return [];
  const start = treffer.index + treffer[0].length - 1;
  const block = balancierterBlock(text, start);
  if (block === null) return [];
  return text[start] === "[" ? zeichenketten(block) : obersteSchluessel(block);
}

export function componentInterface(
  workspace: string,
  file: string,
  name: string,
): DependencyInterface {
  const inhalt = skript(file, fs.readFileSync(path.join(workspace, file), "utf8"));
  const props = [
    ...deklaration(inhalt, /\bprops\s*:\s*[{[]/),
    ...deklaration(inhalt, /\bdefineProps\s*(?:<\s*)?\(?\s*[{[]/),
  ];
  const emits = [
    ...deklaration(inhalt, /\bemits\s*:\s*[{[]/),
    ...deklaration(inhalt, /\bdefineEmits\s*(?:<\s*)?\(?\s*[{[]/),
    ...[...inhalt.matchAll(/\bemit\(\s*['"]([^'"]+)['"]/g)].map((treffer) => treffer[1]!),
  ];
  const modell = /\bmodel\s*:\s*\{[^}]*\}/.exec(inhalt)?.[0];
  return {
    name,
    file,
    props: [...new Set(props)].slice(0, MAX_NAMEN),
    emits: [
      ...new Set([...emits, ...(modell ? [`model ${modell.replace(/\s+/g, " ")}`] : [])]),
    ].slice(0, MAX_NAMEN),
  };
}

export function scanDependencyInterfaces(options: {
  workspace: string;
  closureFiles: readonly string[];
}): DependencyInterface[] {
  const closure = new Set(options.closureFiles);
  const gesehen = new Set<string>();
  const ergebnis: DependencyInterface[] = [];
  for (const datei of options.closureFiles) {
    const absolut = path.join(options.workspace, datei);
    if (!fs.existsSync(absolut)) continue;
    const inhalt = skript(datei, fs.readFileSync(absolut, "utf8"));
    const abbildung = pfadabbildung(options.workspace, datei);
    for (const treffer of inhalt.matchAll(IMPORT_ANWEISUNG)) {
      const ziel = aufloesen(options.workspace, datei, treffer.groups!.specifier!, abbildung);
      if (!ziel || closure.has(ziel)) continue;
      for (const bindung of bindungen(treffer.groups!.bindings!)) {
        const komponente = ziel.endsWith(".vue")
          ? bindung.original === "default"
            ? ziel
            : null
          : /(^|\/)index\.[jt]sx?$/.test(ziel) && bindung.original !== "default"
            ? reExportZiel(options.workspace, ziel, bindung.original)
            : null;
        if (!komponente || !komponente.endsWith(".vue") || closure.has(komponente)) continue;
        if (gesehen.has(komponente)) continue;
        gesehen.add(komponente);
        ergebnis.push(componentInterface(options.workspace, komponente, bindung.lokal));
        if (ergebnis.length >= MAX_KOMPONENTEN) return ergebnis;
      }
    }
  }
  return ergebnis;
}

export function renderDependencyInterfacesBlock(eintraege: readonly DependencyInterface[]): string {
  if (!eintraege.length) return "";
  const liste = (namen: string[]): string =>
    namen.length ? namen.map((name) => `\`${name}\``).join(", ") : "keine erkannt";
  return [
    DEPENDENCY_INTERFACES_INTRO,
    ...eintraege.map(
      (eintrag) =>
        `- \`${eintrag.name}\` (\`${eintrag.file}\`): Props ${liste(eintrag.props)}; emittierte Events ${liste(eintrag.emits)}`,
    ),
  ].join("\n");
}

export function dependencyInterfaceFeedbackRound(
  stufe: DependencyInterfaceFeedback | undefined,
): number | null {
  if (stufe === undefined || stufe === "off") return null;
  return Number(stufe.slice("after-round-".length));
}
