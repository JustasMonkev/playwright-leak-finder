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
  private collected: TestCase[] = [];
  private readonly started = new Set<TestCase>();

  onBegin(config: FullConfig, suite: Suite): void {
    this.rootDir = config.rootDir;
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
    const repeats = new Map<string, TestResult>();
    const requireAllRepeats = process.env.PLAYWRIGHT_LEAK_FINDER_REQUIRE_ALL_REPEATS === "1";
    for (const test of this.started) {
      const name = test.parent.project()?.name ?? "";
      const report = projects.get(name) ?? { name, scheduled: false, results: [] };
      projects.set(name, report);
      // A skipped test can still distinguish a scheduled project from a blocked one.
      report.scheduled ||= test.results.length > 0;
      const status = OUTCOME_STATUS[test.outcome()];
      // Repeats (repeatEach, duplicate project names) share a declaration. The display ID
      // flattens title components with " › ", which is also legal in titles, so key on the
      // structured title path and source location instead.
      const { file: absolute, line, column } = test.location;
      const key = JSON.stringify([test.titlePath(), absolute, line, column]);
      const previous = repeats.get(key);
      if (previous) {
        if (previous.status !== status) {
          // One repeat passed and another skipped. A positive isolation check needs both.
          const either = previous.status === "failed" || status === "failed";
          previous.status = either ? "failed" : requireAllRepeats ? "skipped" : "passed";
        }
        continue;
      }
      // titlePath() omits anonymous describes. Walk ancestor describe suites so
      // empty titles keep their slot and match snapshots from the former JSON adapter.
      const titles = [test.title];
      for (let suite = test.parent; suite.parent?.location; suite = suite.parent) titles.push(suite.title);
      const file = path.relative(this.rootDir, absolute).split(path.sep).join("/");
      const result = { id: [file, ...titles.reverse()].join(" › "), file, line, status };
      repeats.set(key, result);
      report.results.push(result);
    }
    const report: RunReport = { projects: [...projects.values()], firstError: this.firstError };
    await writeFile(process.env.PLAYWRIGHT_LEAK_FINDER_REPORT!, JSON.stringify(report));
  }
}
