import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { artifactRelativePath } from "./paths";

export interface StoredArtifact {
  sha256: string;
  byteLen: number;
  storagePath: string;
  created: boolean;
}

const CHUNK_SIZE = 1024 * 1024;

/** Sammelplatz für noch unveröffentlichte Snapshots; ein Hex-Blobpfad kann nie so heißen. */
const STAGING_DIRECTORY = ".staging";

/**
 * Blockweises Hashen, damit auch mehrere hundert MB große Artefakte nicht komplett im Speicher
 * landen. Die Lesevorgänge sind asynchron, damit parallele Aufrufer die Leselatenz überlappen
 * können statt sich gegenseitig zu blockieren.
 */
async function hashFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  const handle = await fsp.open(file, "r");
  const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
  try {
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) return hash.digest("hex");
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
}

/**
 * Kopiert die Quelle in die Temp-Datei und hasht denselben Datenstrom mit. Der Hash beschreibt
 * damit genau die geschriebenen Bytes; ein getrennter Hashlauf über die Quelle entfällt.
 */
async function copyAndHash(
  source: string,
  temporary: string,
): Promise<{ sha256: string; byteLen: number }> {
  const hash = createHash("sha256");
  const input = await fsp.open(source, "r");
  try {
    const output = await fsp.open(temporary, "wx");
    try {
      const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
      let byteLen = 0;
      for (;;) {
        const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        const chunk = buffer.subarray(0, bytesRead);
        hash.update(chunk);
        await output.write(chunk);
        byteLen += bytesRead;
      }
      return { sha256: hash.digest("hex"), byteLen };
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
}

async function verifyStoredFile(target: string, sha256: string, byteLen: number): Promise<void> {
  const stored = fs.statSync(target);
  if (!stored.isFile() || stored.size !== byteLen || (await hashFile(target)) !== sha256) {
    throw new Error(`Gespeichertes Artefakt stimmt nicht mit seinem Hash überein: ${target}`);
  }
}

function isAlreadyPresent(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}

function temporaryName(prefix: string): string {
  return `${prefix}-${process.pid}-${Math.random().toString(16).slice(2)}`;
}

/**
 * Einzige Publish-Sequenz des Objektspeichers: fertig geschriebene Temp-Datei erneut vollständig
 * prüfen, atomar verlinken. `link(2)` erzeugt den Zielnamen ohne ein vorhandenes Blob zu
 * überschreiben und zeigt danach auf genau die eben geprüfte Inode — ein zweiter Hashlauf über den
 * Zielnamen prüfte dieselben Bytes ein weiteres Mal. Das Entfernen der Temp-Datei bleibt beim
 * Aufrufer, der sie angelegt hat. Rückgabe: true, wenn dieses Blob neu angelegt wurde.
 */
async function publishTemp(
  temporary: string,
  target: string,
  sha256: string,
  byteLen: number,
): Promise<boolean> {
  if (fs.existsSync(target)) {
    await verifyStoredFile(target, sha256, byteLen);
    return false;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  await verifyStoredFile(temporary, sha256, byteLen);
  try {
    fs.linkSync(temporary, target);
    return true;
  } catch (error) {
    if (!isAlreadyPresent(error)) throw error;
    await verifyStoredFile(target, sha256, byteLen);
    return false;
  }
}

export async function storeFile(source: string, artifactRoot: string): Promise<StoredArtifact> {
  const before = fs.statSync(source);
  if (!before.isFile()) throw new Error(`Kein reguläres Artefakt: ${source}`);
  const staging = path.join(artifactRoot, STAGING_DIRECTORY);
  fs.mkdirSync(staging, { recursive: true });
  const temporary = path.join(staging, temporaryName("snapshot.tmp"));
  try {
    // Das temporäre Snapshot-File ist niemals mit der (potenziell veränderlichen) Quelle verlinkt.
    const { sha256, byteLen } = await copyAndHash(source, temporary);
    const after = fs.statSync(source);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
      throw new Error(`Quelldatei änderte sich während des Hashings: ${source}`);
    }
    const relative = artifactRelativePath(sha256);
    const created = await publishTemp(
      temporary,
      path.join(artifactRoot, relative),
      sha256,
      byteLen,
    );
    return { sha256, byteLen, storagePath: relative, created };
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export async function storeBuffer(content: Buffer, artifactRoot: string): Promise<StoredArtifact> {
  const sha256 = createHash("sha256").update(content).digest("hex");
  const relative = artifactRelativePath(sha256);
  const target = path.join(artifactRoot, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = temporaryName(`${target}.tmp`);
  try {
    fs.writeFileSync(temporary, content, { flag: "wx", mode: 0o440 });
    const created = await publishTemp(temporary, target, sha256, content.length);
    return { sha256, byteLen: content.length, storagePath: relative, created };
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export async function verifyStoredArtifact(
  artifactRoot: string,
  artifact: Pick<StoredArtifact, "sha256" | "byteLen" | "storagePath">,
  /** Bereits erhobene Dateigröße; erspart ein zweites stat(2) im Checkpoint. */
  knownSize?: number,
): Promise<void> {
  const file = path.join(artifactRoot, artifact.storagePath);
  const size = knownSize ?? fs.statSync(file).size;
  if (size !== artifact.byteLen || (await hashFile(file)) !== artifact.sha256) {
    throw new Error(`Artefaktprüfung fehlgeschlagen: ${file}`);
  }
}
