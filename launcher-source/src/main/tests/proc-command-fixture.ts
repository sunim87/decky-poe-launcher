// Like procfs, the handle has no usable file size. A short read need not be EOF.
export function commandFile(value: string, chunkSize = Infinity) {
  const source = Buffer.from(value);
  let position = 0;
  return {
    async read(target: Buffer, offset: number, count: number) {
      const bytesRead = source.copy(
        target, offset, position, position + Math.min(count, chunkSize),
      );
      position += bytesRead;
      return { bytesRead };
    },
    async close() {},
  };
}
