export function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Deterministic xorshift32 PRNG. */
export function prng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s;
  };
}

export function randomBytes(n: number, seed: number): Uint8Array {
  const next = prng(seed);
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = next() & 0xff;
  return b;
}

/** `unit` repeated to exactly `n` bytes. */
export function repeated(unit: string, n: number): Uint8Array {
  const u = new TextEncoder().encode(unit);
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = u[i % u.length] as number;
  return b;
}
