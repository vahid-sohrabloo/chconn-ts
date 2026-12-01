import { DecodeError } from "../errors.js";

export type TypeNode = { name: string; args: TypeArg[] };

export type TypeArg =
  | { kind: "type"; node: TypeNode }
  | { kind: "number"; value: number }
  | { kind: "string"; value: string }
  | { kind: "named"; name: string; node: TypeNode }
  | { kind: "enum"; name: string; value: number };

/** Deepest type nesting accepted; deeper input is a DecodeError, not a stack overflow. */
export const MAX_TYPE_DEPTH = 64;

const isIdentStart = (c: string | undefined): boolean => c !== undefined && /[A-Za-z_]/.test(c);
const isIdentPart = (c: string | undefined): boolean => c !== undefined && /[A-Za-z0-9_]/.test(c);
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= "0" && c <= "9";

/** ClickHouse backslash escapes in quoted strings and names; any other escaped character is itself. */
const UNESCAPE: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0", b: "\b", f: "\f" };
const ESCAPE: Record<string, string> = {
  "\n": "\\n",
  "\t": "\\t",
  "\r": "\\r",
  "\0": "\\0",
  "\b": "\\b",
  "\f": "\\f",
  "\\": "\\\\",
  "'": "\\'",
};

class Parser {
  private pos = 0;
  private depth = 0;

  constructor(private readonly src: string) {}

  parseAll(): TypeNode {
    const node = this.type();
    this.ws();
    if (this.pos < this.src.length) this.fail("unexpected trailing input");
    return node;
  }

  private fail(msg: string): never {
    throw new DecodeError(`invalid type "${this.src}": ${msg} at offset ${this.pos}`);
  }

  private ws(): void {
    while (this.src[this.pos] === " " || this.src[this.pos] === "\t") this.pos++;
  }

  private ident(): string {
    const start = this.pos;
    if (!isIdentStart(this.src[this.pos])) this.fail("expected identifier");
    while (isIdentPart(this.src[this.pos])) this.pos++;
    return this.src.slice(start, this.pos);
  }

  private expect(ch: string): void {
    this.ws();
    if (this.src[this.pos] !== ch) this.fail(`expected '${ch}'`);
    this.pos++;
  }

  private type(): TypeNode {
    this.ws();
    return this.afterName(this.ident());
  }

  private arg(): TypeArg {
    this.ws();
    const c = this.src[this.pos];
    if (c === "`") {
      const name = this.quoted("`");
      return { kind: "named", name, node: this.type() };
    }
    if (c === "'") {
      const value = this.quoted("'");
      this.ws();
      if (this.src[this.pos] === "=") {
        this.pos++;
        this.ws();
        return { kind: "enum", name: value, value: this.int() };
      }
      return { kind: "string", value };
    }
    if (isDigit(c) || c === "-") return { kind: "number", value: this.int() };
    const name = this.ident();
    this.ws();
    if (isIdentStart(this.src[this.pos])) {
      return { kind: "named", name, node: this.type() };
    }
    return { kind: "type", node: this.afterName(name) };
  }

  /** Parse the optional argument list of a type whose name was already consumed. */
  private afterName(name: string): TypeNode {
    this.ws();
    const args: TypeArg[] = [];
    if (this.src[this.pos] === "(") {
      if (++this.depth > MAX_TYPE_DEPTH) this.fail(`nesting deeper than ${MAX_TYPE_DEPTH}`);
      this.pos++;
      this.ws();
      // `Tuple()`: the empty tuple is the only type written with empty parentheses.
      if (this.src[this.pos] === ")") {
        this.pos++;
        this.depth--;
        return { name, args };
      }
      args.push(this.arg());
      for (;;) {
        this.ws();
        const c = this.src[this.pos];
        if (c === ",") {
          this.pos++;
          args.push(this.arg());
        } else if (c === ")") {
          this.pos++;
          break;
        } else {
          this.fail("expected ',' or ')'");
        }
      }
      this.depth--;
    }
    return { name, args };
  }

  private int(): number {
    const start = this.pos;
    if (this.src[this.pos] === "-") this.pos++;
    const digits = this.pos;
    while (isDigit(this.src[this.pos])) this.pos++;
    if (this.pos === digits) this.fail("expected integer");
    return Number(this.src.slice(start, this.pos));
  }

  /** A `q`-quoted string: backslash escapes (UNESCAPE) and a doubled `q` stand for one character. */
  private quoted(q: string): string {
    this.expect(q);
    let out = "";
    for (;;) {
      const c = this.src[this.pos];
      if (c === undefined) this.fail("unterminated string");
      this.pos++;
      if (c === q) {
        if (this.src[this.pos] !== q) return out;
        out += q;
        this.pos++;
      } else if (c === "\\") {
        const next = this.src[this.pos];
        if (next === undefined) this.fail("unterminated string");
        out += UNESCAPE[next] ?? next;
        this.pos++;
      } else {
        out += c;
      }
    }
  }
}

export function parseType(type: string): TypeNode {
  return new Parser(type).parseAll();
}

/** Single-quotes `s` as ClickHouse writes it in type strings (see UNESCAPE). */
export function quote(s: string): string {
  let out = "'";
  for (const c of s) out += ESCAPE[c] ?? c;
  return `${out}'`;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A Tuple element name: as is when it is an identifier, otherwise backtick-quoted. */
export const quoteIdent = (s: string): string =>
  IDENT.test(s) ? s : `\`${s.replace(/[\\`]/g, "\\$&")}\``;

function formatArg(arg: TypeArg): string {
  switch (arg.kind) {
    case "type":
      return formatType(arg.node);
    case "number":
      return String(arg.value);
    case "string":
      return quote(arg.value);
    case "named":
      return `${quoteIdent(arg.name)} ${formatType(arg.node)}`;
    case "enum":
      return `${quote(arg.name)} = ${arg.value}`;
  }
}

export function formatType(node: TypeNode): string {
  if (node.args.length === 0) return node.name === "Tuple" ? "Tuple()" : node.name;
  return `${node.name}(${node.args.map(formatArg).join(", ")})`;
}
