import * as fs from "node:fs/promises";

// Read only the PE headers. An HTTP 200 response with an intact signature
// can still end halfway through a section or a certificate table. This is a
// format/length check, not a check of the publisher or the file contents.
export async function verifyWindowsBinary(file: string, size: number) {
  const invalid = new Error(
    "다운로드한 실행 파일 형식이 올바르지 않습니다. 네트워크 연결을 확인하고 다시 시도해 주세요.",
  );
  if (size < 88) throw invalid;
  const handle = await fs.open(file, "r");
  try {
    const header = Buffer.alloc(64);
    if (
      (await handle.read(header, 0, 64, 0)).bytesRead !== 64 ||
      header.readUInt16LE(0) !== 0x5a4d
    )
      throw invalid;
    const offset = header.readUInt32LE(60);
    if (
      offset < 64 ||
      offset > size - 24 ||
      (await handle.read(header, 0, 24, offset)).bytesRead !== 24 ||
      header.readUInt32LE(0) !== 0x4550
    )
      throw invalid;

    const sections = header.readUInt16LE(6);
    const optionalSize = header.readUInt16LE(20);
    const tableSize = optionalSize + sections * 40;
    const start = offset + 24;
    if (!sections || sections > 96 || optionalSize < 96 || start + tableSize > size)
      throw invalid;
    const table = Buffer.alloc(tableSize);
    if ((await handle.read(table, 0, tableSize, start)).bytesRead !== tableSize)
      throw invalid;

    const magic = table.readUInt16LE(0);
    const directories = magic === 0x10b ? 96 : magic === 0x20b ? 112 : 0;
    if (!directories || optionalSize < directories) throw invalid;
    const count = table.readUInt32LE(directories - 4);
    if (directories + count * 8 > optionalSize) throw invalid;
    const headersEnd = table.readUInt32LE(60);
    if (headersEnd < start + tableSize || headersEnd > size) throw invalid;
    // The certificate directory uses a file offset, unlike the other RVAs.
    if (count > 4) {
      const cert = directories + 4 * 8;
      if (table.readUInt32LE(cert) + table.readUInt32LE(cert + 4) > size)
        throw invalid;
    }
    for (let pos = optionalSize; pos < tableSize; pos += 40) {
      const length = table.readUInt32LE(pos + 16);
      if (!length) continue; // Uninitialized sections have no raw data.
      const raw = table.readUInt32LE(pos + 20);
      if (raw < headersEnd || raw + length > size) throw invalid;
    }
  } finally {
    await handle.close();
  }
}
