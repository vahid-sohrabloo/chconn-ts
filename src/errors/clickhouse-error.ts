import { ChconnError } from "../errors.js";
import { errorCodeNames } from "./codes.js";

/** An exception reported by the ClickHouse server. A nested server exception is `cause`. */
export class ClickHouseError extends ChconnError {
  /** ClickHouse error code, e.g. 60. */
  readonly code: number;
  /** Upstream name of `code`, e.g. "UNKNOWN_TABLE"; undefined for codes this library does not know. */
  readonly codeName: string | undefined;
  /** Server exception class, e.g. "DB::Exception". */
  readonly serverName: string;
  /** Server-side stack trace. */
  readonly stackTrace: string;
  declare readonly cause?: ClickHouseError;

  constructor(fields: {
    code: number;
    serverName: string;
    message: string;
    stackTrace: string;
    cause?: ClickHouseError | undefined;
  }) {
    super(fields.message, fields.cause === undefined ? undefined : { cause: fields.cause });
    this.code = fields.code;
    this.codeName = errorCodeNames.get(fields.code);
    this.serverName = fields.serverName;
    this.stackTrace = fields.stackTrace;
  }
}
