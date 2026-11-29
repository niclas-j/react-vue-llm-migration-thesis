# Datasets

Every dataset bundle the experiment configurations reference, as a deterministic
`tar` archive compressed with `zstd -19`. Archives larger than 95 MB are split into
`<id>.tar.zst.part-NN` files; concatenated in order they form `<id>.tar.zst`.
`<id>.sha256` holds the SHA-256 of the whole `.tar.zst`; `datasets.json` lists every
dataset with its parts, sizes and hashes.

| Dataset | Strand | Tasks | Configs | Unpacked | Archive | Parts | Archive SHA-256 |
|---|---|---|---|---|---|---|---|
| `framework-130x2-20261008-v4.7` | framework | 260 | 106 | 222 MB | 12 MB | 1 | `58fef75cdf358941...` |
| `framework-schwer-vorlaeufig-20261008-v3.3` | framework | 164 | 9 | 153 MB | 8 MB | 1 | `a11f86c96c233df0...` |
| `framework-schwer-vorlaeufig-20261008-v3.4` | framework | 164 | 24 | 153 MB | 8 MB | 1 | `e7c430a7bc9d3874...` |
| `framework-schwer-vorlaeufig-20261008-v3.5` | framework | 164 | 51 | 153 MB | 8 MB | 1 | `81ff059b6fd36d83...` |
| `framework-wholelib-vav-20261108-v1` | framework | 8 | 1 | 15 MB | 1 MB | 1 | `0ca85f92f0f4e0d4...` |
| `framework-wholelib-vav-bottomup-20261108-v1` | framework | 1 | 1 | 13 MB | 1 MB | 1 | `db60bb9b4cef96d0...` |
| `versionen-v7-hauptmenge-20261015-v2` | version | 187 | 34 | 610 MB | 318 MB | 4 | `7cd1cc31e9fb2d9d...` |

- `framework-130x2-20261008-v4.7`: Framework migration main set: 130 tasks per direction (React to Vue, Vue to React), each with a sealed, ported test suite.
- `framework-schwer-vorlaeufig-20261008-v3.3`: Framework migration hard set ("schwer" = hard), revision v3.3: 88 React-to-Vue and 76 Vue-to-React tasks with sealed, ported test suites.
- `framework-schwer-vorlaeufig-20261008-v3.4`: Hard set, revision v3.4: v3.3 with resealed tasks (see `repair.json` in the bundle).
- `framework-schwer-vorlaeufig-20261008-v3.5`: Hard set, revision v3.5: v3.4 with resealed tasks (see `repair.json` in the bundle).
- `framework-wholelib-vav-20261108-v1`: Whole-library exploration (appendix): the 8 Vue-to-React tasks of the library vue-audio-visual with sealed, ported test suites.
- `framework-wholelib-vav-bottomup-20261108-v1`: Whole-library exploration, bottom-up step: the useAVMedia task of vue-audio-visual with the shared files useCanvasContext.ts and useProps/utils.ts fixed as given helper modules.
- `versionen-v7-hauptmenge-20261015-v2`: Version migration main set ("versionen" = versions): Vue 2 to Vue 3 and React 17 to React 18 tasks with reference migrations and their test suites.

## Content

A bundle holds `manifest.json` (dataset id, strand, file inventory with per-file
SHA-256), the task corpus under `corpus/` and the dependency inputs (`package.json` and
lockfiles) the dataset image installs. Framework bundles add the frozen tasks under
`seals/` (source closure, the target scaffold the model starts from, the sealed ported
tests); version bundles add the repository snapshots under `workspaces/` and the
eligibility evidence under `eligibility/`. The bundle hash
(`bundleSha256` in `datasets.json`) is computed over the manifest inventory; experiment
configs pin it as `dataset.bundleSha256` (the version-migration configs leave it unset).
The seal metadata and the dependency inputs contain absolute paths of the machine the
datasets were built on (`/home/ubuntu/…`, `/srv/scratch/…`, `/var/tmp/…`); they are kept
because the bundle hashes cover them.

## Unpacking

`run.sh` unpacks a dataset on first use: it checks the archive against `<id>.sha256`,
extracts it to `.cache/datasets/<id>/bundle`, recomputes the bundle hash with the harness
code and compares it with `datasets.json` and the config pin. By hand:

```sh
cat data/<id>.tar.zst* | sha256sum            # compare with data/<id>.sha256
mkdir -p /path/to/bundles && cat data/<id>.tar.zst* | zstd -d | tar -x -C /path/to/bundles
```

## SolidJS transfer tasks

The tasks of the transfer to SolidJS are not dataset bundles, because they ran with a
standalone tool outside the experiment container. The task sources, sealed tests and run
records are in `transfer/solidjs-transfer-runs` (see `transfer/README.md`).

## Third-party code

The tasks contain source files and tests copied from open-source repositories, each at a
pinned commit. `THIRD_PARTY_NOTICES.md` in the repository root lists every repository with
its license and reproduces the license text.
