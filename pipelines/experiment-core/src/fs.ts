import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export function readJsonFile<T = unknown>(file: string): T {
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

export function readJsonFileIfExists<T = unknown>(file: string): T | null {
  return fs.existsSync(file) ? readJsonFile<T>(file) : null;
}

/** Fehlertolerant: fehlende, unlesbare und kaputte Dateien ergeben gleichermaßen null. */
export function readJsonOrNull<T = any>(file: string): T | null {
  try {
    return readJsonFile<T>(file);
  } catch {
    return null;
  }
}

export function writeFileAtomic(file: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  try {
    fs.writeFileSync(temporary, content);
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function writeJsonAtomic(file: string, value: unknown): void {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function sha256Bytes(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Blockweiser SHA-256 samt Länge: hält den Speicherbedarf unabhängig von der Dateigröße
 * konstant, was bei Run-Artefakten im dreistelligen MB-Bereich den Peak deutlich senkt.
 */
export function hashFileWithSize(file: string): { sha256: string; bytes: number } {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const descriptor = fs.openSync(file, "r");
  let bytes = 0;
  try {
    for (;;) {
      const read = fs.readSync(descriptor, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
      bytes += read;
    }
  } finally {
    fs.closeSync(descriptor);
  }
  return { sha256: hash.digest("hex"), bytes };
}

export function hashFile(file: string): string {
  return hashFileWithSize(file).sha256;
}

/** Einzige Definition der Pfad-Containment-Arithmetik im Repo. */
export function isInside(root: string, candidate: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, candidate);
  return resolved === resolvedRoot || resolved.startsWith(resolvedRoot + path.sep);
}

export function resolveInside(root: string, relative: string, label = "Pfad"): string {
  if (!isInside(root, relative)) {
    throw new Error(`${label} verlässt die erlaubte Wurzel: ${relative}`);
  }
  return path.resolve(path.resolve(root), relative);
}

export function walkFiles(root: string): string[] {
  const files: string[] = [];
  if (!fs.existsSync(root)) return files;
  const walk = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile()) files.push(path.relative(root, absolute));
    }
  };
  walk(root);
  return files.sort();
}
