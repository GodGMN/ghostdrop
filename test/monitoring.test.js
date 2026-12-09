import test from 'node:test';
import assert from 'node:assert/strict';
import { isTransientStorageError, redactIds } from '../apps/backend/src/monitoring.js';

test('error reports hide file and upload ids', () => {
  assert.equal(redactIds('/api/files/abc123/download'), '/api/files/:id/download');
  assert.equal(redactIds('/api/uploads/sessions/xyz/chunks'), '/api/uploads/sessions/:id/chunks');
  assert.equal(
    redactIds('https://ghostdrop.gimeno.dev/f/abc'),
    'https://ghostdrop.gimeno.dev/f/:id',
  );
  assert.equal(redactIds('/api/health'), '/api/health');
});

test('storage 5xx, timeouts and dropped connections count as transient', () => {
  const unparsable524 = Object.defineProperty(new Error('@aws-sdk XML parse error'), '$response', {
    value: { statusCode: 524 },
  });
  assert.equal(isTransientStorageError(unparsable524), true);
  assert.equal(isTransientStorageError({ $metadata: { httpStatusCode: 500 } }), true);
  assert.equal(isTransientStorageError({ name: 'TimeoutError' }), true);
  assert.equal(isTransientStorageError({ code: 'ECONNRESET' }), true);
  assert.equal(isTransientStorageError({ $metadata: { httpStatusCode: 403 } }), false);
  assert.equal(isTransientStorageError(new TypeError('x is undefined')), false);
});
