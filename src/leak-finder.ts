import type { TestResult, TestRunner } from "./playwright";
import { parseProjectFilters } from "./playwright-options";
import type { LeakFinderState, StateStore, TestItem } from "./state";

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

    if (state.playwrightArgs.length !== args.length ||
        state.playwrightArgs.some((arg, index) => arg !== args[index])) {
      // This path bypasses the runner, but reserved flags are still CLI errors.
      parseProjectFilters(args);
      return done([
        "The forwarded Playwright arguments differ from those used for the saved search.",
        "Use the same arguments to resume it, or run --reset before starting a different search.",
      ]);
    }
    return this.bisect(state, args);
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
    const { results: isolated } = await this.runner.run({
      locations: [target],
      passthroughArgs: args,
      quiet: true,
      requireAllRepeats: true,
    });
    const [alone] = isolated;
    if (isolated.length === 1 && alone?.id === target.id && alone.file === target.file && alone.line === target.line) {
      if (alone.status === "passed") return null;
      if (alone.status === "failed") {
        return done([
          `${target.id} has an unexpected outcome on its own; no earlier test is needed to reproduce it.`,
          "Fix that test first, then run the leak finder again.",
        ]);
      }
    }
    return done([
      `Could not verify ${target.id} on its own, so the search is inconclusive.`,
      "Check that its file:line selects only the target and that the target does not skip in isolation.",
    ]);
  }

  /** Subsequent runs: execute one bisection (or singleton fallback) step and persist progress. */
  private async bisect(state: LeakFinderState, args: string[]): Promise<LeakFinderReport> {
    const targetIndex = state.items.length - 1;
    const scanning = state.start === state.end;

    let runStart: number;
    let runEnd: number;
    if (scanning) {
      const idx = state.scanIndex ?? 0;
      if (idx >= targetIndex) return noSingleLeak();
      runStart = idx;
      runEnd = idx + 1;
    } else {
      runStart = state.start;
      runEnd = state.start + Math.ceil((state.end - state.start) / 2);
    }

    const { results } = await this.runner.run({
      locations: [...state.items.slice(runStart, runEnd), state.items[targetIndex]!],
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
    if (!matchesSelection(results, state.items, runStart, runEnd, target.id)) {
      return done([
        "The tests that ran are not the ones selected, so this step is inconclusive.",
        "Check for changed test order, moved spec lines, or several tests sharing a file:line.",
        "Run --reset to start over.",
      ]);
    }

    const targetFailed = target.status === "failed";
    if (targetFailed && runEnd - runStart === 1) {
      const culprit = state.items[runStart]!.id;
      return done(
        [
          "We found a leak!",
          `Leak found in: ${culprit}`,
          "This search is finished but its state is still saved: run --reset before starting another one.",
        ],
        culprit,
      );
    }

    if (scanning) {
      const next = nextUnchecked(runEnd, targetIndex, state.checked);
      await this.store.save({ ...state, scanIndex: next });
      if (next >= targetIndex) return noSingleLeak();
      return progress([
        "This individual test did not reproduce the failure.",
        `Next individual replay: ${state.items[next]!.id}`,
      ]);
    }

    if (targetFailed) {
      await this.store.save({ ...state, start: runStart, end: runEnd });
      return progress([
        "The group selected still fails. Let's do a new partition.",
        `Suspects remaining: ${runEnd - runStart}`,
        `Current target is: ${state.target}`,
      ]);
    }

    // A passing group can mask a leaking member. If the binary path ends
    // without a witness, check the singletons it never replayed on their own.
    const checked = runEnd - runStart === 1 ? [...(state.checked ?? []), runStart] : state.checked;
    if (runEnd === state.end) {
      const next = nextUnchecked(0, targetIndex, checked);
      await this.store.save({
        ...state,
        start: runEnd,
        end: state.end,
        scanIndex: next,
        ...(checked ? { checked } : {}),
      });
      if (next >= targetIndex) return noSingleLeak();
      return progress([
        "Bisection exhausted its path; another test could have masked a leak in a passing group.",
        `Next individual replay: ${state.items[next]!.id}`,
      ]);
    }

    await this.store.save({
      ...state,
      start: runEnd,
      end: state.end,
      ...(checked ? { checked } : {}),
    });
    return progress([
      "We reached the target and nothing failed. Let's bisect the other half.",
      `Suspects remaining: ${state.end - runEnd}`,
      `Current target is: ${state.target}`,
    ]);
  }
}

function nextUnchecked(from: number, limit: number, checked?: readonly number[]): number {
  let index = from;
  while (index < limit && checked?.includes(index)) index++;
  return index;
}

function matchesSelection(results: TestResult[], items: TestItem[], start: number, end: number, target: string) {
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

function done(lines: string[], leakCandidate: string | null = null): LeakFinderReport {
  return { done: true, lines, leakCandidate };
}

function progress(lines: string[]): LeakFinderReport {
  return { done: false, lines, leakCandidate: null };
}
