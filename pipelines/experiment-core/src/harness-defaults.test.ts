import { expect, test } from "vitest";
import {
  DEFAULT_EDIT_MATCHING,
  DEFAULT_RESOLUTION_FEEDBACK,
  HARNESS_DEFAULTS_V1,
  HARNESS_DEFAULTS_V2,
  resolveMigrationStrategy,
} from "./migration-strategy.js";

test("die Bezugswerte gespeicherter task.json bleiben exact und off", () => {
  expect(DEFAULT_EDIT_MATCHING).toBe("exact");
  expect(DEFAULT_RESOLUTION_FEEDBACK).toBe("off");
  expect(HARNESS_DEFAULTS_V1).toEqual({ editMatching: "exact", resolutionFeedback: "off" });
});

test("ohne Schema-Defaults löst der Resolver wie bisher auf", () => {
  expect(resolveMigrationStrategy(undefined)).toEqual(
    resolveMigrationStrategy(undefined, HARNESS_DEFAULTS_V1),
  );
  expect(resolveMigrationStrategy(undefined)).toMatchObject({
    editMatching: "exact",
    resolutionFeedback: "off",
  });
});

test("die v2-Defaults greifen nur, wo das Experiment nichts setzt", () => {
  expect(resolveMigrationStrategy(undefined, HARNESS_DEFAULTS_V2)).toMatchObject({
    editMatching: "tolerant",
    resolutionFeedback: "on",
  });
  expect(
    resolveMigrationStrategy(
      { editMatching: "exact", resolutionFeedback: "off" },
      HARNESS_DEFAULTS_V2,
    ),
  ).toMatchObject({ editMatching: "exact", resolutionFeedback: "off" });
});
