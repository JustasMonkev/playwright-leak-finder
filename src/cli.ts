#!/usr/bin/env node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { HELP, parseCliArgs } from "./args";
import { LeakFinder } from "./leak-finder";
import { PlaywrightInterruptedError, PlaywrightRunner } from "./playwright";
import { FileStateStore, type LeakFinderState } from "./state";

function status({ target, items, steps, singletonIndex }: LeakFinderState): string {
  if (target === null) return "No active search. Run playwright-leak-finder to start one.";
  const next = singletonIndex === undefined ? undefined : items[singletonIndex];
  const detail = next?.id === target
    ? "Search finished: no individual predecessor reproduced the failure."
    : `Next step: ${next ? `individual replay of ${next.id}` : steps}`;
  return `Current target is: ${target}\n${detail}`;
}

async function main() {
  const { command, auto, playwrightArgs } = parseCliArgs(process.argv.slice(2));
  const store = new FileStateStore();
  switch (command) {
    case "help": return console.log(HELP);
    case "status": return console.log(status(await store.load()));
    case "reset":
      await store.clear();
      return console.log("Leak finder state cleared.");
  }

  // Concurrent cold transforms can erase each other's source maps. Reuse one cache per search.
  let cache: string | undefined;
  if (!process.env.PLAYWRIGHT_TRANSFORM_CACHE_DIR && !process.env.PWTEST_CACHE_DIR) {
    cache = await mkdtemp(path.join(tmpdir(), "playwright-leak-finder-transforms-"));
    process.env.PWTEST_CACHE_DIR = cache;
  }
  try {
    const finder = new LeakFinder(new PlaywrightRunner(), store);
    const rule = "=".repeat(25);
    while (true) {
      const { lines, done, leakCandidate } = await finder.run(playwrightArgs);
      console.log(`\n${rule} Leak finder ${rule}\n${lines.join("\n")}`);
      if (done || !auto) return done && leakCandidate === null ? 2 : 0;
    }
  } finally {
    if (cache) await rm(cache, { recursive: true, force: true });
  }
}

try {
  process.exitCode = (await main()) ?? 0;
} catch (error) {
  if (error instanceof PlaywrightInterruptedError) {
    process.kill(process.pid, error.signal);
  } else {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
