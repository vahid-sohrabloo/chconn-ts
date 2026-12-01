import type { ByteWriter } from "../internal/bytes.js";

export type SettingValue = string | number | bigint | boolean;

/** The textual form of a setting value the server expects: booleans as 1/0. */
export function settingText(value: SettingValue): string {
  return typeof value === "boolean" ? (value ? "1" : "0") : String(value);
}

/** The server's setting flags (`BaseSettingsHelpers::Flags`): an unknown name fails the query. */
const SETTING_IMPORTANT = 0x01;
/**
 * The server's setting flags: the value is a literal (a quoted string here), and a name that is not
 * a built-in setting is a custom one, checked against the server's custom-setting prefixes.
 */
const SETTING_CUSTOM = 0x02;

/**
 * Writes (name, flags, value) per setting; the caller writes the terminator. Every setting has
 * flags `IMPORTANT | CUSTOM` and its text as a quoted string literal: the server then sets a
 * built-in setting from the string as the HTTP interface sets it from a URL parameter, sets a
 * custom one, and fails an unknown name as it does (`UNKNOWN_SETTING`). (With flags 0 the server
 * ignores an unknown name; with `SETTING_IMPORTANT` alone, 26.8 closes the connection without an
 * error on one.)
 */
export function encodeSettings(w: ByteWriter, s: Readonly<Record<string, SettingValue>>): void {
  for (const [name, value] of Object.entries(s)) {
    w.string(name);
    w.u8(SETTING_IMPORTANT | SETTING_CUSTOM);
    w.string(`'${settingText(value).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`);
  }
}
