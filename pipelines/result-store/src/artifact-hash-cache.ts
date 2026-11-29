import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Hash-Cache für die Vollprüfung im Checkpoint. Artefakte sind content-addressiert und werden nie
 * überschrieben; ein Eintrag gilt nur, solange Größe, mtime, ctime und Inode unverändert sind und
 * die letzte echte Hashprüfung höchstens `maxAgeMs` zurückliegt. So bleibt Bitfäule spätestens
 * nach dieser Frist sichtbar. Opt-in über `--hash-cache`; ohne die Option hasht der Checkpoint
 * weiterhin jedes Artefakt.
 */

export const ARTIFACT_HASH_CACHE_FILE = ".artifact-hash-cache.json";
export const ARTIFACT_HASH_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SCHEMA_VERSION = "result-store-artifact-hash-cache-v1";

export interface FileIdentity {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
}

/** [sha256, size, mtimeMs, ctimeMs, ino, hashedAtMs] */
type CacheRecord = [string, number, number, number, number, number];

interface CacheFile {
  schemaVersion: typeof SCHEMA_VERSION;
  entries: Record<string, CacheRecord>;
}

export class ArtifactHashCache {
  readonly file: string;
  private readonly previous: Map<string, CacheRecord>;
  private readonly next = new Map<string, CacheRecord>();
  private readonly ignorePrevious: boolean;
  private readonly maxAgeMs: number;
  private readonly nowMs: number;
  hits = 0;
  hashed = 0;

  private constructor(
    file: string,
    previous: Map<string, CacheRecord>,
    options: { ignorePrevious: boolean; maxAgeMs: number; nowMs: number },
  ) {
    this.file = file;
    this.previous = previous;
    this.ignorePrevious = options.ignorePrevious;
    this.maxAgeMs = options.maxAgeMs;
    this.nowMs = options.nowMs;
  }

  static load(
    file: string,
    options: { ignorePrevious?: boolean; maxAgeMs?: number; nowMs?: number } = {},
  ): ArtifactHashCache {
    let previous = new Map<string, CacheRecord>();
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as CacheFile;
      if (parsed.schemaVersion === SCHEMA_VERSION && parsed.entries) {
        previous = new Map(Object.entries(parsed.entries));
      }
    } catch {
      // Fehlender oder beschädigter Cache heißt nur: alles neu hashen.
    }
    return new ArtifactHashCache(file, previous, {
      ignorePrevious: options.ignorePrevious ?? false,
      maxAgeMs: options.maxAgeMs ?? ARTIFACT_HASH_CACHE_MAX_AGE_MS,
      nowMs: options.nowMs ?? Date.now(),
    });
  }

  /** true, wenn das Artefakt mit genau diesem Hash bereits geprüft wurde und unverändert ist. */
  verifiedFromCache(storagePath: string, sha256: string, identity: FileIdentity): boolean {
    if (this.ignorePrevious) return false;
    const record = this.previous.get(storagePath);
    if (!record) return false;
    const [cachedSha, size, mtimeMs, ctimeMs, ino, hashedAtMs] = record;
    const valid =
      cachedSha === sha256 &&
      size === identity.size &&
      mtimeMs === identity.mtimeMs &&
      ctimeMs === identity.ctimeMs &&
      ino === identity.ino &&
      this.nowMs - hashedAtMs <= this.maxAgeMs &&
      hashedAtMs <= this.nowMs;
    if (!valid) return false;
    this.next.set(storagePath, record);
    this.hits++;
    return true;
  }

  recordHashed(storagePath: string, sha256: string, identity: FileIdentity): void {
    this.next.set(storagePath, [
      sha256,
      identity.size,
      identity.mtimeMs,
      identity.ctimeMs,
      identity.ino,
      this.nowMs,
    ]);
    this.hashed++;
  }

  /** Schreibt nur die in diesem Lauf bestätigten Einträge; entfernte Artefakte fallen heraus. */
  save(): void {
    const content: CacheFile = {
      schemaVersion: SCHEMA_VERSION,
      entries: Object.fromEntries(this.next),
    };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.tmp-${process.pid}`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(content), { mode: 0o600 });
      fs.renameSync(temporary, this.file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
}

export function fileIdentity(stat: fs.Stats): FileIdentity {
  return { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino };
}
