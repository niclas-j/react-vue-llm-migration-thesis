import * as fs from "node:fs";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";

const migrationsFolder = path.resolve(import.meta.dir, "..", "drizzle");

export function openDatabase(file: string, readonly = false): Database {
  if (!readonly) fs.mkdirSync(path.dirname(file), { recursive: true });
  const sqlite = new Database(file, readonly ? { readonly: true } : { create: true });
  sqlite.exec("PRAGMA foreign_keys = ON;");
  sqlite.exec("PRAGMA busy_timeout = 10000;");
  if (!readonly) {
    sqlite.exec("PRAGMA journal_mode = WAL;");
    sqlite.exec("PRAGMA synchronous = FULL;");
    migrate(drizzle(sqlite), { migrationsFolder });
  }
  return sqlite;
}

export function checkpoint(sqlite: Database): void {
  sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE);");
}

/**
 * Schreibt eine konsistente Kopie per `VACUUM INTO` seitenweise nach `target`, das noch nicht
 * existieren darf. `Database.serialize()` scheidet aus: es baut die ganze Datenbank als einen
 * Puffer auf und scheitert ab 2 GiB mit „Out of memory“ (SQLite-Allokationsgrenze).
 */
export function snapshotDatabase(sqlite: Database, target: string): void {
  if (fs.existsSync(target)) throw new Error(`Snapshot-Ziel existiert bereits: ${target}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  sqlite.query("VACUUM INTO ?").run(target);
  fs.chmodSync(target, 0o600);
  const descriptor = fs.openSync(target, "r+");
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

export function quickCheck(sqlite: Database): string {
  const row = sqlite.query("PRAGMA quick_check;").get() as { quick_check: string };
  return row.quick_check;
}

export function foreignKeyViolations(sqlite: Database): unknown[] {
  return sqlite.query("PRAGMA foreign_key_check;").all();
}

export function insertObject(
  sqlite: Database,
  table: string,
  values: Record<string, unknown>,
  conflict = "",
): void {
  if (!/^[a-z_]+$/.test(table)) throw new Error(`Ungültiger Tabellenname: ${table}`);
  const columns = Object.keys(values);
  if (!columns.length || columns.some((column) => !/^[a-z_][a-z0-9_]*$/.test(column))) {
    throw new Error(`Ungültige Spalten für ${table}`);
  }
  const sql = `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns
    .map(() => "?")
    .join(", ")}) ${conflict}`;
  const bindings = columns.map((column) => {
    const value = values[column];
    if (value === undefined) return null;
    if (
      value !== null &&
      typeof value !== "string" &&
      typeof value !== "number" &&
      typeof value !== "bigint" &&
      typeof value !== "boolean" &&
      !(value instanceof Uint8Array)
    ) {
      throw new Error(`Ungültiger SQLite-Wert für ${table}.${column}: ${typeof value}`);
    }
    return value;
  });
  sqlite.query(sql).run(...(bindings as never[]));
}
