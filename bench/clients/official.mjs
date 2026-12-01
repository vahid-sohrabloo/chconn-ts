import { createClient } from "@clickhouse/client";
import { run } from "./json.mjs";

await run(createClient, process.argv);
