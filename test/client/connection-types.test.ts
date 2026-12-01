import { describe, expectTypeOf, it } from "vitest";
import type { Connection, StatementChannel } from "../../src/client/channel.js";
import { connect, type TcpConnection } from "../../src/client/connection.js";
import type { HttpConnection } from "../../src/client/http-connection.js";
import type { JsonEachRowInsert } from "../../src/client/json-rows.js";
import type { Pool, PooledConnection } from "../../src/client/pool.js";
import type { Column } from "../../src/columns/column.js";

describe("Connection interface", () => {
  it("TcpConnection satisfies Connection", () => {
    expectTypeOf<TcpConnection>().toExtend<Connection>();
  });

  it("TcpConnection satisfies StatementChannel", () => {
    expectTypeOf<TcpConnection>().toExtend<StatementChannel>();
  });

  it("PooledConnection satisfies Connection (it also declares `implements Connection`)", () => {
    expectTypeOf<PooledConnection>().toExtend<Connection>();
  });

  it("connect resolves a Connection", () => {
    expectTypeOf(connect).returns.resolves.toEqualTypeOf<Connection>();
  });

  it("insert accepts columns or JSONEachRow data typed as their union", () => {
    type Data = Record<string, Column<unknown>> | JsonEachRowInsert;
    // Compiles only with the union overload (each other overload takes one member).
    const viaUnion =
      (c: Connection | TcpConnection | HttpConnection | Pool | PooledConnection) => (d: Data) =>
        c.insert("INSERT INTO t", d, {});
    expectTypeOf(viaUnion).returns.returns.toEqualTypeOf<Promise<void>>();
  });
});
