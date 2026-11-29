# Harness-Schicht, immer die oberste: npm-Abhaengigkeiten (Schluessel = Lockfiles), Quellen und
# Provenienz. BASE_IMAGE ist entweder die Laufzeitbasis (Target `harness`, Bauwerkzeug fuer
# Dockerfile.deps und lokale Smokes) oder der Datensatz-Unterbau aus Dockerfile.dataset (Target
# `dataset`, das Messimage). Ein Harness-Wechsel baut so nur diese Schichten neu; Archiv und
# Bundle darunter bleiben per Digest identisch.
ARG BASE_IMAGE=masterarbeit-runtime:local

FROM ${BASE_IMAGE} AS harness

USER root
WORKDIR /app

COPY pipelines/experiment-core/package.json pipelines/experiment-core/package-lock.json \
     pipelines/experiment-core/
COPY pipelines/experiment-container/package.json pipelines/experiment-container/package-lock.json \
     pipelines/experiment-container/
COPY pipelines/extractor/package.json pipelines/extractor/package-lock.json pipelines/extractor/
COPY pipelines/harness/package.json pipelines/harness/package-lock.json pipelines/harness/
COPY pipelines/version-harness/package.json pipelines/version-harness/package-lock.json \
     pipelines/version-harness/

# Der Datensatz-Unterbau setzt NPM_CONFIG_OFFLINE=true fuer die Laeufe; die Installation des
# Harness selbst braucht die Registry.
RUN export NPM_CONFIG_OFFLINE=false \
    && npm ci --prefix pipelines/experiment-core --omit=dev --no-audit --no-fund \
    && npm ci --prefix pipelines/experiment-container --omit=dev --no-audit --no-fund \
    && npm ci --prefix pipelines/extractor --omit=dev --no-audit --no-fund \
    && npm ci --prefix pipelines/harness --omit=dev --no-audit --no-fund \
    && npm ci --prefix pipelines/version-harness --omit=dev --no-audit --no-fund

COPY --chmod=755 pipelines/experiment-core pipelines/experiment-core
COPY --chmod=755 pipelines/experiment-container pipelines/experiment-container
COPY --chmod=755 pipelines/extractor pipelines/extractor
COPY --chmod=755 pipelines/harness pipelines/harness
COPY --chmod=755 pipelines/version-harness pipelines/version-harness
COPY --chmod=755 pipelines/config pipelines/config

ARG HARNESS_GIT_SHA
ARG HARNESS_SOURCE_SHA256
ARG HARNESS_SOURCE_DIRTY=true

LABEL org.opencontainers.image.title="Masterarbeit Experiment Harness" \
      org.opencontainers.image.revision="${HARNESS_GIT_SHA}" \
      de.htwk.masterarbeit.source-sha256="${HARNESS_SOURCE_SHA256}" \
      de.htwk.masterarbeit.source-dirty="${HARNESS_SOURCE_DIRTY}"

ENV HARNESS_GIT_SHA="${HARNESS_GIT_SHA}" \
    HARNESS_SOURCE_SHA256="${HARNESS_SOURCE_SHA256}" \
    HARNESS_SOURCE_DIRTY="${HARNESS_SOURCE_DIRTY}" \
    HOME="/work/home" \
    NPM_CONFIG_CACHE="/work/npm-cache"

USER 10001:10001

# tini als PID 1: Node erntet nur eigene Kinder, verwaiste Enkel blieben dauerhaft Zombies und
# zaehlen gegen pids.max der Cgroup.
ENTRYPOINT ["/usr/bin/tini", "--", \
            "/app/pipelines/experiment-container/node_modules/.bin/tsx", \
            "/app/pipelines/experiment-container/src/cli.ts"]
CMD ["run", "--bundle=/run", "--output=/results", "--work=/work"]

FROM harness AS dataset
CMD ["run-experiment", "--experiment=/experiment", "--dataset=/dataset", "--output=/results", "--work=/work"]
