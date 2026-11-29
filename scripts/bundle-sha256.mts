// Verifies a dataset bundle against its file inventory with the harness code and prints its
// content hash (`datasetBundleSha256`, the value `dataset.bundleSha256` in experiment.json pins).
// Usage: tsx bundle-sha256.mts <repo root> <bundle dir>
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const [repoRoot, bundleDir] = process.argv.slice(2);
if (!repoRoot || !bundleDir) {
  process.stderr.write("usage: bundle-sha256.mts <repo root> <bundle dir>\n");
  process.exit(2);
}
const module = path.join(repoRoot, "pipelines", "experiment-core", "src", "dataset-bundle.ts");
const { verifyDatasetBundle } = (await import(pathToFileURL(module).href)) as {
  verifyDatasetBundle: (root: string) => {
    datasetId: string;
    strand: string;
    datasetBundleSha256: string;
    corpus: { taskCount: number };
  };
};
const manifest = verifyDatasetBundle(path.resolve(bundleDir));
process.stdout.write(
  JSON.stringify({
    datasetId: manifest.datasetId,
    strand: manifest.strand,
    taskCount: manifest.corpus.taskCount,
    bundleSha256: manifest.datasetBundleSha256,
  }) + "\n",
);
