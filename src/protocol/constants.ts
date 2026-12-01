/** Client protocol revision advertised in the hello; the negotiated revision is min(this, server). */
export const CLIENT_REVISION = 54464;

export const ClientPacket = { Hello: 0, Query: 1, Data: 2, Cancel: 3, Ping: 4 } as const;

export const ServerPacket = {
  Hello: 0,
  Data: 1,
  Exception: 2,
  Progress: 3,
  Pong: 4,
  EndOfStream: 5,
  ProfileInfo: 6,
  Totals: 7,
  Extremes: 8,
  Log: 10,
  TableColumns: 11,
  ProfileEvents: 14,
  TimezoneUpdate: 17,
} as const;

// Revision gates (all <= CLIENT_REVISION).
export const REV_CLIENT_INFO = 54032;
export const REV_SERVER_TIMEZONE = 54058;
export const REV_QUOTA_KEY_IN_CLIENT_INFO = 54060;
export const REV_SERVER_DISPLAY_NAME = 54372;
export const REV_VERSION_PATCH = 54401;
export const REV_CLIENT_WRITE_INFO = 54420;
export const REV_SETTINGS_AS_STRINGS = 54429;
export const REV_INTERSERVER_SECRET = 54441;
export const REV_OPENTELEMETRY = 54442;
export const REV_DISTRIBUTED_DEPTH = 54448;
export const REV_INITIAL_QUERY_START_TIME = 54449;
export const REV_PARALLEL_REPLICAS = 54453;
export const REV_CUSTOM_SERIALIZATION = 54454;
export const REV_QUOTA_KEY = 54458;
export const REV_PARAMETERS = 54459;
export const REV_SERVER_QUERY_TIME_IN_PROGRESS = 54460;
export const REV_PASSWORD_COMPLEXITY_RULES = 54461;
export const REV_INTERSERVER_SECRET_V2 = 54462;
export const REV_TOTAL_BYTES_IN_PROGRESS = 54463;
export const REV_TIMEZONE_UPDATES = 54464;
