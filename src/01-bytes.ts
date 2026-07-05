import { randomBytes } from "node:crypto";
// RFC 3986 unreserved URL chars do not need percent-encoding.
const unreserved = /[A-Za-z0-9._~-]/;

/** Creates this client's 20-byte BitTorrent peer ID. */
export function createPeerId(): Buffer {
  // Peer IDs are 20 bytes; this reserves 8 for the client tag.
  const prefix = Buffer.from("-TB0001-");
  const suffix = Buffer.from(randomBytes(12).toString("base64url").slice(0, 12));

  return Buffer.concat([prefix, suffix]);
}

/** Percent-encodes raw bytes for tracker query values. */
export function percentEncodeBytes(bytes: Buffer): string {
  return [...bytes]
    .map((byte) => {
      const char = String.fromCharCode(byte);
      // Tracker byte values escape as uppercase percent hex.
      return unreserved.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");
}

/** Formats a byte count with binary units. */
export function formatBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;

  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }

  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}
