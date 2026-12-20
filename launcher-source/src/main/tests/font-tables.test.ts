// @vitest-environment node
import fs from "node:fs";
import path from "node:path";

import opentype from "opentype.js";
import { expect, it } from "vitest";

import { FONT_MUTATION_DEFINITIONS } from "../../shared/font-targets";
import { mutateOtfSfnt, mutateTtfSfnt } from "../workers/otfMutator";

const rule = FONT_MUTATION_DEFINITIONS["Noto Sans CJK TC Book"];

function testOtf() {
  const outline = new opentype.Path();
  outline.moveTo(0, 0);
  outline.lineTo(500, 0);
  outline.lineTo(500, 500);
  outline.close();
  const glyph = (name: string, unicode: number) =>
    new opentype.Glyph({ name, unicode, advanceWidth: 600, path: outline });
  return Buffer.from(new opentype.Font({
    familyName: "Fixture", styleName: "Regular", unitsPerEm: 1000,
    ascender: 850, descender: -150, glyphs: [glyph(".notdef", 0), glyph("ga", 0xac00)],
  }).toArrayBuffer());
}

function table(bytes: Buffer, tag: string) {
  for (let i = 0; i < bytes.readUInt16BE(4); i++) {
    const index = 12 + i * 16;
    if (bytes.toString("ascii", index, index + 4) !== tag) continue;
    const begin = bytes.readUInt32BE(index + 8);
    return { index, bytes: bytes.subarray(begin, begin + bytes.readUInt32BE(index + 12)) };
  }
  throw new Error("Missing " + tag);
}

for (const { label, load, convert, outline } of [
  { label: "TTF", load: () => fs.readFileSync(path.resolve(__dirname,
    "../../renderer/assets/fonts/GmarketSansTTFBold.ttf")), convert: mutateTtfSfnt, outline: "glyf" },
  { label: "OTF", load: testOtf, convert: mutateOtfSfnt, outline: "CFF " },
]) {
  it(label + " preserves outlines and Unicode mappings without external samples", () => {
    const bytes = load();
    const output = convert(bytes, rule, 100);
    for (const tag of [outline, "cmap"]) {
      expect(table(output, tag).bytes.equals(table(bytes, tag).bytes)).toBe(true);
    }
    const parsed = opentype.parse(new Uint8Array(output).buffer);
    expect(parsed.charToGlyphIndex("가")).toBeGreaterThan(0);
    expect(parsed.names.fontFamily.en).toBe(rule.family);
  });

  it(label + " rejects a truncated outline instead of emitting an incomplete font", () => {
    const bytes = load();
    const index = table(bytes, outline).index;
    bytes.writeUInt32BE(bytes.length - bytes.readUInt32BE(index + 8) + 1, index + 12);
    expect(() => convert(bytes, rule, 100)).toThrow(/폰트/);
  });

  it(label + " rejects a broken name record before installing it", () => {
    const bytes = load();
    table(bytes, "name").bytes.writeUInt16BE(65535, 16);
    expect(() => convert(bytes, rule, 100)).toThrow(/폰트/);
  });
}
