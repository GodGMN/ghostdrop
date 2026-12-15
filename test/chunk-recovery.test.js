import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  rmSync,
  appendFileSync,
  renameSync,
  statSync,
  readFileSync,
  truncateSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createApp } from '../apps/backend/src/app.js';
import { loadConfig } from '../apps/backend/src/config.js';
import { init, chunk, status, complete } from './chunk-helpers.js';
import { startMockS3 } from './mock-s3.js';

test('restart resumes acknowledged bytes, rolls back extra bytes and recovers a renamed finalization', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ghostdrop-chunk-recovery-'));
  let runtime, server;
  async function start() {
    runtime = createApp({ ...loadConfig(), dataDir });
    await runtime.ready;
    server = runtime.app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return `http://127.0.0.1:${server.address().port}`;
  }
  async function stop() {
    await new Promise((resolve) => server.close(resolve));
    await runtime.close();
  }
  t.after(async () => {
    await stop();
    rmSync(dataDir, { recursive: true, force: true });
  });
  let base = await start();
  const interrupted = await init(base, { password: 'persistent-secret' });
  await chunk(base, interrupted, 0, Buffer.alloc(8, 1));
  appendFileSync(join(runtime.store.partialDir, interrupted.id), Buffer.alloc(4, 2));
  const finalizing = await init(base);
  await chunk(base, finalizing, 0, Buffer.alloc(16, 3));
  runtime.store.db
    .prepare("UPDATE upload_sessions SET state = 'finalizing' WHERE id = ?")
    .run(finalizing.id);
  renameSync(
    join(runtime.store.partialDir, finalizing.id),
    join(runtime.store.filesDir, finalizing.id),
  );
  const finished = await init(base);
  await chunk(base, finished, 0, Buffer.alloc(16, 4));
  const receipt = await complete(base, finished);
  await stop();
  base = await start();
  assert.equal((await (await status(base, interrupted)).json()).offset, 8);
  assert.equal(statSync(join(runtime.store.partialDir, interrupted.id)).size, 8);
  assert.equal((await chunk(base, interrupted, 8, Buffer.alloc(8, 2))).status, 200);
  const resumed = await complete(base, interrupted);
  assert.deepEqual(
    readFileSync(join(runtime.store.filesDir, resumed.id)),
    Buffer.concat([Buffer.alloc(8, 1), Buffer.alloc(8, 2)]),
  );
  assert.equal(resumed.passwordProtected, true);
  assert.equal((await (await status(base, finalizing)).json()).state, 'uploading');
  const recovered = await complete(base, finalizing);
  assert.deepEqual(readFileSync(join(runtime.store.filesDir, recovered.id)), Buffer.alloc(16, 3));
  assert.deepEqual(await complete(base, finished), receipt);
});

test('restart recovers mid-multipart S3 uploads, re-hashes on resume, and aborts inconsistent or finalizing multipart uploads immediately', async (t) => {
  const mock = startMockS3();
  mock.server.listen(0, '127.0.0.1');
  await once(mock.server, 'listening');
  t.after(() => new Promise((resolve) => mock.server.close(resolve)));

  const dataDir = mkdtempSync(join(tmpdir(), 'ghostdrop-s3-recovery-'));
  const endpoint = `http://127.0.0.1:${mock.server.address().port}`;
  const config = loadConfig({
    STORAGE_BACKEND: 's3',
    S3_BUCKET: 'recovery-bucket',
    S3_ENDPOINT: endpoint,
    S3_ACCESS_KEY_ID: 'test-key',
    S3_SECRET_ACCESS_KEY: 'test-secret',
    S3_REGION: 'us-east-1',
    DATA_DIR: dataDir,
  });

  let runtime, server;
  async function start() {
    runtime = createApp(config);
    await runtime.ready;
    server = runtime.app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return `http://127.0.0.1:${server.address().port}`;
  }
  async function stop() {
    await new Promise((resolve) => server.close(resolve));
    await runtime.close();
  }
  t.after(async () => {
    await stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  let base = await start();
  const makeContent = (length, seed) => {
    const buf = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i++) buf[i] = ((i * 29 + seed) ^ (i >>> 12)) & 0xff;
    return buf;
  };

  // 1. Healthy mid-multipart upload with uncommitted trailing bytes on disk.
  const resumableContent = makeContent(11 * 1024 * 1024 + 19, 3);
  const resumable = await init(base, { name: 'resume-s3.bin', size: resumableContent.length });
  const step = resumable.chunkSize;
  const resumeAt = 6 * 1024 * 1024;
  for (let offset = 0; offset < resumeAt; offset += step) {
    assert.equal(
      (await chunk(base, resumable, offset, resumableContent.subarray(offset, offset + step)))
        .status,
      200,
    );
  }
  appendFileSync(join(runtime.store.partialDir, resumable.id), Buffer.alloc(128, 9));
  const resumableUploadId = runtime.store.db
    .prepare('SELECT s3_upload_id FROM upload_sessions WHERE id = ?')
    .get(resumable.id).s3_upload_id;
  assert.ok(resumableUploadId);

  // 2. Mid-multipart upload whose local partial shrinks below the flushed part boundary.
  const truncatedContent = makeContent(6 * 1024 * 1024 + 7, 7);
  const truncated = await init(base, { name: 'truncated-s3.bin', size: truncatedContent.length });
  for (let offset = 0; offset < 5 * 1024 * 1024 + step; offset += step) {
    assert.equal(
      (await chunk(base, truncated, offset, truncatedContent.subarray(offset, offset + step)))
        .status,
      200,
    );
  }
  truncateSync(join(runtime.store.partialDir, truncated.id), 1024 * 1024);

  // 3. Interrupted finalizing session with an active multipart upload.
  const finalizingContent = makeContent(6 * 1024 * 1024 + 11, 11);
  const finalizing = await init(base, {
    name: 'finalizing-s3.bin',
    size: finalizingContent.length,
  });
  for (let offset = 0; offset < finalizingContent.length; offset += step) {
    assert.equal(
      (await chunk(base, finalizing, offset, finalizingContent.subarray(offset, offset + step)))
        .status,
      200,
    );
  }
  runtime.store.db
    .prepare("UPDATE upload_sessions SET state = 'finalizing' WHERE id = ?")
    .run(finalizing.id);

  assert.equal(mock.uploads.size, 3);
  await stop();
  base = await start();

  // Sessions 2 and 3 must have aborted immediately on recovery; session 1 keeps its multipart ID.
  assert.equal(mock.stats().abortedUploads, 2);
  assert.equal(mock.uploads.size, 1);
  assert.equal(mock.uploads.has(resumableUploadId), true);
  assert.equal(
    runtime.store.db
      .prepare('SELECT s3_upload_id FROM upload_sessions WHERE id = ?')
      .get(resumable.id).s3_upload_id,
    resumableUploadId,
  );
  assert.equal(
    runtime.store.db
      .prepare('SELECT s3_upload_id FROM upload_sessions WHERE id = ?')
      .get(truncated.id).s3_upload_id,
    null,
  );
  assert.equal(
    runtime.store.db
      .prepare('SELECT s3_upload_id FROM upload_sessions WHERE id = ?')
      .get(finalizing.id).s3_upload_id,
    null,
  );
  assert.equal((await (await status(base, resumable)).json()).offset, resumeAt);
  assert.equal(statSync(join(runtime.store.partialDir, resumable.id)).size, resumeAt);

  // Resume session 1 without re-uploading part 1 and verify exact bytes and re-hashed SHA-256.
  const partsBeforeResume = mock.stats().uploadPartCalls;
  for (let offset = resumeAt; offset < resumableContent.length; offset += step) {
    assert.equal(
      (await chunk(base, resumable, offset, resumableContent.subarray(offset, offset + step)))
        .status,
      200,
    );
  }
  const resumedFile = await complete(base, resumable);
  await runtime.store.uploadOperations.get(resumable.id)?.promise;
  // Only part 2 (5 MiB) + part 3 (tail) should be uploaded after restart.
  assert.equal(mock.stats().uploadPartCalls - partsBeforeResume, 2);
  assert.equal(
    Buffer.compare(mock.objects.get(`ghostdrop/files/${resumedFile.id}`), resumableContent),
    0,
  );
  assert.equal(
    runtime.store.db.prepare('SELECT sha256 FROM files WHERE id = ?').get(resumedFile.id).sha256,
    createHash('sha256').update(resumableContent).digest('hex'),
  );

  // Retry session 3 finalization and confirm exact bytes and hash via fallback save.
  const recoveredFinal = await complete(base, finalizing);
  await runtime.store.uploadOperations.get(finalizing.id)?.promise;
  assert.equal(
    Buffer.compare(mock.objects.get(`ghostdrop/files/${recoveredFinal.id}`), finalizingContent),
    0,
  );
  assert.equal(
    runtime.store.db.prepare('SELECT sha256 FROM files WHERE id = ?').get(recoveredFinal.id).sha256,
    createHash('sha256').update(finalizingContent).digest('hex'),
  );
  assert.equal(mock.uploads.size, 0);
});
