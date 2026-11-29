import { selectPartition, suspectRange } from "./bizect";
import type { TestResult, TestRunner } from "./playwright";
import { parseProjectFilters } from "./playwright-options";
import { snapshotItem, type LeakFinderState, type StateStore, type SuiteItem } from "./state";

export interface LeakFinderReport {
  /** True when running again would not advance the search. */
  done: boolean;
  /** Human-readable summary lines. */
  lines: string[];
  /** The test identified as leaking, once the search has converged. */
  leakCandidate: string | null;
}

/** Run and persist one leak-search step per invocation. */
export class LeakFinder {
  constructor(
    private readonly runner: TestRunner,
    private readonly store: StateStore,
  ) {}

  async run(args: string[] = []): Promise<LeakFinderReport> {
    const state = await this.store.load();
    const savedArgs = state.playwrightArgs;
    if (state.target === null || savedArgs === undefined) {
      return this.captureTarget(args, state.target);
    }
    if (savedArgs.length !== args.length ||
      savedArgs.some((arg, index) => arg !== args[index])) {
      // This path bypasses the runner, but reserved flags are still CLI errors.
      parseProjectFilters(args);
      return done([
        "The forwarded Playwright arguments differ from those used for the saved search.",
        "Use the same arguments to resume it, or run --reset before starting a different search.",
      ]);
    }
    return this.bisect(state, args);
  }

  /** First run: execute the suite until something fails and remember it. */
  private async captureTarget(args: string[], savedTarget: string | null): Promise<LeakFinderReport> {
    const { results } = await this.runner.run({ stopOnFirstFailure: true, passthroughArgs: args });
    if (results.length === 0) {
      return done([
        "No tests were collected, so there is nothing to bisect.",
        "Check the config, project and filters you forwarded to `playwright test`.",
      ]);
    }

    const failureIndex = results.findIndex((result) => result.status === "failed");
    const failure = results[failureIndex];
    if (!failure) {
      return done(["No test failed: there is no target to bisect."]);
    }
    if (savedTarget !== null && failure.id !== savedTarget) {
      return done([
        `The first failure was ${failure.id}, not the saved target ${savedTarget}.`,
        "The saved search is unchanged. Run --reset to start a different search.",
      ]);
    }

    const isolationProblem = await this.verifyIsolation(failure, args);
    if (isolationProblem) return isolationProblem;

    await this.store.save({
      steps: "a",
      target: failure.id,
      isolationVerified: true,
      allIsolatedRepeatsVerified: true,
      playwrightArgs: [...args],
      items: results.map(snapshotItem),
    });
    return progress([
      `Target set to: ${failure.id}`,
      `Suspects remaining: ${failureIndex}`,
      "Run the same command again to bisect the tests before the target.",
    ]);
  }

  /** Only a single matching target that meets Playwright's expectation is a reliable baseline. */
  private async verifyIsolation(target: SuiteItem, args: string[]): Promise<LeakFinderReport | null> {
    const { results: isolated } = await this.runner.run({
      locations: [target],
      passthroughArgs: args,
      quiet: true,
      requireAllRepeats: true,
    });
    const [alone] = isolated;
    if (isolated.length === 1 && alone?.id === target.id && alone.file === target.file && alone.line === target.line) {
      if (alone.status === "passed") return null;
      if (alone.status === "failed") return done([
        `${target.id} has an unexpected outcome on its own; no earlier test is needed to reproduce it.`,
        "Fix that test first, then run the leak finder again.",
      ]);
    }
    return done([
      `Could not verify ${target.id} on its own, so the search is inconclusive.`,
      "Check that its file:line selects only the target and that the target does not skip in isolation.",
    ]);
  }

  /** Subsequent runs: execute one bisection step and record the outcome. */
  private async bisect(state: LeakFinderState, args: string[]): Promise<LeakFinderReport> {
    // Only legacy searches lack a snapshot and need another Playwright invocation.
    const items = state.items.length ? state.items : (await this.runner.list(args)).map(snapshotItem);
    const targetIndex = items.findIndex((item) => item.id === state.target);
    if (targetIndex <= 0) {
      await this.runner.run({ passthroughArgs: args });
      const reason =
        targetIndex === 0
          ? "No tests run before the target, so there is nothing to bisect."
          : "The target was not found among the collected tests, so nothing was skipped.";
      return done([reason, `Current target is: ${state.target}`]);
    }

    let { start, end, unchecked } = suspectRange(targetIndex, state.steps, state.singletonIndex);
    const scanning = start === end;
    if (scanning) {
      if (unchecked >= targetIndex) return noSingleLeak();
      start = unchecked;
      end = start + 1;
    }

    if (state.allIsolatedRepeatsVerified !== true) {
      const isolationProblem = await this.verifyIsolation(items[targetIndex]!, args);
      if (isolationProblem) return isolationProblem;
      state = { ...state, items, isolationVerified: true, allIsolatedRepeatsVerified: true };
      await this.store.save(state);
    }

    const { results } = await this.runner.run({
      locations: selectPartition(items, start, end, targetIndex),
      passthroughArgs: args,
    });

    const target = results.find((result) => result.id === state.target);
    if (!target || target.status === "skipped") {
      return done([
        "The target did not run, so this step is inconclusive.",
        `Current target is: ${state.target}`,
      ]);
    }

    // A moved line or shared file:line may have selected a different test.
    if (!matchesSelection(results, items, start, end, target.id)) {
      return done([
        "The tests that ran are not the ones selected, so this step is inconclusive.",
        "Check for changed test order, moved spec lines, or several tests sharing a file:line.",
        "Run --reset to start over.",
      ]);
    }

    const targetFailed = target.status === "failed";
    const leakCandidate = end - start === 1 ? items[start]!.id : null;
    if (targetFailed && leakCandidate) {
      return done(
        [
          "We found a leak!",
          `Leak found in: ${leakCandidate}`,
          "This search is finished but its state is still saved: run --reset before starting another one.",
        ],
        leakCandidate,
      );
    }

    // A passing group can mask a leaking member. If the binary path ends
    // without a witness, check the singletons it never replayed on their own.
    const narrowedSteps = scanning || targetFailed ? state.steps : otherHalfSteps(state.steps);
    const nextState = { ...state, items, steps: scanning ? state.steps : `${narrowedSteps}a` };
    // In scan mode keep the exhausted path; a trailing "a" on an empty range changes nothing.
    const remaining = suspectRange(targetIndex, narrowedSteps, scanning ? end : 0);
    if (remaining.start === remaining.end) {
      const next = remaining.unchecked;
      await this.store.save({ ...nextState, singletonIndex: next });
      if (next >= targetIndex) return noSingleLeak();
      return progress([
        scanning
          ? "This individual test did not reproduce the failure."
          : "Bisection exhausted its path; another test could have masked a leak in a passing group.",
        `Next individual replay: ${items[next]!.id}`,
      ]);
    }
    await this.store.save(nextState);
    return progress([
      targetFailed
        ? "The group selected still fails. Let's do a new partition."
        : "We reached the target and nothing failed. Let's bisect the other half.",
      `Suspects remaining: ${remaining.end - remaining.start}`,
      `Current target is: ${nextState.target}`,
    ]);
  }
}

function matchesSelection(results: TestResult[], items: SuiteItem[], start: number, end: number, target: string) {
  if (results.length !== end - start + 1 || results.at(-1)?.id !== target) return false;
  const seen = new Set<string>();
  for (let i = start; i < end; i++) {
    const id = items[i]!.id;
    if (results[i - start]!.id !== id || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

function noSingleLeak(): LeakFinderReport {
  return done([
    "No individual predecessor reproduced the target failure in this search.",
    "The original failure may require a combination of tests, or may not reproduce consistently.",
    "Run --reset to start over.",
  ]);
}

// For legacy paths not ending in "a", restart at the first half.
function otherHalfSteps(steps: string): string {
  return steps.endsWith("a") ? `${steps.slice(0, -1)}b` : "a";
}

function done(lines: string[], leakCandidate: string | null = null): LeakFinderReport {
  return { done: true, lines, leakCandidate };
}

function progress(lines: string[]): LeakFinderReport {
  return { done: false, lines, leakCandidate: null };
}
