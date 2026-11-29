/** Geteilte CLI-Flag-Helfer (`--name=wert`, Boolean-Flags, Positionsargument, Zahlflag). */

const defaultArgv = (): string[] => process.argv.slice(2);

export function flag(name: string, argv: readonly string[] = defaultArgv()): string | undefined {
  return argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
}

export function hasFlag(name: string, argv: readonly string[] = defaultArgv()): boolean {
  return argv.includes(`--${name}`);
}

export function requiredFlag(name: string, argv: readonly string[] = defaultArgv()): string {
  const value = flag(name, argv);
  if (!value) throw new Error(`--${name}=<wert> ist Pflicht`);
  return value;
}

/** Positionsargument (erstes nicht-Flag-Token). */
export function positional(argv: readonly string[] = defaultArgv()): string | undefined {
  return argv.find((a) => !a.startsWith("--"));
}

/** Zahlflag lesen und validieren: gesetzt-aber-nicht-numerisch ist ein Fehler (kein stiller NaN). */
export function num(name: string, argv: readonly string[] = defaultArgv()): number | undefined {
  const v = flag(name, argv);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (v.trim() === "" || !Number.isFinite(n)) {
    console.error(`--${name} erwartet eine Zahl, erhielt "${v}".`);
    process.exit(1);
  }
  return n;
}

export { num as numFlag };
