import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/** Bei EAGAIN & Co. liefert spawnSync keinen stderr, sondern nur `error`; beides muss in die Meldung. */
export function spawnFailureText(result: { error?: Error; stderr?: string | null }): string {
  return [result.error?.message, result.stderr].filter(Boolean).join("\n") || "unbekannter Fehler";
}

export function copyDirectory(source: string, target: string): void {
  fs.cpSync(source, target, {
    recursive: true,
    errorOnExist: true,
    force: false,
    verbatimSymlinks: true,
  });
}

export function linkDirectory(source: string, target: string): void {
  if (fs.existsSync(target)) throw new Error(`Verzeichnis existiert bereits: ${target}`);
  const linked = spawnSync("cp", ["-a", "--link", source, target], { encoding: "utf8" });
  if (linked.status === 0) return;
  // Ein Teilbaum aus Links darf nicht stehen bleiben, sonst mischt der Fallback Links und Kopien.
  fs.rmSync(target, { recursive: true, force: true });
  copyDirectory(source, target);
}

export function reflinkDirectory(
  source: string,
  target: string,
  options: { writable?: boolean } = {},
): void {
  const copied = spawnSync("cp", ["-a", "--reflink=auto", source, target], { encoding: "utf8" });
  if (copied.status !== 0) {
    throw new Error(`Verzeichnis konnte nicht materialisiert werden: ${spawnFailureText(copied)}`);
  }
  if (!options.writable) return;
  const relaxed = spawnSync("chmod", ["-R", "u+w", target], { encoding: "utf8" });
  if (relaxed.status !== 0) {
    throw new Error(
      `Verzeichnis konnte nicht beschreibbar gemacht werden: ${spawnFailureText(relaxed)}`,
    );
  }
}

/** Übernimmt die Einträge eines Verzeichnisses; Verzeichnisse über `directory`, Dateien als Kopie. */
export function copyEntries(
  source: string,
  target: string,
  options: {
    skip?: ReadonlySet<string>;
    directory: (source: string, target: string) => void;
    label: string;
  },
): void {
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (options.skip?.has(entry.name)) continue;
    const entrySource = path.join(source, entry.name);
    const entryTarget = path.join(target, entry.name);
    if (entry.isDirectory()) options.directory(entrySource, entryTarget);
    else if (entry.isFile()) fs.copyFileSync(entrySource, entryTarget, fs.constants.COPYFILE_EXCL);
    else throw new Error(`Unzulässiger ${options.label}: ${entrySource}`);
  }
}

export interface CopyTreeOptions {
  /** Verzeichnisnamen, die nicht übernommen werden. */
  skipDirectories?: ReadonlySet<string>;
  /** Dateinamen, die nicht übernommen werden. */
  skipFiles?: ReadonlySet<string>;
  /**
   * `reject`: jeder Symlink bricht ab. `deref-inside`: Symlinks auf Dateien innerhalb der
   * Quellwurzel werden als Kopie ihres Ziels übernommen, alles andere bricht ab.
   */
  symlinks: "reject" | "deref-inside";
  /** Benennung der Quelle in den Fehlermeldungen, z. B. "Seed-Artefakt". */
  label: string;
}

/**
 * Einzige gefilterte rekursive Verzeichniskopie. Die zuvor getrennten Varianten unterschieden
 * sich nur in Ausschlusslisten und Symlink-Politik; beides ist jetzt Parameter.
 * Überschrieben wird nie (COPYFILE_EXCL).
 */
export function copyTree(source: string, target: string, options: CopyTreeOptions): void {
  const root = path.resolve(source);
  const visit = (from: string, to: string): void => {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      if (entry.isDirectory() && options.skipDirectories?.has(entry.name)) continue;
      if (entry.isFile() && options.skipFiles?.has(entry.name)) continue;
      const sourcePath = path.join(from, entry.name);
      const targetPath = path.join(to, entry.name);
      if (entry.isSymbolicLink()) {
        if (options.symlinks === "reject") {
          throw new Error(`${options.label} darf keine Symlinks enthalten: ${sourcePath}`);
        }
        const resolved = fs.realpathSync(sourcePath);
        if (resolved !== root && !resolved.startsWith(root + path.sep)) {
          throw new Error(`Symlink verlässt den Workspace: ${sourcePath} -> ${resolved}`);
        }
        if (!fs.statSync(resolved).isFile()) {
          throw new Error(`Nur interne Datei-Symlinks sind zulässig: ${sourcePath}`);
        }
        fs.copyFileSync(resolved, targetPath, fs.constants.COPYFILE_EXCL);
        continue;
      }
      if (entry.isDirectory()) visit(sourcePath, targetPath);
      else if (entry.isFile()) {
        if (fs.existsSync(targetPath)) {
          throw new Error(`${options.label} würde vorhandene Ausgabe überschreiben: ${targetPath}`);
        }
        fs.copyFileSync(sourcePath, targetPath, fs.constants.COPYFILE_EXCL);
      } else throw new Error(`Unzulässiger Dateityp in ${options.label}: ${sourcePath}`);
    }
  };
  visit(root, target);
}

/** Kopiert Seed-Artefakte in ein bestehendes Zielverzeichnis, ohne dort etwas zu überschreiben. */
export function copySeedTree(source: string, target: string): void {
  copyTree(source, target, { symlinks: "reject", label: "Seed-Artefakt" });
}
