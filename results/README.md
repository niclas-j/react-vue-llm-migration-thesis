# Result bundles

The raw results of every experiment under `configs/`: one result bundle per experiment, exactly
as the harness wrote it and the thesis analysis ingested it, as a deterministic `tar` archive
compressed with `zstd -19`. Archives larger than 95 MB are split into
`<experiment id>.tar.zst.part-NN` files; concatenated in order they form the archive.
`<group>/<experiment id>.sha256` holds the SHA-256 of the whole archive. The experiment id is
`<name>-<first 12 hex digits of the config SHA-256>`, the id `run.sh` prints for the unchanged
config. An experiment exported in several groups is stored once, under its first group;
`index.json` lists all its groups.

| Group | Experiments | Runs | Passed | Not evaluable | Archives |
|---|---|---|---|---|---|
| app-whole-library | 2 | 27 | 27 | 0 | 0 MB |
| ch7-prestudies | 114 | 11711 | 9583 | 76 | 377 MB |
| ch8-ablation | 47 | 6327 | 4872 | 77 | 202 MB |
| ch8-hard-set | 21 | 2369 | 2069 | 16 | 115 MB |
| ch8-main-set | 22 | 4620 | 4158 | 10 | 129 MB |
| ch8-version-migrations | 14 | 2618 | 2445 | 1 | 74 MB |

`index.json` lists per experiment: name, experiment id, groups, dataset, the hash of its
`result-manifest.json` (`resultManifestSha256`), the harness commit it ran on, the counts of
runs, distinct tasks, passed and not-evaluable runs as recorded (before replacements and
exclusions), and the archive parts with sizes and the archive SHA-256.

The harness commit recorded in the bundles (`harnessGitSha`) and the source revision named
in the commit message of the package snapshot refer to commits of the author's source
repository, which is not public.

## Content of a bundle

- `result-manifest.json`: experiment id, dataset, status, harness commit and the SHA-256 of every
  file in the bundle; ingestion rejects a bundle whose files do not match.
- `bundle/`: the run bundle the container executed (migration plan, task inputs, the
  experiment config and prompt).
- `runs/<experiment id>/r<replicate>/<task id>/`: one directory per run with `run-result.json`
  (outcome, terminal state, rounds, test results, budgets, token counts and the metadata of every
  model call), `run-log.txt`, `prompt.txt`, `artifacts/` (the conversation transcript, source
  and migrated code, the executed tests, per-round outputs) and `raw/llm/` (each provider request
  and response body).

## Result store

`./results.sh build-db` checks each archive against its `.sha256`, unpacks it and ingests it
with the harness code into an SQLite result store (default `.cache/results.sqlite`), the same
store the thesis analysis reads. Ingestion verifies every file hash of the bundle and that the
bundle belongs to its config under `configs/` (`--expect-config`). Already ingested experiments
are skipped, so the command can be repeated or restricted:

```sh
./results.sh build-db                                  # every experiment (about 30 s each)
./results.sh build-db ch8-main-set                     # one group
./results.sh build-db framework130x2v47s243-gpt61sol-main-21
./results.sh summary ch8-main-set                      # pass rates as the thesis reports them
```

By default only the database is kept; `--keep-artifacts` also keeps the content-addressed artifact
store (transcripts, code, test output) next to it, which takes about 130 MB per experiment.

## Replacement runs

Some runs were lost to provider or infrastructure failures and repeated in a follow-up
experiment. `configs/replacements.json` names per entry the `original` experiment, the `ersatz`
(replacement) experiment and the `tasks` whose run in the original is replaced by the run of the
replacement. `results.sh summary` applies the entries: per task it takes the active run of the
original (runs the harness superseded within an experiment are dropped) and, for a listed task,
the active run of the replacement instead, resolving chains of replacements. The replacement
experiments ship as bundles of their own.

## Excluded tasks

`excluded-tasks.json` lists the tasks the thesis drops from every denominator as dataset
defects: tasks whose sealed tests no faithful migration can pass (missing snapshot references,
provisioning gaps of the test environment, invalid or unsatisfiable test ports). A run is
excluded when its task is listed in a defect whose dataset patterns (SQL `LIKE`, `null` = every
dataset) match the run's dataset id, unless an exception for the task matches. The bundles still
contain these runs; `results.sh summary` drops them and reports how many.

- `snapshot-reference-missing` (15 task(s)): Snapshot assertions without a stored .snap reference; the tests cannot pass in any arm.
- `harness-provisioning` (1 task(s)): Workspace initialization overwrote the sealed target or left a stub with the old extension; the model output was never loaded or the typecheck failed before any test.
- `harness-provisioning-fw50` (1 task(s), datasets `framework-50x2-%`): Workspace initialization overwrote the sealed target on the fw50 datasets only; the task passes on other datasets.
- `test-scaffold-mock-reset` (1 task(s)): A module-wide spy without mock reset in the target test scaffold; call-count assertions contradict each other (at most 10 of 13 tests can pass).
- `reference-feature-change` (1 task(s)): Version task whose reference commit contains non-migration behaviour changes checked by the test oracle (at most 5 of 7 tests can pass).
- `e2e-only-specs` (3 task(s)): Target tests are end-to-end specs only (Playwright/Cypress), which the harness's unit test runner cannot execute.
- `test-port-invalid` (3 task(s)): The ported test code does not reproduce the original test setup (mock server, fake clock, router) and could not be resealed without a new port.
- `test-port-unsatisfiable` (6 task(s)): The ported tests contain assertions that cannot hold in the target framework or under jsdom (React ref as Vue attribute, empty-container assertion, colour literal against normalized rgb(), vi.mock factory without a needed export).
- `snapshot-reference-helper` (2 task(s)): The snapshot assertion sits in a migrated test helper (createSnapshotTest) without a .snap reference; the tests cannot pass in any arm.
- `browser-layout-tests` (1 task(s)): The tests measure real layout sizes (ResizeObserver) in Vitest browser mode; they cannot pass under jsdom.
- `test-port-private-contract` (3 task(s)): The ported test provides its own replacement store keyed by a test-local symbol or a locally rebuilt store, or calls a provide contract without a provider; a faithful migration cannot share that contract.
- `test-port-store-spy` (1 task(s), datasets `framework-130x2-________-v1`, `framework-130x2-________-v2`, `framework-130x2-________-v3`, `framework-130x2-________-v4`, `framework-130x2-________-v4.1`, `framework-130x2-________-v4.2`, `framework-130x2-________-v4.3`, `framework-130x2-________-v4.4`, `framework-130x2-________-v4.5`): The test environment pinned happy-dom 15 and the ported test applied spy matchers to a store action without a spy; resealed from dataset version 4.6 on.
- `harness-provisioning-hard-v3` (1 task(s), datasets `framework-schwer-vorlaeufig-20261008-v3.%`): Hard-set task whose test environment is incomplete in the workspace: fixtures behind require.context are missing (Recipe).
- `harness-provisioning-hard-v35` (1 task(s), datasets `framework-schwer-vorlaeufig-20261008-v3.%`): Hard-set task whose test environment is incomplete in the workspace: fixtures behind require.context are missing (Favorites).
- `test-port-invalid-hard-v3` (4 task(s), datasets `framework-schwer-vorlaeufig-20261008-v3.%`): Hard-set tasks whose ported tests do not reproduce the original: injected values without a provider, calls of non-existent exports, contradictory expectations.
- `test-port-unsatisfiable-hard-v3` (2 task(s), datasets `framework-schwer-vorlaeufig-20261008-v3.%`): Hard-set tasks whose ported tests contain assertions that cannot hold in the target framework (component ref as inner element, renderer internals of a custom renderer).
- `harness-provisioning-setup-file` (1 task(s), datasets `framework-schwer-vorlaeufig-20261008-v3.%`, `framework-130x2-%`): The test setup file was not transferred into the workspace; fixture libraries return empty values the assertions rely on.
- `harness-provisioning-main-set` (2 task(s), datasets `framework-130x2-%`): Main-set tasks whose test environment is incomplete in the workspace: a setup file with the broker mock was not transferred, a peer dependency of a needed library is not installed.
- `test-port-invalid-main-set` (3 task(s), datasets `framework-130x2-%`): Main-set tasks whose ported tests do not reproduce the original: props merged instead of replaced, a render without the prop the original sets, queries that cannot hit the root element.
- `test-port-unsatisfiable-main-set` (4 task(s), datasets `framework-130x2-%`): Main-set tasks whose ported tests contain assertions that cannot hold in the target framework or under jsdom (Vue placeholder comment from the React renderer, undefined instead of null, colour literal against normalized rgb()).

The pass rate of the thesis is passed runs over the kept runs; not-evaluable runs (the harness
could not judge the migration, for example because the provider failed) stay in the denominator.

## Redactions

None. The bundles are byte-identical to the ones the thesis analysis ingested, so the file hashes
in `result-manifest.json` and the record hashes of the result store still match. They were
scanned for credentials before publication: the provider requests under `raw/llm/` hold the
request body only, without headers, API keys or endpoint URLs. What the bundles do contain:

- absolute paths of the machine that prepared the datasets and ran the experiments (provenance
  of the frozen test seals in `task.json` and `run-result.json`, working directories);
- source code, tests and documentation of the open-source repositories the tasks come from,
  including their author e-mail addresses and test fixtures (one of them a fake GitHub token,
  `ghp_abcdefghijklmnopqrstuvwxyz1234567890`); `THIRD_PARTY_NOTICES.md` lists their licenses;
- the model outputs, which quote and rewrite that code.
