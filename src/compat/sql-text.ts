import { isInsert, mayTakeData } from "../client/sql.js";
import { JSON_OUTPUT_SETTINGS } from "./render/formats.js";

/**
 * The SQL without its trailing semicolons, as @clickhouse/client's `removeTrailingSemi`: SQL of
 * only semicolons is left as it is.
 */
export function withoutTrailingSemi(sql: string): string {
  return sql.replace(/(?<=[^;]);+$/, "");
}

/**
 * The output setting the SQL names (case-insensitively), if any: one the JSON renderer follows,
 * or any `output_format_json*`.
 */
export function outputSettingIn(sql: string): string | undefined {
  const text = sql.toLowerCase();
  return (
    JSON_OUTPUT_SETTINGS.find((name) => text.includes(name)) ??
    /output_format_json\w*/.exec(text)?.[0]
  );
}

/**
 * The statement is an INSERT, also after a WITH clause (`WITH 1 AS y INSERT INTO t SELECT y`):
 * its first INSERT or SELECT keyword outside parentheses is INSERT.
 */
export function insertStatement(sql: string): boolean {
  if (isInsert(sql)) return true;
  if (!mayTakeData(sql)) return false;
  let depth = 0;
  for (const t of sqlTokens(sql)) {
    if (t.kind === "other" && t.text === "(") depth++;
    else if (t.kind === "other" && t.text === ")") depth--;
    else if (t.kind === "word" && depth === 0) {
      const word = t.text.toLowerCase();
      if (word === "insert") return true;
      if (word === "select") return false;
    }
  }
  return false;
}

/** Leading statements that change the connection (lower case, as `sqlTokens` words). */
const STATEFUL: readonly (readonly string[])[] = [
  ["create", "temporary", "table"],
  ["create", "temporary", "view"],
  ["create", "or", "replace", "temporary", "table"],
  ["replace", "temporary", "table"],
  ["use"],
  ["set"],
];

/**
 * The statement the SQL starts with, in upper case (`SET`, `USE`, `CREATE TEMPORARY TABLE` …),
 * when it changes the connection it runs on; undefined otherwise. `SET DEFAULT ROLE` is access
 * control, not connection state.
 */
export function statefulStatement(sql: string): string | undefined {
  const words: string[] = [];
  for (const t of sqlTokens(sql)) {
    if (t.kind !== "word" || words.length === 5) break;
    words.push(t.text.toLowerCase());
  }
  if (words.slice(0, 3).join(" ") === "set default role") return undefined;
  return STATEFUL.find((s) => s.every((w, i) => words[i] === w))
    ?.join(" ")
    .toUpperCase();
}

/** The opening of a heredoc string, `$$` or `$tag$`. */
const heredocTag = /^\$\w*\$/;

export interface SqlToken {
  kind: "word" | "quoted" | "string" | "other";
  text: string;
}

/**
 * The SQL's tokens, as far as the checks here need them: whitespace and comments (`--` and `#` to
 * the end of the line, nested `/* … *\/`) left out; a string literal ('…') as one token; a quoted
 * identifier (`…` or "…") as its name; words; any other character on its own.
 */
export function* sqlTokens(sql: string): Generator<SqlToken> {
  const n = sql.length;
  let i = 0;
  while (i < n) {
    const c = sql[i] as string;
    if (/\s/.test(c)) {
      i++;
    } else if (c === "#" || sql.startsWith("--", i)) {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? n : end + 1;
    } else if (sql.startsWith("/*", i)) {
      let depth = 0;
      while (i < n) {
        if (sql.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else if (sql.startsWith("*/", i)) {
          i += 2;
          if (--depth === 0) break;
        } else {
          i++;
        }
      }
    } else if (c === "'" || c === "`" || c === '"') {
      let text = "";
      i++;
      while (i < n) {
        const d = sql[i] as string;
        if (d === "\\" && i + 1 < n) {
          text += sql[i + 1];
          i += 2;
        } else if (d === c && sql[i + 1] === c) {
          text += c;
          i += 2;
        } else if (d === c) {
          i++;
          break;
        } else {
          text += d;
          i++;
        }
      }
      yield { kind: c === "'" ? "string" : "quoted", text };
    } else if (c === "$" && heredocTag.test(sql.slice(i, i + 258))) {
      // A heredoc string: $tag$ … $tag$.
      const tag = sql.slice(i, sql.indexOf("$", i + 1) + 1);
      const end = sql.indexOf(tag, i + tag.length);
      const stop = end < 0 ? n : end;
      yield { kind: "string", text: sql.slice(i + tag.length, stop) };
      i = end < 0 ? n : end + tag.length;
    } else {
      const word = /^[\p{L}\p{N}_$]+/u.exec(sql.slice(i, i + 256))?.[0];
      if (word === undefined) {
        yield { kind: "other", text: c };
        i++;
      } else {
        yield { kind: "word", text: word };
        i += word.length;
      }
    }
  }
}

/**
 * The format a FORMAT clause at the end of the SQL names (followed only by a SETTINGS clause and
 * semicolons), as the server reports it: the name as written, unquoted. Comments and literals are
 * not SQL; `ORDER BY format DESC` and the like are not a clause.
 */
export function formatClause(sql: string): string | undefined {
  const tokens = [...sqlTokens(sql)];
  // Whether the tokens from k + 2 on are all semicolons.
  let semicolons = true;
  for (let k = tokens.length - 2; k >= 0; k--) {
    const keyword = tokens[k] as SqlToken;
    const name = tokens[k + 1] as SqlToken;
    const next = tokens[k + 2];
    if (next !== undefined) semicolons &&= next.kind === "other" && next.text === ";";
    if (keyword.kind !== "word" || keyword.text.toLowerCase() !== "format") continue;
    if (name.kind === "word" && /^(?:asc|desc|ascending|descending)$/i.test(name.text)) continue;
    if (name.kind !== "word" && name.kind !== "quoted") continue;
    if (semicolons || (next?.kind === "word" && next.text.toLowerCase() === "settings")) {
      return name.text;
    }
  }
  return undefined;
}
