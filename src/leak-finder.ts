import type { TestResult, TestRunner } from "./playwright";
import { parseForwardedArgs } from "./playwright-options";
import { searchPhase, type LeakFinderState, type StateStore, type TestItem } from "./state";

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
    if (!state) return this.captureTarget(args);

    if (!sameArgs(state.playwrightArgs, args)) {
      // This path bypasses the runner, but reserved flags are still CLI errors.
      parseForwardedArgs(args);
      return done([
        "The forwarded Playwright arguments differ from those used for the saved search.",
        "Use the same arguments to resume it, or run --reset before starting a different search.",
      ]);
    }
    return this.step(state, args);
  }

  /** First run: execute the suite until something fails and verify it passes alone. */
  private async captureTarget(args: string[]): Promise<LeakFinderReport> {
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

    const isolationProblem = await this.verifyIsolation(failure, args);
    if (isolationProblem) return isolationProblem;

    if (failureIndex === 0) {
      return done([
        "No tests run before the target, so there is nothing to bisect.",
        `Current target is: ${failure.id}`,
      ]);
    }

    const items: TestItem[] = results
      .slice(0, failureIndex + 1)
      .map(({ id, file, line }) => ({ id, file, line }));
    await this.store.save({
      target: failure.id,
      playwrightArgs: [...args],
      items,
      start: 0,
      end: failureIndex,
    });
    return progress([
      `Target set to: ${failure.id}`,
      `Suspects remaining: ${failureIndex}`,
      "Run the same command again to bisect the tests before the target.",
    ]);
  }

  /** Only a single matching target that meets Playwright's expectation is a reliable baseline. */
  private async verifyIsolation(target: TestItem, args: string[]): Promise<LeakFinderReport | null> {
    const { results } = await this.runner.run({
      locations: [target],
      passthroughArgs: args,
      quiet: true,
      requireAllRepeats: true,
    });
    const [alone, ...others] = results;
    const ranAlone = alone !== undefined && others.length === 0 && isSameTest(alone, target);
    if (ranAlone && alone.status === "passed") return null;
    if (ranAlone && alone.status === "failed") {
      return done([
        `${target.id} has an unexpected outcome on its own; no earlier test is needed to reproduce it.`,
        "Fix that test first, then run the leak finder again.",
      ]);
    }
    return done([
      `Could not verify ${target.id} on its own, so the search is inconclusive.`,
      "Check that its file:line selects only the target and that the target does not skip in isolation.",
    ]);
  }

  /** Later runs: replay one group of suspects before the target, then persist what that proved. */
  private async step(state: LeakFinderState, args: string[]): Promise<LeakFinderReport> {
    const phase = searchPhase(state);
    if (phase.name === "exhausted") return noSingleLeak();
    const group = phase.name === "scanning"
      ? { start: phase.index, end: phase.index + 1 }
      : { start: state.start, end: state.start + Math.ceil((state.end - state.start) / 2) };

    const suspects = state.items.slice(group.start, group.end);
    const { results } = await this.runner.run({
      locations: [...suspects, state.items.at(-1)!],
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
    if (!ranAsSelected(results, suspects, state.target)) {
      return done([
        "The tests that ran are not the ones selected, so this step is inconclusive.",
        "Check for changed test order, moved spec lines, or several tests sharing a file:line.",
        "Run --reset to start over.",
      ]);
    }

    const targetFailed = target.status === "failed";
    if (targetFailed && suspects.length === 1) return leakFound(suspects[0]!.id);

    if (phase.name === "scanning") {
      return this.scanFrom(state, group.end, "This individual test did not reproduce the failure.");
    }

    if (targetFailed) {
      await this.store.save({ ...state, start: group.start, end: group.end });
      return progress([
        "The group selected still fails. Let's do a new partition.",
        `Suspects remaining: ${suspects.length}`,
        `Current target is: ${state.target}`,
      ]);
    }

    // A passing group can mask a leaking member. Remember the singletons that
    // passed, so the fallback scan replays only the suspects never run alone.
    const checked = suspects.length === 1 ? [...(state.checked ?? []), group.start] : state.checked;
    const rest: LeakFinderState = { ...state, start: group.end, ...(checked && { checked }) };
    if (rest.start === rest.end) {
      return this.scanFrom(
        rest,
        0,
        "Bisection exhausted its path; another test could have masked a leak in a passing group.",
      );
    }

    await this.store.save(rest);
    return progress([
      "We reached the target and nothing failed. Let's bisect the other half.",
      `Suspects remaining: ${rest.end - rest.start}`,
      `Current target is: ${state.target}`,
    ]);
  }

  /** Point the fallback scan at the first suspect from `from` that has not been replayed alone. */
  private async scanFrom(state: LeakFinderState, from: number, reason: string): Promise<LeakFinderReport> {
    const targetIndex = state.items.length - 1;
    let next = from;
    while (next < targetIndex && state.checked?.includes(next)) next++;

    await this.store.save({ ...state, scanIndex: next });
    if (next >= targetIndex) return noSingleLeak();
    return progress([reason, `Next individual replay: ${state.items[next]!.id}`]);
  }
}

function sameArgs(saved: readonly string[], current: readonly string[]): boolean {
  return saved.length === current.length && saved.every((arg, index) => arg === current[index]);
}

function isSameTest(a: TestItem, b: TestItem): boolean {
  return a.id === b.id && a.file === b.file && a.line === b.line;
}

/** True when exactly the selected suspects ran, once each and in order, followed by the target. */
function ranAsSelected(results: TestResult[], suspects: TestItem[], target: string): boolean {
  const suspectIds = suspects.map((suspect) => suspect.id);
  const expected = [...suspectIds, target];
  return new Set(suspectIds).size === suspectIds.length &&
    results.length === expected.length &&
    results.every((result, index) => result.id === expected[index]);
}

function leakFound(culprit: string): LeakFinderReport {
  return done(
    [
      "We found a leak!",
      `Leak found in: ${culprit}`,
      "This search is finished but its state is still saved: run --reset before starting another one.",
    ],
    culprit,
  );
}

function noSingleLeak(): LeakFinderReport {
  return done([
    "No individual predecessor reproduced the target failure in this search.",
    "The original failure may require a combination of tests, or may not reproduce consistently.",
    "Run --reset to start over.",
  ]);
}

function done(lines: string[], leakCandidate: string | null = null): LeakFinderReport {
  return { done: true, lines, leakCandidate };
}

function progress(lines: string[]): LeakFinderReport {
  return { done: false, lines, leakCandidate: null };
}
