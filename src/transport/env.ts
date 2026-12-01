/// <reference types="node" />
import { constants } from "node:buffer";
import os from "node:os";

export interface ClientEnvironment {
  osUser: string;
  hostname: string;
}

/** OS user and hostname sent in ClientInfo; empty strings where they cannot be read. */
export function clientEnvironment(): ClientEnvironment {
  let osUser = "";
  let hostname = "";
  try {
    osUser = os.userInfo().username;
  } catch {
    // No passwd entry (e.g. some containers).
  }
  try {
    hostname = os.hostname();
  } catch {
    // Leave empty.
  }
  return { osUser, hostname };
}

/** V8's maximum string length, in characters (for the compat layer's text error). */
export const MAX_STRING_LENGTH: number = constants.MAX_STRING_LENGTH;
