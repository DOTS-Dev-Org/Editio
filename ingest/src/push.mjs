/** Push parsed chunks to the docs7 Worker admin endpoint. */

const BATCH = 40;

export function makePusher({ api, adminToken, verbose = true }) {
  const base = api.replace(/\/+$/, "");

  async function post(body) {
    const res = await fetch(`${base}/v1/admin/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-token": adminToken },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`ingest ${res.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
  }

  async function pushLibrary({ library, version, major, sourceCommit, chunks }) {
    let sent = 0;
    for (let i = 0; i < chunks.length; i += BATCH) {
      const slice = chunks.slice(i, i + BATCH);
      const finalize = i + BATCH >= chunks.length;
      await post({
        library,
        version,
        major,
        source_commit: sourceCommit,
        replace: i === 0,
        finalize,
        chunks: slice,
      });
      sent += slice.length;
      if (verbose) process.stdout.write(`\r    pushed ${sent}/${chunks.length}  `);
    }
    if (verbose) process.stdout.write("\n");
    if (!chunks.length) {
      // still register the library/version so it is visible
      await post({ library, version, major, source_commit: sourceCommit, replace: true, finalize: true, chunks: [] });
    }
    return sent;
  }

  return { pushLibrary, post };
}
