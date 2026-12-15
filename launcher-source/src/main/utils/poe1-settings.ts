// Sound and renderer use the same INI. Serialize their read/modify/write
// operations even if a settings event finishes after the next button press.
let lastWrite = Promise.resolve();

export function withPoe1Settings<T>(operation: () => Promise<T>): Promise<T> {
  const result = lastWrite.then(operation);
  lastWrite = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}
