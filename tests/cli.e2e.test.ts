import { existsSync } from "node:fs";
import { appendFile, cp, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { command, createProject, repoRoot, runCli } from "./e2e-helpers";

const stateDir = (dir: string) => path.join(dir, ".playwright-leak-finder");
const stateFile = (dir: string) => path.join(stateDir(dir), "state.json");
const BANNER = `${"=".repeat(25)} Leak finder ${"=".repeat(25)}`;

const CONFIG = 'export default { testDir: "." };';
const SINGLE_LEAK_SPEC = `import { expect, test } from "@playwright/test";
const shared: string[] = [];
test("writer", () => { shared.push("dirty"); });
test("target", () => { expect(shared).toEqual([]); });`;

describe("CLI end-to-end", () => {
  async function leakyFixture(): Promise<string> {
    const dir = await createProject();
    await cp(path.join(repoRoot, "tests", "fixtures", "leaky-suite"), dir, { recursive: true });
    return dir;
  }

  it("finds the leak in one --auto run and preserves state until --reset", { timeout: 180_000 }, async () => {
    const dir = await leakyFixture();

    const result = await runCli(dir, "--auto", "--config", "playwright.config.ts");

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(BANNER);
    expect(result.stdout).toContain("We found a leak!");
    expect(result.stdout).toContain("Leak found in: demo.spec.ts › test3");
    expect(existsSync(stateFile(dir))).toBe(true);
  });

  it("handles step-by-step search, --status, repeated completion, and --reset", { timeout: 180_000 }, async () => {
    const cwd = await createProject({
      "playwright.config.ts": CONFIG,
      "scenario.spec.ts": SINGLE_LEAK_SPEC,
    });

    expect((await runCli(cwd, "--help")).stdout).toContain("--auto");
    expect((await runCli(cwd, "--status")).stdout).toContain("No active search.");

    const started = await runCli(cwd);
    expect(started.code).toBe(0);
    expect(started.stdout).toContain("Target set to: scenario.spec.ts › target");
    expect(started.stdout).toContain("Suspects remaining: 1");

    const active = await runCli(cwd, "--status");
    expect(active.code).toBe(0);
    expect(active.stdout).toContain("Current target is: scenario.spec.ts › target");
    expect(active.stdout).toContain("Suspects remaining: 1");

    const found = await runCli(cwd);
    expect(found.code).toBe(0);
    expect(found.stdout).toContain("Leak found in: scenario.spec.ts › writer");
    const saved = await readFile(stateFile(cwd), "utf8");

    // Repeated invocation after completion stays stable.
    const repeated = await runCli(cwd);
    expect(repeated.code).toBe(0);
    expect(repeated.stdout).toContain("We found a leak!");
    expect(await readFile(stateFile(cwd), "utf8")).toBe(saved);

    const reset = await runCli(cwd, "--reset");
    expect(reset.code).toBe(0);
    expect(reset.stdout).toContain("Leak finder state cleared.");
    expect(existsSync(stateFile(cwd))).toBe(false);
    expect((await runCli(cwd, "--status")).stdout).toContain("No active search.");
  });

  it("finds a writer that changes state before skipping at runtime", { timeout: 120_000 }, async () => {
    const dir = await createProject({
      "playwright.config.ts": CONFIG,
      "skip.spec.ts": `import { expect, test } from "@playwright/test";
        let dirty = false;
        test("writer", () => { dirty = true; test.skip(); });
        test("target", () => { expect(dirty).toBe(false); });`,
    });
    const result = await runCli(dir, "--auto");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Leak found in: skip.spec.ts › writer");
  });

  it("finds a singleton writer masked by a cleaner in the first partition", { timeout: 120_000 }, async () => {
    const cwd = await createProject({
      "playwright.config.cjs": "module.exports = { outputDir: __dirname + '/test-results' };",
      "scenario.spec.cjs": [
        "const { test, expect } = require('@playwright/test');",
        "let dirty = false, masked = false;",
        "test('writer', () => { dirty = true; });",
        "test('mask', () => { masked = true; });",
        "test('unmask', () => { masked = false; });",
        "test('unrelated', () => {});",
        "test('target', () => { expect(dirty && !masked).toBe(false); });",
      ].join("\n"),
    });

    const result = await runCli(cwd, "--auto");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Leak found in: scenario.spec.cjs › writer");
  });

  it("stops on a combo-only leak and does not spawn Playwright on subsequent runs", { timeout: 120_000 }, async () => {
    const cwd = await createProject({
      "playwright.config.ts": CONFIG,
      "combo.spec.ts": [
        'import { expect, test } from "@playwright/test";',
        "const shared: string[] = [];",
        'test("first half", () => { shared.push("first"); });',
        'test("second half", () => { shared.push("second"); });',
        'test("target", () => { expect(shared.includes("first") && shared.includes("second")).toBe(false); });',
      ].join("\n"),
    });

    const result = await runCli(cwd, "--auto");
    expect(result.code).toBe(2);
    expect(result.stdout).toContain("No individual predecessor reproduced the target failure in this search.");
    expect(result.stdout).not.toContain("Leak found in:");

    await writeFile(path.join(cwd, "playwright.config.ts"), 'throw new Error("unexpected replay");');
    const resumed = await runCli(cwd, "--auto");
    expect(resumed.code).toBe(2);
    expect(resumed.stdout).toContain("No individual predecessor reproduced");
    expect((await runCli(cwd, "--status")).stdout).toContain("Search finished");
  });

  it.each([
    ["all tests pass", { "playwright.config.ts": CONFIG, "ok.spec.ts": 'import { test } from "@playwright/test";\ntest("one", () => {});' }, "No test failed"],
    ["target fails alone", { "playwright.config.ts": CONFIG, "broken.spec.ts": 'import { expect, test } from "@playwright/test";\ntest("fine", () => {});\ntest("broken", () => { expect(1).toBe(2); });' }, "unexpected outcome on its own"],
    ["nothing collected", { "playwright.config.ts": 'export default { testDir: "./empty" };' }, "No tests were collected"],
    ["target skips in isolation", { "playwright.config.ts": CONFIG, "prereq.spec.ts": 'import { expect, test } from "@playwright/test";\nlet ready = false;\ntest("prerequisite", () => { ready = true; });\ntest("target", () => { test.skip(!ready); expect(1).toBe(2); });' }, "inconclusive"],
    ["target passes one isolated repeat and skips another", { "playwright.config.ts": 'export default { testDir: ".", repeatEach: 2 };', "repeat.spec.ts": 'import { expect, test } from "@playwright/test";\nlet ready = false;\ntest("prerequisite", () => { ready = true; });\ntest("target", ({}, info) => { if (info.repeatEachIndex === 0) return; test.skip(!ready); expect(1).toBe(2); });' }, "inconclusive"],
  ])("exits 2 without creating state when %s", { timeout: 120_000 }, async (_label, files, expectedText) => {
    const dir = await createProject(files);
    if (files["playwright.config.ts"]?.includes("./empty")) await mkdir(path.join(dir, "empty"));

    const result = await runCli(dir, "--auto");

    expect(result.code).toBe(2);
    expect(result.stdout).toContain(expectedText);
    expect(result.stdout).not.toContain("Leak found in:");
    expect(existsSync(stateDir(dir))).toBe(false);
  });

  it("does not blame one generated test when its location also selects another", { timeout: 120_000 }, async () => {
    const dir = await createProject({
      "playwright.config.ts": CONFIG,
      "generated.spec.ts": [
        'import { expect, test } from "@playwright/test";',
        "let leaked = false;",
        'for (const name of ["innocent", "leaker"]) {',
        '  test(name, () => { if (name === "leaker") leaked = true; });',
        "}",
        'test("target", () => expect(leaked).toBe(false));',
      ].join("\n"),
    });

    const result = await runCli(dir, "--auto");

    expect(result.code).toBe(2);
    expect(result.stdout).toContain("The tests that ran are not the ones selected, so this step is inconclusive.");
    expect(result.stdout).not.toContain("Leak found in:");
  });

  it("exits 1 without creating state on bad flags, collection errors, or teardown failures", { timeout: 120_000 }, async () => {
    const okDir = await createProject({
      "playwright.config.ts": CONFIG,
      "ok.spec.ts": 'import { test } from "@playwright/test";\ntest("one", () => {});',
    });
    expect((await runCli(okDir, "--workers=2")).code).toBe(1);
    expect((await runCli(okDir, "ok.spec.ts")).code).toBe(1);
    const unknown = await runCli(okDir, "--not-a-real-playwright-option");
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("without producing a JSON report");
    expect(existsSync(stateDir(okDir))).toBe(false);

    const brokenDir = await createProject({
      "playwright.config.ts": CONFIG,
      "broken.spec.ts": 'throw new Error("fixture registry unavailable");',
    });
    const broken = await runCli(brokenDir);
    expect(broken.code).toBe(1);
    expect(broken.stderr).toContain("fixture registry unavailable");
    expect(existsSync(stateDir(brokenDir))).toBe(false);

    const teardownDir = await createProject({
      "playwright.config.cjs": 'module.exports = { globalTeardown: "./teardown.cjs" };',
      "teardown.cjs": [
        'const { existsSync, unlinkSync } = require("node:fs");',
        "module.exports = () => {",
        '  if (!existsSync("writer-ran")) throw new Error("isolated teardown failed");',
        '  unlinkSync("writer-ran");',
        "};",
      ].join("\n"),
      "leaky.spec.ts": [
        'import { expect, test } from "@playwright/test";',
        'import { writeFileSync } from "node:fs";',
        "let leaked = false;",
        'test("writer", () => { leaked = true; writeFileSync("writer-ran", ""); });',
        'test("target", () => expect(leaked).toBe(false));',
      ].join("\n"),
    });
    const teardown = await runCli(teardownDir, "--auto");
    expect(teardown.code).toBe(1);
    expect(teardown.stderr).toContain("isolated teardown failed");
    expect(existsSync(stateDir(teardownDir))).toBe(false);
  });

  it("supports config paths with spaces from both root and nested cwd", { timeout: 180_000 }, async () => {
    const root = await createProject({
      "config directory/playwright config.ts": 'export default { testDir: "../specs" };',
      "specs/leaky.spec.ts": SINGLE_LEAK_SPEC,
    });
    const eq = await runCli(root, "--auto", "--config=config directory/playwright config.ts");
    expect(eq.code).toBe(0);
    expect(eq.stdout).toContain("Leak found in: leaky.spec.ts › writer");

    const nestedCwd = path.join(root, "work", "nested");
    await mkdir(nestedCwd, { recursive: true });
    const sep = await runCli(nestedCwd, "--auto", "--config", "../../config directory/playwright config.ts");
    expect(sep.code).toBe(0);
    expect(sep.stdout).toContain("Leak found in: leaky.spec.ts › writer");
  });

  it("protects saved state on argument mismatch, invalid flags, and broken later configs", { timeout: 180_000 }, async () => {
    const cwd = await createProject({
      "playwright.config.cjs": "module.exports = { projects: [{ name: 'A' }, { name: 'B' }], outputDir: __dirname + '/test-results' };",
      "scenario.spec.cjs": [
        "const { test, expect } = require('@playwright/test');",
        "let dirty = false;",
        "test('writer', () => { dirty = true; });",
        "test('target', ({}, info) => { expect(dirty || info.project.name === 'B').toBe(false); });",
      ].join("\n"),
    });

    expect((await runCli(cwd, "--project=A")).code).toBe(0);
    const before = await readFile(stateFile(cwd), "utf8");

    const invalid = await runCli(cwd, "--project=A", "--workers=2");
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).toContain("Cannot forward --workers=2");

    const changed = await runCli(cwd, "--project=B", "--auto");
    expect(changed.code).toBe(2);
    expect(changed.stdout).toContain("forwarded Playwright arguments differ");
    expect(await readFile(stateFile(cwd), "utf8")).toBe(before);

    expect((await runCli(cwd, "--project=A")).stdout).toContain("Leak found in: scenario.spec.cjs › writer");
    await runCli(cwd, "--reset");
    const independent = await runCli(cwd, "--project=B");
    expect(independent.code).toBe(2);
    expect(independent.stdout).toContain("unexpected outcome on its own");
  });

  it("stops inconclusively when saved lines shift or the spec file is renamed", { timeout: 120_000 }, async () => {
    const cwd = await createProject({
      "playwright.config.ts": CONFIG,
      "scenario.spec.ts": SINGLE_LEAK_SPEC,
    });
    expect((await runCli(cwd)).code).toBe(0);

    const spec = path.join(cwd, "scenario.spec.ts");
    await writeFile(spec, `\n\n${await readFile(spec, "utf8")}`);
    const shifted = await runCli(cwd);
    expect(shifted.code).toBe(2);
    expect(shifted.stdout).toContain("The target did not run, so this step is inconclusive.");

    await rename(spec, path.join(cwd, "renamed.spec.ts"));
    const moved = await runCli(cwd);
    expect(moved.code).toBe(2);
    expect(moved.stdout).toContain("The target did not run, so this step is inconclusive.");
  });

  it("isolates transform caches and handles concurrent first-run saves safely", { timeout: 120_000 }, async () => {
    const cwd = await createProject({
      "playwright.config.ts": 'export default { testDir: ".", outputDir: process.env.CACHE_LOG + ".artifacts" };',
      "scenario.spec.ts": SINGLE_LEAK_SPEC,
    });
    await appendFile(path.join(cwd, "scenario.spec.ts"), String.raw`
      import { appendFileSync } from "node:fs";
      test.afterAll(() => {
        const cache = process.env.PLAYWRIGHT_TRANSFORM_CACHE_DIR || process.env.PWTEST_CACHE_DIR || "shared";
        appendFileSync(process.env.CACHE_LOG!, cache + "\n");
      });
    `);
    const env = { ...process.env };
    delete env.PLAYWRIGHT_TRANSFORM_CACHE_DIR;
    delete env.PWTEST_CACHE_DIR;
    const cli = path.join(repoRoot, "dist", "cli.mjs");
    const logs = ["first.log", "second.log"].map((file) => path.join(cwd, file));
    const runs = await Promise.all(logs.map((log) => command(process.execPath, [cli], cwd, { ...env, CACHE_LOG: log })));
    for (const run of runs) expect(run.code, run.stdout + run.stderr).toBe(0);

    const directories = await Promise.all(logs.map(async (log) => {
      const steps = (await readFile(log, "utf8")).trimEnd().split("\n");
      expect(steps).toEqual([steps[0], steps[0]]);
      expect(existsSync(steps[0]!)).toBe(false);
      return steps[0];
    }));
    expect(directories[0]).not.toBe(directories[1]);
    expect(JSON.parse(await readFile(stateFile(cwd), "utf8"))).toMatchObject({
      target: "scenario.spec.ts › target",
      start: 0,
      end: 1,
    });
  });
});
