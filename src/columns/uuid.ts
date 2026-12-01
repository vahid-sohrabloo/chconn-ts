import { FixedStorage } from "./numeric.js";

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 16 bytes per row: two little-endian UInt64 halves, high half first. */
export class UUIDColumn extends FixedStorage<Uint8Array, string> {
  constructor() {
    super(Uint8Array, "UUID", 16);
  }

  protected override get(i: number): string {
    const d = this.data;
    const o = i * 16;
    let s = "";
    for (let k = 0; k < 16; k++) {
      // Canonical byte k lives at half*8 + (7 - k % 8).
      const b = d[o + (k < 8 ? 7 - k : 15 - (k - 8))] as number;
      if (k === 4 || k === 6 || k === 8 || k === 10) s += "-";
      s += HEX[b];
    }
    return s;
  }

  protected override put(i: number, value: string): void {
    if (!UUID_RE.test(value)) throw new RangeError(`invalid UUID: ${value}`);
    const h = value.replace(/-/g, "");
    const o = i * 16;
    for (let k = 0; k < 16; k++) {
      this.data[o + (k < 8 ? 7 - k : 15 - (k - 8))] = Number.parseInt(h.substr(k * 2, 2), 16);
    }
  }
}
