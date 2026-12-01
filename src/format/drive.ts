import type { StreamDecoder } from "./stream-decoder.js";

/**
 * @internal Feeds `source` to `dec` and yields each decoded item, lazily (each item can be consumed
 * before the next is decoded). For an async source it applies StreamDecoder's idle policy: while a
 * flush could succeed (`deferred`) and the next chunk is slow, flush on idle with exponential backoff.
 * At the end of the source, throws DecodeError if undecoded bytes remain.
 */
export async function* driveDecoder<T>(
  dec: StreamDecoder<T>,
  source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
): AsyncGenerator<T, void> {
  if (!(Symbol.asyncIterator in source)) {
    for (const chunk of source) yield* dec.pushIter(chunk);
    yield* dec.endIter();
    return;
  }
  const it = source[Symbol.asyncIterator]();
  let delay = 1;
  try {
    for (;;) {
      const next = it.next();
      let result: IteratorResult<Uint8Array> | undefined;
      while (result === undefined) {
        if (!dec.deferred) {
          result = await next;
          break;
        }
        const timer = idle(delay);
        const r = await Promise.race([next, timer.promise]);
        timer.cancel();
        if (r !== IDLE) {
          result = r;
          break;
        }
        let got = false;
        for (const item of dec.flushIter()) {
          got = true;
          yield item;
        }
        delay = got ? 1 : delay * 2;
      }
      if (result.done) break;
      for (const item of dec.pushIter(result.value)) {
        delay = 1;
        yield item;
      }
    }
    yield* dec.endIter();
  } finally {
    Promise.resolve(it.return?.()).catch(() => {});
  }
}

const IDLE = Symbol("idle");

function idle(ms: number): { promise: Promise<typeof IDLE>; cancel: () => void } {
  let id: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<typeof IDLE>((resolve) => {
    id = setTimeout(() => resolve(IDLE), ms);
  });
  return { promise, cancel: () => clearTimeout(id) };
}
