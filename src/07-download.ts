import { createPeerId } from "./01-bytes";
import { PeerWire, bitfieldHasPiece, type PeerMessage } from "./05-peer";
import { PieceAttempt, PieceStore } from "./06-pieces";
import { announceToTrackers, type Peer } from "./04-tracker";
import type { Torrent } from "./03-torrent";

export type DownloadOptions = {
  outputDir: string;
  port: number;
  maxPeers: number;
};

/** Returns the next peer message or undefined on timeout. */
function messageOrTimeout(
  message: Promise<PeerMessage>,
  timeoutMs: number
): Promise<PeerMessage | undefined> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), timeoutMs);

    message.then(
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

/** Downloads available pieces from one peer. */
async function runPeer(
  peer: Peer,
  torrent: Torrent,
  peerId: Buffer,
  store: PieceStore
): Promise<void> {
  const wire = new PeerWire(peer, torrent.infoHash, peerId);
  const available = new Uint8Array(torrent.pieceHashes.length);
  let choked = true;
  let piece: PieceAttempt | undefined;
  let lastMessage = Date.now();
  let nextMessage: Promise<PeerMessage> | undefined;

  try {
    await wire.open();
    wire.interested();

    nextMessage = wire.nextMessage();

    while (!store.done) {
      if (!choked && !piece) {
        piece = store.claimPiece(available);
      }

      if (!choked && piece) {
        for (const request of piece.nextRequests(8)) {
          wire.request(request.piece, request.begin, request.length);
        }
      }

      if (Date.now() - lastMessage > 45_000) {
        throw new Error(`${wire.label} stalled`);
      }

      const message = await messageOrTimeout(nextMessage, 1000);

      if (!message) {
        continue;
      }

      nextMessage = wire.nextMessage();
      lastMessage = Date.now();

      switch (message.type) {
        case "bitfield":
          for (let index = 0; index < available.length; index += 1) {
            available[index] = bitfieldHasPiece(message.bitfield, index) ? 1 : 0;
          }
          break;
        case "have":
          if (message.index < available.length) {
            available[message.index] = 1;
          }
          break;
        case "unchoke":
          choked = false;
          break;
        case "choke":
          choked = true;
          store.abandon(piece);
          piece = undefined;
          break;
        case "piece":
          if (!piece || message.index !== piece.index) {
            break;
          }

          piece.receive(message.begin, message.block);

          if (!piece.complete) {
            break;
          }

          if (!(await store.finish(piece))) {
            throw new Error(`${wire.label} sent a piece with a bad hash`);
          }

          piece = undefined;
          break;
      }
    }
  } finally {
    nextMessage?.catch(() => undefined);
    store.abandon(piece);
    wire.destroy();
  }
}

class DownloadSession {
  private readonly peerId = createPeerId();
  private readonly queuedOrActivePeers = new Set<string>();
  private readonly retryAfter = new Map<string, number>();
  private readonly peerQueue: Peer[] = [];
  private activePeers = 0;
  private startedAnnounceSent = false;
  private nextAnnounceAt = 0;
  private progressTimer?: Timer;

  /** Creates a download session around shared torrent state. */
  constructor(
    private readonly torrent: Torrent,
    private readonly store: PieceStore,
    private readonly options: DownloadOptions
  ) {}

  /** Runs tracker discovery and peer workers until complete. */
  async start(): Promise<void> {
    console.log(`${this.torrent.name}`);
    console.log(`${this.torrent.pieceHashes.length} pieces, ${this.torrent.trackers.length} trackers`);

    await this.store.verifyExistingPieces((done, total) => {
      if (done % 100 === 0 || done === total) {
        process.stdout.write(`\rchecking existing file ${done}/${total}`);
      }
    });

    if (this.store.completedBytes > 0) {
      process.stdout.write("\n");
    }

    this.progressTimer = setInterval(() => {
      process.stdout.write(`\r${this.store.progressLine(this.activePeers)}`);
    }, 1000);

    while (!this.store.done) {
      if (this.peerQueue.length < this.options.maxPeers && Date.now() >= this.nextAnnounceAt) {
        await this.findPeers(this.startedAnnounceSent ? undefined : "started");
      }

      while (this.activePeers < this.options.maxPeers && this.peerQueue.length > 0) {
        this.startPeer(this.peerQueue.shift()!);
      }

      if (
        this.activePeers === 0 &&
        this.peerQueue.length === 0 &&
        Date.now() >= this.nextAnnounceAt
      ) {
        await this.findPeers();
      }

      await this.store.waitForChange(2000);
    }

    clearInterval(this.progressTimer);
    process.stdout.write(`\r${this.store.progressLine(this.activePeers)}\n`);
    await this.findPeers("completed").catch(() => undefined);
  }

  /** Announces progress and queues newly discovered peers. */
  private async findPeers(event?: "started" | "completed"): Promise<void> {
    const peers = await announceToTrackers(this.torrent, {
      peerId: this.peerId,
      port: this.options.port,
      downloaded: this.store.completedBytes,
      left: this.store.remainingBytes,
      event,
      numWant: 80
    });

    if (event === "started") {
      this.startedAnnounceSent = true;
    }

    this.nextAnnounceAt = Date.now() + (peers.length > 0 ? 60_000 : 10_000);

    for (const peer of peers) {
      const key = `${peer.host}:${peer.port}`;
      const retryAt = this.retryAfter.get(key) ?? 0;

      if (!this.queuedOrActivePeers.has(key) && retryAt <= Date.now()) {
        this.queuedOrActivePeers.add(key);
        this.peerQueue.push(peer);
      }
    }
  }

  /** Starts a peer worker and records retry timing. */
  private startPeer(peer: Peer): void {
    const key = `${peer.host}:${peer.port}`;
    this.activePeers += 1;
    runPeer(peer, this.torrent, this.peerId, this.store)
      .catch(() => undefined)
      .finally(() => {
        this.activePeers -= 1;
        this.queuedOrActivePeers.delete(key);
        this.retryAfter.set(key, Date.now() + 60_000);
      });
  }
}

/** Downloads a torrent to the configured output directory. */
export async function downloadTorrent(torrent: Torrent, options: DownloadOptions): Promise<string> {
  const store = new PieceStore(torrent, options.outputDir);
  const session = new DownloadSession(torrent, store, options);

  await store.open();

  try {
    await session.start();
    return store.outputPath;
  } finally {
    await store.close();
  }
}
