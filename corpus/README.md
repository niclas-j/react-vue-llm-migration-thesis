# Corpus funnel

The records from which the thesis counts the candidates, the eligible symbols, the porting
and sealing outcomes and the tasks of the framework sets and the version set. The archive
keeps the paths relative to the data root of the source machine; the dataset bundles
under `outbox/dataset-bundles/` that the same counts read are in `data/`.

| Archive | Files | Unpacked | Archive | Parts | Archive SHA-256 |
|---|---|---|---|---|---|
| `corpus-funnel` | 40925 | 615 MB | 15 MB | 1 | `7c78a90962469009...` |

- `corpus-funnel`: Candidate, eligibility, porting and sealing records behind the corpus funnel of the framework sets and the version set, with the subset file and the version-set draw.

## Content

Inside `corpus-funnel/`:

- `decisions/candidates/{deep-check-runde3-v2,vue-to-react-v1}/<repo>/`: qualification index
  per candidate repository: `qualification.json` (repository checks), `symbols-verified.json`
  (extracted symbols with their direct tests) and `eligibility/*.json` (eligibility evidence
  per symbol: test run, source tests, duplicate check, size corridor). React to Vue and Vue to
  React respectively.
- `work/framework-prepare-gates-v4/<direction>/`: `prepare-state.json` and
  `bundles/<task>/port-result.json`, the outcome of every test-porting attempt.
- `decisions/candidates/sealed-gates-v4/<task>/meta.json`: the sealed tasks with their porting
  provenance.
- `decisions/candidates/version-migrations/{vue-2-to-3,react-17-to-18}/`: qualification and
  eligibility summaries and the eligibility evidence per symbol of the version strand.
- `outbox/datasets/framework-130x2-20260923-v3/teilmenge-n65.json`: the representative subset.
- `outbox/datasets/versionen-v7-hauptmenge-20261015-v2/{corpus,inventory}.json` and
  `orchestrator/versionsstrang/hauptmenge-v7-2026-10-15/{draw,gold-check,gold-check-v2-context-files}.json`:
  inventory, draw and gold check of the version set.

Some folder and field names are German: `runde` = round, `teilmenge` = subset,
`hauptmenge` = main set, `versionen` = versions, `versionsstrang` = version strand.

## Unpacking

Archives larger than 95 MB are split into `<id>.tar.zst.part-NN` files; concatenated in
order they form `<id>.tar.zst`, whose SHA-256 is in `<id>.sha256`. `index.json` lists
every archive with its parts, sizes and hashes.

```sh
cat corpus/<id>.tar.zst* | sha256sum            # compare with corpus/<id>.sha256
mkdir -p /path/to/dir && cat corpus/<id>.tar.zst* | zstd -d | tar -x -C /path/to/dir
```

Local absolute paths of the source machine are replaced by placeholders where they occur in
full: `$MA_DATA_ROOT` (data root), `<repo>` (source repository), `<scratch>` (scratch
storage), `<tmp>` (temporary directory) and `~` (home directory). Strings that the tools
writing the logs truncated can still show the beginning of such a path.
