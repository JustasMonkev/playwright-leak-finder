import os from "node:os";
import { describe, expect, it } from "vitest";
import { PlaywrightRunner } from "playwright-leak-finder";

// A cwd with no @playwright/test to resolve: rejected arguments throw before
// anything spawns, and accepted ones get as far as resolving the CLI.
const runner = new PlaywrightRunner({ cwd: os.tmpdir() });

describe("forwarded argument validation", () => {
  it.each([
    ["--workers=2"],
    ["--workers", "2"],
    ["-j", "2"],
    ["-j2"],
    ["-xj2"],
    ["--reporter=list"],
    ["--max-failures=3"],
    ["-x"],
    ["--list"],
    ["--retries=1"],
    ["--shard=1/2"],
    ["--repeat-each=3"],
    ["--last-failed"],
    ["--last-failed-file=.last-run.json"],
    ["--ui"],
    ["--ui-host=127.0.0.1"],
    ["--ui-port=9323"],
    ["--debug"],
  ])("rejects reserved argument %j", async (...args) => {
    await expect(runner.run({ passthroughArgs: args })).rejects.toThrow(
      /leak finder controls/,
    );
  });

  it.each([
    ["demo.spec.ts"],
    ["--headed", "demo.spec.ts"],
  ])("rejects positional filter in %j", async (...args) => {
    await expect(runner.run({ passthroughArgs: args })).rejects.toThrow(
      /widening every step/,
    );
  });

  it.each([
    ["--config", "demo"],
    ["--add-reporter", "dot"],
    ["--project", "chromium"],
    ["--headed"],
  ])("accepts %j without mistaking option values for positional filters", (...args) => {
    return expect(runner.run({ passthroughArgs: args })).rejects.toThrow(
      "Could not resolve @playwright/test",
    );
  });
});
