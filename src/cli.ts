#!/usr/bin/env node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LeakFinder } from "./leak-finder";
import { PlaywrightInterruptedError, PlaywrightRunner } from "./playwright";
import { FileStateStore, searchPhase, type LeakFinderState, type StateStore } from "./state";

const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_NO_LEAK = 2;

const HELP = `playwright-leak-finder — find the test that leaks state into a failing one

Usage:
  playwright-leak-finder [options] [playwright-test-args...]

Options:
  --auto        Keep running bisection steps until the search finishes
  --reset       Clear the saved search state and exit
  --status      Print the saved search state and exit
  -h, --help    Show this help

Exit codes:
  0  A leak was found, or a step completed and the search can continue
  1  Error: bad arguments, or Playwright could not run
  2  The search finished without finding a leak

All other arguments are forwarded to \`playwright test\` (--config, --project,
--grep, ...), except flags the search controls (--workers/-j, --reporter,
--max-failures/-x, --list, --retries, --shard, --repeat-each, --last-failed,
--ui, --debug) and bare positional test filters.`;

function parseArgs(argv: readonly string[]) {
  let command: "run" | "reset" | "status" | "help" = "run";
  let auto = false;
  const playwrightArgs: string[] = [];
  for (const arg of argv) {
    switch (arg) {
      case "--help": case "-h": command = "help"; break;
      case "--status": command = "status"; break;
      case "--reset": command = "reset"; break;
      case "--auto": auto = true; break;
      default: playwrightArgs.push(arg);
    }
  }
  return { command, auto, playwrightArgs };
}

function status(state: LeakFinderState | null): string {
  if (!state) return "No active search. Run playwright-leak-finder to start one.";
  return `Current target is: ${state.target}\n${nextStep(state)}`;
}

function nextStep(state: LeakFinderState): string {
  const phase = searchPhase(state);
  switch (phase.name) {
    case "bisecting": return `Suspects remaining: ${state.end - state.start}`;
    case "scanning": return `Next step: individual replay of ${state.items[phase.index]!.id}`;
    case "exhausted": return "Search finished: no individual predecessor reproduced the failure.";
  }
}

async function main(): Promise<number> {
  const { command, auto, playwrightArgs } = parseArgs(process.argv.slice(2));
  const store = new FileStateStore();
  switch (command) {
    case "help":
      console.log(HELP);
      return EXIT_OK;
    case "status":
      console.log(status(await store.load()));
      return EXIT_OK;
    case "reset":
      await store.clear();
      console.log("Leak finder state cleared.");
      return EXIT_OK;
    case "run":
      return withTransformCache(() => search(store, playwrightArgs, auto));
  }
}

/** Run one search step, or with `auto` every step until the search finishes. */
async function search(store: StateStore, playwrightArgs: string[], auto: boolean): Promise<number> {
  const finder = new LeakFinder(new PlaywrightRunner(), store);
  const rule = "=".repeat(25);
  while (true) {
    const { lines, done, leakCandidate } = await finder.run(playwrightArgs);
    console.log(`\n${rule} Leak finder ${rule}\n${lines.join("\n")}`);
    if (done) return leakCandidate === null ? EXIT_NO_LEAK : EXIT_OK;
    if (!auto) return EXIT_OK;
  }
}

// Concurrent cold transforms can erase each other's source maps. Reuse one cache per search.
async function withTransformCache<T>(work: () => Promise<T>): Promise<T> {
  if (process.env.PLAYWRIGHT_TRANSFORM_CACHE_DIR || process.env.PWTEST_CACHE_DIR) return work();
  const cache = await mkdtemp(path.join(tmpdir(), "playwright-leak-finder-transforms-"));
  process.env.PWTEST_CACHE_DIR = cache;
  try {
    return await work();
  } finally {
    await rm(cache, { recursive: true, force: true });
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  if (error instanceof PlaywrightInterruptedError) {
    process.kill(process.pid, error.signal);
  } else {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = EXIT_ERROR;
  }
}
