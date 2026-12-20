// A synthetic PE image with a single 512-byte section, never executed.
export function windowsBinaryFixture(plus = true) {
  const file = Buffer.alloc(1024);
  file.write("MZ");
  file.writeUInt32LE(64, 60);
  file.write("PE", 64);
  file.writeUInt16LE(plus ? 0x8664 : 0x14c, 68);
  file.writeUInt16LE(1, 70);
  const optionalSize = plus ? 240 : 224;
  file.writeUInt16LE(optionalSize, 84);
  file.writeUInt16LE(2, 86);
  file.writeUInt16LE(plus ? 0x20b : 0x10b, 88);
  file.writeUInt32LE(512, 88 + 60);
  file.writeUInt32LE(16, 88 + (plus ? 108 : 92));
  const section = 88 + optionalSize;
  file.write(".text", section);
  file.writeUInt32LE(512, section + 16);
  file.writeUInt32LE(512, section + 20);
  return file;
}
