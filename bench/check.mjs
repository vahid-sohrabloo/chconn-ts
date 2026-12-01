// Correctness pre-check (`npm run bench -- --check`): every client runs every workload once on
// 10,000 rows and must report the same row count and checksum as the server computes for the data;
// an insert must also leave exactly that data in the table. A client that skips rows or values,
// or leaves an insert unflushed, fails here and in every timed run.

const CHECK_ROWS = 10_000;

export async function check({ clients, workloads, prepare, measure }) {
  let ok = true;
  for (const workload of workloads) {
    const expected = await prepare(workload, CHECK_ROWS);
    const seen = new Set();
    for (const client of clients) {
      try {
        const r = await measure(client, workload, CHECK_ROWS, expected);
        seen.add(`${r.rows} ${r.checksum}`);
        console.log(`ok   ${workload} ${client}: ${r.rows} rows, checksum ${r.checksum}`);
      } catch (e) {
        ok = false;
        console.log(`FAIL ${workload} ${client}: ${e.message}`);
      }
    }
    if (seen.size > 1) {
      ok = false;
      console.log(`FAIL ${workload}: clients disagree: ${[...seen].join(" | ")}`);
    }
  }
  console.log(ok ? "check passed" : "check FAILED");
  return ok;
}
