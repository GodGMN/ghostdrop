import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { flushMonitoring, initMonitoring, reportError } from './monitoring.js';

await initMonitoring();

async function fail(message, err) {
  console.error(`${message}: ${err.message}`);
  reportError(err, 'startup');
  await flushMonitoring();
  process.exit(1);
}

let config;
try {
  config = loadConfig();
} catch (err) {
  await fail('Invalid configuration', err);
}
const { app, close } = createApp(config);
const server = app.listen(config.port, config.host);
server.once('listening', () => {
  console.log(`Ghostdrop is listening on http://${config.host}:${server.address().port}`);
});
server.once('error', (err) => {
  close();
  fail('Could not start Ghostdrop', err);
});
server.requestTimeout = 15 * 60_000;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    server.close(async () => {
      await close();
      await flushMonitoring();
      process.exit(0);
    });
  });
}
