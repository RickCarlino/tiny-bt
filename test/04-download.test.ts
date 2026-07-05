import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadTorrent } from "../src/07-download";
import type { Torrent } from "../src/03-torrent";

class TestReader {
  private chunks: Buffer[] = [];
  private size = 0;
  private wake?: () => void;
  private error?: Error;

  /** Buffers test socket bytes for exact-size reads. */
  constructor(socket: net.Socket) {
    socket.on("data", (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      this.chunks.push(buffer);
      this.size += buffer.length;
      this.wake?.();
    });

    socket.once("error", (error) => {
      this.error = error;
      this.wake?.();
    });

    socket.once("close", () => {
      this.error = new Error("socket closed");
      this.wake?.();
    });
  }

  /** Reads exactly the requested bytes from the test socket. */
  async read(size: number): Promise<Buffer> {
    while (this.size < size) {
      if (this.error) {
        throw this.error;
      }

      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }

    const output = Buffer.alloc(size);
    let offset = 0;

    while (offset < size) {
      const chunk = this.chunks[0];
      const length = Math.min(chunk.length, size - offset);
      chunk.copy(output, offset, 0, length);
      offset += length;

      if (length === chunk.length) {
        this.chunks.shift();
      } else {
        this.chunks[0] = chunk.subarray(length);
      }
    }

    this.size -= size;
    return output;
  }
}

/** Computes SHA-1 hashes for each fixture piece. */
function pieceHashes(data: Buffer, pieceLength: number): Buffer[] {
  const hashes: Buffer[] = [];

  for (let offset = 0; offset < data.length; offset += pieceLength) {
    hashes.push(createHash("sha1").update(data.subarray(offset, offset + pieceLength)).digest());
  }

  return hashes;
}

/** Builds a compact tracker response for one local peer. */
function trackerResponse(port: number): Buffer {
  const peers = Buffer.from([127, 0, 0, 1, port >> 8, port & 0xff]);
  return Buffer.concat([Buffer.from("d5:peers6:"), peers, Buffer.from("e")]);
}

/** Builds the BitTorrent protocol handshake bytes. */
function handshakeMessage(infoHash: Buffer, peerId: Buffer): Buffer {
  const protocol = Buffer.from("BitTorrent protocol", "ascii");
  const message = Buffer.alloc(49 + protocol.length);
  message[0] = protocol.length;
  protocol.copy(message, 1);
  infoHash.copy(message, 1 + protocol.length + 8);
  peerId.copy(message, 1 + protocol.length + 28);
  return message;
}

/** Builds a length-prefixed peer wire message. */
function peerMessage(id: number, payload = Buffer.alloc(0)): Buffer {
  const message = Buffer.alloc(5 + payload.length);
  message.writeUInt32BE(payload.length + 1, 0);
  message[4] = id;
  payload.copy(message, 5);
  return message;
}

/** Starts a TCP server on an ephemeral local port. */
function listenTcp(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}

/** Starts an HTTP server on an ephemeral local port. */
function listenHttp(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}

/** Closes a TCP server and resolves when done. */
function closeTcp(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/** Closes an HTTP server and resolves when done. */
function closeHttp(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/** Serves piece data to the downloader test peer. */
async function serveTorrentPeer(socket: net.Socket, infoHash: Buffer, data: Buffer, pieceLength: number): Promise<void> {
  const reader = new TestReader(socket);
  await reader.read(68);
  socket.write(handshakeMessage(infoHash, Buffer.from("-TEST01-abcdefghijkl")));
  socket.write(peerMessage(5, Buffer.from([0xff])));
  socket.write(peerMessage(1));

  while (!socket.closed) {
    const header = await reader.read(4).catch(() => undefined);

    if (!header) {
      return;
    }

    const length = header.readUInt32BE(0);
    const payload = await reader.read(length);
    const id = payload[0];

    if (id !== 6) {
      continue;
    }

    const index = payload.readUInt32BE(1);
    const begin = payload.readUInt32BE(5);
    const requestLength = payload.readUInt32BE(9);
    const offset = index * pieceLength + begin;
    const block = data.subarray(offset, offset + requestLength);
    const piece = Buffer.alloc(8 + block.length);
    piece.writeUInt32BE(index, 0);
    piece.writeUInt32BE(begin, 4);
    block.copy(piece, 8);
    socket.write(peerMessage(7, piece));
  }
}

test("downloads a complete file through a tracker and peer", async () => {
  const data = Buffer.concat([
    Buffer.from("BitTorrent is just verified pieces.\n"),
    Buffer.alloc(40_000, 7),
    Buffer.from("done\n")
  ]);
  const pieceLength = 16 * 1024;
  const infoHash = createHash("sha1").update("local torrent").digest();
  const peerServer = net.createServer();
  let peerHandled!: Promise<void>;

  peerServer.on("connection", (socket) => {
    peerHandled = serveTorrentPeer(socket, infoHash, data, pieceLength);
  });

  await listenTcp(peerServer);

  const peerPort = (peerServer.address() as net.AddressInfo).port;
  const tracker = http.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end(trackerResponse(peerPort));
  });

  await listenHttp(tracker);

  const trackerPort = (tracker.address() as net.AddressInfo).port;
  const outputDir = await mkdtemp(join(tmpdir(), "tiny-bt-test-"));
  const torrent: Torrent = {
    announce: `http://127.0.0.1:${trackerPort}/announce`,
    trackers: [`http://127.0.0.1:${trackerPort}/announce`],
    name: "fixture.bin",
    length: data.length,
    files: [{ path: ["fixture.bin"], length: data.length, offset: 0 }],
    pieceLength,
    pieceHashes: pieceHashes(data, pieceLength),
    infoHash
  };

  try {
    const path = await downloadTorrent(torrent, { outputDir, port: 6881, maxPeers: 1 });

    expect(await readFile(path)).toEqual(data);
    await peerHandled;
  } finally {
    await closeHttp(tracker);
    await closeTcp(peerServer);
    await rm(outputDir, { recursive: true, force: true });
  }
});
