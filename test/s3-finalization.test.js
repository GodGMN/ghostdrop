import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from './helpers.js';
import { init, chunk, complete, headers, path } from './chunk-helpers.js';
import { loadConfig } from '../apps/backend/src/config.js';
import { S3_UPLOAD_QUEUE_SIZE } from '../apps/backend/src/storage.js';

function startMockS3(options = {}) {
  const objects = new Map();
  const uploads = new Map();
  let uploadSeq = 0;
  let inFlightParts = 0;
  let maxConcurrentParts = 0;
  let createMultipartCalls = 0;
  let abortedUploads = 0;
  let putObjectCalls = 0;

  const readBody = (req) =>
    new Promise((resolve, reject) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const segments = url.pathname.split('/').filter(Boolean);
    const bucket = segments[0];
    const key = segments.slice(1).join('/');

    (async () => {
      if (req.method === 'HEAD' && !key) {
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method === 'GET' && !key && url.searchParams.has('versioning')) {
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end('<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"/>');
        return;
      }
      if (req.method === 'GET' && !key && url.searchParams.get('list-type') === '2') {
        const prefix = url.searchParams.get('prefix') || '';
        const items = [...objects.keys()]
          .filter((k) => k.startsWith(prefix))
          .map((k) => `<Contents><Key>${k}</Key></Contents>`)
          .join('');
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(
          `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${bucket}</Name><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`,
        );
        return;
      }
      if (req.method === 'GET' && !key && url.searchParams.has('uploads')) {
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(
          `<ListMultipartUploadsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>${bucket}</Bucket><IsTruncated>false</IsTruncated></ListMultipartUploadsResult>`,
        );
        return;
      }
      if (req.method === 'GET' && key) {
        const body = objects.get(key);
        if (body === undefined) {
          res.writeHead(404, { 'Content-Type': 'application/xml' });
          res.end('<Error><Code>NoSuchKey</Code></Error>');
          return;
        }
        res.writeHead(200, { 'Content-Length': String(body.length) });
        res.end(body);
        return;
      }
      if (req.method === 'POST' && key && url.searchParams.has('uploads')) {
        await readBody(req);
        createMultipartCalls++;
        const uploadId = `mpu-${++uploadSeq}`;
        uploads.set(uploadId, { key, parts: new Map() });
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(
          `<InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>${bucket}</Bucket><Key>${key}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
        );
        return;
      }
      if (req.method === 'PUT' && key && url.searchParams.has('partNumber')) {
        const partNumber = Number(url.searchParams.get('partNumber'));
        const uploadId = url.searchParams.get('uploadId');
        inFlightParts++;
        if (inFlightParts > maxConcurrentParts) maxConcurrentParts = inFlightParts;
        try {
          const body = await readBody(req);
          if (options.onPart) await options.onPart({ partNumber, uploadId, size: body.length });
          const state = uploads.get(uploadId);
          if (!state) {
            res.writeHead(404, { 'Content-Type': 'application/xml' });
            res.end('<Error><Code>NoSuchUpload</Code></Error>');
            return;
          }
          state.parts.set(partNumber, body);
          res.writeHead(200, { ETag: `"part-${partNumber}"` });
          res.end();
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/xml' });
          res.end(`<Error><Code>InternalError</Code><Message>${err.message}</Message></Error>`);
        } finally {
          inFlightParts--;
        }
        return;
      }
      if (req.method === 'POST' && key && url.searchParams.has('uploadId')) {
        await readBody(req);
        const uploadId = url.searchParams.get('uploadId');
        const state = uploads.get(uploadId);
        if (!state) {
          res.writeHead(404, { 'Content-Type': 'application/xml' });
          res.end('<Error><Code>NoSuchUpload</Code></Error>');
          return;
        }
        const ordered = [...state.parts.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, buf]) => buf);
        objects.set(key, Buffer.concat(ordered));
        uploads.delete(uploadId);
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(
          `<CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>${bucket}</Bucket><Key>${key}</Key><ETag>"complete"</ETag></CompleteMultipartUploadResult>`,
        );
        return;
      }
      if (req.method === 'DELETE' && key && url.searchParams.has('uploadId')) {
        await readBody(req);
        abortedUploads++;
        uploads.delete(url.searchParams.get('uploadId'));
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === 'PUT' && key) {
        const body = await readBody(req);
        if (key.startsWith('ghostdrop/files/')) putObjectCalls++;
        objects.set(key, body);
        res.writeHead(200, { ETag: '"single"' });
        res.end();
        return;
      }
      if (req.method === 'DELETE' && key) {
        await readBody(req);
        objects.delete(key);
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    })().catch((err) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(err.message);
    });
  });

  return {
    server,
    objects,
    uploads,
    stats: () => ({
      maxConcurrentParts,
      createMultipartCalls,
      abortedUploads,
      putObjectCalls,
    }),
  };
}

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
