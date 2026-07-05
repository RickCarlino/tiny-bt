import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PieceStore } from "../src/06-pieces";
import type { Torrent } from "../src/03-torrent";

/** Computes SHA-1 hashes for each fixture piece. */
function pieceHashes(data: Buffer, pieceLength: number): Buffer[] {
  const hashes: Buffer[] = [];

  for (let offset = 0; offset < data.length; offset += pieceLength) {
    hashes.push(createHash("sha1").update(data.subarray(offset, offset + pieceLength)).digest());
  }

  return hashes;
}

/** Completes the next available piece with fixture bytes. */
async function finishNextPiece(store: PieceStore, data: Buffer): Promise<void> {
  const available = new Uint8Array(store.pieceCount);
  available.fill(1);

  const piece = store.claimPiece(available);
  expect(piece).toBeDefined();

  const request = piece!.nextRequests(8)[0];
  expect(request.length).toBe(data.length);
  expect(piece!.receive(request.begin, data)).toBe(true);
  expect(await store.finish(piece!)).toBe(true);
}

test("writes and resumes pieces that cross file boundaries", async () => {
  const data = Buffer.from("abcdefghij");
  const pieceLength = 8;
  const torrent: Torrent = {
    announce: "http://tracker",
    trackers: ["http://tracker"],
    name: "bundle",
    length: data.length,
    files: [
      { path: ["bundle", "a.txt"], length: 5, offset: 0 },
      { path: ["bundle", "b.txt"], length: 5, offset: 5 }
    ],
    pieceLength,
    pieceHashes: pieceHashes(data, pieceLength),
    infoHash: createHash("sha1").update("fixture").digest()
  };
  const outputDir = await mkdtemp(join(tmpdir(), "tiny-bt-store-test-"));
  const store = new PieceStore(torrent, outputDir);

  try {
    await store.open();
    await finishNextPiece(store, data.subarray(0, 8));
    await finishNextPiece(store, data.subarray(8));
    await store.close();

    expect(await readFile(join(outputDir, "bundle", "a.txt"))).toEqual(Buffer.from("abcde"));
    expect(await readFile(join(outputDir, "bundle", "b.txt"))).toEqual(Buffer.from("fghij"));
    expect(store.outputPath).toBe(join(outputDir, "bundle"));

    const resumed = new PieceStore(torrent, outputDir);
    try {
      await resumed.open();
      await resumed.verifyExistingPieces(() => undefined);

      expect(resumed.done).toBe(true);
      expect(resumed.completedBytes).toBe(data.length);
    } finally {
      await resumed.close().catch(() => undefined);
    }
  } finally {
    await store.close().catch(() => undefined);
    await rm(outputDir, { recursive: true, force: true });
  }
});
