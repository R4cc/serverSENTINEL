import { constants as zlibConstants, deflateRawSync } from "node:zlib";

const sectorBytes = 4096;
const minimumZeroRun = 64;
const maximumStoredBlock = 0xffff;
const zeros = Buffer.alloc(sectorBytes);
const zeroRuns: Buffer[] = [];

function zeroRun(length: number) {
  return zeroRuns[length] ??= deflateRawSync(zeros.subarray(0, length), { finishFlush: zlibConstants.Z_SYNC_FLUSH });
}

function zeroTailStart(block: Buffer, start: number, end: number) {
  let index = end;
  while (index > start && block[index - 1] === 0) index -= 1;
  return index;
}

/** Deflate blocks that copy everything except the zeros filling up 4 KiB sectors, for region files whose chunks are already compressed. */
export function deflatePadding(block: Buffer) {
  const parts: Buffer[] = [];
  let total = 0;
  const add = (part: Buffer) => {
    parts.push(part);
    total += part.byteLength;
  };
  const addStored = (start: number, end: number) => {
    for (let offset = start; offset < end; offset += maximumStoredBlock) {
      const length = Math.min(maximumStoredBlock, end - offset);
      const header = Buffer.allocUnsafe(5);
      header[0] = 0;
      header.writeUInt16LE(length, 1);
      header.writeUInt16LE(length ^ 0xffff, 3);
      add(header);
      add(block.subarray(offset, offset + length));
    }
  };
  const addZeros = (length: number) => {
    for (let left = length; left > 0; left -= sectorBytes) add(zeroRun(Math.min(left, sectorBytes)));
  };

  let dataStart = 0;
  let zeroStart = -1;
  for (let sector = 0; sector < block.byteLength; sector += sectorBytes) {
    const end = Math.min(sector + sectorBytes, block.byteLength);
    const tail = zeroTailStart(block, sector, end);
    if (tail === sector) {
      if (zeroStart < 0) zeroStart = sector;
      continue;
    }
    if (zeroStart >= 0) {
      addStored(dataStart, zeroStart);
      addZeros(sector - zeroStart);
      dataStart = sector;
      zeroStart = -1;
    }
    if (end - tail >= minimumZeroRun) zeroStart = tail;
  }
  addStored(dataStart, zeroStart < 0 ? block.byteLength : zeroStart);
  if (zeroStart >= 0) addZeros(block.byteLength - zeroStart);
  return Buffer.concat(parts, total);
}
