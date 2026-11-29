# react-vue-llm-migration-thesis

Replication package for the master's thesis "Empirische Evaluation LLM-gestützter Migration
zwischen komponentenbasierten Web-UI-Frameworks" (HTWK Leipzig, 2026).

## Overview

The thesis evaluates how reliably large language models migrate TypeScript front-end code between
React and Vue, and between major versions of the same framework (Vue 2 to 3, React 17 to 18). Each
task consists of a component, hook or module to be migrated. A migration is accepted if it passes
the sealed test suite of the task and a type check. Both run in a container that pins the dataset,
the harness and all dependencies.

This package contains:

- the harness source code,
- the configuration and the raw results of every experiment reported in the thesis,
- the data underlying the figures and tables of the thesis.

## Prerequisites

- Docker, usable without `sudo`
- 10 GB of free disk space
- A git clone of this repository, or the unpacked Zenodo archive

The package has been tested on Linux.

The scripts run inside a toolbox container, which is built on first use. To run them with the tools
installed on the host instead, set `REPLICATION_HOST=1`. This requires Node.js 24 or later, npm,
Bun, `jq`, `zstd` and `git` (see `scripts/Dockerfile.toolbox`).

## Verification without model access

The following steps require no API key. Run all commands from the repository root.

1. Replay five recorded runs. The harness executes the type check and the sealed tests; the model
   responses are read from the recording.

   ```sh
   ./run.sh configs/ch8-main-set/framework130x2v47s243-gpt61sol-main-21 --replay --limit=5
   ```

   Expected output: `REPLAY AGREES: 5/5 runs reproduce the recorded outcome`

2. Validate two tasks of the dataset. The sealed tests must fail on the unmodified scaffold that
   the model receives as its starting point.

   ```sh
   ./run.sh configs/ch8-main-set/framework130x2v47s243-gpt61sol-main-21 --limit=2 --gold-check
   ```

   Expected output: `2 tasks, 2 red`

3. Recompute the pass rates of the model comparison from the raw result bundles.

   ```sh
   ./results.sh build-db ch8-main-set
   ./results.sh summary ch8-main-set
   ```

   Expected output: one line per experiment with the columns `kept`, `pass` and `rate`;
   `framework130x2v47s243-gpt61sol-main-21-…` shows 231 of 232

Each step takes approximately two minutes on a 12-core machine. The first step also installs the
npm dependencies and builds the container images. Output is written to `runs/` and `.cache/`.

## Running an experiment

```sh
./run.sh configs/ch8-main-set/framework130x2v47s243-gpt61sol-main-21 --limit=5
```

Each experiment is defined by a directory `configs/<group>/<experiment>/`; `configs/README.md`
lists all experiments. The field `treatment.provider` of the configuration determines the required
environment variables:

| Provider | Environment variables |
|---|---|
| `openai-compatible` | `OPENAI_BASE_URL` (ending in `/v1`), `OPENAI_API_KEY` |
| `anthropic` | `ANTHROPIC_API_KEY` |
| `openrouter` | `OPENROUTER_API_KEY` |

The open-weight models were served by a self-hosted vLLM server. Any OpenAI-compatible endpoint
that serves the model named in `treatment.model` can be used instead.

`run.sh` accepts the options `--tasks`, `--limit`, `--gold-check`, `--replay`, `--out`,
`--concurrency`, `--allow-dirty` and `--dry-run`. Run `./run.sh --help` for their description.

All container images are built locally. Only public base images and packages from public
registries are downloaded.

### Notes

- **Disk space.** The dataset image of a complete framework experiment requires 3 GB. The
  version-migration experiments (`configs/ch8-version-migrations/`) require 60 GB of free disk
  space during the build and 11 GB for the image, because the image contains the installed
  dependencies of every repository snapshot.
- **Gold check.** For a version-migration dataset, `--gold-check` runs the reference migration
  (expected to pass), the unmigrated baseline (expected to fail) and the type check. Framework
  datasets contain no reference implementation; the check therefore runs the sealed tests against
  the unmodified scaffold.
- **Replay.** `--replay` supports runs with a complete recording: round-based solver with a repair
  conversation, and no truncated or failed model call. `run.sh` lists the tasks that are skipped.
  The replay reports a divergence if a round ends differently than recorded, and exits with a
  non-zero status if a run does not reproduce the recorded outcome.
- **Sampling temperature.** `tuning.temperature` was applied only to the open-weight models. The
  OpenAI and Anthropic models ran with the default temperature of the provider, because the value
  was not transmitted to these providers. A run that transmits it deviates from the thesis.
- **Runs from the Zenodo archive.** Outside a git clone, `run.sh` creates a local git repository
  with a single commit of the source code. Runs record this commit instead of the commit of the
  GitHub snapshot.

## Repository contents

| Path | Content |
|---|---|
| `pipelines/` | Harness source code: container entry point, framework and version harness, task extraction, result store, model catalogue |
| `configs/` | One directory per experiment, grouped by thesis chapter. `replacements.json` lists the runs that replace runs lost to infrastructure failures. |
| `data/` | Dataset bundles with checksums (`data/README.md`) |
| `results/` | Result bundle of every experiment, byte-identical to the bundles used in the thesis: outcome, rounds, test results, conversation, migrated code and raw model responses (`results/README.md`) |
| `recheck/` | Additional tests and results of the hidden re-check (`recheck/README.md`) |
| `corpus/` | Candidate, eligibility and sealing records of the task selection (`corpus/README.md`) |
| `mutation/` | Mutation analysis of the target tests and source tests (`mutation/README.md`) |
| `transfer/` | Results and run records of the transfer to SolidJS (`transfer/README.md`) |
| `run.sh`, `results.sh`, `scripts/` | Experiment runner, result summary and helper scripts |

`results.sh summary` applies the replacement runs, excludes the tasks listed in
`results/excluded-tasks.json` (dataset defects that no correct migration can pass) and counts runs
that could not be evaluated as failed.

## Citation

Cite the archived release of this package on Zenodo, DOI [10.5281/zenodo.24658106](https://doi.org/10.5281/zenodo.24658106). `CITATION.cff` holds the citation metadata.

## License

- Harness source code and scripts: MIT License (see `LICENSE`).
- Datasets, results and records created for the thesis (`data/`, `results/`, `recheck/`,
  `corpus/`, `mutation/`, `transfer/`):
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- Third-party task code and tests remain under their original licenses.
  `THIRD_PARTY_NOTICES.md` lists each source repository with its pinned commit and license text.
  The SolidJS transfer tasks are documented by a separate repository table and license notices in
  the transfer archive. Tasks from repositories without a permissive license are included there as
  metadata only.
