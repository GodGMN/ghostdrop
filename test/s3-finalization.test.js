import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from './helpers.js';
import { init, chunk, complete, headers, path } from './chunk-helpers.js';
import { startMockS3 } from './mock-s3.js';
import { loadConfig } from '../apps/backend/src/config.js';
import { S3_UPLOAD_QUEUE_SIZE } from '../apps/backend/src/storage.js';

async function mockS3Fixture(t, mockOptions = {}, appOverrides = {}) {
  const mock = startMockS3(mockOptions);
  mock.server.listen(0, '127.0.0.1');
  await once(mock.server, 'listening');
  t.after(() => new Promise((resolve) => mock.server.close(resolve)));
  const endpoint = `http://127.0.0.1:${mock.server.address().port}`;
  const s3Config = loadConfig({
    STORAGE_BACKEND: 's3',
    S3_BUCKET: 'test-bucket',
    S3_ENDPOINT: endpoint,
    S3_ACCESS_KEY_ID: 'test-key',
    S3_SECRET_ACCESS_KEY: 'test-secret',
    S3_REGION: 'us-east-1',
  });
  const { dataDir, ...settings } = s3Config;
  const f = await fixture(t, { ...settings, ...appOverrides });
  return { ...f, mock, key: (id) => `ghostdrop/files/${id}` };
}

function makePatternBuffer(length) {
  const buf = Buffer.allocUnsafe(length);
  for (let i = 0; i < length; i++) {
    // Include part-dependent offset so any reordered parts would produce a different SHA-256.
    buf[i] = ((i * 31) ^ (i >>> 16) ^ (i >>> 8)) & 0xff;
  }
  return buf;
}

test('S3 finalization uploads multipart parts in parallel and computes exact SHA-256 in a single pass', async (t) => {
  // Hold the first S3_UPLOAD_QUEUE_SIZE parts at a barrier until all 4 are in flight
  // simultaneously, then release them in reverse order so parts finish out of order.
  const waiting = new Map();
  let barrierReleased = false;
  const barrierTimeout = setTimeout(() => {
    for (const release of waiting.values()) release();
  }, 5000);
  barrierTimeout.unref();
  t.after(() => clearTimeout(barrierTimeout));

  const { base, store, mock, key } = await mockS3Fixture(t, {
    onPart: async ({ partNumber }) => {
      if (barrierReleased || partNumber > S3_UPLOAD_QUEUE_SIZE) return;
      await new Promise((resolve) => {
        waiting.set(partNumber, resolve);
        if (waiting.size === S3_UPLOAD_QUEUE_SIZE) {
          barrierReleased = true;
          clearTimeout(barrierTimeout);
          for (let p = S3_UPLOAD_QUEUE_SIZE; p >= 1; p--) {
            const release = waiting.get(p);
            setTimeout(release, (S3_UPLOAD_QUEUE_SIZE - p) * 15);
          }
        }
      });
    },
  });

  const content = makePatternBuffer(22 * 1024 * 1024 + 37);
  const expectedHash = createHash('sha256').update(content).digest('hex');
  const session = await init(base, { name: 'parallel.bin', size: content.length });
  writeFileSync(join(store.partialDir, session.id), content);
  store.db
    .prepare('UPDATE upload_sessions SET offset = ? WHERE id = ?')
    .run(content.length, session.id);

  const file = await complete(base, session);
  await store.uploadOperations.get(session.id)?.promise;

  const stats = mock.stats();
  assert.equal(S3_UPLOAD_QUEUE_SIZE, 4);
  assert.equal(stats.createMultipartCalls, 1);
  assert.equal(stats.maxConcurrentParts, S3_UPLOAD_QUEUE_SIZE);
  assert.equal(mock.uploads.size, 0);

  const stored = mock.objects.get(key(file.id));
  assert.ok(stored, 'uploaded object should exist in S3');
  assert.equal(stored.length, content.length);
  assert.equal(Buffer.compare(stored, content), 0);

  const record = store.db
    .prepare('SELECT sha256, storage_backend FROM files WHERE id = ?')
    .get(file.id);
  assert.equal(record.storage_backend, 's3');
  assert.equal(record.sha256, expectedHash);
  assert.equal(existsSync(join(store.partialDir, file.id)), false);
  assert.equal(existsSync(join(store.filesDir, file.id)), false);
});

test('S3 single-pass hashing handles 0-byte, small PNG and exact 5 MiB boundary files via PutObject', async (t) => {
  const { base, store, mock, key } = await mockS3Fixture(t);

  // 0-byte file
  const emptySession = await init(base, { name: 'empty.bin', size: 0 });
  const emptyFile = await complete(base, emptySession);
  await store.uploadOperations.get(emptySession.id)?.promise;
  assert.equal(
    store.db.prepare('SELECT sha256 FROM files WHERE id = ?').get(emptyFile.id).sha256,
    createHash('sha256').update(Buffer.alloc(0)).digest('hex'),
  );
  assert.equal(mock.objects.get(key(emptyFile.id)).length, 0);

  // Small PNG file (checks detectType + single-part PutObject)
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(1024, 9)]);
  const pngSession = await init(base, { name: 'sample.png', size: png.length });
  assert.equal((await chunk(base, pngSession, 0, png)).status, 200);
  const pngFile = await complete(base, pngSession);
  await store.uploadOperations.get(pngSession.id)?.promise;
  const pngRecord = store.db.prepare('SELECT mime, sha256 FROM files WHERE id = ?').get(pngFile.id);
  assert.equal(pngRecord.mime, 'image/png');
  assert.equal(pngRecord.sha256, createHash('sha256').update(png).digest('hex'));

  // Exact 5 MiB boundary file
  const fiveMiB = makePatternBuffer(5 * 1024 * 1024);
  const boundarySession = await init(base, { name: 'exact-5m.bin', size: fiveMiB.length });
  writeFileSync(join(store.partialDir, boundarySession.id), fiveMiB);
  store.db
    .prepare('UPDATE upload_sessions SET offset = ? WHERE id = ?')
    .run(fiveMiB.length, boundarySession.id);
  const boundaryFile = await complete(base, boundarySession);
  await store.uploadOperations.get(boundarySession.id)?.promise;
  assert.equal(
    store.db.prepare('SELECT sha256 FROM files WHERE id = ?').get(boundaryFile.id).sha256,
    createHash('sha256').update(fiveMiB).digest('hex'),
  );
  assert.equal(mock.stats().putObjectCalls, 3);
  assert.equal(mock.stats().createMultipartCalls, 0);
});

test('S3 finalization uses the hash returned by storage.save without a second pass, while local keeps rename', async (t) => {
  // S3 path: verify finalize consumes sha256 returned by storage.save directly.
  const s3 = await mockS3Fixture(t);
  const sentinelHash = 'a'.repeat(64);
  const realSave = s3.store.storage.save;
  s3.store.storage.save = async (file, record, signal) => {
    const result = await realSave(file, record, signal);
    assert.match(result.sha256, /^[0-9a-f]{64}$/);
    return { sha256: sentinelHash };
  };
  const s3Session = await init(s3.base, { name: 'single-pass.bin', size: 32 });
  assert.equal((await chunk(s3.base, s3Session, 0, Buffer.alloc(32, 5))).status, 200);
  const s3File = await complete(s3.base, s3Session);
  await s3.store.uploadOperations.get(s3Session.id)?.promise;
  assert.equal(
    s3.store.db.prepare('SELECT sha256 FROM files WHERE id = ?').get(s3File.id).sha256,
    sentinelHash,
  );

  // Local path: verify rename preserves inode and computes exact SHA-256.
  const local = await fixture(t);
  const content = makePatternBuffer(4096);
  const localSession = await init(local.base, { name: 'local.bin', size: content.length });
  assert.equal((await chunk(local.base, localSession, 0, content)).status, 200);
  const partialInode = statSync(join(local.store.partialDir, localSession.id)).ino;
  const localFile = await complete(local.base, localSession);
  await local.store.uploadOperations.get(localSession.id)?.promise;
  const finalInode = statSync(join(local.store.filesDir, localFile.id)).ino;
  assert.equal(finalInode, partialInode);
  assert.equal(
    local.store.db.prepare('SELECT sha256 FROM files WHERE id = ?').get(localFile.id).sha256,
    createHash('sha256').update(content).digest('hex'),
  );
});

test('S3 multipart part failure aborts cleanly, preserves partial for retry, and succeeds on retry', async (t) => {
  let failPart2 = true;
  const { base, store, mock, key } = await mockS3Fixture(t, {
    onPart: async ({ partNumber }) => {
      await delay(15);
      if (failPart2 && partNumber === 2) throw new Error('Simulated part 2 failure');
    },
  });

  const content = makePatternBuffer(12 * 1024 * 1024 + 13);
  const expectedHash = createHash('sha256').update(content).digest('hex');
  const session = await init(base, { name: 'retry.bin', size: content.length });
  writeFileSync(join(store.partialDir, session.id), content);
  store.db
    .prepare('UPDATE upload_sessions SET offset = ? WHERE id = ?')
    .run(content.length, session.id);

  await fetch(`${path(base, session)}/complete`, { method: 'POST', headers: headers(session) });
  await store.uploadOperations.get(session.id)?.promise;

  const failed = store.db
    .prepare('SELECT state, error FROM upload_sessions WHERE id = ?')
    .get(session.id);
  assert.equal(failed.state, 'uploading');
  assert.equal(failed.error, 'save_failed');
  assert.equal(existsSync(join(store.partialDir, session.id)), true);
  assert.equal(mock.objects.has(key(session.id)), false);
  assert.ok(mock.stats().abortedUploads >= 1, 'failed multipart upload should be aborted');

  failPart2 = false;
  const file = await complete(base, session);
  await store.uploadOperations.get(session.id)?.promise;
  assert.equal(
    store.db.prepare('SELECT sha256 FROM files WHERE id = ?').get(file.id).sha256,
    expectedHash,
  );
  assert.equal(Buffer.compare(mock.objects.get(key(file.id)), content), 0);
});

test('cancelling an active parallel S3 multipart upload aborts and cleans up staging', async (t) => {
  let partStarted;
  const started = new Promise((resolve) => {
    partStarted = resolve;
  });
  let releaseParts;
  const gate = new Promise((resolve) => {
    releaseParts = resolve;
  });
  t.after(() => releaseParts());

  const { base, store, mock, key } = await mockS3Fixture(t, {
    onPart: async () => {
      partStarted();
      await gate;
    },
  });

  const content = makePatternBuffer(11 * 1024 * 1024 + 5);
  const session = await init(base, { name: 'cancel.bin', size: content.length });
  writeFileSync(join(store.partialDir, session.id), content);
  store.db
    .prepare('UPDATE upload_sessions SET offset = ? WHERE id = ?')
    .run(content.length, session.id);

  await fetch(`${path(base, session)}/complete`, { method: 'POST', headers: headers(session) });
  await started;
  const cancelled = await fetch(path(base, session), {
    method: 'DELETE',
    headers: headers(session),
  });
  assert.equal(cancelled.status, 202);
  releaseParts();
  await store.uploadOperations.get(session.id)?.promise;

  assert.equal(existsSync(join(store.partialDir, session.id)), false);
  assert.equal(mock.objects.has(key(session.id)), false);
  assert.equal(
    store.db.prepare('SELECT id FROM upload_sessions WHERE id = ?').get(session.id),
    undefined,
  );
});

test('S3 streams multipart parts during chunk arrival and only flushes tail on finalize', async (t) => {
  const { base, store, mock, key } = await mockS3Fixture(t);
  const content = makePatternBuffer(11 * 1024 * 1024 + 123);
  const expectedHash = createHash('sha256').update(content).digest('hex');
  const session = await init(base, { name: 'streamed.bin', size: content.length });

  const chunkSize = session.chunkSize;
  assert.equal(chunkSize, 512 * 1024);
  for (let offset = 0; offset < content.length; offset += chunkSize) {
    const end = Math.min(content.length, offset + chunkSize);
    const res = await chunk(base, session, offset, content.subarray(offset, end));
    assert.equal(res.status, 200);
    // Multipart must stay lazy until the first 5 MiB part is staged.
    if (end < 5 * 1024 * 1024) {
      assert.equal(mock.stats().createMultipartCalls, 0);
      assert.equal(mock.stats().uploadPartCalls, 0);
    }
  }

  // Both 5 MiB parts must already be in S3 and recorded in SQLite before /complete.
  assert.equal(mock.stats().createMultipartCalls, 1);
  assert.equal(mock.stats().uploadPartCalls, 2);
  assert.equal(mock.stats().completeMultipartCalls, 0);
  const rowBefore = store.db
    .prepare('SELECT s3_upload_id FROM upload_sessions WHERE id = ?')
    .get(session.id);
  assert.ok(rowBefore.s3_upload_id);
  const partsBefore = store.db
    .prepare(
      'SELECT part_number, start_offset, end_offset FROM upload_parts WHERE session_id = ? ORDER BY part_number',
    )
    .all(session.id)
    .map((row) => ({ ...row }));
  assert.deepEqual(partsBefore, [
    { part_number: 1, start_offset: 0, end_offset: 5 * 1024 * 1024 },
    { part_number: 2, start_offset: 5 * 1024 * 1024, end_offset: 10 * 1024 * 1024 },
  ]);

  const file = await complete(base, session);
  await store.uploadOperations.get(session.id)?.promise;

  // Finalize only uploads the remaining tail part (part 3) and completes the multipart upload.
  assert.equal(mock.stats().uploadPartCalls, 3);
  assert.equal(mock.stats().completeMultipartCalls, 1);
  assert.equal(mock.stats().putObjectCalls, 0);
  assert.equal(mock.uploads.size, 0);
  assert.equal(Buffer.compare(mock.objects.get(key(file.id)), content), 0);
  assert.equal(
    store.db.prepare('SELECT sha256 FROM files WHERE id = ?').get(file.id).sha256,
    expectedHash,
  );
  assert.equal(
    store.db.prepare('SELECT count(*) AS n FROM upload_parts WHERE session_id = ?').get(session.id)
      .n,
    0,
  );
  assert.equal(
    store.db.prepare('SELECT s3_upload_id FROM upload_sessions WHERE id = ?').get(session.id)
      .s3_upload_id,
    null,
  );
  assert.equal(existsSync(join(store.partialDir, file.id)), false);
});

test('S3 streaming handles exact 10 MiB multiple without an extra tail part on finalize', async (t) => {
  const { base, store, mock, key } = await mockS3Fixture(t);
  const content = makePatternBuffer(10 * 1024 * 1024);
  const expectedHash = createHash('sha256').update(content).digest('hex');
  const session = await init(base, { name: 'exact-10m.bin', size: content.length });

  for (let offset = 0; offset < content.length; offset += session.chunkSize) {
    assert.equal(
      (await chunk(base, session, offset, content.subarray(offset, offset + session.chunkSize)))
        .status,
      200,
    );
  }
  assert.equal(mock.stats().uploadPartCalls, 2);

  const file = await complete(base, session);
  await store.uploadOperations.get(session.id)?.promise;

  assert.equal(mock.stats().uploadPartCalls, 2);
  assert.equal(mock.stats().completeMultipartCalls, 1);
  assert.equal(Buffer.compare(mock.objects.get(key(file.id)), content), 0);
  assert.equal(
    store.db.prepare('SELECT sha256 FROM files WHERE id = ?').get(file.id).sha256,
    expectedHash,
  );
});

test('chunk retries across flushed S3 part boundaries verify bytes without re-uploading parts', async (t) => {
  const { base, store, mock, key } = await mockS3Fixture(t);
  const content = makePatternBuffer(6 * 1024 * 1024 + 17);
  const expectedHash = createHash('sha256').update(content).digest('hex');
  const session = await init(base, { name: 'retry-boundary.bin', size: content.length });
  const step = session.chunkSize;

  // Upload 5.5 MiB so part 1 [0, 5 MiB) is already flushed to S3.
  const mid = 5 * 1024 * 1024 + step;
  for (let offset = 0; offset < mid; offset += step) {
    assert.equal(
      (await chunk(base, session, offset, content.subarray(offset, offset + step))).status,
      200,
    );
  }
  assert.equal(mock.stats().uploadPartCalls, 1);

  // Retry chunk at offset 0 and chunk straddling up to the 5 MiB boundary with matching bytes.
  assert.equal((await chunk(base, session, 0, content.subarray(0, step))).status, 200);
  const boundaryChunkOffset = 5 * 1024 * 1024 - step;
  assert.equal(
    (
      await chunk(
        base,
        session,
        boundaryChunkOffset,
        content.subarray(boundaryChunkOffset, boundaryChunkOffset + step),
      )
    ).status,
    200,
  );
  // Retrying with mismatched bytes inside the already-flushed part must be rejected.
  const corrupted = Buffer.from(content.subarray(0, step));
  corrupted[0] ^= 0xff;
  assert.equal((await chunk(base, session, 0, corrupted)).status, 409);
  assert.equal(mock.stats().uploadPartCalls, 1);

  // Finish remaining chunks and finalize.
  for (let offset = mid; offset < content.length; offset += step) {
    assert.equal(
      (await chunk(base, session, offset, content.subarray(offset, offset + step))).status,
      200,
    );
  }
  const file = await complete(base, session);
  await store.uploadOperations.get(session.id)?.promise;

  assert.equal(mock.stats().uploadPartCalls, 2);
  assert.equal(Buffer.compare(mock.objects.get(key(file.id)), content), 0);
  assert.equal(
    store.db.prepare('SELECT sha256 FROM files WHERE id = ?').get(file.id).sha256,
    expectedHash,
  );
});

test('cancelling or expiring a streaming S3 upload aborts its multipart upload immediately', async (t) => {
  const { base, store, runCleanup, mock } = await mockS3Fixture(t);
  const content = makePatternBuffer(6 * 1024 * 1024);

  // 1. Explicit cancel via DELETE aborts immediately.
  const cancelled = await init(base, { name: 'cancel-stream.bin', size: content.length });
  for (let offset = 0; offset < 5 * 1024 * 1024; offset += cancelled.chunkSize) {
    assert.equal(
      (await chunk(base, cancelled, offset, content.subarray(offset, offset + cancelled.chunkSize)))
        .status,
      200,
    );
  }
  assert.equal(mock.uploads.size, 1);
  assert.equal(
    (await fetch(path(base, cancelled), { method: 'DELETE', headers: headers(cancelled) })).status,
    200,
  );
  assert.equal(mock.stats().abortedUploads, 1);
  assert.equal(mock.uploads.size, 0);
  assert.equal(
    store.db
      .prepare('SELECT count(*) AS n FROM upload_parts WHERE session_id = ?')
      .get(cancelled.id).n,
    0,
  );
  assert.equal(existsSync(join(store.partialDir, cancelled.id)), false);

  // 2. Idle expiry via cleanupSessions aborts immediately without waiting for the 1h S3 sweep.
  const expired = await init(base, { name: 'expire-stream.bin', size: content.length });
  for (let offset = 0; offset < 5 * 1024 * 1024; offset += expired.chunkSize) {
    assert.equal(
      (await chunk(base, expired, offset, content.subarray(offset, offset + expired.chunkSize)))
        .status,
      200,
    );
  }
  assert.equal(mock.uploads.size, 1);
  store.db.prepare('UPDATE upload_sessions SET updated_at = 0 WHERE id = ?').run(expired.id);
  const cleaned = await runCleanup();
  assert.equal(cleaned.partials, 1);
  assert.equal(mock.stats().abortedUploads, 2);
  assert.equal(mock.uploads.size, 0);
  assert.equal(existsSync(join(store.partialDir, expired.id)), false);

  // 3. Active slow session (>1h since S3 initiation, recent chunk) is NOT aborted by cleanup.
  const active = await init(base, { name: 'slow-active.bin', size: content.length });
  for (let offset = 0; offset < 5 * 1024 * 1024; offset += active.chunkSize) {
    assert.equal(
      (await chunk(base, active, offset, content.subarray(offset, offset + active.chunkSize)))
        .status,
      200,
    );
  }
  const activeUploadId = store.db
    .prepare('SELECT s3_upload_id FROM upload_sessions WHERE id = ?')
    .get(active.id).s3_upload_id;
  mock.uploads.get(activeUploadId).initiated = new Date(Date.now() - 2 * 60 * 60_000);
  await runCleanup();
  assert.equal(mock.uploads.has(activeUploadId), true);
  assert.equal(mock.stats().abortedUploads, 2);
});

test('configurable CHUNK_BYTES adjusts chunk limit and streams multi-megabyte chunks cleanly', async (t) => {
  const customChunk = 4 * 1024 * 1024;
  const { base, store, mock, key } = await mockS3Fixture(t, {}, { chunkBytes: customChunk });
  const cfg = await (await fetch(`${base}/api/config`)).json();
  assert.equal(cfg.chunkSize, customChunk);

  const content = makePatternBuffer(6 * 1024 * 1024 + 55);
  const expectedHash = createHash('sha256').update(content).digest('hex');
  const session = await init(base, { name: 'big-chunks.bin', size: content.length });
  assert.equal(session.chunkSize, customChunk);

  // Reject chunks larger than configured CHUNK_BYTES.
  assert.equal((await chunk(base, session, 0, Buffer.alloc(customChunk + 1))).status, 413);

  // Upload in 2 chunks (4 MiB + 2 MiB + 55 bytes).
  assert.equal((await chunk(base, session, 0, content.subarray(0, customChunk))).status, 200);
  assert.equal(mock.stats().uploadPartCalls, 0);
  assert.equal(
    (await chunk(base, session, customChunk, content.subarray(customChunk))).status,
    200,
  );
  assert.equal(mock.stats().uploadPartCalls, 1);

  const file = await complete(base, session);
  await store.uploadOperations.get(session.id)?.promise;

  assert.equal(mock.stats().uploadPartCalls, 2);
  assert.equal(mock.stats().completeMultipartCalls, 1);
  assert.equal(Buffer.compare(mock.objects.get(key(file.id)), content), 0);
  assert.equal(
    store.db.prepare('SELECT sha256 FROM files WHERE id = ?').get(file.id).sha256,
    expectedHash,
  );
});

test('S3 streaming recovers seamlessly if an in-progress multipart upload disappears on S3', async (t) => {
  const { base, store, mock, key } = await mockS3Fixture(t);
  const content = makePatternBuffer(11 * 1024 * 1024 + 9);
  const expectedHash = createHash('sha256').update(content).digest('hex');
  const session = await init(base, { name: 'expired-mpu.bin', size: content.length });
  const step = session.chunkSize;

  // Flush part 1 [0, 5 MiB).
  for (let offset = 0; offset < 5 * 1024 * 1024; offset += step) {
    assert.equal(
      (await chunk(base, session, offset, content.subarray(offset, offset + step))).status,
      200,
    );
  }
  assert.equal(mock.uploads.size, 1);

  // Simulate S3 expiring the multipart upload externally.
  mock.uploads.clear();

  // Next chunks flush part 2, get NoSuchUpload, reset cleanly, and re-upload parts 1 and 2.
  for (let offset = 5 * 1024 * 1024; offset < content.length; offset += step) {
    assert.equal(
      (await chunk(base, session, offset, content.subarray(offset, offset + step))).status,
      200,
    );
  }
  const file = await complete(base, session);
  await store.uploadOperations.get(session.id)?.promise;

  assert.equal(mock.stats().createMultipartCalls, 2);
  assert.equal(Buffer.compare(mock.objects.get(key(file.id)), content), 0);
  assert.equal(
    store.db.prepare('SELECT sha256 FROM files WHERE id = ?').get(file.id).sha256,
    expectedHash,
  );
});
