# Interne Eligibility-Performance-Evaluation

Diese Evaluation vergleicht die bisherige sequenzielle Repository-Qualifikation mit der
methodisch äquivalenten Batchausführung. Beide Varianten erhalten dieselben synthetischen
Before-/After-Bäume, Symbole und Testorakel.

Geprüft werden:

- identische Eligibility-Klassifikation je Symbol,
- identische Gold-/Baseline-Passzustände und Testzahlen,
- identische statische und dynamische Symbolmerkmale,
- Wandzeit, Durchsatz, Runner-Aufrufe, Eligibility-Worker, Vollmaterialisierungen und
  inkrementelle Baum-Resets.

Ausführung:

```bash
cd pipelines/version-harness
npm run perf:eligibility
```

Das Ergebnis wird unter
`${MA_DATA_ROOT}/benchmarks/version-harness/eligibility/latest.json` gespeichert. Der Benchmark
verwendet ausschließlich lokale Fake-Runner und erzeugt keine externen Requests.

## Reale Tekton-Regressionsmessung

Die reale Messung qualifiziert exakt `tektoncd/dashboard` erneut, vergleicht die
Symbolklassifikationen mit dem vorherigen Zustand und entsorgt anschließend alle reproduzierbaren
Arbeitsbäume:

```bash
cd pipelines/version-harness
npm run perf:tekton
```

Ergebnis und vollständiges Laufprotokoll landen unter
`${MA_DATA_ROOT}/benchmarks/version-harness/tekton/`.

Die normale Corpus-Qualifikation erhebt keine dynamische Coverage. Für eine gezielte,
nachgelagerte Enrichment-Ausführung auf bereits ausgewählten Repositories steht dem Batch
`--collect-coverage` zur Verfügung; dabei wird Coverage nur für Symbole ausgeführt, deren
Baseline-Gate sie bereits als `eligible` klassifiziert hat.

## Experiment-Runtime

Der lokale Benchmark vergleicht die frühere Vollmaterialisierung pro Task mit festen,
inkrementell zurückgesetzten Worker-Arbeitsbereichen. Er prüft dabei zusätzlich, dass beide
Varianten dieselben beobachteten Dateien erzeugen:

```bash
cd pipelines/version-harness
npm run perf:experiment-runtime
```

Das Ergebnis wird unter
`${MA_DATA_ROOT}/benchmarks/version-harness/experiment-runtime/latest.json` gespeichert.
