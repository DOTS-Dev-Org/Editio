/** Push parsed chunks to the editio Worker admin endpoint. */

const BATCH = 40;

export function makePusher({ api, adminToken, verbose = true, append = false }) {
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
    const bytes = chunks.reduce((n, c) => n + String(c.content ?? "").length, 0);
    for (let i = 0; i < chunks.length; i += BATCH) {
      const slice = chunks.slice(i, i + BATCH);
      const finalize = i + BATCH >= chunks.length;
      await post({
        library,
        version,
        major,
        source_commit: sourceCommit,
        replace: i === 0,
        append,
        finalize,
        chunk_count: chunks.length,
        bytes,
        chunks: slice,
      });
      sent += slice.length;
      if (verbose) process.stdout.write(`\r    pushed ${sent}/${chunks.length}  `);
    }
    if (verbose) process.stdout.write("\n");
    if (!chunks.length) {
      // still register the library/version so it is visible
      await post({
        library,
        version,
        major,
        source_commit: sourceCommit,
        replace: true,
        append,
        finalize: true,
        chunk_count: 0,
        bytes: 0,
        chunks: [],
      });
    }
    return sent;
  }

  return { pushLibrary, post };
}
