import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatRegistryMirrorSummary,
  hasRegistryMirrorFindings,
  NPM_REGISTRY_URL,
  REGISTRY_MIRROR_HOSTS,
  registryMirrorCandidateFiles,
  rewriteMirrorUrl,
  rewriteMirrorUrlsInText,
  rewriteRegistryMirrors,
} from "./registry-mirrors.js";

const roots: string[] = [];

function tree(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "registry-mirrors-"));
  roots.push(root);
  for (const [relative, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), content);
  }
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("rewriteMirrorUrl", () => {
  it("normalisiert unscoped download- und -/-Pfade", () => {
    expect(
      rewriteMirrorUrl("https://registry.nlark.com/ansi-styles/download/ansi-styles-3.2.1.tgz"),
    ).toEqual({
      kind: "tarball",
      host: "registry.nlark.com",
      url: "https://registry.npmjs.org/ansi-styles/-/ansi-styles-3.2.1.tgz",
    });
    expect(
      rewriteMirrorUrl("https://registry.npm.taobao.org/lodash/-/lodash-4.17.21.tgz")?.url,
    ).toBe("https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz");
  });

  it("normalisiert scoped Pfade auf den Dateinamen ohne Scope", () => {
    expect(
      rewriteMirrorUrl(
        "https://registry.npmmirror.com/@types/strip-json-comments/download/@types/strip-json-comments-0.0.30.tgz",
      )?.url,
    ).toBe(
      "https://registry.npmjs.org/@types/strip-json-comments/-/strip-json-comments-0.0.30.tgz",
    );
    expect(
      rewriteMirrorUrl(
        "https://registry.npm.taobao.org/@ampproject/remapping/-/remapping-2.2.0.tgz",
      )?.url,
    ).toBe("https://registry.npmjs.org/@ampproject/remapping/-/remapping-2.2.0.tgz");
    expect(
      rewriteMirrorUrl("https://r.cnpmjs.org/@babel%2fcore/-/core-7.0.0-beta.44.tgz")?.url,
    ).toBe("https://registry.npmjs.org/@babel/core/-/core-7.0.0-beta.44.tgz");
  });

  it("entfernt Mirror-Query-Strings und behält Yarn-Hashfragmente", () => {
    expect(
      rewriteMirrorUrl(
        "https://registry.npmmirror.com/@babel/code-frame/download/@babel/code-frame-7.16.0.tgz?cache=0&sync_timestamp=1635561346260&other_urls=https%3A%2F%2Fregistry.npmmirror.com%2F%40babel%2Fcode-frame%2Fdownload%2F%40babel%2Fcode-frame-7.16.0.tgz",
      )?.url,
    ).toBe("https://registry.npmjs.org/@babel/code-frame/-/code-frame-7.16.0.tgz");
    expect(
      rewriteMirrorUrl(
        "http://registry.npm.taobao.org/chalk/download/chalk-1.1.3.tgz?cache=0#e3c5d6b1f3a7e2d5e1f1f1f1f1f1f1f1f1f1f1f1",
      )?.url,
    ).toBe(
      "https://registry.npmjs.org/chalk/-/chalk-1.1.3.tgz#e3c5d6b1f3a7e2d5e1f1f1f1f1f1f1f1f1f1f1f1",
    );
  });

  it("schreibt Registry-Wurzeln unabhängig von Schema und Schrägstrich um", () => {
    for (const host of REGISTRY_MIRROR_HOSTS) {
      expect(rewriteMirrorUrl(`http://${host}`)).toEqual({
        kind: "registry",
        host,
        url: NPM_REGISTRY_URL,
      });
      expect(rewriteMirrorUrl(`https://${host}/`)?.url).toBe(NPM_REGISTRY_URL);
    }
  });

  it("lässt fremde Hosts unberührt und meldet unbekannte Mirror-Pfade", () => {
    expect(rewriteMirrorUrl("https://registry.yarnpkg.com/a/-/a-1.0.0.tgz")).toBeNull();
    expect(rewriteMirrorUrl("https://mirrors.tencent.com/npm/a/-/a-1.0.0.tgz")).toBeNull();
    expect(rewriteMirrorUrl("https://codeload.github.com/x/y/tar.gz/abc")).toBeNull();
    expect(rewriteMirrorUrl("https://npm.taobao.org/mirrors/node-sass/")).toEqual({
      kind: "unmatched",
      host: "npm.taobao.org",
      url: null,
    });
    expect(
      rewriteMirrorUrl("https://registry.npmmirror.com/-/binary/node-sass/v4.14.1")?.kind,
    ).toBe("unmatched");
    expect(rewriteMirrorUrl("https://registry.npmmirror.com/lodash")?.kind).toBe("unmatched");
    expect(
      rewriteMirrorUrl("https://registry.npmmirror.com/lodash/-/underscore-1.0.0.tgz")?.kind,
    ).toBe("unmatched");
  });
});

describe("rewriteMirrorUrlsInText", () => {
  it("package-lock v1 (dependencies) mit integrity bleibt bis auf resolved byteidentisch", () => {
    const lock = `{
  "name": "demo",
  "lockfileVersion": 1,
  "dependencies": {
    "ansi-styles": {
      "version": "3.2.1",
      "resolved": "https://registry.npm.taobao.org/ansi-styles/download/ansi-styles-3.2.1.tgz",
      "integrity": "sha1-QfuyAkPlCxK+DwS43tvwdSDOhB0="
    },
    "left-pad": {
      "version": "1.3.0",
      "resolved": "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",
      "integrity": "sha512-XI5MPzVNApjAyhQzphX8BkmKsKUxD4LdyK24iZeQEaIZUQtKZ4yXmmCcgmDxwf6nOW49h3nX9Rj+Q/Rz2x3A2A=="
    },
    "private": {
      "version": "git+https://github.com/owner/private.git#abc"
    }
  }
}
`;
    const result = rewriteMirrorUrlsInText(lock);
    expect(result.urlsRewritten).toBe(1);
    expect(result.content).toBe(
      lock.replace(
        "https://registry.npm.taobao.org/ansi-styles/download/ansi-styles-3.2.1.tgz",
        "https://registry.npmjs.org/ansi-styles/-/ansi-styles-3.2.1.tgz",
      ),
    );
    expect(result.content).toContain('"integrity": "sha1-QfuyAkPlCxK+DwS43tvwdSDOhB0="');
  });

  it("package-lock v2/v3 (packages) samt scoped Paketen", () => {
    const lock = JSON.stringify(
      {
        lockfileVersion: 3,
        packages: {
          "": { name: "demo" },
          "node_modules/@vue/shared": {
            version: "3.2.47",
            resolved: "https://registry.npmmirror.com/@vue/shared/-/shared-3.2.47.tgz",
            integrity: "sha512-x",
          },
          "packages/a/node_modules/is-buffer": {
            version: "1.1.6",
            resolved: "https://registry.nlark.com/is-buffer/download/is-buffer-1.1.6.tgz",
            integrity: "sha1-y",
          },
        },
      },
      null,
      2,
    );
    const result = rewriteMirrorUrlsInText(lock);
    expect(result.urlsRewritten).toBe(2);
    expect(result.hosts).toEqual({ "registry.npmmirror.com": 1, "registry.nlark.com": 1 });
    const parsed = JSON.parse(result.content);
    expect(parsed.packages["node_modules/@vue/shared"].resolved).toBe(
      "https://registry.npmjs.org/@vue/shared/-/shared-3.2.47.tgz",
    );
    expect(parsed.packages["packages/a/node_modules/is-buffer"]).toEqual({
      version: "1.1.6",
      resolved: "https://registry.npmjs.org/is-buffer/-/is-buffer-1.1.6.tgz",
      integrity: "sha1-y",
    });
  });

  it("yarn v1 behält Hashfragment und integrity", () => {
    const lock = `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1


"@babel/code-frame@^7.0.0":
  version "7.16.0"
  resolved "https://registry.npm.taobao.org/@babel/code-frame/download/@babel/code-frame-7.16.0.tgz?cache=0&sync_timestamp=1635561346260#0dfc80309beec8411e65e7064dc9d6fa0ce3b8e8"
  integrity sha1-DfyAMJvuyEEeZecGRhxAiwu5tDE=

left-pad@^1.3.0:
  version "1.3.0"
  resolved "https://registry.yarnpkg.com/left-pad/-/left-pad-1.3.0.tgz#5b8a3a7765dfe001261dde915589e782f8c94d1e"
`;
    const result = rewriteMirrorUrlsInText(lock);
    expect(result.urlsRewritten).toBe(1);
    expect(result.content).toContain(
      'resolved "https://registry.npmjs.org/@babel/code-frame/-/code-frame-7.16.0.tgz#0dfc80309beec8411e65e7064dc9d6fa0ce3b8e8"',
    );
    expect(result.content).toContain("integrity sha1-DfyAMJvuyEEeZecGRhxAiwu5tDE=");
    expect(result.content).toContain("https://registry.yarnpkg.com/left-pad/-/left-pad-1.3.0.tgz#");
  });

  it("pnpm v5 (Flow-Mappings, registry + tarball, Paket-IDs mit Hostpräfix)", () => {
    const lock = `lockfileVersion: 5.3

specifiers:
  chalk: ^2.4.2

devDependencies:
  chalk: registry.nlark.com/chalk/2.4.2

packages:

  registry.nlark.com/chalk/2.4.2:
    resolution: {integrity: sha1-zUJUFnelQzPPVBpJEIwUMrRMlCQ=, registry: https://registry.npm.taobao.org/, tarball: https://registry.nlark.com/chalk/download/chalk-2.4.2.tgz?cache=0&sync_timestamp=1631500162796&other_urls=https%3A%2F%2Fregistry.nlark.com%2Fchalk%2Fdownload%2Fchalk-2.4.2.tgz}
    name: chalk
    version: 2.4.2
    dev: true

  /vue/2.6.14:
    resolution: {integrity: sha512-x6jVaQ==, tarball: https://codeload.github.com/vuejs/vue/tar.gz/abc}
`;
    const result = rewriteMirrorUrlsInText(lock);
    expect(result.urlsRewritten).toBe(2);
    expect(result.content).toContain(
      "resolution: {integrity: sha1-zUJUFnelQzPPVBpJEIwUMrRMlCQ=, registry: https://registry.npmjs.org/, tarball: https://registry.npmjs.org/chalk/-/chalk-2.4.2.tgz}",
    );
    // Paket-IDs sind Schlüssel, keine URLs; pnpm lädt über resolution.tarball.
    expect(result.content).toContain("  registry.nlark.com/chalk/2.4.2:\n");
    expect(result.content).toContain("tarball: https://codeload.github.com/vuejs/vue/tar.gz/abc}");
  });

  it("pnpm v6 (Top-Level-Registry, scoped Tarballs)", () => {
    const lock = `lockfileVersion: '6.0'

registry: https://registry.npmmirror.com/

packages:

  /@ampproject/remapping@2.2.0:
    resolution: {integrity: sha512-qRmjj8nj9qmLTQXXmaR1cck3UXSRMPrbsLJAasZpF+t3riI71BXed5ebIOYwQntykeZuhjsdweEc9BxH5Jc26w==, tarball: https://registry.npm.taobao.org/@ampproject/remapping/-/remapping-2.2.0.tgz}
    engines: {node: '>=6.0.0'}
`;
    const result = rewriteMirrorUrlsInText(lock);
    expect(result.urlsRewritten).toBe(2);
    expect(result.content).toContain("registry: https://registry.npmjs.org/\n");
    expect(result.content).toContain(
      "tarball: https://registry.npmjs.org/@ampproject/remapping/-/remapping-2.2.0.tgz}",
    );
  });

  it(".npmrc: Registry und Scope-Registry, Auth-Zeilen und Binär-Spiegel bleiben", () => {
    const npmrc = `registry=https://registry.npm.taobao.org
@company:registry = "https://registry.npmmirror.com/"
@private:registry=https://npm.company.example/
//registry.npmmirror.com/:_authToken=secret
sass_binary_site=https://npm.taobao.org/mirrors/node-sass/
`;
    const result = rewriteMirrorUrlsInText(npmrc);
    expect(result.content).toBe(`registry=https://registry.npmjs.org/
@company:registry = "https://registry.npmjs.org/"
@private:registry=https://npm.company.example/
//registry.npmmirror.com/:_authToken=secret
sass_binary_site=https://npm.taobao.org/mirrors/node-sass/
`);
    expect(result.urlsRewritten).toBe(2);
    expect(result.unmatchedUrls).toEqual(["https://npm.taobao.org/mirrors/node-sass/"]);
  });

  it(".yarnrc und .yarnrc.yml", () => {
    expect(
      rewriteMirrorUrlsInText(
        `registry "https://registry.npm.taobao.org"\n"@a:registry" "http://r.cnpmjs.org/"\n`,
      ).content,
    ).toBe(`registry "https://registry.npmjs.org/"\n"@a:registry" "https://registry.npmjs.org/"\n`);
    expect(
      rewriteMirrorUrlsInText(
        `npmRegistryServer: "https://registry.npmmirror.com"\nnpmScopes:\n  a:\n    npmRegistryServer: https://registry.cnpmjs.org\n`,
      ).content,
    ).toBe(
      `npmRegistryServer: "https://registry.npmjs.org/"\nnpmScopes:\n  a:\n    npmRegistryServer: https://registry.npmjs.org/\n`,
    );
  });
});

describe("rewriteRegistryMirrors", () => {
  it("ist auf sauberen Bäumen ein No-op", () => {
    const lock = `{"lockfileVersion":3,"packages":{"node_modules/a":{"resolved":"https://registry.npmjs.org/a/-/a-1.0.0.tgz"}}}\n`;
    const root = tree({ "package-lock.json": lock, ".npmrc": "save-exact=true\n" });
    const before = fs.statSync(path.join(root, "package-lock.json")).mtimeMs;
    const repair = rewriteRegistryMirrors(root);
    expect(repair.summary).toEqual({
      filesChanged: [],
      urlsRewritten: 0,
      hosts: {},
      unmatched: 0,
      unmatchedUrls: [],
    });
    expect(hasRegistryMirrorFindings(repair.summary)).toBe(false);
    expect(fs.readFileSync(path.join(root, "package-lock.json"), "utf8")).toBe(lock);
    expect(fs.statSync(path.join(root, "package-lock.json")).mtimeMs).toBe(before);
  });

  it("erfasst Workspace-Pakete, ignoriert node_modules und stellt Originale wieder her", () => {
    const mirrored = `resolved "https://registry.nlark.com/a/download/a-1.0.0.tgz#abc"\n`;
    const root = tree({
      "yarn.lock": `# yarn lockfile v1\n\na@1:\n  ${mirrored}`,
      "packages/web/pnpm-lock.yaml": `registry: https://registry.npm.taobao.org/\n`,
      "packages/web/.npmrc":
        "registry=https://r.npm.taobao.org/\nelectron_mirror=https://npm.taobao.org/mirrors/electron/\n",
      "node_modules/dep/package-lock.json": `{"resolved":"https://registry.nlark.com/b/-/b-1.0.0.tgz"}`,
      "packages/web/node_modules/.npmrc": "registry=https://registry.nlark.com/\n",
      "src/readme.md": "https://registry.nlark.com/a/-/a-1.0.0.tgz\n",
    });
    const originals = Object.fromEntries(
      ["yarn.lock", "packages/web/pnpm-lock.yaml", "packages/web/.npmrc"].map((file) => [
        file,
        fs.readFileSync(path.join(root, file)),
      ]),
    );
    const repair = rewriteRegistryMirrors(root);
    expect(repair.summary).toEqual({
      filesChanged: ["packages/web/.npmrc", "packages/web/pnpm-lock.yaml", "yarn.lock"],
      urlsRewritten: 3,
      hosts: { "r.npm.taobao.org": 1, "registry.nlark.com": 1, "registry.npm.taobao.org": 1 },
      unmatched: 1,
      unmatchedUrls: ["https://npm.taobao.org/mirrors/electron/"],
    });
    expect(fs.readFileSync(path.join(root, "yarn.lock"), "utf8")).toContain(
      'resolved "https://registry.npmjs.org/a/-/a-1.0.0.tgz#abc"',
    );
    expect(
      fs.readFileSync(path.join(root, "node_modules/dep/package-lock.json"), "utf8"),
    ).toContain("registry.nlark.com");
    expect(fs.readFileSync(path.join(root, "src/readme.md"), "utf8")).toContain(
      "registry.nlark.com",
    );
    expect(formatRegistryMirrorSummary(repair.summary)).toBe(
      "3 Mirror-URLs auf registry.npmjs.org umgeschrieben (Dateien packages/web/.npmrc, packages/web/pnpm-lock.yaml, yarn.lock); 1 Mirror-URLs ohne bekanntes Muster unverändert",
    );
    repair.restore();
    for (const [file, content] of Object.entries(originals))
      expect(fs.readFileSync(path.join(root, file)).equals(content)).toBe(true);
    repair.restore();
  });

  it("beschränkt sich auf übergebene (versionierte) Dateien", () => {
    const root = tree({
      "pnpm-lock.yaml": "registry: https://registry.npm.taobao.org/\n",
      "untracked/pnpm-lock.yaml": "registry: https://registry.npm.taobao.org/\n",
      "node_modules/x/.npmrc": "registry=https://registry.nlark.com/\n",
    });
    expect(
      registryMirrorCandidateFiles(root, [
        "pnpm-lock.yaml",
        "src/index.ts",
        "node_modules/x/.npmrc",
        "../outside/.npmrc",
      ]),
    ).toEqual(["pnpm-lock.yaml"]);
    const repair = rewriteRegistryMirrors(root, { files: ["pnpm-lock.yaml"] });
    expect(repair.summary.filesChanged).toEqual(["pnpm-lock.yaml"]);
    expect(fs.readFileSync(path.join(root, "untracked/pnpm-lock.yaml"), "utf8")).toContain(
      "taobao",
    );
  });

  it("meldet URL-Abhängigkeiten in Yarn-Berry-Lockfiles nur", () => {
    const berry = `__metadata:\n  version: 6\n\n"foo@https://registry.npmmirror.com/foo/-/foo-1.0.0.tgz":\n  resolution: "foo@https://registry.npmmirror.com/foo/-/foo-1.0.0.tgz"\n  checksum: abc\n`;
    const root = tree({
      "yarn.lock": berry,
      ".yarnrc.yml": "npmRegistryServer: https://registry.npmmirror.com\n",
    });
    const repair = rewriteRegistryMirrors(root);
    expect(fs.readFileSync(path.join(root, "yarn.lock"), "utf8")).toBe(berry);
    expect(repair.summary.filesChanged).toEqual([".yarnrc.yml"]);
    expect(repair.summary.urlsRewritten).toBe(1);
    expect(repair.summary.unmatched).toBe(2);
    expect(repair.summary.unmatchedUrls).toEqual([
      "https://registry.npmmirror.com/foo/-/foo-1.0.0.tgz",
    ]);
  });

  it("folgt keinen Symlinks", () => {
    const outside = tree({ ".npmrc": "registry=https://registry.nlark.com/\n" });
    const root = tree({});
    fs.symlinkSync(path.join(outside, ".npmrc"), path.join(root, ".npmrc"));
    const repair = rewriteRegistryMirrors(root, { files: [".npmrc"] });
    expect(repair.summary.urlsRewritten).toBe(0);
    expect(fs.readFileSync(path.join(outside, ".npmrc"), "utf8")).toContain("nlark");
  });
});
