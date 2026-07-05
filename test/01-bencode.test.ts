import { expect, test } from "bun:test";
import { asDictionary, asList, asNumber, asText, decodeBencode, required } from "../src/02-bencode";

test("decodes dictionaries, lists, integers, and byte strings", () => {
  const root = asDictionary(decodeBencode(Buffer.from("d3:barl4:spami42ee3:fooi7ee")));

  expect(asText(asList(required(root, "bar"))[0])).toBe("spam");
  expect(asNumber(asList(required(root, "bar"))[1])).toBe(42);
  expect(asNumber(required(root, "foo"))).toBe(7);
});

test("keeps source offsets for hashing raw bencoded values", () => {
  const data = Buffer.from("d4:infod4:name4:teste5:otheri1ee");
  const root = asDictionary(decodeBencode(data));
  const info = required(root, "info");

  expect(data.subarray(info.start, info.end).toString("ascii")).toBe("d4:name4:teste");
});
