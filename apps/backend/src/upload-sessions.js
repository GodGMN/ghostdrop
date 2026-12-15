import { open, rm, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { s3PartSize } from './storage.js';

export const SESSION_IDLE_MS = 60 * 60_000;
export const uploadSession = (store, id) =>
  store.db.prepare('SELECT * FROM upload_sessions WHERE id = ?').get(id);
export async function discardSession(store, id) {
  store.uploadHashes?.delete(id);
  store.db.prepare("UPDATE upload_sessions SET state = 'cancelled' WHERE id = ?").run(id);
  store.db.prepare("UPDATE files SET state = 'deleting' WHERE id = ?").run(id);
  const session = uploadSession(store, id);
  if (session?.storage_backend === 's3' && session.s3_upload_id) {
    await store.storage.abortMultipart(session, session.s3_upload_id);
    store.db.prepare('DELETE FROM upload_parts WHERE session_id = ?').run(id);
    store.db.prepare('UPDATE upload_sessions SET s3_upload_id = NULL WHERE id = ?').run(id);
  }
  const record = store.db.prepare('SELECT * FROM files WHERE id = ?').get(id) || session;
  if (record) await store.storage.remove(record);
  await Promise.all([
    rm(join(store.partialDir, id), { force: true }),
    rm(join(store.filesDir, id), { force: true }),
  ]);
  store.db.prepare('DELETE FROM files WHERE id = ?').run(id);
  store.db.prepare('DELETE FROM upload_sessions WHERE id = ?').run(id);
}
export async function recoverSession(store, session) {
  store.uploadHashes?.delete(session.id);
  const partial = join(store.partialDir, session.id),
    final = join(store.filesDir, session.id);
  const exists = async (path) =>
    stat(path).catch((err) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
  if (session.storage_backend === 's3') {
    if (session.state === 'finalizing') {
      if (session.s3_upload_id) {
        await store.storage.abortMultipart(session, session.s3_upload_id);
        store.db.prepare('DELETE FROM upload_parts WHERE session_id = ?').run(session.id);
        store.db
          .prepare('UPDATE upload_sessions SET s3_upload_id = NULL WHERE id = ?')
          .run(session.id);
      }
      await store.storage.remove(session);
    }
  } else if (!(await exists(partial)) && (await exists(final))) await rename(final, partial);
  const handle = await open(partial, (await exists(partial)) ? 'r+' : 'wx', 0o600);
  let offset;
  try {
    const size = (await handle.stat()).size;
    offset = Math.min(size, session.offset);
    if (size !== offset) {
      await handle.truncate(offset);
      await handle.sync();
    }
  } finally {
    await handle.close();
  }
  if (session.storage_backend === 's3' && session.state !== 'finalizing' && session.s3_upload_id) {
    const partSize = s3PartSize(session.size);
    const parts = store.db
      .prepare(
        'SELECT part_number, start_offset, end_offset FROM upload_parts WHERE session_id = ? ORDER BY part_number ASC',
      )
      .all(session.id);
    let expectedStart = 0;
    let valid = parts.length > 0;
    for (let i = 0; valid && i < parts.length; i++) {
      const part = parts[i];
      if (
        part.part_number !== i + 1 ||
        part.start_offset !== expectedStart ||
        part.end_offset - part.start_offset !== partSize ||
        part.end_offset > offset
      ) {
        valid = false;
      }
      expectedStart = part.end_offset;
    }
    if (!valid) {
      await store.storage.abortMultipart(session, session.s3_upload_id);
      store.db.prepare('DELETE FROM upload_parts WHERE session_id = ?').run(session.id);
      store.db
        .prepare('UPDATE upload_sessions SET s3_upload_id = NULL WHERE id = ?')
        .run(session.id);
    }
  }
  store.db
    .prepare("UPDATE upload_sessions SET offset = ?, state = 'uploading' WHERE id = ?")
    .run(offset, session.id);
}
export async function recoverSessions(store) {
  for (const session of store.db
    .prepare("SELECT id FROM upload_sessions WHERE state = 'complete'")
    .all())
    await rm(join(store.partialDir, session.id), { force: true });
  for (const session of store.db
    .prepare("SELECT * FROM upload_sessions WHERE state IN ('uploading','finalizing')")
    .all())
    await recoverSession(store, session);
}
export async function cleanupSessions(store) {
  let partials = 0;
  for (const session of store.db
    .prepare("SELECT * FROM upload_sessions WHERE updated_at <= ? OR state = 'cancelled'")
    .all(Date.now() - SESSION_IDLE_MS)) {
    if (store.activeUploads.has(session.id)) continue;
    if (session.state === 'complete') {
      await rm(join(store.partialDir, session.id), { force: true });
      store.db.prepare('DELETE FROM upload_sessions WHERE id = ?').run(session.id);
    } else {
      await discardSession(store, session.id);
      partials++;
    }
  }
  return partials;
}
