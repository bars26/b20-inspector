// Block number to time. Base went from 2 s to 0.2 s blocks in late 2026 and may change again, so nothing here
// assumes a constant spacing: times are read off straight lines between real block/timestamp pairs.
import { NETWORKS, type BlockTime, type NetworkId } from "./rpc.ts";

/** Real pairs, oldest first. Blocks are evenly spaced between two neighbours. */
export type Timeline = BlockTime[];

/** With 0.2 s blocks several share one whole-second timestamp, so even exact pairs sit up to 1 s off the line. */
const TOLERANCE = 1.5;

const at = (a: BlockTime, b: BlockTime, block: number) => a.timestamp + ((block - a.block) * (b.timestamp - a.timestamp)) / (b.block - a.block);

/** Unix seconds of a block, within about a second. Blocks outside the timeline continue its first or last line. */
export function blockTime(line: Timeline, block: number): number {
  let i = 1;
  while (i < line.length - 1 && line[i].block < block) i++;
  return Math.round(at(line[i - 1], line[i], block));
}

/** Index files published before timelines existed only carry `anchor`; the known changes fill in the rest. */
export function timelineOf(meta: { network: NetworkId; anchor: BlockTime; timeline?: Timeline }): Timeline {
  return meta.timeline ?? [...knownTimes(meta.network, meta.anchor.block), meta.anchor];
}

export const knownTimes = (network: NetworkId, before: number): Timeline => NETWORKS[network].blockTimes.filter((p) => p.block < before);

/**
 * Extend the timeline to `end`. The block halfway is checked against the chain, and where it is off the line
 * the gap is halved until the change in spacing is pinned down. Without a change this costs one lookup.
 */
export async function extendTimeline(line: Timeline, end: BlockTime, timeAt: (block: number) => Promise<number>): Promise<Timeline> {
  const last = line[line.length - 1];
  if (end.block <= last.block) return line;
  async function between(a: BlockTime, b: BlockTime): Promise<Timeline> {
    if (b.block - a.block < 2) return [];
    const block = Math.floor((a.block + b.block) / 2);
    const mid = { block, timestamp: await timeAt(block) };
    if (Math.abs(mid.timestamp - at(a, b, block)) <= TOLERANCE) return [];
    return [...(await between(a, mid)), mid, ...(await between(mid, b))];
  }
  return simplify([...line, ...(await between(last, end)), end]);
}

/** Drop the pairs that already lie on a line between others, so the list only grows when the spacing changes. */
function simplify(line: Timeline): Timeline {
  const first = line[0], last = line[line.length - 1];
  let worst = 0, off = TOLERANCE;
  for (let i = 1; i < line.length - 1; i++) {
    const d = Math.abs(line[i].timestamp - at(first, last, line[i].block));
    if (d > off) [worst, off] = [i, d];
  }
  return worst ? [...simplify(line.slice(0, worst + 1)), ...simplify(line.slice(worst)).slice(1)] : line.length > 1 ? [first, last] : line;
}
