import assert from "node:assert/strict";
import { test } from "vitest";
import { yarnMirrorRecovery } from "./registry-recovery.js";

test("plant Mirror-Retry nur mit Lockfile-Integrity und konkretem 404", () => {
  const lock = `"@runcitadel/sdk@^0.3.3":
  version "0.3.3"
  resolved "https://registry.yarnpkg.com/@runcitadel/sdk/-/sdk-0.3.3.tgz#abc"
  integrity sha512-CRUMowUMgWc6cN2Zk/ZkjvKnuKjmSWbT8b4wy2LOGbkPiHSAeb9iodVLu0ulJMGi/iYoVSH716mEiku+Y81wzg==
`;
  const output =
    'error Error: https://registry.yarnpkg.com/@runcitadel/sdk/-/sdk-0.3.3.tgz: Request failed "404 Not Found"';
  assert.deepEqual(yarnMirrorRecovery(lock, output), {
    originalUrl: "https://registry.yarnpkg.com/@runcitadel/sdk/-/sdk-0.3.3.tgz",
    mirrorUrl: "https://registry.npmmirror.com/@runcitadel/sdk/-/sdk-0.3.3.tgz",
    sha512:
      "CRUMowUMgWc6cN2Zk/ZkjvKnuKjmSWbT8b4wy2LOGbkPiHSAeb9iodVLu0ulJMGi/iYoVSH716mEiku+Y81wzg==",
  });
  assert.equal(yarnMirrorRecovery(lock, output.replace("404 Not Found", "500")), null);
  assert.equal(yarnMirrorRecovery(lock.replace(/  integrity.*\n/, ""), output), null);
});
