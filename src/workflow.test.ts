import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runPullThePlugDemo } from "./cli-tools.js";

describe("pull-the-plug crash recovery", () => {
  it("kills child with SIGKILL mid-update and resumes without repeating scan or finished package", async () => {
    const result = await runPullThePlugDemo();
    assert.equal(result.resumed, true);
    assert.equal(result.scanCalls, 1);
    assert.equal(result.alphaCalls, 1);
    assert.ok(result.betaCalls >= 2, `expected beta-lib to resume after SIGKILL, got ${result.betaCalls}`);
  });
});
