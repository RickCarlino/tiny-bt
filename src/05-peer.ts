import net from "node:net";
import type { Peer } from "./04-tracker";

export type PeerMessage =
  | { type: "keepAlive" }
  | { type: "choke" }
  | { type: "unchoke" }
  | { type: "interested" }
  | { type: "notInterested" }
  | { type: "have"; index: number }
  | { type: "bitfield"; bitfield: Buffer }
  | { type: "request"; index: number; begin: number; length: number }
  | { type: "piece"; index: number; begin: number; block: Buffer }
  | { type: "cancel"; index: number; begin: number; length: number }
  | { type: "port"; port: number }
  | { type: "unknown"; id: number; payload: Buffer };

const peerMessageId = {
  choke: 0,
  unchoke: 1,
  interested: 2,
  notInterested: 3,
  have: 4,
  bitfield: 5,
  request: 6,
  piece: 7,
  cancel: 8,
  port: 9
} as const;

/** Checks whether a bitfield advertises one piece. */
export function bitfieldHasPiece(bitfield: Buffer, index: number): boolean {
  const byte = bitfield[Math.floor(index / 8)];
  return byte !== undefined && (byte & (0x80 >> (index % 8))) !== 0;
}

class SocketReader {
  private chunks: Buffer[] = [];
  private size = 0;
  private wake?: () => void;
  private error?: Error;

  /** Buffers incoming socket bytes for exact-size reads. */
  constructor(socket: net.Socket) {
    socket.on("data", (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      this.chunks.push(buffer);
      this.size += buffer.length;
      this.wake?.();
    });

    socket.once("error", (error) => this.close(error));
    socket.once("close", () => this.close(new Error("peer closed")));
  }

  /** Reads exactly the requested bytes from buffered chunks. */
  async read(size: number): Promise<Buffer> {
    while (this.size < size) {
      if (this.error) {
        throw this.error;
      }

      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }

    return this.take(size);
  }

  /** Removes and returns bytes from the front of the buffer. */
  private take(size: number): Buffer {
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

  /** Stores a terminal socket error and wakes pending readers. */
  private close(error: Error): void {
    this.error = error;
    this.wake?.();
  }
}

/** Fails a peer read if it exceeds the timeout. */
function readWithTimeout(read: Promise<Buffer>, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("peer read timed out")), timeoutMs);

    read.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/** Builds the BitTorrent protocol handshake bytes. */
function handshake(infoHash: Buffer, peerId: Buffer): Buffer {
  const protocol = Buffer.from("BitTorrent protocol", "ascii");
  const message = Buffer.alloc(49 + protocol.length);
  message[0] = protocol.length;
  protocol.copy(message, 1);
  infoHash.copy(message, 1 + protocol.length + 8);
  peerId.copy(message, 1 + protocol.length + 8 + 20);
  return message;
}

/** Decodes a request or cancel range message. */
function readRangeMessage(type: "request" | "cancel", payload: Buffer): PeerMessage {
  return {
    type,
    index: payload.readUInt32BE(1),
    begin: payload.readUInt32BE(5),
    length: payload.readUInt32BE(9)
  };
}

/** Decodes a piece data message. */
function readPieceMessage(payload: Buffer): PeerMessage {
  return {
    type: "piece",
    index: payload.readUInt32BE(1),
    begin: payload.readUInt32BE(5),
    block: payload.subarray(9)
  };
}

/** Resolves when a socket connects or rejects on timeout. */
function waitForConnect(socket: net.Socket, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("peer connect timed out"));
    }, timeoutMs);

    socket.once("connect", () => {
      clearTimeout(timer);
      resolve();
    });

    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

export class PeerWire {
  private socket?: net.Socket;
  private reader?: SocketReader;

  /** Creates a peer wire connection for one remote peer. */
  constructor(
    readonly peer: Peer,
    private readonly infoHash: Buffer,
    private readonly peerId: Buffer
  ) {}

  /** Opens the socket and completes the BitTorrent handshake. */
  async open(): Promise<void> {
    const socket = net.createConnection({ host: this.peer.host, port: this.peer.port });
    socket.setNoDelay(true);
    this.socket = socket;
    this.reader = new SocketReader(socket);

    await waitForConnect(socket, 10_000);
    socket.write(handshake(this.infoHash, this.peerId));

    const length = (await readWithTimeout(this.read(1), 10_000))[0];
    const payload = await readWithTimeout(this.read(length + 48), 10_000);
    const protocol = payload.subarray(0, length).toString("ascii");
    const hash = payload.subarray(length + 8, length + 28);

    if (protocol !== "BitTorrent protocol") {
      throw new Error(`${this.label} spoke ${protocol}`);
    }

    if (!hash.equals(this.infoHash)) {
      throw new Error(`${this.label} served the wrong torrent`);
    }
  }

  /** Reads and decodes the next peer wire message. */
  async nextMessage(): Promise<PeerMessage> {
    const header = await this.read(4);
    const length = header.readUInt32BE(0);

    if (length === 0) {
      return { type: "keepAlive" };
    }

    const payload = await this.read(length);
    const id = payload[0];

    switch (id) {
      case peerMessageId.choke:
        return { type: "choke" };
      case peerMessageId.unchoke:
        return { type: "unchoke" };
      case peerMessageId.interested:
        return { type: "interested" };
      case peerMessageId.notInterested:
        return { type: "notInterested" };
      case peerMessageId.have:
        return { type: "have", index: payload.readUInt32BE(1) };
      case peerMessageId.bitfield:
        return { type: "bitfield", bitfield: payload.subarray(1) };
      case peerMessageId.request:
        return readRangeMessage("request", payload);
      case peerMessageId.piece:
        return readPieceMessage(payload);
      case peerMessageId.cancel:
        return readRangeMessage("cancel", payload);
      case peerMessageId.port:
        return { type: "port", port: payload.readUInt16BE(1) };
      default:
        return { type: "unknown", id, payload: payload.subarray(1) };
    }
  }

  /** Sends an interested message to the peer. */
  interested(): void {
    this.send(peerMessageId.interested);
  }

  /** Requests a block from a piece. */
  request(index: number, begin: number, length: number): void {
    const payload = Buffer.alloc(12);
    payload.writeUInt32BE(index, 0);
    payload.writeUInt32BE(begin, 4);
    payload.writeUInt32BE(length, 8);
    this.send(peerMessageId.request, payload);
  }

  /** Closes the peer socket immediately. */
  destroy(): void {
    this.socket?.destroy();
  }

  /** Returns a host:port label for logs and errors. */
  get label(): string {
    return `${this.peer.host}:${this.peer.port}`;
  }

  /** Writes a peer wire message to the socket. */
  private send(id: number, payload = Buffer.alloc(0)): void {
    const message = Buffer.alloc(5 + payload.length);
    message.writeUInt32BE(1 + payload.length, 0);
    message[4] = id;
    payload.copy(message, 5);
    this.socket?.write(message);
  }

  /** Reads exactly the requested number of bytes. */
  private read(size: number): Promise<Buffer> {
    if (!this.reader) {
      throw new Error("peer is not open");
    }

    return this.reader.read(size);
  }
}
