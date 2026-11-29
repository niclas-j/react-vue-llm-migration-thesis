# Transfer to SolidJS

The results of applying the procedure to SolidJS as a third framework, in all four directions
between SolidJS and React or Vue, with the same model and configuration as the main studies
(gpt-6-luna). The tasks were ported, sealed and migrated by a local tool outside the
experiment container with reduced porting gates, so there are no result bundles:
`solidjs-transfer` holds the per-task outcomes and tables the thesis reports, and
`solidjs-transfer-runs` the run records of the local tool behind them. The tool itself
(`pipelines/tools/fw-generalize/` in the source repository of the thesis) is not part of this
package; the archives document its inputs, prompts and outputs.

| Archive | Files | Unpacked | Archive | Parts | Archive SHA-256 |
|---|---|---|---|---|---|
| `solidjs-transfer` | 18 | 0 MB | 0 MB | 1 | `6c4c90257db93756...` |
| `solidjs-transfer-runs` | 27908 | 210 MB | 6 MB | 1 | `9a90325ee936e59b...` |

- `solidjs-transfer`: Results of the transfer of the procedure to SolidJS: per-task outcomes, tables and triage of the four directions between SolidJS and React or Vue and their hidden re-check.
- `solidjs-transfer-runs`: Run records of the transfer to SolidJS: prompts, transcripts, raw responses, call records, results and migrated workspaces of every porting and migration run, the extraction and selection records of the SolidJS source tasks and the hidden re-check; tasks from SolidJS repositories without a permissive license as metadata only.

## Content

Inside `solidjs-transfer/`:

- `react-solid/`: React to SolidJS on a stratified sample of the React to Vue tasks of the
  main set: `results.json` (per task the test porting, the three SolidJS migration runs and
  the three React to Vue runs of the main studies on the same task), `tables.md`,
  `sample.md` (sampling rule and drawn tasks), `triage.json` (judgement of the failing
  tasks) and `README.md` (design, deviations from the procedure and limits, written for the
  first 40 tasks of the sample).
- `vue-solid/`: Vue to SolidJS on a stratified sample of the Vue to React tasks of the main
  set, with the same files except `README.md`.
- `solid-react/`, `solid-vue/`: SolidJS to React and SolidJS to Vue on tasks drawn from
  SolidJS repositories: `results.json`, `tables.md`, `triage.json`; `solid-react/manifest.json`
  holds the scan, the verified pool and the draw of the SolidJS source tasks, which both
  directions share.
- `recheck/`: hidden re-check of all four directions with extra tests the model never saw:
  `results.json` (per direction and subset the visible pass, the pass with extra tests and
  the lost share, per task the counts; `solidSynth` the extra-test synthesis for the SolidJS
  source tasks) and `tables.md`.

In `react-solid/` and `vue-solid/` the task ids keep the suffix of the main-set task they
were drawn from (`__react-to-vue`, `__vue-to-react`). Some names are German: `stufe` =
granularity level, `Zusatztests` = extra tests.

Inside `solidjs-transfer-runs/`:

- `react-solid/`, `vue-solid/`, `solid-react/`, `solid-vue/`: one folder per direction with
  `port-work/<task>/` (porting of the source tests to the target framework: `port-result.json`
  with the gate outcome per round, `llm-calls.json`, the raw responses `response-NN.txt`, the
  request and response payloads under `llm/` and the porting workspace `ws/`),
  `seals/<task>/` (the sealed ported tests and `seal.json` with their hashes and gates),
  `runs/<task>/r<n>/` (one migration run per repetition: the system prompt `system.txt` and
  the first user prompt `initial.txt`, the raw response of every round under `rounds/`, the
  request and response payloads under `llm/`, the call records `llm-calls.json` with tokens,
  timings and retries, `result.json` with the checks and the outcome of every round, and the
  migrated workspace `ws/` with the test report) and `logs/` (driver logs per task and run).
  `react-solid/` and `vue-solid/` add `sample.json`, the stratified draw from the main set;
  their runs also hold `conversation-transcript.json` and the model files under `result/`.
- `solid-source/`: extraction and selection of the SolidJS source tasks: `pool/<task>/` (every
  verified candidate with its source closure, tests, entry and dependency records),
  `bundles/<task>/` (the drawn tasks, in the same layout), `new-tasks.txt` (the tasks the
  ecosystem extension added) and `logs/`. Both SolidJS source directions reuse three
  extraction and selection records: `verified-pool.json` (the verified pool),
  `manifest.json` (scan and draw) and `ecosystem-verify.json` (the admission of tasks that
  use packages bound to SolidJS, with the package lookup `solid-bound-cache.json`).
  `repos.csv` lists every SolidJS source repository with commit, license (`spdx`,
  `license_file`), `redistribute`, the number of drawn tasks and whether its tasks are
  included in `full` or as `metadata-only`; the commits are the heads of the shallow clones
  on the collection date. `THIRD_PARTY_NOTICES.md` reproduces the license texts of the
  repositories included in full.
- `recheck/<direction>/`: the hidden re-check: `ports/<task>/` (extra tests ported to the
  target, `port.json`, payloads under `llm/`) and `exec/<task>/r<n>.json` (outcome of the
  model files of run `r<n>` against the extra tests); `recheck/solid-src-synth/<task>/` holds
  the extra tests synthesized for the SolidJS source tasks with their `manifest.json`.

The prompts and responses are in German, as sent to the model. Tasks whose source repository
has no permissive license (`redistribute` = `no` in `solid-source/repos.csv`) are included
as metadata only: their task folders keep the records with identifiers, paths, hashes,
counts, timings, token usage and outcomes, fields that quote compiler or test output are
replaced by `{"withheld": true, "sha256": …, "bytes": …}`, and `WITHHELD.json` lists every
omitted file (path, size, SHA-256) and every reduced field with the reason. The React and Vue
source tasks are main-set tasks, included in full; their repositories are listed in
`THIRD_PARTY_NOTICES.md` in the repository root. The numbers the thesis reports are
computed from `solidjs-transfer` (`results.json`, `triage.json`), not from these records.

## Unpacking

Archives larger than 95 MB are split into `<id>.tar.zst.part-NN` files; concatenated in
order they form `<id>.tar.zst`, whose SHA-256 is in `<id>.sha256`. `index.json` lists
every archive with its parts, sizes and hashes.

```sh
cat transfer/<id>.tar.zst* | sha256sum            # compare with transfer/<id>.sha256
mkdir -p /path/to/dir && cat transfer/<id>.tar.zst* | zstd -d | tar -x -C /path/to/dir
```

Local absolute paths of the source machine are replaced by placeholders where they occur in
full: `$MA_DATA_ROOT` (data root), `<repo>` (source repository), `<scratch>` (scratch
storage), `<tmp>` (temporary directory) and `~` (home directory). Strings that the tools
writing the logs truncated can still show the beginning of such a path.
