import { describe, expect, it } from "vitest";
import {
  LeakFinder,
  type LeakFinderState,
  type RunOptions,
  type RunOutcome,
  type StateStore,
  type TestItem,
  type TestRunner,
} from "playwright-leak-finder";

class MemoryStateStore implements StateStore {
  private state: LeakFinderState | null = null;

  async load(): Promise<LeakFinderState | null> {
    return this.state ? { ...this.state, items: [...this.state.items] } : null;
  }

  async save(state: LeakFinderState): Promise<void> {
    this.state = { ...state, items: [...state.items] };
  }

  async clear(): Promise<void> {
    this.state = null;
  }
}

/**
 * Simulates a suite where `leaky` pollutes shared state, making `victim`
 * fail whenever it runs after `leaky` in the same session.
 */
class FakeRunner implements TestRunner {
  constructor(
    private readonly items: TestItem[],
    private readonly leaky: string,
    private readonly victim: string,
  ) {}

  async run(options: RunOptions = {}): Promise<RunOutcome> {
    const selected = options.locations
      ? this.items.filter((item) =>
          options.locations!.some(
            (location) => location.file === item.file && location.line === item.line,
          ),
        )
      : this.items;

    const results: RunOutcome["results"] = [];
    let leaked = false;
    for (const item of selected) {
      if (item.id === this.leaky) leaked = true;
      const failed = item.id === this.victim && leaked;
      results.push({ id: item.id, file: item.file, line: item.line, status: failed ? "failed" : "passed" });
      if (failed && options.stopOnFirstFailure) break;
    }
    const exitCode = results.some((result) => result.status === "failed") ? 1 : 0;
    return { exitCode, results };
  }
}

const suite = (titles: string[]): TestItem[] =>
  titles.map((title, index) => ({
    id: `demo.spec.ts › ${title}`,
    file: "demo.spec.ts",
    line: index + 1,
  }));

const leakySuite = () =>
  new FakeRunner(
    suite(["test1", "test2", "test3", "test4", "test5", "test6"]),
    "demo.spec.ts › test3",
    "demo.spec.ts › test5",
  );

describe("LeakFinder", () => {
  it.each([
    { name: "a duplicate replacing a missing suspect", start: 0, end: 4, indices: [0, 0, 4] },
    { name: "two selected declarations sharing an id", start: 0, end: 4, indices: [0, 1, 4], sameId: true },
    { name: "reordered suspects", start: 0, end: 4, indices: [1, 0, 4] },
    { name: "a suspect after the target", start: 0, end: 2, indices: [4, 0] },
  ])("does not advance or name a culprit for $name", async ({ start, end, indices, sameId }) => {
    const items = suite(["one", sameId ? "one" : "two", "three", "four", "target"]);
    const target = items[4]!.id;
    const store = new MemoryStateStore();
    await store.save({ items, target, start, end, playwrightArgs: [] });
    const runner: TestRunner = {
      run: async () => ({
        exitCode: 1,
        results: indices.map((i) => ({
          ...items[i]!,
          status: i === 4 ? "failed" : "passed",
        })),
      }),
    };

    const report = await new LeakFinder(runner, store).run();

    expect(report.done).toBe(true);
    expect(report.leakCandidate).toBeNull();
    expect(report.lines[0]).toContain("inconclusive");
    expect(await store.load()).toMatchObject({ start, end });
  });

  it("sets the target on the first failing run and trims items after the target", async () => {
    const store = new MemoryStateStore();
    const finder = new LeakFinder(leakySuite(), store);

    const result = await finder.run();

    expect(result.lines).toEqual([
      "Target set to: demo.spec.ts › test5",
      "Suspects remaining: 4",
      "Run the same command again to bisect the tests before the target.",
    ]);
    expect(result.done).toBe(false);
    expect(result.leakCandidate).toBeNull();
    expect((await store.load())?.items).toHaveLength(5);
  });

  it("bisects the other half when the selected group passes", async () => {
    const finder = new LeakFinder(leakySuite(), new MemoryStateStore());
    await finder.run();

    const result = await finder.run();

    expect(result.lines[0]).toBe(
      "We reached the target and nothing failed. Let's bisect the other half.",
    );
    expect(result.lines).toContain("Suspects remaining: 2");
    expect(result.done).toBe(false);
  });

  it("converges on the leaking test", async () => {
    const finder = new LeakFinder(leakySuite(), new MemoryStateStore());
    await finder.run();

    let result = await finder.run();
    for (let step = 0; step < 10 && result.leakCandidate === null; step += 1) {
      result = await finder.run();
    }

    expect(result.leakCandidate).toBe("demo.spec.ts › test3");
    expect(result.done).toBe(true);
    expect(result.lines).toEqual([
      "We found a leak!",
      "Leak found in: demo.spec.ts › test3",
      "This search is finished but its state is still saved: run --reset before starting another one.",
    ]);
  });

  it("keeps narrowing when the selected group still fails", async () => {
    const runner = new FakeRunner(
      suite(["test1", "test2", "test3", "test4", "test5", "test6", "test7", "test8"]),
      "demo.spec.ts › test1",
      "demo.spec.ts › test8",
    );
    const store = new MemoryStateStore();
    const finder = new LeakFinder(runner, store);
    await finder.run();

    const result = await finder.run();

    expect(result.lines[0]).toBe(
      "The group selected still fails. Let's do a new partition.",
    );
    expect(await store.load()).toMatchObject({ start: 0, end: 4 });
  });

  it("reports when no test fails on the first run", async () => {
    const runner = new FakeRunner(suite(["test1", "test2"]), "none", "none");
    const finder = new LeakFinder(runner, new MemoryStateStore());

    const result = await finder.run();

    expect(result.lines).toEqual(["No test failed: there is no target to bisect."]);
    expect(result.done).toBe(true);
  });

  it("distinguishes an empty collection from a passing suite", async () => {
    const finder = new LeakFinder(
      new FakeRunner([], "none", "none"),
      new MemoryStateStore(),
    );

    const result = await finder.run();

    expect(result.lines[0]).toBe(
      "No tests were collected, so there is nothing to bisect.",
    );
    expect(result.lines[1]).toMatch(/config, project and filters/);
  });

  it("refuses to hunt a target that fails on its own", async () => {
    const runner = new FakeRunner(
      suite(["test1", "test2", "test3"]),
      "demo.spec.ts › test3",
      "demo.spec.ts › test3",
    );
    const store = new MemoryStateStore();
    const finder = new LeakFinder(runner, store);

    const result = await finder.run();

    expect(result.lines[0]).toBe(
      "demo.spec.ts › test3 has an unexpected outcome on its own; no earlier test is needed to reproduce it.",
    );
    expect(result.leakCandidate).toBeNull();
    expect(await store.load()).toBeNull();
  });

  it("stops without saving state when the very first test fails then passes alone", async () => {
    const items = suite(["first", "second"]);
    let runs = 0;
    const runner: TestRunner = {
      run: async () => {
        runs++;
        return runs === 1
          ? { exitCode: 1, results: [{ ...items[0]!, status: "failed" }] }
          : { exitCode: 0, results: [{ ...items[0]!, status: "passed" }] };
      },
    };
    const store = new MemoryStateStore();
    const result = await new LeakFinder(runner, store).run();

    expect(result.done).toBe(true);
    expect(result.lines[0]).toBe("No tests run before the target, so there is nothing to bisect.");
    expect(await store.load()).toBeNull();
  });

  it.each([
    { name: "no test", titles: [] },
    { name: "a different test", titles: ["other"] },
    { name: "the same display ID at another line", titles: ["target"], line: 100 },
    { name: "multiple tests", titles: ["other", "target"] },
  ])("does not start a search when the isolation run selects $name", async ({ titles, line }) => {
    const [writer, target] = suite(["writer", "target"]);
    const isolated = titles.map((title) => ({
      ...target!,
      id: `demo.spec.ts › ${title}`,
      line: line ?? target!.line,
      status: "passed" as const,
    }));
    const runner: TestRunner = {
      run: async (options) => options?.locations
        ? { exitCode: 0, results: isolated }
        : { exitCode: 1, results: [{ ...writer!, status: "passed" }, { ...target!, status: "failed" }] },
    };
    const store = new MemoryStateStore();
    const report = await new LeakFinder(runner, store).run();

    expect(report).toMatchObject({ done: true, leakCandidate: null });
    expect(report.lines[0]).toContain("inconclusive");
    expect(await store.load()).toBeNull();
  });

  it.each([
    ["first pair", "demo.spec.ts › test1", "demo.spec.ts › test2"],
    ["last pair", "demo.spec.ts › test5", "demo.spec.ts › test6"],
  ])("tests every singleton at most once and stops for a %s combo leak", async (_label, first, second) => {
    const singletons: string[] = [];
    const items = suite(["test1", "test2", "test3", "test4", "test5", "test6", "target"]);
    const runner: TestRunner = {
      run: async (options: RunOptions = {}) => {
        const selected = options.locations
          ? items.filter((item) =>
              options.locations!.some((loc) => loc.file === item.file && loc.line === item.line),
            )
          : items;
        const ids = selected.map((item) => item.id);
        if (ids.length === 2) singletons.push(ids[0]!);
        const fails = ids.includes(first) && ids.includes(second);
        const results: RunOutcome["results"] = selected.map((item) => ({
          ...item,
          status: item.id === "demo.spec.ts › target" && fails ? "failed" : "passed",
        }));
        return { exitCode: fails ? 1 : 0, results };
      },
    };

    const finder = new LeakFinder(runner, new MemoryStateStore());
    let result = await finder.run();
    for (let step = 0; step < 20 && !result.done; step += 1) {
      result = await finder.run();
    }

    expect(result.lines[0]).toBe(
      "No individual predecessor reproduced the target failure in this search.",
    );
    expect(result.leakCandidate).toBeNull();
    expect(await finder.run()).toEqual(result);
    expect(singletons.sort()).toEqual(
      suite(["test1", "test2", "test3", "test4", "test5", "test6"]).map((item) => item.id),
    );
  });
});
