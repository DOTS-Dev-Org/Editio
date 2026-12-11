-- editio D1 maintenance (run after the free-tier daily row-read quota resets)
--
--   npx wrangler d1 execute DB -c worker/wrangler.toml --remote --file=scripts/d1-maintenance.sql
--
-- The Worker also runs this maintenance from its 00:07 UTC cron trigger.
-- Removes append-ingest probes, finalizes versions whose finalize batch was
-- blocked by the quota, and repairs chunk_count for append-ingested versions.

-- 1. probe libraries created while validating append mode
DELETE FROM chunks   WHERE library_id LIKE '/test/quota-probe%';
DELETE FROM versions WHERE library_id LIKE '/test/quota-probe%';
DELETE FROM aliases  WHERE library_id LIKE '/test/quota-probe%';
DELETE FROM libraries WHERE id LIKE '/test/quota-probe%';

-- 2. verification probes inserted with a wrong page path or placeholder text
DELETE FROM chunks
WHERE key = '/apple/swiftui@latest:text#landmarks-building-an-app-with-liquid-glass';
DELETE FROM chunks
WHERE key = '/honojs/hono@4.13.20:best-practices#best-practices';
DELETE FROM chunks
WHERE key = '/tailwindlabs/tailwindcss.com@4.3.5:background-color#basic-example'
  AND content = 'probe';
-- the original key already holds the real content; drop the -real duplicate
DELETE FROM chunks
WHERE key = '/tailwindlabs/tailwindcss.com@4.3.5:background-color#basic-example-real';

-- 3. finalize versions whose chunks landed but whose finalize batch failed
-- Pending rows carry the expected chunk count in chunk_count (see push.mjs):
-- promote only on an exact match, never a partial (interrupted) push.
UPDATE versions
SET status      = 'ready',
    chunk_count = (
      SELECT COUNT(*) FROM chunks c
      WHERE c.library_id = versions.library_id AND c.version = versions.version
    ),
    indexed_at  = datetime('now')
WHERE status = 'pending'
  AND chunk_count > 0
  AND (
    SELECT COUNT(*) FROM chunks c
    WHERE c.library_id = versions.library_id AND c.version = versions.version
  ) = chunk_count;

-- 4. repair counters for append-ingested versions (chunk_count starts at 0
--    when the version row pre-existed)
UPDATE versions
SET chunk_count = (
  SELECT COUNT(*) FROM chunks c
  WHERE c.library_id = versions.library_id AND c.version = versions.version
)
WHERE status = 'ready';

-- 4b. backfill maintained byte counters once (versions.content_bytes;
--     written at ingest finalize by push.mjs, auto-migrated by the Worker
--     cron — if you run this file before any cron run, first:
--     ALTER TABLE versions ADD COLUMN content_bytes INTEGER NOT NULL DEFAULT 0;)
UPDATE versions
SET content_bytes = (
  SELECT COALESCE(SUM(length(c.content)),0) FROM chunks c
  WHERE c.library_id = versions.library_id AND c.version = versions.version
)
WHERE status = 'ready' AND content_bytes = 0;

-- 5. SwiftUI now has its own library; the old Swift book alias must point there
UPDATE aliases SET library_id = '/apple/swiftui' WHERE alias = 'swiftui';

-- 6. keep the audit table consistent
INSERT INTO ingest_runs (library_id, version, status, chunks, bytes, error, created_at)
SELECT v.library_id, v.version, 'ready', v.chunk_count,
       COALESCE((SELECT SUM(length(c.content)) FROM chunks c
                 WHERE c.library_id = v.library_id AND c.version = v.version), 0),
       NULL, datetime('now')
FROM versions v
WHERE v.status = 'ready'
  AND NOT EXISTS (
    SELECT 1 FROM ingest_runs r
    WHERE r.library_id = v.library_id AND r.version = v.version
  );
