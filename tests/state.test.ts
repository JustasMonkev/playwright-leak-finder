import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileStateStore, type LeakFinderState } from "playwright-leak-finder";

const validState: LeakFinderState = {
  target: "demo.spec.ts › test5",
  playwrightArgs: ["--project=chromium"],
  items: [
    { id: "demo.spec.ts › test1", file: "demo.spec.ts", line: 3 },
    { id: "demo.spec.ts › test5", file: "demo.spec.ts", line: 12 },
  ],
  start: 0,
  end: 1,
};

describe("FileStateStore", () => {
  let directory: string;
  let store: FileStateStore;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "leak-finder-state-"));
    store = new FileStateStore(directory);
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("returns null when nothing was saved", async () => {
    expect(await store.load()).toBeNull();
  });

  it("round-trips a saved bisecting state and a scanning state", async () => {
    await store.save(validState);
    expect(await store.load()).toEqual(validState);

    const scanning: LeakFinderState = { ...validState, start: 1, end: 1, scanIndex: 0, checked: [0] };
    await store.save(scanning);
    expect(await store.load()).toEqual(scanning);
  });

  it("removes the temporary snapshot when it cannot replace the destination", async () => {
    await mkdir(path.join(directory, "state.json"));
    await expect(store.save(validState)).rejects.toThrow();
    expect(await readdir(directory)).toEqual(["state.json"]);
  });

  it.each([
    ["corrupt json", "not json"],
    ["truncated json", '{"target":"t"'],
    ["wrong top-level shape", "[]"],
    ["legacy steps schema", '{"steps":"a","target":"t","items":[]}'],
    ["missing playwrightArgs", JSON.stringify({ ...validState, playwrightArgs: undefined })],
    ["non-string playwrightArgs", JSON.stringify({ ...validState, playwrightArgs: [1] })],
    ["fewer than 2 items", JSON.stringify({ ...validState, items: [validState.items[1]] })],
    ["invalid item shape", JSON.stringify({ ...validState, items: [{ id: 1 }, validState.items[1]] })],
    ["negative item line", JSON.stringify({ ...validState, items: [{ id: "a", file: "a.ts", line: -1 }, validState.items[1]] })],
    ["fractional item line", JSON.stringify({ ...validState, items: [{ id: "a", file: "a.ts", line: 1.5 }, validState.items[1]] })],
    ["blank item file", JSON.stringify({ ...validState, items: [{ id: "a", file: "", line: 1 }, validState.items[1]] })],
    ["target mismatch with last item", JSON.stringify({ ...validState, target: "other" })],
    ["inverted range", JSON.stringify({ ...validState, start: 1, end: 0 })],
    ["out-of-bounds end", JSON.stringify({ ...validState, end: 5 })],
    ["empty range without scanIndex", JSON.stringify({ ...validState, start: 1, end: 1 })],
    ["scanIndex with non-empty range", JSON.stringify({ ...validState, scanIndex: 0 })],
    ["out-of-bounds scanIndex", JSON.stringify({ ...validState, start: 1, end: 1, scanIndex: 2 })],
    ["out-of-bounds checked index", JSON.stringify({ ...validState, checked: [1] })],
  ])("returns null for %s", async (_label, raw) => {
    await writeFile(path.join(directory, "state.json"), raw);
    expect(await store.load()).toBeNull();
  });

  it("clears the saved state and treats clearing an absent file as a no-op", async () => {
    await expect(store.clear()).resolves.toBeUndefined();
    await store.save(validState);
    await store.clear();
    expect(await store.load()).toBeNull();
  });
});
