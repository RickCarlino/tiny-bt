// Spans keep exact bencoded bytes available for info-hash hashing.
type BSpan = { start: number; end: number };

export type BBytes = BSpan & { type: "bytes"; value: Buffer };
export type BInteger = BSpan & { type: "integer"; value: number };
export type BList = BSpan & { type: "list"; value: BNode[] };
export type BDictionary = BSpan & {
  type: "dictionary";
  value: Map<string, BNode>;
};
export type BNode = BBytes | BInteger | BList | BDictionary;

const bencodeByte = {
  colon: 0x3a,
  dictionary: 0x64,
  end: 0x65,
  integer: 0x69,
  list: 0x6c,
  digit0: 0x30,
  digit9: 0x39
} as const;

class BencodeParser {
  private offset = 0;

  /** Creates a parser over a bencoded byte buffer. */
  constructor(private readonly data: Buffer) {}

  /** Parses the next bencode value at the current offset. */
  parseValue(): BNode {
    const byte = this.peek();

    switch (byte) {
      case bencodeByte.dictionary:
        return this.parseDictionary();
      case bencodeByte.list:
        return this.parseList();
      case bencodeByte.integer:
        return this.parseInteger();
    }

    if (byte >= bencodeByte.digit0 && byte <= bencodeByte.digit9) {
      return this.parseBytes();
    }

    throw new Error(`unexpected byte 0x${byte.toString(16)} at ${this.offset}`);
  }

  /** Throws if unread bytes remain after parsing. */
  expectEnd(): void {
    if (this.offset !== this.data.length) {
      throw new Error(`unexpected trailing data at ${this.offset}`);
    }
  }

  /** Parses a bencode dictionary and its nested values. */
  private parseDictionary(): BDictionary {
    const start = this.offset;
    this.offset += 1;
    const value = new Map<string, BNode>();

    while (this.peek() !== bencodeByte.end) {
      const key = this.parseBytes().value.toString("utf8");
      value.set(key, this.parseValue());
    }

    this.offset += 1;

    return { type: "dictionary", value, start, end: this.offset };
  }

  /** Parses a bencode list and its nested values. */
  private parseList(): BList {
    const start = this.offset;
    this.offset += 1;
    const value: BNode[] = [];

    while (this.peek() !== bencodeByte.end) {
      value.push(this.parseValue());
    }

    this.offset += 1;

    return { type: "list", value, start, end: this.offset };
  }

  /** Parses a bencode integer value. */
  private parseInteger(): BInteger {
    const start = this.offset;
    this.offset += 1;
    const end = this.findByte(bencodeByte.end);
    const text = this.data.toString("ascii", this.offset, end);
    const value = Number(text);

    if (!Number.isSafeInteger(value) || text !== String(value)) {
      throw new Error(`invalid integer at ${start}`);
    }

    this.offset = end + 1;

    return { type: "integer", value, start, end: this.offset };
  }

  /** Parses a length-prefixed byte string. */
  private parseBytes(): BBytes {
    const start = this.offset;
    const colon = this.findByte(bencodeByte.colon);
    const text = this.data.toString("ascii", this.offset, colon);
    const length = Number(text);

    if (!Number.isSafeInteger(length) || length < 0 || text !== String(length)) {
      throw new Error(`invalid byte string length at ${start}`);
    }

    this.offset = colon + 1;
    const end = this.offset + length;

    if (end > this.data.length) {
      throw new Error(`byte string overruns input at ${start}`);
    }

    const value = this.data.subarray(this.offset, end);
    this.offset = end;

    return { type: "bytes", value, start, end };
  }

  /** Finds the next matching byte from the current offset. */
  private findByte(byte: number): number {
    const index = this.data.indexOf(byte, this.offset);

    if (index === -1) {
      throw new Error(`missing byte 0x${byte.toString(16)} after ${this.offset}`);
    }

    return index;
  }

  /** Reads the next byte without advancing the parser. */
  private peek(): number {
    if (this.offset >= this.data.length) {
      throw new Error("unexpected end of bencode");
    }

    return this.data[this.offset];
  }
}

/** Parses bencoded bytes into a node tree with source spans. */
export function decodeBencode(input: Buffer | Uint8Array): BNode {
  const data = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const parser = new BencodeParser(data);
  const value = parser.parseValue();
  parser.expectEnd();
  return value;
}

/** Returns a dictionary node value or throws on type mismatch. */
export function asDictionary(node: BNode): Map<string, BNode> {
  if (node.type !== "dictionary") {
    throw new Error(`expected dictionary, got ${node.type}`);
  }

  return node.value;
}

/** Returns a list node value or throws on type mismatch. */
export function asList(node: BNode): BNode[] {
  if (node.type !== "list") {
    throw new Error(`expected list, got ${node.type}`);
  }

  return node.value;
}

/** Returns a byte string node value or throws on type mismatch. */
export function asBytes(node: BNode): Buffer {
  if (node.type !== "bytes") {
    throw new Error(`expected bytes, got ${node.type}`);
  }

  return node.value;
}

/** Decodes a byte string node as UTF-8 text. */
export function asText(node: BNode): string {
  return asBytes(node).toString("utf8");
}

/** Returns an integer node value or throws on type mismatch. */
export function asNumber(node: BNode): number {
  if (node.type !== "integer") {
    throw new Error(`expected integer, got ${node.type}`);
  }

  return node.value;
}

/** Gets a required bencode dictionary entry or throws. */
export function required(map: Map<string, BNode>, key: string): BNode {
  const value = map.get(key);

  if (!value) {
    throw new Error(`missing bencode key "${key}"`);
  }

  return value;
}
