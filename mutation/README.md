# Mutation analysis

Stryker mutates the model files of every passed run of the main-set experiment and runs the
sealed target tests against them; the same mutation run on the original repository with its own
tests gives the source-side score that the target side is paired with.

| Archive | Files | Unpacked | Archive | Parts | Archive SHA-256 |
|---|---|---|---|---|---|
| `mutation-analysis` | 1325 | 80 MB | 3 MB | 1 | `8d3fffff32e751f6...` |

- `mutation-analysis`: Mutation analysis of the sealed target tests and the original source tests on the main set, for the passed runs of experiment framework130x2v47s243-gpt61sol-main-21: per-task Stryker reports, summaries and the paired comparison.

## Content

Inside `mutation-analysis/hauptmenge-v47-gpt61sol-main21/`:

- `selection.json`: the selected runs per direction; `runs-input.json`: the runs-file entries
  the selection was built from.
- `paired.csv`, `paired.json`: both sides per task side by side; a task is paired when both
  sides are scored. `paired.json` holds the outcome counts and, per direction and scope, both
  sides and the paired difference target minus source with bootstrap intervals.
- `thesis-data.csv`: one long table, one row per scope, direction, side and metric, read by the
  float generator.
- `status-counts.csv`: per side and direction the number of tasks per status class and reason.
- `MANIFEST.json`: tool commit and hash, Node and Stryker/vitest versions, seeds, experiment and
  dataset id, concurrency and counts by status.
- `target/` (sealed target tests on the model files) and `source/` (original source tests on
  the corresponding source files): `prepare/`, `mutate/` and `stryker/` with one result JSON
  per run, named by run id (`stryker/` holds the full Stryker JSON report with every mutant),
  `summary.csv` (one row per task: status, reason, mutant counts and scores overall, for the
  entry file and the closure rest), `by_mutator.csv` (per direction and mutator),
  `aggregate.json` (status classes and pooled and mean scores with intervals per direction and
  scope) and `survivors.jsonl` (the surviving mutants).

Mutation score = (killed + timeout) / (killed + timeout + survived + no coverage). Some names are
German: `hauptmenge` = main set.

## Unpacking

Archives larger than 95 MB are split into `<id>.tar.zst.part-NN` files; concatenated in
order they form `<id>.tar.zst`, whose SHA-256 is in `<id>.sha256`. `index.json` lists
every archive with its parts, sizes and hashes.

```sh
cat mutation/<id>.tar.zst* | sha256sum            # compare with mutation/<id>.sha256
mkdir -p /path/to/dir && cat mutation/<id>.tar.zst* | zstd -d | tar -x -C /path/to/dir
```

Local absolute paths of the source machine are replaced by placeholders where they occur in
full: `$MA_DATA_ROOT` (data root), `<repo>` (source repository), `<scratch>` (scratch
storage), `<tmp>` (temporary directory) and `~` (home directory). Strings that the tools
writing the logs truncated can still show the beginning of such a path.
