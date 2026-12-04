import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { PlaywrightRunner } from "playwright-leak-finder";
import { createProject, repoRoot, runCli } from "./e2e-helpers";

describe("PlaywrightRunner against real Playwright suites", () => {
  let fixtureDir: string;

  beforeEach(async () => {
    fixtureDir = await createProject();
    await cp(path.join(repoRoot, "tests", "fixtures", "leaky-suite"), fixtureDir, { recursive: true });
  });

  it("keeps each selected line paired with its exact files", { timeout: 120_000 }, async () => {
    const spec = [
      'import { test } from "@playwright/test";',
      'test("first", () => {});',
      'test.skip("second", () => {});',
    ].join("\n");
    await mkdir(path.join(fixtureDir, "nested"));
    for (const file of ["a.spec.ts", "nested/b[1].spec.ts", "nested/b1.spec.ts", "prefix-a.spec.ts"]) {
      await writeFile(path.join(fixtureDir, file), spec);
    }
    const outcome = await new PlaywrightRunner({ cwd: fixtureDir }).run({
      locations: [
        { file: "nested\\b[1].spec.ts", line: 3 },
        { file: "a.spec.ts", line: 2 },
        { file: "nested\\b[1].spec.ts", line: 2 },
        { file: "a.spec.ts", line: 2 },
      ],
      quiet: true,
    });
    expect(outcome).toEqual({
      exitCode: 0,
      results: [
        { id: "a.spec.ts › first", file: "a.spec.ts", line: 2, status: "passed" },
        { id: "nested/b[1].spec.ts › first", file: "nested/b[1].spec.ts", line: 2, status: "passed" },
        { id: "nested/b[1].spec.ts › second", file: "nested/b[1].spec.ts", line: 3, status: "skipped" },
      ],
    });
  });

  it("selects a file reported relative to a rootDir it sits outside of", { timeout: 120_000 }, async () => {
    await mkdir(path.join(fixtureDir, "outside"), { recursive: true });
    await writeFile(
      path.join(fixtureDir, "outside", "out.spec.ts"),
      'import { test } from "@playwright/test";\n\ntest("out works", () => {});\n',
    );
    await writeFile(
      path.join(fixtureDir, "escape.config.ts"),
      'import { defineConfig } from "@playwright/test";\n' +
        'export default defineConfig({ testDir: "./specs", projects: [{ name: "out", testDir: "./outside" }] });\n',
    );

    const outcome = await new PlaywrightRunner({ cwd: fixtureDir }).run({
      locations: [{ file: "../outside/out.spec.ts", line: 3 }],
      passthroughArgs: ["--config", "escape.config.ts"],
      quiet: true,
    });

    expect(outcome.results.map((result) => result.id)).toEqual(["../outside/out.spec.ts › out works"]);
  });

  it("accepts a relative project cwd and forwards passthrough arguments", { timeout: 120_000 }, async () => {
    const relativeFixture = path.join("tests", "fixtures", "packed-consumer");
    const outcome = await new PlaywrightRunner({ cwd: relativeFixture }).run({
      passthroughArgs: ["--config", "playwright.config.ts", "--project", "isolated", "--grep", "preflight"],
      quiet: true,
    });
    expect(outcome.results.map((item) => item.id)).toEqual([
      "isolated.spec.ts › serial user workflow › preflight",
    ]);
  });

  it("refuses a run covering several projects", { timeout: 120_000 }, async () => {
    await writeFile(
      path.join(fixtureDir, "mp.config.ts"),
      'import { defineConfig } from "@playwright/test";\n' +
        'export default defineConfig({ testDir: ".", projects: [{ name: "alpha" }, { name: "beta" }] });\n',
    );

    await expect(
      new PlaywrightRunner({ cwd: fixtureDir }).run({ passthroughArgs: ["--config", "mp.config.ts"], quiet: true }),
    ).rejects.toThrow(/covers 2 Playwright projects .*Re-run with --project/s);
  });

  it("reports a run in observed worker order across describe blocks", { timeout: 120_000 }, async () => {
    const cwd = await createProject({
      "groups.spec.cjs": [
        'const { test } = require("@playwright/test");',
        'const { appendFileSync } = require("node:fs");',
        'test.beforeEach(({}, info) => appendFileSync("ran.txt", info.title + "\\n"));',
        'const middle = () => test.describe.parallel("group", () => test("middle", () => {}));',
        'test("first", () => {});',
        "middle();",
        'test("last", () => {});',
      ].join("\n"),
    });
    const run = await new PlaywrightRunner({ cwd }).run({ quiet: true });
    expect(run.exitCode).toBe(0);
    const observed = (await readFile(path.join(cwd, "ran.txt"), "utf8")).trim().split("\n");
    expect(run.results.map((item) => item.id.split(" › ").at(-1))).toEqual(observed);
  });

  it("combines configured repeats without merging distinct declarations sharing a display ID", { timeout: 120_000 }, async () => {
    const cwd = await createProject({
      "playwright.config.cjs": "module.exports = { repeatEach: 3 };",
      "declare.cjs": 'const { test } = require("@playwright/test");\nmodule.exports = (title, body) => test(title, body);\n',
      "a.spec.cjs": [
        'const { test, expect } = require("@playwright/test");',
        'const declare = require("./declare.cjs");',
        'declare("group › item", ({}, info) => {',
        "  test.skip(info.repeatEachIndex === 2);",
        "  expect(info.repeatEachIndex).toBe(0);",
        "});",
      ].join("\n"),
      "b.spec.cjs": [
        'const { test } = require("@playwright/test");',
        'const declare = require("./declare.cjs");',
        'test.describe("group", () => declare("item", ({}, info) => {',
        "  test.skip(info.repeatEachIndex !== 1);",
        "}));",
      ].join("\n"),
    });
    const item = { id: "declare.cjs › group › item", file: "declare.cjs", line: 2 };
    const outcome = await new PlaywrightRunner({ cwd }).run({ quiet: true });
    expect(outcome).toEqual({
      exitCode: 1,
      results: [{ ...item, status: "failed" }, { ...item, status: "passed" }],
    });
  });

  it("does not advance a search when registration order changes at the same source lines", { timeout: 120_000 }, async () => {
    const spec = [
      'const { test, expect } = require("@playwright/test");',
      "let leaked = false;",
      'const registerA = () => test("A", () => { leaked = true; });',
      'const registerB = () => test("B", () => {});',
      "registerA(); registerB();",
      'test("C", () => {});',
      'test("D", () => {});',
      'test("target", () => expect(leaked).toBe(false));',
    ].join("\n");
    const cwd = await createProject({ "order.spec.cjs": spec });
    const capture = await runCli(cwd);
    expect(capture.code, capture.stderr).toBe(0);
    const stateFile = path.join(cwd, ".playwright-leak-finder", "state.json");
    const captured = await readFile(stateFile, "utf8");

    await writeFile(path.join(cwd, "order.spec.cjs"), spec.replace("registerA(); registerB();", "registerB(); registerA();"));
    const replay = await runCli(cwd);
    expect(replay.code, replay.stdout + replay.stderr).toBe(2);
    expect(replay.stdout).toContain("inconclusive");
    expect(await readFile(stateFile, "utf8")).toBe(captured);
  });
});
