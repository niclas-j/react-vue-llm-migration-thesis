import fs from "node:fs";
import path from "node:path";

export const RESOLUTION_FEEDBACK_INTRO = "Nicht auflösbare Importe und vorhandene Dateien:";

const FEHLERMUSTER: readonly RegExp[] = [
  /Could not resolve ["'](?<spec>\.{1,2}\/[^"']+)["'] from ["'](?<von>[^"']+)["']/g,
  /Cannot find module ['"](?<spec>\.{1,2}\/[^'"]+)['"] from ['"](?<von>[^'"]+)['"]/g,
  /(?<von>[^\s()"'`]+)\(\d+,\d+\): error TS2307: Cannot find module ['"](?<spec>\.{1,2}\/[^'"]+)['"]/g,
];

const QUELLENDUNGEN = [".vue", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];
const IMPLIZITE_ENDUNGEN = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const AUSGESCHLOSSEN = new Set(["node_modules", ".git", "dist", "build", "coverage", ".cache"]);
const MAX_DATEIEN = 20000;
const MAX_KANDIDATEN = 3;
const MAX_HINWEISE = 8;

export interface UnresolvedReference {
  specifier: string;
  importer: string;
}

function workspaceRelativ(datei: string): string {
  const normalisiert = datei.replaceAll("\\", "/");
  const marke = normalisiert.lastIndexOf("/workspace/");
  const relativ = marke >= 0 ? normalisiert.slice(marke + "/workspace/".length) : normalisiert;
  return relativ.replace(/^\.\//, "");
}

export function unresolvedReferences(message: string): UnresolvedReference[] {
  const gesehen = new Set<string>();
  const referenzen: UnresolvedReference[] = [];
  for (const muster of FEHLERMUSTER) {
    for (const treffer of message.matchAll(muster)) {
      const specifier = treffer.groups!.spec!;
      const importer = workspaceRelativ(treffer.groups!.von!);
      const schluessel = `${importer}\u0000${specifier}`;
      if (gesehen.has(schluessel)) continue;
      gesehen.add(schluessel);
      referenzen.push({ specifier, importer });
    }
  }
  return referenzen;
}

function quelldateien(workspace: string): string[] {
  const dateien: string[] = [];
  const offen = [""];
  while (offen.length && dateien.length < MAX_DATEIEN) {
    const relativ = offen.shift()!;
    let eintraege: fs.Dirent[];
    try {
      eintraege = fs.readdirSync(path.join(workspace, relativ), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const eintrag of eintraege) {
      const kind = relativ ? `${relativ}/${eintrag.name}` : eintrag.name;
      if (eintrag.isDirectory()) {
        if (!AUSGESCHLOSSEN.has(eintrag.name)) offen.push(kind);
      } else if (eintrag.isFile() && QUELLENDUNGEN.includes(path.extname(eintrag.name))) {
        dateien.push(kind);
      }
    }
  }
  return dateien;
}

function existiert(workspace: string, relativ: string): boolean {
  const ziel = path.join(workspace, relativ);
  if (fs.existsSync(ziel) && fs.statSync(ziel).isFile()) return true;
  return [...IMPLIZITE_ENDUNGEN].some(
    (endung) =>
      fs.existsSync(`${ziel}${endung}`) || fs.existsSync(path.join(ziel, `index${endung}`)),
  );
}

function spezifiziererFuer(importer: string, kandidat: string): string {
  const endung = path.extname(kandidat);
  const ohneEndung = IMPLIZITE_ENDUNGEN.has(endung) ? kandidat.slice(0, -endung.length) : kandidat;
  const relativ = path.posix.relative(path.posix.dirname(importer), ohneEndung);
  return relativ.startsWith(".") ? relativ : `./${relativ}`;
}

function stamm(datei: string): string {
  const name = path.posix.basename(datei);
  const endung = path.extname(name);
  return QUELLENDUNGEN.includes(endung) ? name.slice(0, -endung.length) : name;
}

const RELATIVER_IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["'](?<spec>\.{1,2}\/[^"']+)["']/gm;

function weitereReferenzen(
  workspace: string,
  referenzen: UnresolvedReference[],
): UnresolvedReference[] {
  const gesehen = new Set(referenzen.map((r) => `${r.importer}\u0000${r.specifier}`));
  const weitere: UnresolvedReference[] = [];
  for (const importer of new Set(referenzen.map((r) => r.importer))) {
    let quelltext: string;
    try {
      quelltext = fs.readFileSync(path.join(workspace, importer), "utf8");
    } catch {
      continue;
    }
    for (const treffer of quelltext.matchAll(RELATIVER_IMPORT)) {
      const specifier = treffer.groups!.spec!;
      const schluessel = `${importer}\u0000${specifier}`;
      if (gesehen.has(schluessel)) continue;
      gesehen.add(schluessel);
      weitere.push({ specifier, importer });
    }
  }
  return weitere;
}

export function resolutionHints(options: {
  workspace: string;
  message: string;
  files?: readonly string[];
}): string[] {
  const gemeldet = unresolvedReferences(options.message);
  const referenzen = [...gemeldet, ...weitereReferenzen(options.workspace, gemeldet)].filter(
    (referenz) =>
      !existiert(
        options.workspace,
        path.posix.join(path.posix.dirname(referenz.importer), referenz.specifier),
      ),
  );
  if (!referenzen.length) return [];
  const dateien = options.files ?? quelldateien(options.workspace);
  const hinweise: string[] = [];
  for (const referenz of referenzen.slice(0, MAX_HINWEISE)) {
    const gesucht = stamm(referenz.specifier);
    const zielverzeichnis = path.posix.dirname(
      path.posix.join(path.posix.dirname(referenz.importer), referenz.specifier),
    );
    const kandidaten = dateien
      .filter((datei) => stamm(datei) === gesucht)
      .sort((a, b) => {
        const aNah = path.posix.dirname(a) === zielverzeichnis ? 0 : 1;
        const bNah = path.posix.dirname(b) === zielverzeichnis ? 0 : 1;
        return aNah - bNah || a.split("/").length - b.split("/").length || a.localeCompare(b);
      })
      .slice(0, MAX_KANDIDATEN);
    const kopf = `${referenz.importer}: \`${referenz.specifier}\` ist nicht auflösbar`;
    hinweise.push(
      kandidaten.length
        ? `${kopf}; vorhanden: ${kandidaten
            .map(
              (datei) => `\`${datei}\` (Import \`${spezifiziererFuer(referenz.importer, datei)}\`)`,
            )
            .join(", ")}.`
        : `${kopf}; im Workspace existiert keine Quelldatei namens \`${gesucht}\`.`,
    );
  }
  return hinweise;
}

export function renderResolutionBlock(hints: readonly string[]): string {
  return hints.length
    ? `${RESOLUTION_FEEDBACK_INTRO}\n${hints.map((hint) => `- ${hint}`).join("\n")}`
    : "";
}

export function withResolutionBlock(message: string, hints: readonly string[]): string {
  const block = renderResolutionBlock(hints);
  return block ? `${message}\n\n${block}` : message;
}
