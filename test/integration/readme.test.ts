import { describe, expect, it } from "vitest";
import { createClient } from "../../src/compat/index.js";
import { createPool, StringColumn, UInt64Column } from "../../src/index.js";
import { TRANSPORTS, urlOf } from "./transports.js";

// The code between the readme markers is the README's code from "Connect over TCP" on, verbatim
// and in order (but for its imports and its `const url = …` lines: the URL here is the injected
// one). The TCP section runs on both transports, the HTTP section on HTTP.
// test/readme-sync.test.ts fails when the two drift apart.
describe.each(TRANSPORTS)("README over %s", (transport) => {
  const url = urlOf(transport);
  it("the README's connect examples run (the typed insert example differs by transport)", async () => {
    {
      const setup = createPool(url);
      await setup.exec("DROP TABLE IF EXISTS readme_events");
      await setup.close();
    }

    // <readme>
    const pool = createPool(url);

    let total = 0n;
    const sql = "SELECT number AS n, toString(number) AS s FROM numbers(5)";
    for await (const block of await pool.query(sql)) {
      const n = block.column("n", UInt64Column);
      const s = block.column("s", StringColumn);
      for (let i = 0; i < block.rows; i++) total += n.at(i) + BigInt(s.at(i).length);
    }
    // </readme>
    expect(total).toBe(15n);

    // An untyped append needs the TCP transport; over HTTP the same rows go in through
    // `into` columns named by the column list.
    if (transport === "tcp") {
      // <readme>
      await pool.exec("CREATE TABLE readme_events (id UInt64, name String) ENGINE = Memory");

      const id = new UInt64Column();
      const name = new StringColumn();
      id.append(1n);
      name.append("alpha");
      await pool.insert("INSERT INTO readme_events (id, name)", { id, name });

      await using ins = await pool.insertStream("INSERT INTO readme_events (id, name)");
      for (let i = 2n; i < 100_000n; i++) {
        if (!ins.append(i, `row ${i}`)) await ins.flush();
      }
      await ins.end();
      // </readme>
    } else {
      await pool.exec("CREATE TABLE readme_events (id UInt64, name String) ENGINE = Memory");
      const id = new UInt64Column();
      const name = new StringColumn();
      id.append(1n);
      name.append("alpha");
      await pool.insert("INSERT INTO readme_events (id, name)", { id, name });
      await using ins = await pool.insertStream("INSERT INTO readme_events (id, name)", {
        into: [new UInt64Column(), new StringColumn()],
      });
      for (let i = 2n; i < 100_000n; i++) {
        if (!ins.append(i, `row ${i}`)) await ins.flush();
      }
      await ins.end();
    }

    // <readme>
    const found: string[] = [];
    const byId = "SELECT name FROM readme_events WHERE id = {id:UInt64}";
    for await (const block of await pool.query(byId, { params: { id: 1n } })) {
      for (let i = 0; i < block.rows; i++) found.push(block.column("name", StringColumn).at(i));
    }
    // </readme>
    expect(found).toEqual(["alpha"]);

    await pool.exec("DROP TABLE IF EXISTS readme_json");
    // <readme>
    await pool.exec(
      "CREATE TABLE readme_json (id UInt64, name String, tags Array(String)) ENGINE = Memory",
    );
    await pool.insert("INSERT INTO readme_json", {
      format: "JSONEachRow",
      values: [
        { id: 1, name: "alpha", tags: ["a", "b"] },
        { id: 2, name: "beta", tags: [] },
      ],
    });
    // </readme>

    // <readme>
    await using res = await pool.query("SELECT number FROM numbers(1000000000)", {
      signal: AbortSignal.timeout(10_000),
    });
    for await (const block of res) {
      if (block.rows > 0) break;
    }

    await pool.close();
    // </readme>

    const check = createPool(url);
    let count = 0n;
    for await (const block of await check.query("SELECT count() FROM readme_events")) {
      count += block.column("count()", UInt64Column).at(0);
    }
    await check.exec("DROP TABLE readme_events");
    let json = 0n;
    for await (const block of await check.query("SELECT count() FROM readme_json")) {
      json += block.column("count()", UInt64Column).at(0);
    }
    await check.exec("DROP TABLE readme_json");
    await check.close();
    expect(count).toBe(99_999n);
    expect(json).toBe(2n);
  });
});

// The README's HTTP section (it names the HTTP transport, so it runs on HTTP only).
describe("README over http", () => {
  it("the README's HTTP example runs", async () => {
    const url = urlOf("http");
    {
      const setup = createPool(url);
      await setup.exec("DROP TABLE IF EXISTS readme_http");
      await setup.close();
    }

    // <readme>
    const pool = createPool(url);

    let sum = 0n;
    for await (const block of await pool.query("SELECT number AS n FROM numbers(5)")) {
      const n = block.column("n", UInt64Column);
      for (let i = 0; i < block.rows; i++) sum += n.at(i);
    }

    await pool.exec("CREATE TABLE readme_http (id UInt64, name String) ENGINE = Memory");
    await using ins = await pool.insertStream("INSERT INTO readme_http (id, name)", {
      into: [new UInt64Column(), new StringColumn()],
    });
    for (let i = 0n; i < 1000n; i++) {
      if (!ins.append(i, `row ${i}`)) await ins.flush();
    }
    await ins.end();
    await pool.close();
    // </readme>
    expect(sum).toBe(10n);

    const check = createPool(url);
    let count = 0n;
    for await (const block of await check.query("SELECT count() FROM readme_http")) {
      count += block.column("count()", UInt64Column).at(0);
    }
    await check.exec("DROP TABLE readme_http");
    await check.close();
    expect(count).toBe(1000n);
  });
});

// The README's migration example, with the injected URL of each transport.
describe.each(TRANSPORTS)("README chconn/compat over %s", (transport) => {
  it("the README's migration example runs", async () => {
    const url = urlOf(transport);
    {
      const setup = createClient({ url });
      await setup.command({ query: "DROP TABLE IF EXISTS readme_compat" });
      await setup.close();
    }

    // <readme>
    const client = createClient({ url });

    const rs = await client.query({
      query: "SELECT toUInt32(number) AS n FROM numbers({count:UInt32})",
      query_params: { count: 3 },
      format: "JSONEachRow",
    });
    const rows = await rs.json<{ n: number }>();

    await client.command({
      query: "CREATE TABLE readme_compat (id UInt32, name String) ENGINE = Memory",
    });
    await client.insert({
      table: "readme_compat",
      values: [{ id: 1, name: "alpha" }],
      format: "JSONEachRow",
    });
    await client.close();
    // </readme>
    expect(rows).toEqual([{ n: 0 }, { n: 1 }, { n: 2 }]);

    const check = createClient({ url });
    const got = await (
      await check.query({ query: "SELECT * FROM readme_compat", format: "JSONEachRow" })
    ).json();
    await check.command({ query: "DROP TABLE readme_compat" });
    await check.close();
    expect(got).toEqual([{ id: 1, name: "alpha" }]);
  });
});
