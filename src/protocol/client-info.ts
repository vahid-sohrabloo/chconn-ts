import type { ByteWriter } from "../internal/bytes.js";
import {
  CLIENT_REVISION,
  REV_DISTRIBUTED_DEPTH,
  REV_INITIAL_QUERY_START_TIME,
  REV_OPENTELEMETRY,
  REV_PARALLEL_REPLICAS,
  REV_QUOTA_KEY_IN_CLIENT_INFO,
  REV_VERSION_PATCH,
} from "./constants.js";

export interface ClientInfoValues {
  osUser: string;
  hostname: string;
  clientName: string;
  quotaKey: string;
}

/** Writes the ClientInfo block of a Query packet; `revision` is the negotiated revision. */
export function encodeClientInfo(w: ByteWriter, revision: number, o: ClientInfoValues): void {
  w.u8(1); // query_kind = INITIAL_QUERY
  w.string(""); // initial user
  w.string(""); // initial query id
  w.string("[::ffff:127.0.0.1]:0"); // initial address
  if (revision >= REV_INITIAL_QUERY_START_TIME) w.u64(0n);
  w.u8(1); // interface = TCP
  w.string(o.osUser);
  w.string(o.hostname);
  w.string(o.clientName);
  w.uvarint(0); // client version major
  w.uvarint(1); // client version minor
  w.uvarint(CLIENT_REVISION);
  if (revision >= REV_QUOTA_KEY_IN_CLIENT_INFO) w.string(o.quotaKey);
  if (revision >= REV_DISTRIBUTED_DEPTH) w.uvarint(0);
  if (revision >= REV_VERSION_PATCH) w.uvarint(0);
  if (revision >= REV_OPENTELEMETRY) w.u8(0); // no trace context
  if (revision >= REV_PARALLEL_REPLICAS) {
    w.uvarint(0); // collaborate_with_initiator
    w.uvarint(0); // count_participating_replicas
    w.uvarint(0); // number_of_current_replica
  }
}
