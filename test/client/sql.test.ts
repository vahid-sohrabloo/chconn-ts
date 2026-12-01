import { describe, expect, it } from "vitest";
import {
  awaitsData,
  httpInsertSql,
  insertColumnList,
  insertSql,
  isInsert,
  jsonInsertSql,
  mayTakeData,
} from "../../src/client/sql.js";

describe("isInsert", () => {
  it("is true for a statement that starts with INSERT, after whitespace and comments", () => {
    expect(isInsert("INSERT INTO t VALUES")).toBe(true);
    expect(isInsert("  insert into t format Native")).toBe(true);
    expect(isInsert("\n\t/* a\n b */ -- c\n# d\nInsert INTO t VALUES")).toBe(true);
    expect(isInsert("INSERT\nINTO t VALUES")).toBe(true);
    expect(isInsert("/* a */ /* b */ INSERT INTO t")).toBe(true);
  });

  it("is false otherwise", () => {
    expect(isInsert("SELECT 'INSERT'")).toBe(false);
    expect(isInsert("INSERTS")).toBe(false);
    expect(isInsert("-- INSERT\nSELECT 1")).toBe(false);
    expect(isInsert("/* INSERT */ SELECT 1")).toBe(false);
    expect(isInsert("EXPLAIN INSERT INTO t VALUES")).toBe(false);
    expect(isInsert("")).toBe(false);
    expect(isInsert("/* c */ SELECT '*/ INSERT'")).toBe(false);
    expect(isInsert("/* c */ SELECT a FROM t WHERE s LIKE '%*/ insert%'")).toBe(false);
  });
});

describe("insertSql", () => {
  it("appends FORMAT Native to an INSERT without VALUES or FORMAT", () => {
    expect(insertSql("INSERT INTO t")).toBe("INSERT INTO t\nFORMAT Native");
    expect(insertSql("INSERT INTO t (id, name)")).toBe("INSERT INTO t (id, name)\nFORMAT Native");
    expect(insertSql("INSERT INTO t (id, name);")).toBe("INSERT INTO t (id, name)\nFORMAT Native");
    expect(insertSql("INSERT INTO t ; \n")).toBe("INSERT INTO t\nFORMAT Native");
    expect(insertSql("INSERT INTO t SETTINGS x=1")).toBe(
      "INSERT INTO t SETTINGS x=1\nFORMAT Native",
    );
    expect(insertSql("INSERT INTO my_values")).toBe("INSERT INTO my_values\nFORMAT Native");
    expect(insertSql("INSERT INTO t_format_x")).toBe("INSERT INTO t_format_x\nFORMAT Native");
    // Long s (U+017F) upper-cases to S, but is not the VALUES keyword.
    expect(insertSql("INSERT INTO value\u017f")).toBe("INSERT INTO value\u017f\nFORMAT Native");
  });

  it("does not take a table named `values` in a database for a VALUES clause", () => {
    expect(insertSql("INSERT INTO db.values")).toBe("INSERT INTO db.values\nFORMAT Native");
    expect(insertSql("INSERT INTO db . values;")).toBe("INSERT INTO db . values\nFORMAT Native");
    expect(insertSql("INSERT INTO `db`.VALUES")).toBe("INSERT INTO `db`.VALUES\nFORMAT Native");
    expect(insertSql("INSERT INTO t (a)VALUES")).toBe("INSERT INTO t (a)VALUES");
  });

  it("puts FORMAT Native on its own line so a trailing line comment cannot swallow it", () => {
    expect(insertSql("INSERT INTO t -- note").endsWith("\nFORMAT Native")).toBe(true);
  });

  it("leaves an INSERT that ends with VALUES or FORMAT <name> unchanged", () => {
    for (const sql of [
      "INSERT INTO t VALUES",
      "insert into t (a, b) values ;",
      "INSERT INTO t VALUES\n",
      "INSERT INTO t FORMAT Native",
      "INSERT INTO t SETTINGS x=1 format JSONEachRow;",
      "INSERT INTO t FORMAT\tCSVWithNames",
    ]) {
      expect(insertSql(sql)).toBe(sql);
    }
  });
});

describe("httpInsertSql", () => {
  it("ends the statement with FORMAT Native, replacing a trailing VALUES", () => {
    expect(httpInsertSql("INSERT INTO t")).toBe("INSERT INTO t\nFORMAT Native");
    expect(httpInsertSql("INSERT INTO t VALUES")).toBe("INSERT INTO t\nFORMAT Native");
    expect(httpInsertSql("insert into t (a, b) values ;")).toBe(
      "insert into t (a, b)\nFORMAT Native",
    );
    expect(httpInsertSql("INSERT INTO my_values")).toBe("INSERT INTO my_values\nFORMAT Native");
    expect(httpInsertSql("INSERT INTO t FORMAT Native")).toBe("INSERT INTO t FORMAT Native");
    expect(httpInsertSql("INSERT INTO t format native;")).toBe("INSERT INTO t format native;");
    expect(httpInsertSql("INSERT INTO t (a)VALUES")).toBe("INSERT INTO t (a)\nFORMAT Native");
  });

  it("keeps a table named `values` in a database", () => {
    expect(httpInsertSql("INSERT INTO db.values")).toBe("INSERT INTO db.values\nFORMAT Native");
    expect(httpInsertSql("INSERT INTO db.values VALUES")).toBe(
      "INSERT INTO db.values\nFORMAT Native",
    );
  });

  it("refuses a FORMAT other than Native", () => {
    expect(() => httpInsertSql("INSERT INTO t FORMAT CSV")).toThrow(
      new RangeError("insert() and insertStream() send Native data, not FORMAT CSV"),
    );
    expect(() => httpInsertSql("INSERT INTO t FORMAT JSONEachRow;")).toThrow(RangeError);
  });
});

describe("insertColumnList", () => {
  it("reads the column list after the table name", () => {
    expect(insertColumnList("INSERT INTO t (a, b)")).toEqual(["a", "b"]);
    expect(insertColumnList("/* c */ insert into table db.t(a,b.c) SETTINGS x=1 VALUES")).toEqual([
      "a",
      "b.c",
    ]);
    expect(insertColumnList('INSERT INTO `my db`.`t` (`a b`, "c""d", `e``f`)')).toEqual([
      "a b",
      'c"d',
      "e`f",
    ]);
  });

  it("refuses a quoted column name with a backslash escape", () => {
    for (const sql of [
      "INSERT INTO t (`a\\tb`)",
      'INSERT INTO t (a, "b\\"c")',
      "INSERT INTO t (`e\\`f`)",
    ]) {
      expect(() => insertColumnList(sql)).toThrow(RangeError);
    }
    // A backslash in the table name is not decoded, so it is not refused.
    expect(insertColumnList("INSERT INTO `t\\x` (a)")).toEqual(["a"]);
  });

  it("is undefined without a column list", () => {
    expect(insertColumnList("INSERT INTO t")).toBeUndefined();
    expect(insertColumnList("INSERT INTO t VALUES")).toBeUndefined();
    expect(insertColumnList("INSERT INTO t SELECT (a, b)")).toBeUndefined();
    expect(insertColumnList("INSERT INTO t (* EXCEPT a)")).toBeUndefined();
    expect(insertColumnList("SELECT 1")).toBeUndefined();
  });
});

describe("jsonInsertSql", () => {
  it("appends FORMAT JSONEachRow when the statement has no FORMAT", () => {
    expect(jsonInsertSql("INSERT INTO t")).toBe("INSERT INTO t\nFORMAT JSONEachRow");
    expect(jsonInsertSql("INSERT INTO t (a, b) ; \n")).toBe(
      "INSERT INTO t (a, b)\nFORMAT JSONEachRow",
    );
    expect(jsonInsertSql("INSERT INTO t SETTINGS x=1")).toBe(
      "INSERT INTO t SETTINGS x=1\nFORMAT JSONEachRow",
    );
    expect(jsonInsertSql("INSERT INTO my_values")).toBe(
      "INSERT INTO my_values\nFORMAT JSONEachRow",
    );
  });

  it("keeps FORMAT JSONEachRow (any case), without a trailing `;`", () => {
    expect(jsonInsertSql("INSERT INTO t FORMAT JSONEachRow;")).toBe(
      "INSERT INTO t FORMAT JSONEachRow",
    );
    expect(jsonInsertSql("insert into t format jsoneachrow")).toBe(
      "insert into t format jsoneachrow",
    );
  });

  it("keeps a table named `values` in a database", () => {
    expect(jsonInsertSql("INSERT INTO db.values")).toBe(
      "INSERT INTO db.values\nFORMAT JSONEachRow",
    );
  });

  it("rejects VALUES and other formats", () => {
    expect(() => jsonInsertSql("INSERT INTO t VALUES")).toThrow(RangeError);
    expect(() => jsonInsertSql("INSERT INTO t FORMAT Native")).toThrow(
      /JSONEachRow values, not FORMAT Native/,
    );
    expect(() => jsonInsertSql("INSERT INTO t FORMAT CSV")).toThrow(RangeError);
  });
});

describe("awaitsData", () => {
  it("is true for an INSERT that ends with VALUES or FORMAT <name>", () => {
    for (const sql of [
      "INSERT INTO t VALUES",
      "insert into t (a) settings async_insert = 0 values ;",
      "INSERT INTO t FORMAT Native\n",
      "INSERT INTO t SELECT a, b FROM input('a UInt64, b String') FORMAT Native",
    ]) {
      expect(awaitsData(sql)).toBe(true);
    }
  });

  it("is false for INSERT … SELECT, inline VALUES and other endings", () => {
    for (const sql of [
      "INSERT INTO t SELECT 1",
      "INSERT INTO t (a) SELECT number FROM numbers(2)",
      "INSERT INTO t VALUES (1, 'v')",
      "INSERT INTO db.values SELECT 1",
      "INSERT INTO db.values",
    ]) {
      expect(awaitsData(sql)).toBe(false);
    }
  });
});

describe("mayTakeData", () => {
  it("is true for a statement that starts with INSERT or WITH, after whitespace and comments", () => {
    for (const sql of [
      "INSERT INTO t",
      "WITH 1 AS x INSERT INTO t (a)",
      "  with x AS (SELECT 1) insert into t",
      "/* c */ -- d\nWITH 1 AS x INSERT INTO t",
    ]) {
      expect(mayTakeData(sql)).toBe(true);
    }
  });

  it("is false otherwise", () => {
    for (const sql of [
      "CREATE TABLE t (n UInt8) ENGINE = Memory",
      "SELECT 1",
      "WITHOUT",
      "-- WITH\nSELECT 1",
    ]) {
      expect(mayTakeData(sql)).toBe(false);
    }
  });
});

describe("long whitespace runs", () => {
  /** Runs `f` and returns the elapsed milliseconds. */
  const time = (f: () => void): number => {
    const start = performance.now();
    f();
    return performance.now() - start;
  };
  const n = 100_000;
  const spaces = " ".repeat(n);
  const mixed = " \t\n\r".repeat(n / 4);

  it("scans leading whitespace in linear time", () => {
    for (const lead of [spaces, mixed, "/* c */ ".repeat(n / 8), "-- c\n".repeat(n / 5)]) {
      expect(time(() => expect(isInsert(`${lead}INSERT INTO t`)).toBe(true))).toBeLessThan(100);
      expect(time(() => expect(isInsert(`${lead}SELECT 1`)).toBe(false))).toBeLessThan(100);
      expect(time(() => expect(mayTakeData(`${lead}WITH 1 AS x INSERT`)).toBe(true))).toBeLessThan(
        100,
      );
      expect(time(() => expect(mayTakeData(`${lead}SELECT 1`)).toBe(false))).toBeLessThan(100);
      expect(time(() => expect(awaitsData(`${lead}INSERT INTO t VALUES`)).toBe(true))).toBeLessThan(
        100,
      );
      expect(
        time(() => expect(insertColumnList(`${lead}INSERT INTO t (a)`)).toEqual(["a"])),
      ).toBeLessThan(100);
    }
  });

  it("scans trailing whitespace in linear time", () => {
    for (const tail of [spaces, mixed, " ;".repeat(n / 2)]) {
      expect(time(() => expect(awaitsData(`INSERT INTO t VALUES${tail}`)).toBe(true))).toBeLessThan(
        100,
      );
      expect(
        time(() => expect(insertSql(`INSERT INTO t${tail}`)).toBe("INSERT INTO t\nFORMAT Native")),
      ).toBeLessThan(100);
      expect(
        time(() =>
          expect(httpInsertSql(`INSERT INTO t VALUES${tail}`)).toBe("INSERT INTO t\nFORMAT Native"),
        ),
      ).toBeLessThan(100);
      expect(
        time(() =>
          expect(jsonInsertSql(`INSERT INTO t${tail}`)).toBe("INSERT INTO t\nFORMAT JSONEachRow"),
        ),
      ).toBeLessThan(100);
    }
  });

  it("scans whitespace inside the statement in linear time", () => {
    for (const run of [spaces, mixed]) {
      // A run that is not at the end, before a word or before VALUES.
      expect(time(() => expect(awaitsData(`INSERT INTO t${run}x`)).toBe(false))).toBeLessThan(100);
      expect(time(() => expect(awaitsData(`INSERT INTO t${run}VALUES`)).toBe(true))).toBeLessThan(
        100,
      );
      expect(
        time(() => expect(awaitsData(`INSERT INTO db.${run}VALUES`)).toBe(false)),
      ).toBeLessThan(100);
      expect(time(() => insertSql(`INSERT INTO t${run};x`))).toBeLessThan(100);
    }
  });

  it("does not take `.<whitespace>VALUES` for a VALUES clause", () => {
    expect(awaitsData("INSERT INTO db. values")).toBe(false);
    expect(awaitsData("INSERT INTO db .\n\tVALUES ;")).toBe(false);
    expect(awaitsData("INSERT INTO db.t values")).toBe(true);
    expect(awaitsData("INSERT INTO t myvalues")).toBe(false);
    expect(awaitsData("INSERT INTO t VALUES;;  ;")).toBe(true);
    expect(insertSql("INSERT INTO db. values")).toBe("INSERT INTO db. values\nFORMAT Native");
  });
});
