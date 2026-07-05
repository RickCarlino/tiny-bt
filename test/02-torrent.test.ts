import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { parseTorrent, pieceSize } from "../src/03-torrent";

test("reads the included Ubuntu torrent", async () => {
  const torrent = parseTorrent(Buffer.from(await Bun.file("ubuntu.torrent").arrayBuffer()));

  expect(torrent.name).toBe("ubuntu-26.04-live-server-amd64.iso");
  expect(torrent.length).toBe(2918598656);
  expect(torrent.files).toEqual([
    {
      path: ["ubuntu-26.04-live-server-amd64.iso"],
      length: 2918598656,
      offset: 0
    }
  ]);
  expect(torrent.pieceLength).toBe(262144);
  expect(torrent.pieceHashes).toHaveLength(11134);
  expect(torrent.infoHash.toString("hex")).toBe("e1fc140a6391357fa1cf08ddb70274f9c05eb88b");
  expect(pieceSize(torrent, torrent.pieceHashes.length - 1)).toBe(149504);
});

test("normalizes multi-file torrent metadata into one byte stream", () => {
  const pieces = Buffer.concat([Buffer.alloc(20, 1), Buffer.alloc(20, 2), Buffer.alloc(20, 3)]);
  const info = Buffer.concat([
    Buffer.from("d5:filesl"),
    Buffer.from("d6:lengthi5e4:pathl5:a.binee"),
    Buffer.from("d6:lengthi7e4:pathl3:dir5:b.binee"),
    Buffer.from("e4:name5:album12:piece lengthi4e6:pieces60:"),
    pieces,
    Buffer.from("e")
  ]);
  const torrent = parseTorrent(
    Buffer.concat([Buffer.from("d8:announce14:http://tracker4:info"), info, Buffer.from("e")])
  );

  expect(torrent.name).toBe("album");
  expect(torrent.length).toBe(12);
  expect(torrent.files).toEqual([
    { path: ["album", "a.bin"], length: 5, offset: 0 },
    { path: ["album", "dir", "b.bin"], length: 7, offset: 5 }
  ]);
  expect(torrent.pieceHashes).toHaveLength(3);
  expect(torrent.infoHash).toEqual(createHash("sha1").update(info).digest());
});

test("rejects unsafe torrent file paths", () => {
  const pieces = Buffer.alloc(20, 1);
  const info = Buffer.concat([
    Buffer.from("d5:filesl"),
    Buffer.from("d6:lengthi1e4:pathl2:..ee"),
    Buffer.from("e4:name4:root12:piece lengthi4e6:pieces20:"),
    pieces,
    Buffer.from("e")
  ]);

  expect(() =>
    parseTorrent(Buffer.concat([Buffer.from("d8:announce14:http://tracker4:info"), info, Buffer.from("e")]))
  ).toThrow("unsafe torrent path segment");
});
