import type { ByteReader, ByteWriter } from "../internal/bytes.js";
import {
  CLIENT_REVISION,
  ClientPacket,
  REV_INTERSERVER_SECRET_V2,
  REV_PASSWORD_COMPLEXITY_RULES,
  REV_QUOTA_KEY,
  REV_SERVER_DISPLAY_NAME,
  REV_SERVER_TIMEZONE,
  REV_VERSION_PATCH,
} from "./constants.js";

export interface ServerInfo {
  name: string;
  major: number;
  minor: number;
  patch: number;
  /** The negotiated-from server protocol revision; undefined over HTTP, which has none. */
  revision: number | undefined;
  timezone: string;
  displayName: string;
}

export function encodeClientHello(
  w: ByteWriter,
  o: { clientName: string; database: string; user: string; password: string },
): void {
  w.uvarint(ClientPacket.Hello);
  w.string(o.clientName);
  w.uvarint(0); // client version major
  w.uvarint(1); // client version minor
  w.uvarint(CLIENT_REVISION);
  w.string(o.database);
  w.string(o.user);
  w.string(o.password);
}

/** Decodes the server hello body (after packet code 0). */
export function decodeServerHello(r: ByteReader): ServerInfo & { revision: number } {
  const name = r.string();
  const major = r.uvarint();
  const minor = r.uvarint();
  const revision = r.uvarint();
  const v = Math.min(CLIENT_REVISION, revision);
  const timezone = v >= REV_SERVER_TIMEZONE ? r.string() : "";
  const displayName = v >= REV_SERVER_DISPLAY_NAME ? r.string() : "";
  const patch = v >= REV_VERSION_PATCH ? r.uvarint() : 0;
  if (v >= REV_PASSWORD_COMPLEXITY_RULES) {
    for (let n = r.uvarint(); n > 0; n--) {
      r.string(); // pattern
      r.string(); // message
    }
  }
  if (v >= REV_INTERSERVER_SECRET_V2) r.skip(8); // nonce
  return { name, major, minor, patch, revision, timezone, displayName };
}

export function encodeAddendum(w: ByteWriter, revision: number, quotaKey: string): void {
  if (Math.min(CLIENT_REVISION, revision) >= REV_QUOTA_KEY) w.string(quotaKey);
}
