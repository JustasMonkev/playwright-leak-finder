import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FileStateStore,
  LeakFinder,
  type LeakFinderState,
  type RunOptions,
  type StateStore,
  type TestItem,
  type TestRunner,
} from "playwright-leak-finder";
import { buildRunArgs } from "../src/playwright-options";

function memoryStore(): StateStore {
  let state: LeakFinderState | null = null;
  return {
    load: async () => state,
    save: async (next) => {
      state = next;
    },
    clear: async () => {
      state = null;
    },
  };
}

function fakeRunner(items: TestItem[], leakerId: string, targetId: string): TestRunner {
  const locationKey = ({ file, line }: Pick<TestItem, "file" | "line">) => `${file}:${line}`;
  return {
    run: async (options: RunOptions = {}) => {
      const locations = options.locations && new Set(options.locations.map(locationKey));
      const selected = locations
        ? items.filter((item) => locations.has(locationKey(item)))
        : items;
      const leaked = selected.some((item) => item.id === leakerId);
      return {
        exitCode: leaked ? 1 : 0,
        results: selected.map((item) => ({
          ...item,
          status: item.id === targetId && leaked ? "failed" : "passed",
        })),
      };
    },
  };
}

describe("performance", () => {
  it("groups Playwright filters for files sharing source lines", () => {
    const locations = Array.from({ length: 4_000 }, (_, i) => ({
      file: `tests/spec-${Math.floor(i / 20)}.spec.ts`,
      line: (i % 20) + 3,
    }));
    expect(buildRunArgs({ locations }).length).toBeLessThan(locations.length / 4);
  });

  it("converges over 10k tests in O(log n) runs", async () => {
    const target: TestItem = {
      id: "tests/target.spec.ts › target",
      file: "tests/target.spec.ts",
      line: 1,
    };
    const items: TestItem[] = [
      ...Array.from({ length: 10_000 }, (_, i) => ({
        id: `tests/spec-${i}.spec.ts › test ${i}`,
        file: `tests/spec-${i}.spec.ts`,
        line: 3,
      })),
      target,
    ];
    for (const leakerIndex of [0, 5_000, 9_999]) {
      const leaker = items[leakerIndex]!;
      const finder = new LeakFinder(fakeRunner(items, leaker.id, target.id), memoryStore());
      const maxSteps = Math.ceil(Math.log2(items.length)) + 2;
      let report = await finder.run();
      for (let steps = 1; !report.done; steps++) {
        expect(steps).toBeLessThan(maxSteps);
        report = await finder.run();
      }
      expect(report.leakCandidate).toBe(leaker.id);
    }
  });

  describe("FileStateStore", () => {
    let directory: string;

    beforeEach(async () => {
      directory = await mkdtemp(path.join(os.tmpdir(), "leak-finder-perf-"));
    });

    afterEach(async () => {
      await rm(directory, { recursive: true, force: true });
    });

    it("round-trips a 50k-item state quickly and compactly", async () => {
      const store = new FileStateStore(directory);
      const items = Array.from({ length: 50_000 }, (_, i) => ({
        id: `tests/spec-${i % 500}.spec.ts › suite ${i % 25} › test ${i}`,
        file: `tests/spec-${i % 500}.spec.ts`,
        line: (i % 400) + 1,
      }));
      const state: LeakFinderState = {
        target: items.at(-1)!.id,
        playwrightArgs: [],
        items,
        start: 10_000,
        end: 20_000,
      };
      const start = performance.now();
      await store.save(state);
      const loaded = await store.load();
      const elapsed = performance.now() - start;
      expect(loaded).toEqual(state);
      expect(elapsed).toBeLessThan(5000);
      const { size } = await stat(path.join(directory, "state.json"));
      expect(size).toBeLessThan(20 * 1024 * 1024);
    }, 15_000);
  });
});
