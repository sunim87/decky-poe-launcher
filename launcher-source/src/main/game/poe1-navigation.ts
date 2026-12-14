let generation = 0;
let confirmed = -1;
let finish: ((started: boolean) => void) | undefined;

export function onPoe1Start() {
  confirmed = generation;
  finish?.(true);
}

export function watchPoe1() {
  finish?.(false);
  const id = ++generation;
  const current = () => id === generation;
  return {
    current,
    handedOff(): Promise<boolean> {
      if (!current() || confirmed === id)
        return Promise.resolve(confirmed === id);
      return new Promise((resolve) => {
        const done = (started: boolean) => {
          clearTimeout(timer);
          finish = undefined;
          resolve(started);
        };
        const timer = setTimeout(() => done(false), 10000);
        finish = done;
      });
    },
  };
}
