import { createClient } from "chconn/compat";
import { run } from "./json.mjs";

await run(createClient, process.argv);
