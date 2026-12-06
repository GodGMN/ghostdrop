import { readFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
let Sentry;

export const redactIds = (url) => url.replace(/\/(files|sessions|f|delete)\/[^/?#]+/g, '/$1/:id');

// Without SENTRY_DSN nothing is sent and the SDK is never loaded.
export async function initMonitoring(env = process.env) {
  if (!env.SENTRY_DSN) return;
  const sdk = await import('@sentry/node');
  sdk.init({
    dsn: env.SENTRY_DSN,
    release: `ghostdrop@${version}`,
    environment: env.SENTRY_ENVIRONMENT || env.NODE_ENV || 'local',
    tracesSampleRate: 0,
    sendDefaultPii: false,
    beforeSend(event) {
      const request = event.request;
      if (request) {
        delete request.cookies;
        delete request.data;
        delete request.query_string;
        // File and upload ids are capability links: anyone with one can download.
        if (request.url) request.url = redactIds(request.url.split('?')[0]);
        for (const name of Object.keys(request.headers || {}))
          if (/^(cookie|authorization|x-upload-token|x-csrf-token)$/i.test(name))
            delete request.headers[name];
      }
      delete event.user;
      if (event.transaction) event.transaction = redactIds(event.transaction);
      for (const crumb of event.breadcrumbs || [])
        if (typeof crumb.data?.url === 'string') crumb.data.url = redactIds(crumb.data.url);
      return event;
    },
  });
  Sentry = sdk;
}

export function reportError(err, context) {
  Sentry?.captureException(err, context && { tags: { context } });
}

export function flushMonitoring(timeout = 2000) {
  return Sentry ? Sentry.close(timeout) : Promise.resolve();
}
