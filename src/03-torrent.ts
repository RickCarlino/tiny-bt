import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  asBytes,
  asDictionary,
  asList,
  asNumber,
  asText,
  decodeBencode,
  required,
  type BNode
} from "./02-bencode";

const supportedTrackerProtocols = ["http://", "https://"];

export type TorrentFile = {
  path: string[];
  length: number;
  offset: number;
};

export type Torrent = {
  announce: string;
  trackers: string[];
  name: string;
  length: number;
  files: TorrentFile[];
  pieceLength: number;
  pieceHashes: Buffer[];
  infoHash: Buffer;
};

/** Splits concatenated SHA-1 piece hashes into buffers. */
function splitPieceHashes(pieces: Buffer): Buffer[] {
  const hashes: Buffer[] = [];

  for (let offset = 0; offset < pieces.length; offset += 20) {
    hashes.push(pieces.subarray(offset, offset + 20));
  }

  return hashes;
}

/** Adds torrent-stream offsets and rejects duplicate destination paths. */
function withOffsets(files: Array<Omit<TorrentFile, "offset">>): TorrentFile[] {
  const seen = new Set<string>();
  let offset = 0;

  return files.map((file) => {
    const key = file.path.join("/");

    if (seen.has(key)) {
      throw new Error(`duplicate torrent file path "${key}"`);
    }

    seen.add(key);

    const nextOffset = offset + file.length;

    if (!Number.isSafeInteger(nextOffset)) {
      throw new Error("torrent file lengths exceed JavaScript's safe integer range");
    }

    const output = { ...file, offset };
    offset = nextOffset;
    return output;
  });
}

/** Sums the normalized file layout. */
function totalLength(files: TorrentFile[]): number {
  return files.reduce((total, file) => total + file.length, 0);
}

/** Reads a positive integer field. */
function positiveNumber(node: BNode, label: string): number {
  const value = asNumber(node);

  if (value <= 0) {
    throw new Error(`torrent ${label} must be positive`);
  }

  return value;
}

/** Reads a non-negative integer field. */
function nonNegativeNumber(node: BNode, label: string): number {
  const value = asNumber(node);

  if (value < 0) {
    throw new Error(`torrent ${label} must be non-negative`);
  }

  return value;
}

/** Validates one destination path segment from untrusted torrent metadata. */
function pathSegment(segment: string): string {
  if (
    segment === "" ||
    segment === "." ||
    segment === ".." ||
    segment.includes("/") ||
    segment.includes("\\") ||
    segment.includes("\0")
  ) {
    throw new Error(`unsafe torrent path segment "${segment}"`);
  }

  return segment;
}

/** Reads the file list from a multi-file torrent and includes the root name. */
function multiFileTorrentFiles(info: Map<string, BNode>, name: string): TorrentFile[] {
  const files = asList(required(info, "files"));

  if (files.length === 0) {
    throw new Error("multi-file torrent has no files");
  }

  return withOffsets(
    files.map((node) => {
      const file = asDictionary(node);
      const path = asList(required(file, "path")).map((segment) => pathSegment(asText(segment)));

      if (path.length === 0) {
        throw new Error("torrent file path is empty");
      }

      return {
        path: [name, ...path],
        length: nonNegativeNumber(required(file, "length"), "file length")
      };
    })
  );
}

/** Builds the normalized file layout for either torrent metadata shape. */
function torrentFiles(info: Map<string, BNode>, name: string): TorrentFile[] {
  if (info.has("files")) {
    return multiFileTorrentFiles(info, name);
  }

  return withOffsets([
    {
      path: [name],
      length: nonNegativeNumber(required(info, "length"), "length")
    }
  ]);
}

/** Collects unique HTTP tracker announce URLs from metainfo. */
function trackerUrls(root: Map<string, BNode>): string[] {
  const urls: string[] = [];
  const announceList = root.get("announce-list");

  if (announceList) {
    for (const tier of asList(announceList)) {
      for (const tracker of asList(tier)) {
        urls.push(asText(tracker));
      }
    }
  }

  urls.push(asText(required(root, "announce")));

  return [...new Set(urls)].filter((url) =>
    supportedTrackerProtocols.some((protocol) => url.startsWith(protocol))
  );
}

/** Parses a torrent metainfo buffer. */
export function parseTorrent(data: Buffer): Torrent {
  const root = asDictionary(decodeBencode(data));
  const infoNode = required(root, "info");
  const info = asDictionary(infoNode);
  const name = pathSegment(asText(required(info, "name")));
  const files = torrentFiles(info, name);
  const pieces = asBytes(required(info, "pieces"));

  if (pieces.length % 20 !== 0) {
    throw new Error("torrent piece hash field is not a multiple of 20 bytes");
  }

  return {
    announce: asText(required(root, "announce")),
    trackers: trackerUrls(root),
    name,
    length: totalLength(files),
    files,
    pieceLength: positiveNumber(required(info, "piece length"), "piece length"),
    pieceHashes: splitPieceHashes(pieces),
    infoHash: createHash("sha1").update(data.subarray(infoNode.start, infoNode.end)).digest()
  };
}

/** Reads and parses a torrent metainfo file from disk. */
export async function readTorrent(path: string): Promise<Torrent> {
  return parseTorrent(await readFile(path));
}

/** Returns the byte length of a torrent piece. */
export function pieceSize(torrent: Torrent, index: number): number {
  const start = index * torrent.pieceLength;
  return Math.min(torrent.pieceLength, torrent.length - start);
}
