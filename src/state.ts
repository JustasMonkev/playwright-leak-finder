import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export interface TestItem {
  id: string;
  file: string;
  line: number;
}

export interface LeakFinderState {
  /** Id of the failing test whose leak we are hunting. */
  target: string;
  /** Forwarded Playwright arguments for which this search was captured. */
  playwrightArgs: string[];
  /** Ordered snapshot of the suspects followed by the target as the last item. */
  items: TestItem[];
  /** Active suspect range [start, end). An empty range means bisection is over: see `searchPhase`. */
  start: number;
  end: number;
  /** Next predecessor index to replay in fallback scan; items.length - 1 means finished. */
  scanIndex?: number;
  /** Suspect indices already verified individually during bisection. */
  checked?: number[];
}

export type SearchPhase =
  /** Halving the suspect range [start, end). */
  | { name: "bisecting" }
  /** Bisection found no witness: replaying the predecessor at `index` on its own. */
  | { name: "scanning"; index: number }
  /** Every predecessor was replayed alone and none reproduced the failure. */
  | { name: "exhausted" };

/** Decode where a saved search stands from its range and scan position. */
export function searchPhase(state: LeakFinderState): SearchPhase {
  if (state.start < state.end) return { name: "bisecting" };
  const index = state.scanIndex ?? 0;
  return index < state.items.length - 1 ? { name: "scanning", index } : { name: "exhausted" };
}

export interface StateStore {
  load(): Promise<LeakFinderState | null>;
  save(state: LeakFinderState): Promise<void>;
  clear(): Promise<void>;
}

export const DEFAULT_STATE_DIRECTORY = ".playwright-leak-finder";

/** Persists the search state as JSON so it survives between CLI runs. */
export class FileStateStore implements StateStore {
  private readonly file: string;

  constructor(directory: string = DEFAULT_STATE_DIRECTORY) {
    this.file = path.resolve(directory, "state.json");
  }

  async load(): Promise<LeakFinderState | null> {
    try {
      const raw: unknown = JSON.parse(await readFile(this.file, "utf8"));
      return parseState(raw);
    } catch {
      return null;
    }
  }

  async save(state: LeakFinderState): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(state)}\n`);
      await rename(temporary, this.file);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  async clear(): Promise<void> {
    await rm(this.file, { force: true });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function isTestItem(value: unknown): value is TestItem {
  return isRecord(value) && isNonEmptyString(value.id) && isNonEmptyString(value.file) &&
    isIntInRange(value.line, 1, Number.MAX_SAFE_INTEGER);
}

function parseState(value: unknown): LeakFinderState | null {
  if (!isRecord(value)) return null;
  const { target, playwrightArgs, items, start, end, scanIndex, checked } = value;
  if (!isNonEmptyString(target) ||
      !Array.isArray(playwrightArgs) || !playwrightArgs.every((arg) => typeof arg === "string") ||
      !Array.isArray(items) || items.length < 2 || !items.every(isTestItem) ||
      items.at(-1)!.id !== target) return null;

  const targetIndex = items.length - 1;
  if (!isIntInRange(start, 0, targetIndex) || !isIntInRange(end, start, targetIndex)) return null;

  const state: LeakFinderState = { target, playwrightArgs, items, start, end };
  if (scanIndex !== undefined) {
    if (start !== end || !isIntInRange(scanIndex, 0, targetIndex)) return null;
    state.scanIndex = scanIndex;
  } else if (start === end) {
    return null;
  }
  if (checked !== undefined) {
    if (!Array.isArray(checked) || !checked.every((i) => isIntInRange(i, 0, targetIndex - 1))) return null;
    state.checked = checked;
  }
  return state;
}
