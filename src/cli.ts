#!/usr/bin/env node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LeakFinder } from "./leak-finder";
import { PlaywrightInterruptedError, PlaywrightRunner } from "./playwright";
import { FileStateStore, type LeakFinderState } from "./state";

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
  const targetIndex = state.items.length - 1;
  const detail = state.start === state.end
    ? (state.scanIndex ?? 0) >= targetIndex
      ? "Search finished: no individual predecessor reproduced the failure."
      : `Next step: individual replay of ${state.items[state.scanIndex ?? 0]!.id}`
    : `Suspects remaining: ${state.end - state.start}`;
  return `Current target is: ${state.target}\n${detail}`;
}

async function main() {
  const { command, auto, playwrightArgs } = parseArgs(process.argv.slice(2));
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
