import { createHash } from "node:crypto";
import { mkdir, open, stat, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { formatBytes } from "./01-bytes";
import { pieceSize, type Torrent, type TorrentFile } from "./03-torrent";

export type BlockRequest = {
  piece: number;
  begin: number;
  length: number;
};

type FileRange = {
  file: TorrentFile;
  fileOffset: number;
  torrentOffset: number;
  length: number;
};

export class PieceAttempt {
  readonly data: Buffer;
  private nextBegin = 0;
  private pending = new Map<number, number>();
  private received = 0;

  /** Creates a mutable download attempt for one piece. */
  constructor(
    readonly index: number,
    readonly size: number
  ) {
    this.data = Buffer.alloc(size);
  }

  /** Returns whether every requested block has arrived. */
  get complete(): boolean {
    return this.received === this.size;
  }

  /** Allocates more block requests up to the pending limit. */
  nextRequests(limit: number): BlockRequest[] {
    const requests: BlockRequest[] = [];

    while (this.pending.size < limit && this.nextBegin < this.size) {
      const begin = this.nextBegin;
      const length = Math.min(16 * 1024, this.size - begin);
      this.pending.set(begin, length);
      this.nextBegin += length;
      requests.push({ piece: this.index, begin, length });
    }

    return requests;
  }

  /** Records a received block if it matches a pending request. */
  receive(begin: number, block: Buffer): boolean {
    const length = this.pending.get(begin);

    if (length !== block.length) {
      return false;
    }

    this.pending.delete(begin);
    block.copy(this.data, begin);
    this.received += block.length;
    return true;
  }
}

export class PieceStore {
  readonly completed: Uint8Array;
  readonly pieceCount: number;
  completedBytes = 0;

  private active = new Map<number, PieceAttempt>();
  private files = new Map<string, FileHandle>();
  private waiters: Array<() => void> = [];
  private existed = false;

  /** Creates piece tracking for a torrent's destination files. */
  constructor(
    readonly torrent: Torrent,
    readonly outputDir: string
  ) {
    this.pieceCount = torrent.pieceHashes.length;
    this.completed = new Uint8Array(this.pieceCount);
  }

  /** Returns the path the completed download will occupy. */
  get outputPath(): string {
    if (this.torrent.files.length === 1 && this.torrent.files[0].path.length === 1) {
      return this.pathFor(this.torrent.files[0]);
    }

    return join(this.outputDir, this.torrent.name);
  }

  /** Opens and sizes every destination file. */
  async open(): Promise<void> {
    for (const file of this.torrent.files) {
      const path = this.pathFor(file);
      const existing = await stat(path).catch(() => undefined);
      this.existed ||= !!existing && existing.size > 0;

      await mkdir(dirname(path), { recursive: true });

      const handle = await open(path, "r+").catch(async (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") {
          return open(path, "w+");
        }

        throw error;
      });

      await handle.truncate(file.length);
      this.files.set(path, handle);
    }
  }

  /** Closes destination file handles. */
  async close(): Promise<void> {
    try {
      for (const file of this.files.values()) {
        await file.close();
      }
    } finally {
      this.files.clear();
    }
  }

  /** Verifies already downloaded pieces on disk. */
  async verifyExistingPieces(report: (done: number, total: number) => void): Promise<void> {
    if (!this.existed) {
      return;
    }

    for (let index = 0; index < this.pieceCount; index += 1) {
      const piece = await this.readPiece(index);

      if (this.valid(index, piece)) {
        this.completed[index] = 1;
        this.completedBytes += piece.length;
      }

      report(index + 1, this.pieceCount);
    }

    this.changed();
  }

  /** Claims an available incomplete piece for download. */
  claimPiece(available: Uint8Array): PieceAttempt | undefined {
    if (this.done) {
      return undefined;
    }

    for (let index = 0; index < this.pieceCount; index += 1) {
      if (!this.completed[index] && !this.active.has(index) && available[index]) {
        const piece = new PieceAttempt(index, pieceSize(this.torrent, index));
        this.active.set(index, piece);
        return piece;
      }
    }

    return undefined;
  }

  /** Releases a claimed piece back to the pool. */
  abandon(piece: PieceAttempt | undefined): void {
    if (piece && this.active.get(piece.index) === piece) {
      this.active.delete(piece.index);
      this.changed();
    }
  }

  /** Verifies, writes, and marks a completed piece. */
  async finish(piece: PieceAttempt): Promise<boolean> {
    if (this.active.get(piece.index) !== piece) {
      return false;
    }

    this.active.delete(piece.index);

    if (!this.valid(piece.index, piece.data)) {
      this.changed();
      return false;
    }

    await this.writePiece(piece.index, piece.data);
    this.completed[piece.index] = 1;
    this.completedBytes += piece.data.length;
    this.changed();
    return true;
  }

  /** Waits until piece state changes or a timeout elapses. */
  waitForChange(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      let timer: Timer;

      const done = () => {
        clearTimeout(timer);
        this.waiters = this.waiters.filter((waiter) => waiter !== done);
        resolve();
      };

      timer = setTimeout(done, timeoutMs);
      this.waiters.push(done);
    });
  }

  /** Returns the number of bytes left to download. */
  get remainingBytes(): number {
    return this.torrent.length - this.completedBytes;
  }

  /** Returns whether all torrent bytes are complete. */
  get done(): boolean {
    return this.completedBytes === this.torrent.length;
  }

  /** Formats a one-line download progress summary. */
  progressLine(peers: number): string {
    const percent = ((this.completedBytes / this.torrent.length) * 100).toFixed(2).padStart(6);
    return `${percent}% ${formatBytes(this.completedBytes)} / ${formatBytes(this.torrent.length)} from ${peers} peers`;
  }

  /** Reads one complete piece from the destination file. */
  private async readPiece(index: number): Promise<Buffer> {
    const size = pieceSize(this.torrent, index);
    return this.readAt(index * this.torrent.pieceLength, size);
  }

  /** Writes one complete piece to the destination files. */
  private async writePiece(index: number, data: Buffer): Promise<void> {
    await this.writeAt(index * this.torrent.pieceLength, data);
  }

  /** Checks a piece against its expected SHA-1 hash. */
  private valid(index: number, data: Buffer): boolean {
    return createHash("sha1").update(data).digest().equals(this.torrent.pieceHashes[index]);
  }

  /** Wakes listeners waiting for piece state changes. */
  private changed(): void {
    const waiters = this.waiters;
    this.waiters = [];
    waiters.forEach((waiter) => waiter());
  }

  /** Reads bytes from the torrent stream, crossing files when needed. */
  private async readAt(offset: number, length: number): Promise<Buffer> {
    const data = Buffer.alloc(length);
    let dataOffset = 0;

    for (const range of this.rangesFor(offset, length)) {
      await this.handleFor(range.file).read(data, dataOffset, range.length, range.fileOffset);
      dataOffset += range.length;
    }

    return data;
  }

  /** Writes bytes into the torrent stream, crossing files when needed. */
  private async writeAt(offset: number, data: Buffer): Promise<void> {
    let dataOffset = 0;

    for (const range of this.rangesFor(offset, data.length)) {
      await this.handleFor(range.file).write(data, dataOffset, range.length, range.fileOffset);
      dataOffset += range.length;
    }
  }

  /** Maps a torrent-stream byte range onto one or more files. */
  private rangesFor(offset: number, length: number): FileRange[] {
    const end = offset + length;
    const ranges: FileRange[] = [];

    for (const file of this.torrent.files) {
      const fileStart = file.offset;
      const fileEnd = file.offset + file.length;
      const start = Math.max(offset, fileStart);
      const stop = Math.min(end, fileEnd);

      if (start < stop) {
        ranges.push({
          file,
          fileOffset: start - fileStart,
          torrentOffset: start,
          length: stop - start
        });
      }
    }

    const mapped = ranges.reduce((total, range) => total + range.length, 0);

    if (mapped !== length) {
      throw new Error("piece range falls outside torrent files");
    }

    return ranges;
  }

  /** Returns the open file handle for one torrent file or throws. */
  private handleFor(file: TorrentFile): FileHandle {
    const handle = this.files.get(this.pathFor(file));

    if (!handle) {
      throw new Error("piece store is not open");
    }

    return handle;
  }

  /** Returns the local filesystem path for one torrent file. */
  private pathFor(file: TorrentFile): string {
    return join(this.outputDir, ...file.path);
  }
}
