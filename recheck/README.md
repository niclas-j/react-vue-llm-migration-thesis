# Hidden re-check

The hidden re-check runs a passing solution again, together with extra tests the model never
saw, and counts a pass as lost when an extra test fails. The two archives hold its inputs and
its results for the runs of the exported experiments.

| Archive | Files | Unpacked | Archive | Parts | Archive SHA-256 |
|---|---|---|---|---|---|
| `recheck-extra-tests` | 1885 | 28 MB | 1 MB | 1 | `87f0c3127161c232...` |
| `recheck-results` | 2 | 34 MB | 3 MB | 1 | `ab88652f0b2637c8...` |

- `recheck-extra-tests`: Extra tests of the hidden re-check: the extra-test bundles of the main set and the hard set, the classification of faulty extra tests and the synthesized tests of the version set.
- `recheck-results`: Results of the hidden re-check: every re-check annotation of the runs of the exported experiments (JSON Lines) and the inventory of the re-executed chapter-8 runs.

## Content

`recheck-extra-tests/`:

- `zusatz-nachzug/<set>/beipack/`: extra-test bundles of the framework sets, one folder per
  task with the ported extra-test file and `beipack.json` (task, file, SHA-256, test counts,
  generator and porting provenance). `leicht` is the main set, `schwer` the hard set at
  the earlier v3.1 seals and `schwer-v35` the hard set re-ported against v3.5;
  `leicht-v2` and `schwer-v35-v2` are the later revisions without the extra tests
  classified as faulty.
- `zusatz-nachzug/diagnose/klassifikation.json`,
  `zusatz-{leicht,schwer}-v4/nachpruefung/diagnose/klassifikation.json`: classification of the
  failing extra tests (category, failing control solutions), the basis of the faulty-test
  sensitivity check.
- `test-synthesis/versionen-v7-hauptmenge-20261015-v2/`: synthesized extra tests of the version
  set, one folder per task with the test file and `manifest.json` (status, generator,
  pruning).

`recheck-results/`:

- `annotations.jsonl`: one line per re-check of a run (annotation kind
  `re-exec/test-suites-v1`), with `annotationId`, `createdAt`, `createdBy`,
  `supersedesAnnotationId`, `recordSha256` (the run record), `runId`, `experimentId` and
  `value` (model files, extra tests, outcome of the target suite `og`, the extra-test suite
  `syn` and both together `all`, `executedAt`). A run may carry several re-checks; the
  latest one per `recordSha256` counts, and the thesis reports for the main and the hard set
  the latest re-check executed before 2026-10-28.
- `inventory.out`: inventory of the re-executed chapter-8 runs per arm and replicate.

## Unpacking

Archives larger than 95 MB are split into `<id>.tar.zst.part-NN` files; concatenated in
order they form `<id>.tar.zst`, whose SHA-256 is in `<id>.sha256`. `index.json` lists
every archive with its parts, sizes and hashes.

```sh
cat recheck/<id>.tar.zst* | sha256sum            # compare with recheck/<id>.sha256
mkdir -p /path/to/dir && cat recheck/<id>.tar.zst* | zstd -d | tar -x -C /path/to/dir
```

Local absolute paths of the source machine are replaced by placeholders where they occur in
full: `$MA_DATA_ROOT` (data root), `<repo>` (source repository), `<scratch>` (scratch
storage), `<tmp>` (temporary directory) and `~` (home directory). Strings that the tools
writing the logs truncated can still show the beginning of such a path.
