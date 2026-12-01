/** Formats whose rows `ResultSet.stream()` and `json()` parse line by line. */
export const StreamableJSONFormats = [
  "JSONEachRow",
  "JSONStringsEachRow",
  "JSONCompactEachRow",
  "JSONCompactStringsEachRow",
  "JSONCompactEachRowWithNames",
  "JSONCompactEachRowWithNamesAndTypes",
  "JSONCompactStringsEachRowWithNames",
  "JSONCompactStringsEachRowWithNamesAndTypes",
  "JSONEachRowWithProgress",
] as const;
/** Formats whose result is one JSON object keyed by row. */
export const RecordsJSONFormats = ["JSONObjectEachRow"] as const;
/** Formats whose result is one JSON document. */
export const SingleDocumentJSONFormats = [
  "JSON",
  "JSONStrings",
  "JSONCompact",
  "JSONCompactStrings",
  "JSONColumnsWithMetadata",
] as const;
/** Every JSON format `json()` decodes. */
export const SupportedJSONFormats = [
  ...RecordsJSONFormats,
  ...SingleDocumentJSONFormats,
  ...StreamableJSONFormats,
] as const;
/** Formats read as text or rows only. */
export const SupportedRawFormats = [
  "CSV",
  "CSVWithNames",
  "CSVWithNamesAndTypes",
  "TabSeparated",
  "TabSeparatedRaw",
  "TabSeparatedWithNames",
  "TabSeparatedWithNamesAndTypes",
  "CustomSeparated",
  "CustomSeparatedWithNames",
  "CustomSeparatedWithNamesAndTypes",
  "Parquet",
] as const;
/** Formats `ResultSet.stream()` accepts. */
export const StreamableFormats = [...StreamableJSONFormats, ...SupportedRawFormats] as const;

export type RawDataFormat = (typeof SupportedRawFormats)[number];
export type StreamableJSONDataFormat = (typeof StreamableJSONFormats)[number];
export type SingleDocumentJSONFormat = (typeof SingleDocumentJSONFormats)[number];
export type RecordsJSONFormat = (typeof RecordsJSONFormats)[number];
export type JSONDataFormat =
  | StreamableJSONDataFormat
  | SingleDocumentJSONFormat
  | RecordsJSONFormat;
/** The formats `query()` and `insert()` take. */
export type DataFormat = JSONDataFormat | RawDataFormat;
export type StreamableDataFormat = (typeof StreamableFormats)[number];

const includes = (list: readonly string[], format: unknown): boolean =>
  list.includes(format as string);

/** @internal Whether `stream()` accepts `format`. */
export const isStreamable = (format: unknown): boolean => includes(StreamableFormats, format);

/** @internal Whether `json()` decodes `format` (any of the JSON formats). */
export const isJsonFormat = (format: unknown): boolean => includes(SupportedJSONFormats, format);

/** @internal Whether `format`'s whole result is one JSON value: a document or `JSONObjectEachRow`. */
export const isSingleDocument = (format: unknown): boolean =>
  includes(SingleDocumentJSONFormats, format) || includes(RecordsJSONFormats, format);

/** @internal The official `validateStreamFormat`. */
export function validateStreamFormat(format: unknown): void {
  if (!isStreamable(format)) {
    throw new Error(
      `${String(format)} format is not streamable. Streamable formats: ${StreamableFormats.join(",")}`,
    );
  }
}
