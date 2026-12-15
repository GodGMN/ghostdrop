import http from 'node:http';

export function startMockS3(options = {}) {
  const objects = new Map();
  const uploads = new Map();
  let uploadSeq = 0;
  let inFlightParts = 0;
  let maxConcurrentParts = 0;
  let createMultipartCalls = 0;
  let uploadPartCalls = 0;
  let completeMultipartCalls = 0;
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
        const prefix = url.searchParams.get('prefix') || '';
        const items = [...uploads.entries()]
          .filter(([, state]) => state.key.startsWith(prefix))
          .map(
            ([id, state]) =>
              `<Upload><Key>${state.key}</Key><UploadId>${id}</UploadId><Initiated>${state.initiated.toISOString()}</Initiated></Upload>`,
          )
          .join('');
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(
          `<ListMultipartUploadsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>${bucket}</Bucket><IsTruncated>false</IsTruncated>${items}</ListMultipartUploadsResult>`,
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
        uploads.set(uploadId, { key, parts: new Map(), initiated: new Date() });
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(
          `<InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>${bucket}</Bucket><Key>${key}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
        );
        return;
      }
      if (req.method === 'PUT' && key && url.searchParams.has('partNumber')) {
        const partNumber = Number(url.searchParams.get('partNumber'));
        const uploadId = url.searchParams.get('uploadId');
        uploadPartCalls++;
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
        completeMultipartCalls++;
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
        const uploadId = url.searchParams.get('uploadId');
        if (!uploads.has(uploadId)) {
          res.writeHead(404, { 'Content-Type': 'application/xml' });
          res.end('<Error><Code>NoSuchUpload</Code></Error>');
          return;
        }
        abortedUploads++;
        uploads.delete(uploadId);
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
      uploadPartCalls,
      completeMultipartCalls,
      abortedUploads,
      putObjectCalls,
    }),
  };
}
