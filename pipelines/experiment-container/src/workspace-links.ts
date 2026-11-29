import * as fs from "node:fs";
import * as path from "node:path";

type LogLine = (line: string) => void;

const STAGING_DIRECTORY = ".workspace-links-staging";

function inside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}

/** Workspace-Pakete liegen im Baum ausserhalb jedes `node_modules`-Segments. */
function isWorkspacePackage(root: string, target: string): boolean {
  if (!inside(root, target) || target === root) return false;
  return !path.relative(root, target).split(path.sep).includes("node_modules");
}

function realpath(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function cloneFile(source: string, target: string): void {
  try {
    fs.linkSync(source, target);
  } catch {
    fs.copyFileSync(source, target);
  }
}

/**
 * Ersetzt Symlinks auf Workspace-Pakete unterhalb von `node_modules` durch Kopien. In den
 * Job-Workspace wandert nur der Inhalt der `node_modules`; ein solcher Symlink zeigte dort auf
 * die ungebaute Paketkopie aus dem After-Baum statt auf die Build-Ausgaben des Stores.
 */
export function materializeWorkspaceLinks(treeRoot: string, log?: LogLine): void {
  const write: LogLine = log ?? ((line) => process.stdout.write(line));
  const root = fs.realpathSync(treeRoot);
  const stagingRoot = path.join(root, STAGING_DIRECTORY);
  const relative = (target: string): string =>
    path.relative(root, target).split(path.sep).join("/") || ".";

  const materializePackage = (source: string, staging: string, destination: string): void => {
    const copyInto = (from: string, to: string, finalTo: string): void => {
      fs.mkdirSync(to, { recursive: true });
      for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
        if (entry.name === ".git") continue;
        const entrySource = path.join(from, entry.name);
        const entryTarget = path.join(to, entry.name);
        const entryFinal = path.join(finalTo, entry.name);
        if (entry.isSymbolicLink()) copyLink(entrySource, entryTarget, entryFinal, source);
        else if (entry.isDirectory()) copyInto(entrySource, entryTarget, entryFinal);
        else if (entry.isFile()) cloneFile(entrySource, entryTarget);
      }
    };
    copyInto(source, staging, destination);
  };

  /**
   * Kopiert wird nur das verlinkte Paket selbst; Links aus ihm heraus zeigen weiter auf die
   * Originale im Store, sonst zieht jede Kopie in verlinkten Monorepos alle Geschwister nach.
   * Die Ziele werden relativ zum endgueltigen Ort berechnet, nicht zum Staging-Ort.
   */
  const copyLink = (
    source: string,
    target: string,
    finalTarget: string,
    packageRoot: string,
  ): void => {
    const raw = fs.readlinkSync(source);
    const resolved = realpath(source);
    if (resolved === null || path.isAbsolute(raw) || inside(packageRoot, resolved)) {
      fs.symlinkSync(raw, target);
      return;
    }
    fs.symlinkSync(path.relative(path.dirname(finalTarget), resolved), target);
  };

  const pending: { link: string; resolved: string }[] = [];

  const visitNodeModules = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        const resolved = realpath(entryPath);
        if (resolved === null || !isWorkspacePackage(root, resolved) || !isDirectory(resolved))
          continue;
        pending.push({ link: entryPath, resolved });
        continue;
      }
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith("@")) visitNodeModules(entryPath);
      else visit(entryPath);
    }
  };

  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const entryPath = path.join(directory, entry.name);
      if (entryPath === stagingRoot) continue;
      if (entry.name === "node_modules") visitNodeModules(entryPath);
      else visit(entryPath);
    }
  };

  try {
    visit(root);
    // Erst alle Kopien anlegen, dann einhaengen: waehrend des Kopierens muessen die Quellen
    // unveraendert bleiben, und ein Ziel kann im Quellbaum eines anderen Pakets liegen.
    const staged = pending.map(({ link, resolved }, index) => {
      const staging = path.join(stagingRoot, String(index));
      fs.mkdirSync(stagingRoot, { recursive: true });
      materializePackage(resolved, staging, link);
      return { link, resolved, staging };
    });
    for (const { link, resolved, staging } of staged) {
      fs.unlinkSync(link);
      fs.renameSync(staging, link);
      write(`Workspace-Paket materialisiert: ${relative(link)} -> ${relative(resolved)}\n`);
    }
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}
