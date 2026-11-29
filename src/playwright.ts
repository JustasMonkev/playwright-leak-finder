import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildRunArgs, parseProjectFilters } from "./playwright-options";
import type { RunReport } from "./playwright-report";
import { snapshotItem, type SuiteItem } from "./state";

export interface TestItem extends SuiteItem {}
export type TestStatus = "passed" | "failed" | "skipped";

export interface TestResult extends TestItem {
  status: TestStatus;
}

export interface RunOutcome {
  exitCode: number;
  /** One verdict per declaration in first-start order; unstarted tests follow in collection order. */
  results: TestResult[];
}

export interface RunOptions {
  /** Filters restricting which tests run; omit to run everything. */
  locations?: Array<{ file: string; line: number }>;
  stopOnFirstFailure?: boolean;
  /** Extra arguments forwarded to `playwright test` (e.g. `--config`). */
  passthroughArgs?: string[];
  /** Hide Playwright's own output, for runs the user did not ask to see. */
  quiet?: boolean;
  /** During isolation, a mix of expected and skipped repeats cannot verify the target. */
  requireAllRepeats?: boolean;
}

/** The Playwright child was stopped because this process received a signal. */
export class PlaywrightInterruptedError extends Error {
  constructor(readonly signal: NodeJS.Signals) {
    super(`Playwright was interrupted by ${signal}`);
    this.name = "PlaywrightInterruptedError";
  }
}

/** The subset of Playwright the leak finder needs, kept small for testability. */
export interface TestRunner {
  list(passthroughArgs?: string[]): Promise<TestItem[]>;
  run(options?: RunOptions): Promise<RunOutcome>;
}

/**
 * Runs `playwright test` as a child process and reads back its test verdicts.
 *
 * Tests always run with a single worker so that execution order is observable.
 */
export class PlaywrightRunner implements TestRunner {
  private readonly cwd: string;
  private cliPath: string | undefined;

  constructor(options: { cwd?: string } = {}) {
    this.cwd = path.resolve(options.cwd ?? process.cwd());
  }

  async list(passthroughArgs: string[] = []): Promise<TestItem[]> {
    const { results } = await this.execute(["--list"], { passthroughArgs, quiet: true });
    return results.map(snapshotItem);
  }

  async run(options: RunOptions = {}): Promise<RunOutcome> {
    return this.execute(buildRunArgs(options), options);
  }

  private async execute(
    controlledArgs: readonly string[],
    { passthroughArgs = [], quiet = false, requireAllRepeats = false }: RunOptions,
  ): Promise<RunOutcome> {
    const projectFilters = parseProjectFilters(passthroughArgs);
    const outputDir = await mkdtemp(path.join(os.tmpdir(), "playwright-leak-finder-"));
    const outputFile = path.join(outputDir, "report.json");
    try {
      const { reporterArg, env } = await prepareReporter(this.cwd, outputFile, requireAllRepeats);
      const args = [
        "test",
        // An empty selection is a search outcome, not a Playwright run error.
        "--pass-with-no-tests",
        `--reporter=${quiet ? "" : "list,"}${reporterArg}`,
        ...controlledArgs,
        ...passthroughArgs,
      ];
      const exitCode = await spawnPlaywright(this.resolveCli(), args, this.cwd, env, quiet);
      return { exitCode, results: await readReport(outputFile, exitCode, projectFilters) };
    } finally {
      await rm(outputDir, { recursive: true, force: true });
    }
  }

  private resolveCli(): string {
    try {
      return this.cliPath ??= createRequire(path.join(this.cwd, "package.json")).resolve("@playwright/test/cli");
    } catch {
      throw new Error(
        `Could not resolve @playwright/test from ${this.cwd}. Install it in your project before running the leak finder.`,
      );
    }
  }
}

async function prepareReporter(
  cwd: string,
  outputFile: string,
  requireAllRepeats: boolean,
) {
  // Use the sibling .ts in source checkouts and .mjs in the installed build.
  const moduleFile = fileURLToPath(import.meta.url);
  const extension = path.extname(moduleFile);
  const reporterPath = path.join(path.dirname(moduleFile), `playwright-report${extension}`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PLAYWRIGHT_LEAK_FINDER_REPORT: outputFile,
    PLAYWRIGHT_LEAK_FINDER_REQUIRE_ALL_REPEATS: requireAllRepeats ? "1" : "0",
  };

  // Playwright splits --reporter on commas. Prefer the relative path if it
  // avoids the comma; otherwise load a private copy by module name.
  let reporterArg = reporterPath.includes(",") ? path.relative(cwd, reporterPath) : reporterPath;
  if (reporterArg.includes(",")) {
    const outputDir = path.dirname(outputFile);
    reporterArg = path.basename(outputDir) + extension;
    await copyFile(reporterPath, path.join(outputDir, reporterArg));
    env.NODE_PATH = [outputDir, env.NODE_PATH].filter(Boolean).join(path.delimiter);
  }
  return { reporterArg, env };
}

async function spawnPlaywright(cli: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, quiet: boolean) {
  const child = spawn(process.execPath, [cli, ...args], {
    cwd, env, stdio: ["ignore", quiet ? "ignore" : "inherit", "inherit"],
  });
  let forwarded: NodeJS.Signals | undefined;
  let forceKill: NodeJS.Timeout | undefined;
  function forward(signal: NodeJS.Signals) {
    if (forwarded) return;
    forwarded = signal;
    child.kill(signal);
    // Give Playwright time to close browsers, but don't hang on an unresponsive child.
    forceKill = setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
  }
  process.once("SIGINT", forward).once("SIGTERM", forward);
  try {
    const [code] = await once(child, "close") as [number | null, NodeJS.Signals | null];
    if (forwarded) throw new PlaywrightInterruptedError(forwarded);
    return code ?? 1;
  } finally {
    process.off("SIGINT", forward).off("SIGTERM", forward);
    clearTimeout(forceKill);
  }
}

async function readReport(
  file: string,
  exitCode: number,
  projectFilters: readonly RegExp[],
): Promise<TestResult[]> {
  let run: RunReport;
  try {
    // The parent and its private reporter ship together.
    run = JSON.parse(await readFile(file, "utf8")) as RunReport;
  } catch (cause) {
    throw new Error(
      `Playwright exited with code ${exitCode} without producing a JSON report`,
      { cause },
    );
  }

  const failed = (test: TestResult) => test.status === "failed";
  // A failed dependency teardown can explain a nonzero exit even when the selected tests passed.
  if (exitCode !== 0 && !run.projects.some(({ results }) => results.some(failed))) {
    const reason = run.firstError ? `\n${run.firstError}` : "";
    throw new Error(`Playwright exited with code ${exitCode} without a failing test.${reason}`);
  }

  const matches = (name: string) => projectFilters.some((pattern) => pattern.test(name));
  const selected = projectFilters.length ? run.projects.filter(({ name }) => matches(name)) : run.projects;
  if (selected.length < run.projects.length && !selected.some((project) => project.scheduled)) {
    const failures = run.projects.filter(({ name }) => !matches(name)).flatMap(({ name, results }) =>
      results.filter(failed).map((test) => `  [${name}] ${test.id}`),
    );
    if (failures.length) throw new Error(
      "A Playwright dependency project failed before the selected project could run:\n" + failures.join("\n"),
    );
  }

  if (selected.length > 1) {
    throw new Error(
      `This run covers ${selected.length} Playwright projects ` +
        `(${selected.map((project) => project.name).join(", ")}), so every test runs more than once and ` +
        "there is no single order to bisect. Re-run with --project=<name>.",
    );
  }
  return selected[0]?.results ?? [];
}
