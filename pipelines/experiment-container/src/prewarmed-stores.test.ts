import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, test } from "vitest";
import {
  ensurePrewarmedStores,
  PREWARMED_STORE_STATE_FILE,
  removePrewarmedStores,
  removeRunWorkLeftovers,
} from "./prewarmed-stores.js";

function zstdVerfuegbar(): boolean {
  return spawnSync("zstd", ["--version"], { encoding: "utf8" }).status === 0;
}

function packWerkzeugeVerfuegbar(): boolean {
  return (
    zstdVerfuegbar() && spawnSync("hardlink", ["--version"], { encoding: "utf8" }).status === 0
  );
}

const PACK_SKRIPT = path.resolve(import.meta.dirname, "..", "scripts", "pack-prewarmed-stores.sh");

/**
 * Baut ein Archiv wie Dockerfile.deps: Stores mit tree-Symlinks in einen Install-Cache. `pool`
 * nutzt das echte Packskript (ein Strom, Hardlinks, Pool), `mehrstrom` das frühere Schema
 * (Stores ohne tree + je Store ein eigener tar-Strom mit dem aufgelösten tree).
 */
function fakeArchiv(options: {
  mitManifest: boolean;
  keys?: string[];
  format?: "pool" | "mehrstrom";
}): {
  root: string;
  archive: string;
} {
  const keys = options.keys ?? ["schluessel-a"];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prewarmed-stores-"));
  const opt = path.join(root, "opt");
  fs.mkdirSync(path.join(opt, "migration-runtimes", "node-14"), { recursive: true });
  for (const key of keys) {
    const store = path.join(opt, "migration-dependencies", key);
    const tree = path.join(root, "work", "installed", key, "tree");
    const installiert = path.join(tree, "paket");
    fs.mkdirSync(store, { recursive: true });
    fs.mkdirSync(installiert, { recursive: true });
    fs.writeFileSync(path.join(installiert, "index.js"), `module.exports = "${key}";\n`);
    // Satzübergreifend identisch: landet im Pool und wird verlinkt.
    fs.mkdirSync(path.join(tree, "gemeinsam"));
    fs.writeFileSync(path.join(tree, "gemeinsam", "lib.js"), "module.exports = 42;\n");
    fs.mkdirSync(path.join(tree, "node_modules", ".bin"), { recursive: true });
    fs.symlinkSync("../../paket/index.js", path.join(tree, "node_modules", ".bin", "werkzeug"));
    fs.symlinkSync(tree, path.join(store, "tree"));
  }
  if (options.mitManifest) {
    fs.writeFileSync(path.join(opt, "migration-dependencies", "manifest.json"), "{}\n");
  }
  fs.writeFileSync(path.join(opt, "migration-runtimes", "manifest.json"), "{}\n");

  const archive = path.join(root, "prewarmed-stores.tar.zst");
  const gepackt =
    (options.format ?? "pool") === "pool"
      ? spawnSync(PACK_SKRIPT, [opt, archive], { encoding: "utf8" })
      : spawnSync(
          "sh",
          [
            "-c",
            'set -eu; opt="$1"; installiert="$2"; archive="$3"; shift 3; ' +
              "{ tar -C \"$opt\" --exclude='migration-dependencies/*/tree' -cf - " +
              "migration-dependencies migration-runtimes; " +
              'for key in "$@"; do ' +
              'tar -C "$installiert/$key" ' +
              '--transform="s|^tree|migration-dependencies/$key/tree|" -cf - tree; ' +
              "done; } " +
              '| zstd -T0 -3 -q -o "$archive"',
            "sh",
            opt,
            path.join(root, "work", "installed"),
            archive,
            ...keys,
          ],
          { encoding: "utf8" },
        );
  expect(gepackt.status, gepackt.stderr).toBe(0);
  return { root, archive };
}

test.skipIf(!packWerkzeugeVerfuegbar())(
  "entpackt das Archiv einmalig und ist danach idempotent",
  async () => {
    const { root, archive } = fakeArchiv({ mitManifest: true });
    const dependencyRoot = path.join(root, "prewarmed", "migration-dependencies");
    const environment = {
      MIGRATION_PREWARMED_ARCHIVE: archive,
      MIGRATION_DEPENDENCY_ROOT: dependencyRoot,
    } as NodeJS.ProcessEnv;

    expect(await ensurePrewarmedStores(environment)).toBe(true);
    const tree = path.join(dependencyRoot, "schluessel-a", "tree");
    expect(fs.lstatSync(tree).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(tree, "paket", "index.js"))).toBe(true);
    expect(fs.existsSync(path.join(root, "prewarmed", "migration-runtimes", "node-14"))).toBe(true);

    const stand = fs.statSync(path.join(dependencyRoot, "manifest.json")).mtimeMs;
    expect(await ensurePrewarmedStores(environment)).toBe(false);
    expect(fs.statSync(path.join(dependencyRoot, "manifest.json")).mtimeMs).toBe(stand);
    fs.rmSync(root, { recursive: true, force: true });
  },
);

test.skipIf(!packWerkzeugeVerfuegbar())(
  "entpackt aus dem suite-weiten Archiv nur die angeforderten Dependency-Sätze",
  async () => {
    const { root, archive } = fakeArchiv({
      mitManifest: true,
      keys: ["schluessel-a", "schluessel-b", "schluessel-c"],
    });
    const dependencyRoot = path.join(root, "prewarmed", "migration-dependencies");

    expect(
      await ensurePrewarmedStores(
        {
          MIGRATION_PREWARMED_ARCHIVE: archive,
          MIGRATION_DEPENDENCY_ROOT: dependencyRoot,
        } as NodeJS.ProcessEnv,
        { dependencyKeys: ["schluessel-c", "schluessel-a"] },
      ),
    ).toBe(true);

    // Das Manifest der Vereinigung kommt immer mit, die Runtimes ebenfalls.
    expect(fs.existsSync(path.join(dependencyRoot, "manifest.json"))).toBe(true);
    expect(fs.existsSync(path.join(root, "prewarmed", "migration-runtimes", "node-14"))).toBe(true);
    for (const key of ["schluessel-a", "schluessel-c"]) {
      const tree = path.join(dependencyRoot, key, "tree");
      expect(fs.lstatSync(tree).isDirectory()).toBe(true);
      expect(fs.readFileSync(path.join(tree, "paket", "index.js"), "utf8")).toContain(key);
    }
    expect(fs.existsSync(path.join(dependencyRoot, "schluessel-b"))).toBe(false);
    fs.rmSync(root, { recursive: true, force: true });
  },
);

test.skipIf(!packWerkzeugeVerfuegbar())(
  "names the dependency sets a subset archive lacks",
  async () => {
    const { root, archive } = fakeArchiv({ mitManifest: true, keys: ["schluessel-a"] });
    const dependencyRoot = path.join(root, "prewarmed", "migration-dependencies");
    await expect(
      ensurePrewarmedStores(storeEnvironment(dependencyRoot, archive), {
        dependencyKeys: ["schluessel-a", "schluessel-x"],
      }),
    ).rejects.toThrow(/missing from the prewarmed archive .*: schluessel-x\./);
    expect(fs.existsSync(path.join(dependencyRoot, PREWARMED_STORE_STATE_FILE))).toBe(false);
    fs.rmSync(root, { recursive: true, force: true });
  },
);

test.skipIf(!packWerkzeugeVerfuegbar())(
  "Teilentpacken überlebt Hardlinks auf Dateien nicht gewählter Sätze",
  async () => {
    const keys = ["schluessel-a", "schluessel-b", "schluessel-c"];
    const { root, archive } = fakeArchiv({ mitManifest: true, keys });
    const prewarmed = path.join(root, "prewarmed");
    const dependencyRoot = path.join(prewarmed, "migration-dependencies");
    const liste = spawnSync("tar", ["--zstd", "-tvf", archive], { encoding: "utf8" }).stdout;
    expect(liste.split("\n")[0]).toMatch(/ migration-pool\/$/);
    expect(liste).toMatch(/^h.* link to migration-pool\/\d+$/m);

    for (const gewaehlt of [["schluessel-b", "schluessel-c"], ["schluessel-a"]]) {
      fs.rmSync(prewarmed, { recursive: true, force: true });
      expect(
        await ensurePrewarmedStores(
          {
            MIGRATION_PREWARMED_ARCHIVE: archive,
            MIGRATION_DEPENDENCY_ROOT: dependencyRoot,
          } as NodeJS.ProcessEnv,
          { dependencyKeys: gewaehlt },
        ),
      ).toBe(true);
      expect(fs.readdirSync(prewarmed).sort()).toEqual([
        "migration-dependencies",
        "migration-runtimes",
      ]);
      expect(fs.readdirSync(dependencyRoot).sort()).toEqual([
        PREWARMED_STORE_STATE_FILE,
        "manifest.json",
        ...gewaehlt,
      ]);
      const inodes = new Set(
        gewaehlt.map((key) => {
          const tree = path.join(dependencyRoot, key, "tree");
          expect(fs.readFileSync(path.join(tree, "gemeinsam", "lib.js"), "utf8")).toBe(
            "module.exports = 42;\n",
          );
          const werkzeug = path.join(tree, "node_modules", ".bin", "werkzeug");
          expect(fs.readlinkSync(werkzeug)).toBe("../../paket/index.js");
          expect(fs.readFileSync(werkzeug, "utf8")).toContain(key);
          return fs.statSync(path.join(tree, "gemeinsam", "lib.js")).ino;
        }),
      );
      expect(inodes.size).toBe(1);
    }
    fs.rmSync(root, { recursive: true, force: true });
  },
);

test.skipIf(!zstdVerfuegbar())("entpackt ältere Mehrstrom-Archive ohne Pool", async () => {
  const { root, archive } = fakeArchiv({
    mitManifest: true,
    keys: ["schluessel-a", "schluessel-b"],
    format: "mehrstrom",
  });
  const dependencyRoot = path.join(root, "prewarmed", "migration-dependencies");
  expect(
    await ensurePrewarmedStores(
      {
        MIGRATION_PREWARMED_ARCHIVE: archive,
        MIGRATION_DEPENDENCY_ROOT: dependencyRoot,
      } as NodeJS.ProcessEnv,
      { dependencyKeys: ["schluessel-b"] },
    ),
  ).toBe(true);
  expect(fs.readdirSync(dependencyRoot).sort()).toEqual([
    PREWARMED_STORE_STATE_FILE,
    "manifest.json",
    "schluessel-b",
  ]);
  expect(
    fs.readFileSync(path.join(dependencyRoot, "schluessel-b", "tree", "paket", "index.js"), "utf8"),
  ).toContain("schluessel-b");
  fs.rmSync(root, { recursive: true, force: true });
});

function storeEnvironment(dependencyRoot: string, archive: string): NodeJS.ProcessEnv {
  return {
    MIGRATION_PREWARMED_ARCHIVE: archive,
    MIGRATION_DEPENDENCY_ROOT: dependencyRoot,
  } as NodeJS.ProcessEnv;
}

function unpackedKeys(dependencyRoot: string): string[] | null {
  return JSON.parse(fs.readFileSync(path.join(dependencyRoot, PREWARMED_STORE_STATE_FILE), "utf8"))
    .dependencyKeys;
}

for (const format of ["pool", "mehrstrom"] as const) {
  test.skipIf(format === "pool" ? !packWerkzeugeVerfuegbar() : !zstdVerfuegbar())(
    `a later call with another key set unpacks only the missing sets (${format})`,
    async () => {
      const { root, archive } = fakeArchiv({
        mitManifest: true,
        keys: ["schluessel-a", "schluessel-b", "schluessel-c"],
        format,
      });
      const prewarmed = path.join(root, "prewarmed");
      const dependencyRoot = path.join(prewarmed, "migration-dependencies");
      const environment = storeEnvironment(dependencyRoot, archive);
      const shared = (key: string) => path.join(dependencyRoot, key, "tree", "gemeinsam", "lib.js");

      expect(await ensurePrewarmedStores(environment, { dependencyKeys: ["schluessel-a"] })).toBe(
        true,
      );
      expect(unpackedKeys(dependencyRoot)).toEqual(["schluessel-a"]);
      const kept = fs.statSync(shared("schluessel-a")).ino;
      const runtimes = fs.statSync(path.join(prewarmed, "migration-runtimes", "manifest.json")).ino;

      expect(
        await ensurePrewarmedStores(environment, {
          dependencyKeys: ["schluessel-c", "schluessel-a"],
        }),
      ).toBe(true);
      expect(unpackedKeys(dependencyRoot)).toEqual(["schluessel-a", "schluessel-c"]);
      expect(fs.readdirSync(prewarmed).sort()).toEqual([
        "migration-dependencies",
        "migration-runtimes",
      ]);
      expect(fs.readdirSync(dependencyRoot).sort()).toEqual([
        PREWARMED_STORE_STATE_FILE,
        "manifest.json",
        "schluessel-a",
        "schluessel-c",
      ]);
      expect(fs.readFileSync(shared("schluessel-c"), "utf8")).toBe("module.exports = 42;\n");
      expect(
        fs.readFileSync(
          path.join(dependencyRoot, "schluessel-c", "tree", "paket", "index.js"),
          "utf8",
        ),
      ).toContain("schluessel-c");
      // The set of the first call and the runtimes are not extracted again.
      expect(fs.statSync(shared("schluessel-a")).ino).toBe(kept);
      expect(fs.statSync(path.join(prewarmed, "migration-runtimes", "manifest.json")).ino).toBe(
        runtimes,
      );

      expect(
        await ensurePrewarmedStores(environment, {
          dependencyKeys: ["schluessel-a", "schluessel-c"],
        }),
      ).toBe(false);
      expect(await ensurePrewarmedStores(environment, { dependencyKeys: ["schluessel-c"] })).toBe(
        false,
      );

      // A recorded set whose tree is gone from disk is extracted again.
      fs.rmSync(path.join(dependencyRoot, "schluessel-c", "tree"), { recursive: true });
      expect(await ensurePrewarmedStores(environment, { dependencyKeys: ["schluessel-c"] })).toBe(
        true,
      );
      expect(fs.existsSync(shared("schluessel-c"))).toBe(true);
      expect(fs.statSync(shared("schluessel-a")).ino).toBe(kept);
      fs.rmSync(root, { recursive: true, force: true });
    },
  );
}

test.skipIf(!packWerkzeugeVerfuegbar())(
  "a full unpack covers every later key set, a full request after a subset unpacks anew",
  async () => {
    const { root, archive } = fakeArchiv({
      mitManifest: true,
      keys: ["schluessel-a", "schluessel-b"],
    });
    const dependencyRoot = path.join(root, "prewarmed", "migration-dependencies");
    const environment = storeEnvironment(dependencyRoot, archive);

    expect(await ensurePrewarmedStores(environment, { dependencyKeys: ["schluessel-a"] })).toBe(
      true,
    );
    expect(await ensurePrewarmedStores(environment)).toBe(true);
    expect(unpackedKeys(dependencyRoot)).toBeNull();
    expect(fs.existsSync(path.join(dependencyRoot, "schluessel-b", "tree", "paket"))).toBe(true);

    expect(await ensurePrewarmedStores(environment)).toBe(false);
    expect(await ensurePrewarmedStores(environment, { dependencyKeys: ["schluessel-b"] })).toBe(
      false,
    );
    fs.rmSync(root, { recursive: true, force: true });
  },
);

test.skipIf(!packWerkzeugeVerfuegbar())(
  "a store filled from another archive or without state file is removed and unpacked anew",
  async () => {
    const first = fakeArchiv({ mitManifest: true, keys: ["schluessel-a", "schluessel-b"] });
    const second = fakeArchiv({ mitManifest: true, keys: ["schluessel-b", "schluessel-c"] });
    const prewarmed = path.join(first.root, "prewarmed");
    const dependencyRoot = path.join(prewarmed, "migration-dependencies");
    const leftover = path.join(prewarmed, "migration-runtimes", "leftover");

    expect(
      await ensurePrewarmedStores(storeEnvironment(dependencyRoot, first.archive), {
        dependencyKeys: ["schluessel-a"],
      }),
    ).toBe(true);
    fs.mkdirSync(leftover);

    expect(
      await ensurePrewarmedStores(storeEnvironment(dependencyRoot, second.archive), {
        dependencyKeys: ["schluessel-c"],
      }),
    ).toBe(true);
    expect(fs.readdirSync(dependencyRoot).sort()).toEqual([
      PREWARMED_STORE_STATE_FILE,
      "manifest.json",
      "schluessel-c",
    ]);
    expect(fs.existsSync(leftover)).toBe(false);

    // A store of an older harness revision carries no state file: its origin is unknown.
    fs.rmSync(path.join(dependencyRoot, PREWARMED_STORE_STATE_FILE));
    fs.mkdirSync(leftover);
    expect(
      await ensurePrewarmedStores(storeEnvironment(dependencyRoot, second.archive), {
        dependencyKeys: ["schluessel-c"],
      }),
    ).toBe(true);
    expect(fs.existsSync(leftover)).toBe(false);
    expect(unpackedKeys(dependencyRoot)).toEqual(["schluessel-c"]);
    for (const { root } of [first, second]) fs.rmSync(root, { recursive: true, force: true });
  },
);

test.skipIf(!packWerkzeugeVerfuegbar())("weist unsichere Dependency-Keys ab", async () => {
  const { root, archive } = fakeArchiv({ mitManifest: true });
  await expect(
    ensurePrewarmedStores(
      {
        MIGRATION_PREWARMED_ARCHIVE: archive,
        MIGRATION_DEPENDENCY_ROOT: path.join(root, "prewarmed", "migration-dependencies"),
      } as NodeJS.ProcessEnv,
      { dependencyKeys: ["../entkommen"] },
    ),
  ).rejects.toThrow(/Unsicherer Dependency-Key/);
  fs.rmSync(root, { recursive: true, force: true });
});

test.skipIf(!packWerkzeugeVerfuegbar())(
  "scheitert hart, wenn das Archiv kein Dependency-Manifest hat",
  async () => {
    const { root, archive } = fakeArchiv({ mitManifest: false });
    await expect(
      ensurePrewarmedStores({
        MIGRATION_PREWARMED_ARCHIVE: archive,
        MIGRATION_DEPENDENCY_ROOT: path.join(root, "prewarmed", "migration-dependencies"),
      } as NodeJS.ProcessEnv),
    ).rejects.toThrow(/manifest.json fehlt nach dem Entpacken/);
    fs.rmSync(root, { recursive: true, force: true });
  },
);

test("bleibt ohne Archiv-Umgebung wirkungslos", async () => {
  expect(await ensurePrewarmedStores({} as NodeJS.ProcessEnv)).toBe(false);
  expect(
    await ensurePrewarmedStores({
      MIGRATION_PREWARMED_ARCHIVE: "/gibt/es/nicht.tar.zst",
      MIGRATION_DEPENDENCY_ROOT: "/gibt/es/auch/nicht",
    } as NodeJS.ProcessEnv),
  ).toBe(false);
});

function arbeitsbaum(): string {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "prewarmed-aufraeumen-"));
  for (const verzeichnis of [
    "prewarmed/migration-dependencies/schluessel-a/tree/paket",
    "prewarmed/migration-runtimes/node-20",
    "bundle/plans",
    "job-000003-task-a/workspace",
    "job-000017-task-b",
    "tmp",
  ]) {
    fs.mkdirSync(path.join(work, verzeichnis), { recursive: true });
  }
  fs.writeFileSync(path.join(work, "prewarmed/migration-dependencies/manifest.json"), "{}\n");
  fs.writeFileSync(path.join(work, "bundle/plans/plan.json"), "{}\n");
  fs.writeFileSync(path.join(work, "job-notiz.txt"), "bleibt\n");
  return work;
}

test("entfernt die entpackten Stores samt leerem Elternverzeichnis", () => {
  const work = arbeitsbaum();
  const archive = path.join(work, "archiv.tar.zst");
  fs.writeFileSync(archive, "");
  const environment = {
    MIGRATION_PREWARMED_ARCHIVE: archive,
    MIGRATION_DEPENDENCY_ROOT: path.join(work, "prewarmed", "migration-dependencies"),
  } as NodeJS.ProcessEnv;

  expect(removePrewarmedStores(environment)).toBe(true);
  expect(fs.existsSync(path.join(work, "prewarmed"))).toBe(false);
  expect(fs.existsSync(path.join(work, "bundle", "plans", "plan.json"))).toBe(true);
  expect(removePrewarmedStores(environment)).toBe(false);
  fs.rmSync(work, { recursive: true, force: true });
});

test("lässt Stores ohne Archiv-Umgebung unangetastet", () => {
  const work = arbeitsbaum();
  const dependencyRoot = path.join(work, "prewarmed", "migration-dependencies");
  expect(removePrewarmedStores({ MIGRATION_DEPENDENCY_ROOT: dependencyRoot })).toBe(false);
  expect(
    removePrewarmedStores({
      MIGRATION_PREWARMED_ARCHIVE: path.join(work, "fehlt.tar.zst"),
      MIGRATION_DEPENDENCY_ROOT: dependencyRoot,
    }),
  ).toBe(false);
  expect(fs.existsSync(path.join(dependencyRoot, "manifest.json"))).toBe(true);
  fs.rmSync(work, { recursive: true, force: true });
});

test("räumt nach dem Lauf prewarmed und verwaiste Task-Workspaces ab, bundle bleibt", () => {
  const work = arbeitsbaum();
  expect(removeRunWorkLeftovers(work)).toEqual([
    path.join(work, "job-000003-task-a"),
    path.join(work, "job-000017-task-b"),
    path.join(work, "prewarmed"),
  ]);
  expect(fs.readdirSync(work).sort()).toEqual(["bundle", "job-notiz.txt", "tmp"]);
  expect(removeRunWorkLeftovers(work)).toEqual([]);
  expect(removeRunWorkLeftovers(path.join(work, "gibt-es-nicht"))).toEqual([]);
  fs.rmSync(work, { recursive: true, force: true });
});
