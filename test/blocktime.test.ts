import { afterEach, describe, expect, it, vi } from "vitest";
import { blockTime, extendTimeline, knownTimes, timelineOf, type Timeline } from "../src/blocktime.ts";
import { loadIndex } from "../src/feed.ts";
import { derive, type IndexMeta, type Row } from "../src/indexer.ts";
import type { NetworkId, Rpc } from "../src/rpc.ts";

const utc = (s: string) => Date.parse(s) / 1000;

/** A chain whose spacing changes at given blocks; timestamps are whole seconds, as on Base. */
const chain = (start: number, ...parts: [from: number, spacing: number][]) => (block: number) => {
  let t = start;
  parts.forEach(([from, spacing], i) => {
    const until = Math.min(block, parts[i + 1]?.[0] ?? Infinity);
    if (until > from) t += (until - from) * spacing;
  });
  return Math.floor(t + 1e-6);
};
const pair = (time: (b: number) => number, block: number) => ({ block, timestamp: time(block) });
const worstError = (line: Timeline, time: (b: number) => number, from: number, to: number) => {
  let worst = 0;
  for (let i = 0; i <= 5000; i++) {
    const b = Math.round(from + ((to - from) * i) / 5000);
    worst = Math.max(worst, Math.abs(blockTime(line, b) - time(b)));
  }
  return worst;
};
function counting(time: (b: number) => number) {
  const read = { count: 0, timeAt: async (b: number) => (read.count++, time(b)) };
  return read;
}

describe("known block times", () => {
  // Real blocks, read from archive nodes on 2026-12-24. The last one plays the part of an old file's anchor.
  const real: Record<NetworkId, [number, string][]> = {
    base: [
      [51_028_990, "2026-09-08T06:02:07Z"],
      [53_318_888, "2026-10-31T06:12:03Z"],
      [53_556_127, "2026-11-05T18:00:01Z"],
      [54_442_666, "2026-11-07T19:15:08Z"],
      [58_000_000, "2026-11-16T00:52:55Z"],
      [62_000_000, "2026-11-25T07:06:15Z"],
      [74_670_662, "2026-12-24T15:01:48Z"],
    ],
    "base-sepolia": [
      [46_546_104, "2026-09-08T09:41:36Z"],
      [48_418_656, "2026-10-21T18:00:00Z"],
      [49_001_697, "2026-10-23T02:23:28Z"],
      [60_000_000, "2026-11-17T13:24:28Z"],
      [76_013_215, "2026-12-24T15:01:51Z"],
    ],
  };
  it.each(Object.keys(real) as NetworkId[])("dates real %s blocks from an old meta.json that only has an anchor", (network) => {
    const [block, time] = real[network].at(-1)!;
    const line = timelineOf({ network, anchor: { block, timestamp: utc(time) } });
    for (const [b, t] of real[network]) expect(Math.abs(blockTime(line, b) - utc(t)), `block ${b}`).toBeLessThanOrEqual(1);
  });
  it("prefers the published timeline", () => {
    const timeline = [{ block: 0, timestamp: 0 }, { block: 10, timestamp: 100 }];
    expect(blockTime(timelineOf({ network: "base", anchor: timeline[1], timeline }), 5)).toBe(50);
  });
});

describe("extendTimeline", () => {
  it("costs one lookup and does not grow while the spacing stays the same", async () => {
    const time = chain(1_000_000, [0, 2], [100_000, 0.2]);
    let line: Timeline = [pair(time, 0), pair(time, 100_000), pair(time, 150_000)];
    const read = counting(time);
    for (let b = 154_321; b < 400_000; b += 4_567) line = await extendTimeline(line, pair(time, b), read.timeAt);
    expect(line).toHaveLength(3);
    expect(read.count).toBe(54);
    expect(worstError(line, time, 0, line[2].block)).toBeLessThanOrEqual(1);
  });

  it.each([
    ["faster", 0.1],
    ["slower", 1],
  ])("finds a change to %s blocks between two runs", async (_, spacing) => {
    const time = chain(1_000_000, [0, 2], [100_000, 0.2], [512_345, spacing]);
    const read = counting(time);
    const line = await extendTimeline([pair(time, 0), pair(time, 100_000), pair(time, 500_000)], pair(time, 680_000), read.timeAt);
    expect(worstError(line, time, 0, 680_000)).toBeLessThanOrEqual(3);
    expect(line.length).toBeLessThanOrEqual(5);
    expect(read.count).toBeLessThan(60);
  });

  it("finds two changes in one gap", async () => {
    const time = chain(0, [0, 2], [300_000, 1], [700_000, 0.2]);
    const line = await extendTimeline([pair(time, 0)], pair(time, 1_000_000), counting(time).timeAt);
    expect(worstError(line, time, 0, 1_000_000)).toBeLessThanOrEqual(3);
    // Each change is pinned by a couple of neighbouring blocks; everything else is dropped.
    expect(line.length).toBeLessThanOrEqual(8);
  });

  it("starts a fresh index from the known changes", async () => {
    const time = (b: number) => blockTime(timelineOf({ network: "base", anchor: { block: 74_670_662, timestamp: utc("2026-12-24T15:01:48Z") } }), b);
    const read = counting(time);
    const line = await extendTimeline(knownTimes("base", 74_670_662), pair(time, 74_670_662), read.timeAt);
    expect(line.map((p) => p.block)).toEqual([47_700_000, 53_556_127, 74_670_662]);
    expect(read.count).toBe(1);
  });

  it("keeps the timeline when there is nothing new", async () => {
    const line = [{ block: 0, timestamp: 0 }, { block: 10, timestamp: 20 }];
    expect(await extendTimeline(line, line[1], async () => 0)).toBe(line);
  });
});

const row = (block: number) => [`0xb2000000000000000000${block.toString(16).padStart(20, "0")}`, block, 0, `Token ${block}`, `T${block}`, 18, "", ""] as Row;

describe("derive", () => {
  it("cuts recent tokens at seven real days, across a change in spacing", () => {
    // Two days of 2 s blocks, then six days of 0.2 s blocks: the cut falls one day into the old spacing.
    const time = chain(0, [0, 2], [86_400, 0.2]);
    const end = 86_400 + 6 * 432_000;
    const line = [pair(time, 0), pair(time, 86_400), pair(time, end)];
    const rows = [1_000, 43_100, 43_300, 86_400, 500_000, end].map(row);
    expect(derive(rows, line).recent.map((r) => r[1])).toEqual([43_300, 86_400, 500_000, end]);
  });
});

describe("loadIndex", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const DAY = 432_000; // 0.2 s blocks
  const anchor = { block: 74_670_662, timestamp: utc("2026-12-24T15:01:48Z") };
  const head = { number: BigInt(anchor.block + 18_000), timestamp: BigInt(anchor.timestamp + 3_600) };
  const load = (meta: Partial<IndexMeta>, recent: Row[], id: string) => {
    const files: Record<string, unknown> = { "meta.json": { network: "base", fromBlock: 51_028_990, toBlock: anchor.block, count: 0, updatedAt: "", anchor, ...meta }, "recent.json": recent };
    vi.stubGlobal("fetch", async (url: string) => Response.json(files[url.split("/").pop()!] ?? {}));
    vi.spyOn(Date, "now").mockReturnValue(Number(head.timestamp) * 1000);
    return loadIndex({ network: "base", chunk: 50_000n, state: { getBlock: async () => head }, logs: { getLogs: async () => [] } } as unknown as Rpc, id);
  };

  it("works with a file published before timelines and says how far back it reaches", async () => {
    const idx = await load({}, [row(anchor.block - 302_000), row(anchor.block)], "old");
    expect((Number(head.timestamp) - idx.since) / 3600).toBeCloseTo(17.8, 1);
    expect(idx.recent).toHaveLength(2);
    expect(new Date(blockTime(idx.timeline, idx.meta.fromBlock) * 1000).toISOString().slice(0, 10)).toBe("2026-09-08");
  });

  it("covers seven days up to now with a new file, and dates the live blocks from the chain head", async () => {
    const timeline = timelineOf({ network: "base", anchor });
    const idx = await load({ timeline }, [row(anchor.block - 7 * DAY + 100), row(anchor.block - 6 * DAY), row(anchor.block)], "new");
    expect(Number(head.timestamp) - idx.since).toBe(7 * 86_400);
    // The oldest row was inside the window when the index ran an hour ago, and has aged out since.
    expect(idx.recent.map((r) => r[1])).toEqual([anchor.block, anchor.block - 6 * DAY]);
    expect(blockTime(idx.timeline, Number(head.number))).toBe(Number(head.timestamp));
    expect(timeline).toHaveLength(3);
  });
});
