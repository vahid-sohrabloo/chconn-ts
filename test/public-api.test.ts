import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as compat from "../src/compat/index.js";
import * as api from "../src/index.js";

const expected: Record<"chconn" | "chconn/compat", string[]> = JSON.parse(
  readFileSync("test/public-api.json", "utf8"),
);

describe("public API", () => {
  it("exports exactly the documented runtime names", () => {
    expect(Object.keys(api).sort()).toEqual(expected.chconn);
  });

  it("exports the TCP client entry points", () => {
    for (const name of ["connect", "createPool", "parseConnectionUrl", "errorCodeNames"]) {
      expect(Object.keys(api)).toContain(name);
    }
  });

  it("chconn/compat exports exactly the documented runtime names", () => {
    expect(Object.keys(compat).sort()).toEqual(expected["chconn/compat"]);
  });
});
