import assert from "node:assert/strict";
import { test } from "vitest";
import { parseShard, shardByRepository, taskIdFor } from "./task-id.js";

test("the task id matches the version-strand task compiler", () => {
  assert.equal(
    taskIdFor(
      "FortAwesome/vue-fontawesome",
      "S2:src/components/FontAwesomeIcon.js#FontAwesomeIcon",
    ),
    "FortAwesome_vue-fontawesome__S2_src_components_FontAwesomeIcon.js_FontAwesomeIcon",
  );
});

test("shards partition the tasks and keep each repository in one shard", () => {
  const items = ["a", "a", "a", "b", "b", "c", "d"].map((repo, index) => ({ repo, index }));
  const shards = [1, 2, 3].map((index) =>
    shardByRepository(items, (item) => item.repo, { index, count: 3 }),
  );
  assert.deepEqual(
    shards
      .flat()
      .map((item) => item.index)
      .sort(),
    items.map((item) => item.index),
  );
  for (const repo of ["a", "b", "c", "d"]) {
    assert.equal(shards.filter((shard) => shard.some((item) => item.repo === repo)).length, 1);
  }
  assert.deepEqual(
    shards.map((shard) => shard.length),
    [3, 2, 2],
  );
});

test("parseShard rejects malformed values", () => {
  assert.deepEqual(parseShard("2/3"), { index: 2, count: 3 });
  assert.throws(() => parseShard("0/3"));
  assert.throws(() => parseShard("4/3"));
  assert.throws(() => parseShard("1-3"));
});
