export function isValidSteps(steps: string): boolean {
  return /^[ab]*$/u.test(steps);
}

/** Follow the saved path; an odd pool gives the extra suspect to its first half. */
export function suspectRange(count: number, steps: string, unchecked = 0) {
  if (!isValidSteps(steps)) throw new Error(`Invalid steps "${steps}": only "a" and "b" are allowed`);
  let start = 0;
  let end = count;
  for (const step of steps) {
    const middle = start + Math.ceil((end - start) / 2);
    // Both choices follow a replay of the first half. Don't replay that singleton again.
    if (middle === start + 1 && unchecked === start) unchecked++;
    if (step === "a") end = middle;
    else start = middle;
  }
  return { start, end, unchecked };
}

/** Select the indicated halves of the suspects and always run the target last. */
export function bizect<T>(items: readonly T[], steps = ""): T[] {
  if (steps === "") return [...items];
  const target = items.length - 1;
  const { start, end } = suspectRange(Math.max(0, target), steps);
  return target < 0 ? [] : selectPartition(items, start, end, target);
}

export function selectPartition<T>(items: readonly T[], start: number, end: number, target: number): T[] {
  // Copy by index so even sparse input gives a dense selection, in a single allocation.
  const selection = new Array<T>(end - start + 1);
  for (let i = start; i < end; i++) selection[i - start] = items[i]!;
  selection[end - start] = items[target]!;
  return selection;
}
