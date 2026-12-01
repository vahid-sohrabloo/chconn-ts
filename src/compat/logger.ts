export interface LogParams {
  module: string;
  message: string;
  args?: Record<string, unknown>;
}
export type ErrorLogParams = LogParams & { err: Error };
export type WarnLogParams = LogParams & { err?: Error };

/** What `log.LoggerClass` instances implement, as in @clickhouse/client. */
export interface Logger {
  trace(params: LogParams): void;
  debug(params: LogParams): void;
  info(params: LogParams): void;
  warn(params: WarnLogParams): void;
  error(params: ErrorLogParams): void;
}

/** Log levels, with the reverse mapping of a numeric enum, as in @clickhouse/client. */
export const ClickHouseLogLevel = {
  TRACE: 0,
  DEBUG: 1,
  INFO: 2,
  WARN: 3,
  ERROR: 4,
  OFF: 127,
  0: "TRACE",
  1: "DEBUG",
  2: "INFO",
  3: "WARN",
  4: "ERROR",
  127: "OFF",
} as const;
export type ClickHouseLogLevel = 0 | 1 | 2 | 3 | 4 | 127;

/** @internal The official client's console logger, with `chconn/compat` as the source. */
export class DefaultLogger implements Logger {
  trace(p: LogParams): void {
    console.debug(...line("TRACE", p));
  }
  debug(p: LogParams): void {
    console.debug(...line("DEBUG", p));
  }
  info(p: LogParams): void {
    console.info(...line("INFO", p));
  }
  warn(p: WarnLogParams): void {
    console.warn(...line("WARN", p), ...(p.err ? ["\nCaused by:", p.err] : []));
  }
  error(p: ErrorLogParams): void {
    console.error(...line("ERROR", p), "\nCaused by:", p.err);
  }
}

function line(level: string, { module, message, args }: LogParams): unknown[] {
  const head = `[${new Date().toISOString()}][${level}][chconn/compat][${module}] ${message}`;
  return args ? [head, "\nArguments:", args] : [head];
}

type WriterParams<P extends LogParams> = Omit<P, "module"> & { module?: string };

/** @internal Writes to a Logger at or above a level, with a default module. */
export class LogWriter {
  constructor(
    private readonly logger: Logger,
    private readonly module: string,
    readonly level: ClickHouseLogLevel,
  ) {
    this.info({ message: `Log level is set to ${ClickHouseLogLevel[level]}` });
  }

  info(p: WriterParams<LogParams>): void {
    if (this.level <= ClickHouseLogLevel.INFO) this.logger.info(this.with(p));
  }

  warn(p: WriterParams<WarnLogParams>): void {
    if (this.level <= ClickHouseLogLevel.WARN) this.logger.warn(this.with(p));
  }

  error(p: WriterParams<ErrorLogParams>): void {
    if (this.level <= ClickHouseLogLevel.ERROR) this.logger.error(this.with(p));
  }

  private with<P extends LogParams>(p: WriterParams<P>): P {
    return { ...p, module: p.module ?? this.module } as P;
  }
}
