import { expect, test } from "bun:test";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { PeerWire } from "../src/05-peer";

class TestReader {
  private chunks: Buffer[] = [];
  private size = 0;
  private wake?: () => void;

  /** Buffers test socket bytes for exact-size reads. */
  constructor(socket: net.Socket) {
    socket.on("data", (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      this.chunks.push(buffer);
      this.size += buffer.length;
      this.wake?.();
    });
  }

  /** Reads exactly the requested bytes from the test socket. */
  async read(size: number): Promise<Buffer> {
    while (this.size < size) {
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
function listen(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}

/** Closes a TCP server and resolves when done. */
function close(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/** Serves a scripted peer wire exchange for the test. */
async function servePeer(socket: net.Socket, infoHash: Buffer, peerId: Buffer): Promise<void> {
  const reader = new TestReader(socket);
  const handshake = await reader.read(68);
  expect(handshake.subarray(28, 48).equals(infoHash)).toBe(true);

  socket.write(handshakeMessage(infoHash, peerId));
  socket.write(peerMessage(5, Buffer.from([0x80])));
  socket.write(peerMessage(1));

  const interested = await reader.read(5);
  expect(interested.readUInt32BE(0)).toBe(1);
  expect(interested[4]).toBe(2);

  const request = await reader.read(17);
  expect(request.readUInt32BE(0)).toBe(13);
  expect(request[4]).toBe(6);
  expect(request.readUInt32BE(5)).toBe(0);
  expect(request.readUInt32BE(9)).toBe(0);
  expect(request.readUInt32BE(13)).toBe(5);

  const block = Buffer.from("hello");
  const payload = Buffer.alloc(8 + block.length);
  payload.writeUInt32BE(0, 0);
  payload.writeUInt32BE(0, 4);
  block.copy(payload, 8);
  socket.write(peerMessage(7, payload));
}

test("speaks the core peer wire messages", async () => {
  const infoHash = Buffer.alloc(20, 1);
  const clientPeerId = Buffer.alloc(20, 2);
  const serverPeerId = Buffer.alloc(20, 3);
  let serverError: unknown;
  let handled!: Promise<void>;

  const server = net.createServer((socket) => {
    handled = servePeer(socket, infoHash, serverPeerId).catch((error) => {
      serverError = error;
    });
  });

  await listen(server);

  const port = (server.address() as AddressInfo).port;
  const wire = new PeerWire({ host: "127.0.0.1", port, source: "test" }, infoHash, clientPeerId);

  try {
    await wire.open();

    const bitfield = await wire.nextMessage();
    expect(bitfield.type).toBe("bitfield");
    expect(bitfield.type === "bitfield" && bitfield.bitfield.equals(Buffer.from([0x80]))).toBe(true);

    expect((await wire.nextMessage()).type).toBe("unchoke");

    wire.interested();
    wire.request(0, 0, 5);

    const piece = await wire.nextMessage();
    expect(piece.type).toBe("piece");
    expect(piece.type === "piece" && piece.block.toString("utf8")).toBe("hello");

    await handled;
    expect(serverError).toBeUndefined();
  } finally {
    wire.destroy();
    await close(server);
  }
});
