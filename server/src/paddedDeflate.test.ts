import { randomBytes } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { deflatePadding } from "./paddedDeflate.js";

const sector = 4096;
const dense = (length: number) => Buffer.from(randomBytes(length).map((byte) => byte || 1));
const chunk = (length: number) => Buffer.concat([dense(length), Buffer.alloc((sector - length % sector) % sector)]);
const inflate = (packed: Buffer) => inflateRawSync(Buffer.concat([packed, Buffer.from([0x03, 0x00])]));

describe("deflating only the padding of a block", () => {
  it.each([
    ["nothing", Buffer.alloc(0)],
    ["one byte", Buffer.from([7])],
    ["one zero", Buffer.alloc(1)],
    ["only zeros, ending inside a sector", Buffer.alloc(5 * sector + 17)],
    ["data without padding, longer than a stored block", dense(200_000)],
    ["padding too short to gain anything", chunk(sector - 20)],
    ["padding of exactly the shortest run", chunk(sector - 64)],
    ["empty sectors before and between chunks", Buffer.concat([Buffer.alloc(3 * sector), chunk(5000), Buffer.alloc(2 * sector), chunk(300)])],
    ["a chunk starting with zeros", Buffer.concat([Buffer.alloc(100), dense(6000)])],
    ["a block cut off inside the padding", chunk(1000).subarray(0, 3000)]
  ])("restores %s", (_name, block) => {
    expect(inflate(deflatePadding(block)).equals(block)).toBe(true);
  });

  it("keeps a region file close to the size of its chunks", () => {
    const lengths = Array.from({ length: 256 }, (_, index) => 100 + (index * 2711) % 20_000);
    const block = Buffer.concat(lengths.map(chunk));
    const packed = deflatePadding(block);

    expect(inflate(packed).equals(block)).toBe(true);
    expect(packed.byteLength).toBeLessThan(lengths.reduce((total, length) => total + length, 0) + lengths.length * 60);
  });
});
