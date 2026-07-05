import { asBytes, asDictionary, asNumber, asText, decodeBencode } from "./02-bencode";
import { percentEncodeBytes } from "./01-bytes";
import type { Torrent } from "./03-torrent";

export type Peer = {
  host: string;
  port: number;
  source: string;
};

export type AnnounceOptions = {
  peerId: Buffer;
  port: number;
  downloaded: number;
  left: number;
  event?: "started" | "completed" | "stopped";
  numWant?: number;
};

/** Parses compact IPv4 peer entries. */
function parseCompactPeers4(bytes: Buffer, source: string): Peer[] {
  const peers: Peer[] = [];

  for (let offset = 0; offset + 6 <= bytes.length; offset += 6) {
    peers.push({
      host: `${bytes[offset]}.${bytes[offset + 1]}.${bytes[offset + 2]}.${bytes[offset + 3]}`,
      port: bytes.readUInt16BE(offset + 4),
      source
    });
  }

  return peers.filter((peer) => peer.port > 0);
}

/** Parses compact IPv6 peer entries. */
function parseCompactPeers6(bytes: Buffer, source: string): Peer[] {
  const peers: Peer[] = [];

  for (let offset = 0; offset + 18 <= bytes.length; offset += 18) {
    const groups: string[] = [];

    for (let index = 0; index < 16; index += 2) {
      groups.push(bytes.readUInt16BE(offset + index).toString(16));
    }

    peers.push({
      host: groups.join(":"),
      port: bytes.readUInt16BE(offset + 16),
      source
    });
  }

  return peers.filter((peer) => peer.port > 0);
}

/** Parses compact or dictionary peer lists from a tracker. */
function parsePeers(node: ReturnType<typeof decodeBencode>, source: string): Peer[] {
  switch (node.type) {
    case "bytes":
      return parseCompactPeers4(node.value, source);
    case "list":
      return node.value.map((peer) => {
        const entry = asDictionary(peer);

        return {
          host: asText(entry.get("ip")!),
          port: asNumber(entry.get("port")!),
          source
        };
      });
    default:
      throw new Error(`expected bytes or list, got ${node.type}`);
  }
}

/** Builds a tracker announce URL for the torrent state. */
function announceUrl(tracker: string, torrent: Torrent, options: AnnounceOptions): string {
  const query = [
    ["info_hash", percentEncodeBytes(torrent.infoHash)],
    ["peer_id", percentEncodeBytes(options.peerId)],
    ["port", String(options.port)],
    ["uploaded", "0"],
    ["downloaded", String(options.downloaded)],
    ["left", String(options.left)],
    ["compact", "1"],
    ["numwant", String(options.numWant ?? 80)]
  ];

  if (options.event) {
    query.push(["event", options.event]);
  }

  const separator = tracker.includes("?") ? "&" : "?";
  const params = query.map(([key, value]) => `${key}=${value}`).join("&");

  return `${tracker}${separator}${params}`;
}

/** Announces to one tracker and parses its peer response. */
async function announce(
  tracker: string,
  torrent: Torrent,
  options: AnnounceOptions
): Promise<Peer[]> {
  const response = await fetch(announceUrl(tracker, torrent, options), {
    signal: AbortSignal.timeout(10_000)
  });

  if (!response.ok) {
    throw new Error(`${tracker} returned HTTP ${response.status}`);
  }

  const data = Buffer.from(await response.arrayBuffer());
  const body = asDictionary(decodeBencode(data));
  const failure = body.get("failure reason");

  if (failure) {
    throw new Error(`${tracker}: ${asText(failure)}`);
  }

  const peers = body.get("peers");
  const peers6 = body.get("peers6");

  return [
    ...(peers ? parsePeers(peers, tracker) : []),
    ...(peers6 ? parseCompactPeers6(asBytes(peers6), tracker) : [])
  ];
}

/** Announces to all trackers and returns unique peers. */
export async function announceToTrackers(
  torrent: Torrent,
  options: AnnounceOptions
): Promise<Peer[]> {
  const attempts = await Promise.allSettled(
    torrent.trackers.map((tracker) => announce(tracker, torrent, options))
  );
  const successes = attempts.filter((attempt) => attempt.status === "fulfilled");

  if (successes.length === 0) {
    const reasons = attempts.map((attempt) =>
      attempt.status === "rejected" ? attempt.reason : "unknown failure"
    );
    throw new Error(`all trackers failed: ${reasons.map(String).join("; ")}`);
  }

  const peers = successes.flatMap((attempt) => attempt.value);
  const seen = new Set<string>();

  return peers.filter((peer) => {
    const key = `${peer.host}:${peer.port}`;

    if (seen.has(key)) {
      return false;
    }

    seen.add(key);
    return true;
  });
}
