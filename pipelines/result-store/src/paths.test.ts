import { describe, expect, test } from "vitest";
import { artifactRelativePath, resultStorePaths } from "./paths";

describe("Result-Store-Pfade", () => {
  test("liegen vollständig unter der expliziten Datenwurzel", () => {
    const paths = resultStorePaths("/tmp/masterarbeit-test-data");
    expect(paths.database).toBe("/tmp/masterarbeit-test-data/db/results.sqlite");
    expect(paths.artifacts).toBe("/tmp/masterarbeit-test-data/artifacts/sha256");
    expect(paths.outbox).toBe("/tmp/masterarbeit-test-data/outbox");
    expect(paths.checkpoints).toBe("/tmp/masterarbeit-test-data/checkpoints");
    expect(paths.receipts).toBe("/tmp/masterarbeit-test-data/receipts");
  });

  test("verteilt SHA-256-Objekte auf zwei Verzeichnisebenen", () => {
    const sha = "aabb" + "0".repeat(60);
    expect(artifactRelativePath(sha)).toBe(`aa/bb/${sha}`);
  });
});
