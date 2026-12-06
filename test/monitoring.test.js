import test from 'node:test';
import assert from 'node:assert/strict';
import { redactIds } from '../apps/backend/src/monitoring.js';

test('error reports hide file and upload ids', () => {
  assert.equal(redactIds('/api/files/abc123/download'), '/api/files/:id/download');
  assert.equal(redactIds('/api/uploads/sessions/xyz/chunks'), '/api/uploads/sessions/:id/chunks');
  assert.equal(
    redactIds('https://ghostdrop.gimeno.dev/f/abc'),
    'https://ghostdrop.gimeno.dev/f/:id',
  );
  assert.equal(redactIds('/api/health'), '/api/health');
});
