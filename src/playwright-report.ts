import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { FullConfig, Reporter, Suite, TestCase, TestError } from "@playwright/test/reporter";
import type { TestResult, TestStatus } from "./playwright";

export interface RunReport {
  projects: ProjectReport[];
  firstError: string | null;
}

export interface ProjectReport {
  name: string;
  results: TestResult[];
  scheduled: boolean;
}

const OUTCOME_STATUS: Record<ReturnType<TestCase["outcome"]>, TestStatus> = {
  expected: "passed",
  skipped: "skipped",
  unexpected: "failed",
  flaky: "failed", // A retry passed, but the leak did reproduce.
};

export default class LeakFinderReporter implements Reporter {
  private rootDir = "";
  private firstError: string | null = null;
  private mayRepeat = false;
  private collected: TestCase[] = [];
  private readonly started = new Set<TestCase>();

  onBegin(config: FullConfig, suite: Suite): void {
    this.rootDir = config.rootDir;
    const names = new Set(config.projects.map((project) => project.name));
    this.mayRepeat = names.size < config.projects.length || config.projects.some((project) => project.repeatEach > 1);
    this.collected = suite.allTests();
  }

  onTestBegin(test: TestCase): void {
    this.started.add(test);
  }

  onError(error: TestError): void {
    this.firstError ??= error.message ?? error.value ?? null;
  }

  printsToStdio(): boolean {
    return false;
  }

  async onEnd(): Promise<void> {
    // A Set retains first-start order. Unstarted tests follow in collection order.
    for (const test of this.collected) this.started.add(test);
    const projects = new Map<string, ProjectReport>();
    const repeats = this.mayRepeat ? new Map<string, TestResult>() : undefined;
    const requireAllRepeats = process.env.PLAYWRIGHT_LEAK_FINDER_REQUIRE_ALL_REPEATS === "1";
    for (const test of this.started) {
      const name = test.parent.project()?.name ?? "";
      let project = projects.get(name);
      if (!project) {
        project = { name, scheduled: false, results: [] };
        projects.set(name, project);
      }
      // A skipped test can still distinguish a scheduled project from a blocked one.
      project.scheduled ||= test.results.length > 0;
      const result = this.toResult(test);
      if (repeats) {
        const key = declarationKey(test);
        const first = repeats.get(key);
        if (first) {
          first.status = mergeRepeatedStatus(first.status, result.status, requireAllRepeats);
          continue;
        }
        repeats.set(key, result);
      }
      project.results.push(result);
    }
    const report: RunReport = { projects: [...projects.values()], firstError: this.firstError };
    await writeFile(process.env.PLAYWRIGHT_LEAK_FINDER_REPORT!, JSON.stringify(report));
  }

  private toResult(test: TestCase): TestResult {
    const file = path.relative(this.rootDir, test.location.file).split(path.sep).join("/");
    return {
      id: formatTestId(file, test),
      file,
      line: test.location.line,
      status: OUTCOME_STATUS[test.outcome()],
    };
  }
}

function declarationKey(test: TestCase): string {
  // The display ID flattens title components with " › ", which is also legal
  // in titles. Key on the structured title path and source location instead.
  const { file, line, column } = test.location;
  return JSON.stringify([test.titlePath(), file, line, column]);
}

function mergeRepeatedStatus(previous: TestStatus, next: TestStatus, requireAllRepeats: boolean): TestStatus {
  if (previous === next) return previous;
  if (previous === "failed" || next === "failed") return "failed";
  // One repeat passed and another skipped. A positive isolation check needs both.
  return requireAllRepeats ? "skipped" : "passed";
}

function formatTestId(file: string, test: TestCase): string {
  // titlePath() omits anonymous describes. Walk ancestor describe suites so
  // empty titles keep their slot and match snapshots from the former JSON adapter.
  const titles = [test.title];
  for (let suite = test.parent; suite.parent?.location; suite = suite.parent) {
    titles.push(suite.title);
  }
  return [file, ...titles.reverse()].join(" › ");
}
