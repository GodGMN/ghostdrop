import { registerMetricsRoutes } from './metrics.js';
import express from 'express';
import { openStore } from './store.js';
import { httpError } from './security.js';
import { registerFileRoutes } from './files.js';
import { cleanup } from './lifecycle.js';
import { registerAdminAuth } from './admin-auth.js';
import { registerAdminRoutes } from './admin.js';
import { registerChunkRoutes, CHUNK_BYTES } from './chunks.js';
import { recoverSessions } from './upload-sessions.js';
import { createStorage } from './storage.js';
import { createUploadAccess } from './upload-access.js';
import { isTransientStorageError, reportError } from './monitoring.js';

const CLEANUP_FAILURES_BEFORE_REPORT = 10;

export function createApp(config) {
  const store = openStore(config.dataDir);
  store.storage = createStorage(store, config);
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  const uploadAccess = createUploadAccess(config);
  // Coolify can strip /api before forwarding. Accept both forms through the
  // same routes and security middleware.
  app.use((req, res, next) => {
    if (!/^\/api(?:\/|\?|$)/.test(req.url)) req.url = `/api${req.url}`;
    next();
  });
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    });
    next();
  });
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  let storageReady = false;
  app.get('/api/health', (req, res) =>
    storageReady
      ? res.json({ status: 'ok' })
      : res.status(503).json({ status: 'storage_unavailable' }),
  );
  const chunkBytes = config.chunkBytes ?? CHUNK_BYTES;
  app.get('/api/config', (req, res) =>
    res.json({ maxFileBytes: config.maxFileBytes, chunkSize: chunkBytes }),
  );
  app.use('/api', (req, res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      if (
        (req.headers.origin && req.headers.origin !== config.origin) ||
        req.headers['sec-fetch-site'] === 'cross-site'
      )
        return next(httpError(403, 'Cross-site requests are not allowed.', 'cross_site'));
    }
    next();
  });
  app.use('/api', (req, res, next) =>
    next(
      storageReady
        ? undefined
        : httpError(503, 'File storage is unavailable. Please try again.', 'storage_unavailable'),
    ),
  );
  app.use('/api/uploads', uploadAccess.guard);
  app.use(express.json({ limit: '8kb' }));
  uploadAccess.register(app);
  registerChunkRoutes(app, store, config);
  registerFileRoutes(app, store, config);
  registerMetricsRoutes(app, store, config);
  const requireAdmin = registerAdminAuth(app, config);
  let cleaning;
  const runCleanup = () =>
    !storageReady
      ? Promise.resolve({ files: 0, partials: 0 })
      : (cleaning ||= cleanup(store).finally(() => {
          cleaning = undefined;
        }));
  // Cleanup runs every tick, so one storage blip is retried a minute later.
  // Report it only when it keeps failing.
  let cleanupFailures = 0;
  const cleanupTimer = setInterval(
    () =>
      runCleanup()
        .then(() => {
          cleanupFailures = 0;
        })
        .catch((err) => {
          if (!isTransientStorageError(err)) {
            console.error('Cleanup failed:', err.message);
            return reportError(err, 'cleanup');
          }
          cleanupFailures += 1;
          console.warn(`Cleanup failed (storage, attempt ${cleanupFailures}):`, err.message);
          if (cleanupFailures === CLEANUP_FAILURES_BEFORE_REPORT) reportError(err, 'cleanup');
        }),
    config.cleanupIntervalMs,
  );
  cleanupTimer.unref();
  // A storage outage at startup must not kill the process: keep serving
  // /api/health (503) and retry until storage comes back.
  let retryTimer;
  let storageFailing = false;
  const initStorage = () =>
    store.storage
      .init()
      .then(() => recoverSessions(store))
      .then(() => {
        storageReady = true;
        if (storageFailing) console.log('Storage is available again');
        storageFailing = false;
        return runCleanup();
      });
  const retryStorage = (err) => {
    console.error('Storage startup failed, retrying in 30s:', err.message);
    // One event per outage, not one every 30s; the uptime monitor tracks how long it lasts.
    if (!storageReady && !storageFailing) {
      const status = err.$metadata?.httpStatusCode;
      const summary = `Storage unavailable at startup: ${err.name}${status ? ` (HTTP ${status})` : ''}`;
      reportError(new Error(summary, { cause: err }), 'storage_startup');
    }
    storageFailing = !storageReady;
    retryTimer = setTimeout(() => {
      if (!closed) initStorage().catch(retryStorage);
    }, 30_000);
    retryTimer.unref();
  };
  const ready = initStorage();
  ready.catch(retryStorage);
  registerAdminRoutes(app, store, requireAdmin, runCleanup);
  app.use('/api', (req, res) =>
    res.status(404).json({ error: 'API route not found.', code: 'route_not_found' }),
  );
  app.use((err, req, res, next) => {
    req.resume();
    if (res.destroyed) return;
    if (!err.status || (err.status >= 500 && err.code !== 'storage_unavailable'))
      reportError(err, 'request');
    if (res.headersSent) return next(err);
    res
      .status(err.status || 500)
      .json(
        err.status
          ? { error: err.message, code: err.code || 'request_failed' }
          : { error: 'Something went wrong. Please try again.', code: 'internal_error' },
      );
  });
  let closed = false;
  return {
    app,
    store,
    ready,
    runCleanup,
    requireAdmin,
    close: async () => {
      if (closed) return;
      closed = true;
      clearInterval(cleanupTimer);
      clearTimeout(retryTimer);
      for (const operation of store.uploadOperations.values()) operation.controller.abort();
      await Promise.allSettled(
        [...store.uploadOperations.values()].map((operation) => operation.promise),
      );
      await cleaning?.catch(() => {});
      store.uploadHashes.clear();
      store.storage.close();
      store.db.close();
    },
  };
}
