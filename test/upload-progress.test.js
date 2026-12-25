const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const Koa = require('koa');

const createUploadMiddleware = require('../src/upload/progressAwareUploader');
const FileService = require('../src/services/fileService');
const { ProgressManager, createProgressRouter } = require('../src/routes/progressRoutes');

function buildConfig(destPath) {
  return {
    allowedSize: 1024,
    allowedExt: ['.txt'],
    destPath,
    fileFieldName: 'img',
    apiUri: '/api/upload',
    apiUriMulti: '/api/uploadMulti',
    maxImageNarrowSide: 1600,
  };
}

function createMockFileService(destPath, options = {}) {
  const destinations = [];
  return {
    destinations,
    async createUploadDir() {
      const uploadRoot = path.join(destPath, 'tmp', 'uploadedFiles');
      await fs.mkdir(uploadRoot, { recursive: true });
      const directory = await fs.mkdtemp(path.join(uploadRoot, 'upload-'));
      destinations.push(directory);
      return directory;
    },
    async processFiles(files) {
      if (options.failProcessing) {
        throw new Error('image processing failed');
      }
      return files.map((file) => ({
        url: `https://example.com/${file.originalname}`,
        originalName: file.originalname,
        fileSize: file.size,
        path: `/mock/${file.originalname}`,
        md5: `md5-${file.originalname}`,
        fileExt: path.extname(file.originalname),
      }));
    },
  };
}

function createRealUploadDb() {
  let nextId = 1;
  return {
    sequelize: { literal: (expression) => ({ __literal: expression }) },
    files: {
      async findOne() {
        return null;
      },
      async create(values) {
        return {
          ...values,
          id: nextId++,
          toJSON() {
            return { ...this };
          },
        };
      },
    },
  };
}

async function createUploadHarness(t, options = {}) {
  const destPath = await fs.mkdtemp(path.join(os.tmpdir(), 'koa-upload-test-'));
  const progressManager = options.progressManager || new ProgressManager({
    initialCleanupMs: 10_000,
    terminalCleanupMs: 10_000,
  });
  const app = new Koa();
  app.context.db = {};
  app.context.progressManager = progressManager;
  const config = { ...buildConfig(destPath), ...(options.config || {}) };
  const fileService = createMockFileService(destPath, options);
  app.use(createUploadMiddleware(config, {
    fileService,
    progressManager,
  }));

  const server = app.listen(0);
  await once(server, 'listening');

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(destPath, { recursive: true, force: true });
  });

  return {
    progressManager,
    destPath,
    fileService,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
  };
}

async function uploadDirectories(destPath) {
  const root = path.join(destPath, 'tmp', 'uploadedFiles');
  try {
    return (await fs.readdir(root)).sort();
  } catch (error) {
    if (error.code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

async function waitFor(predicate, { timeoutMs = 2_000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  return Boolean(await predicate());
}

async function abortMultipartUpload(baseUrl, fileService, uploadId) {
  const boundary = '----koa-aborted-upload-test';
  const fileName = 'partial.txt';
  const partialContents = 'partial upload contents\n'.repeat(4_096);
  const multipartPrefix = [
    `--${boundary}`,
    `Content-Disposition: form-data; name="img"; filename="${fileName}"`,
    'Content-Type: text/plain',
    '',
    partialContents,
  ].join('\r\n');
  const multipartSuffix = `\r\n--${boundary}--\r\n`;
  const fullBodyLength = Buffer.byteLength(multipartPrefix + multipartSuffix);
  const target = new URL(`${baseUrl}/api/upload?uploadId=${encodeURIComponent(uploadId)}`);

  const request = http.request({
    hostname: target.hostname,
    port: target.port,
    path: `${target.pathname}${target.search}`,
    method: 'POST',
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': fullBodyLength,
    },
  });
  request.on('error', () => {
    // Destroying a request before receiving a response commonly emits ECONNRESET.
  });

  request.write(multipartPrefix);

  const partialFileExisted = await waitFor(async () => {
    const [uploadDir] = fileService.destinations;
    if (!uploadDir) {
      return false;
    }

    try {
      const file = await fs.stat(path.join(uploadDir, fileName));
      return file.isFile() && file.size > 0;
    } catch (error) {
      if (error.code === 'ENOENT') {
        return false;
      }
      throw error;
    }
  });

  request.destroy();
  await new Promise((resolve) => request.once('close', resolve));

  return { partialFileExisted };
}

async function postFiles(url, files, fields = {}) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    form.append(key, value);
  }

  for (const file of files) {
    form.append('img', new Blob([file.contents], { type: 'text/plain' }), file.name);
  }

  const response = await fetch(url, {
    method: 'POST',
    body: form,
  });

  return {
    response,
    body: await response.json(),
  };
}

async function readChunk(reader) {
  const { value, done } = await Promise.race([
    reader.read(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for SSE chunk')), 2_000)),
  ]);

  assert.equal(done, false);
  return Buffer.from(value).toString('utf8');
}

test('single upload still succeeds without progress tracking', async (t) => {
  const { baseUrl } = await createUploadHarness(t);
  const { response, body } = await postFiles(`${baseUrl}/api/upload`, [
    { name: 'single.txt', contents: 'hello world' },
  ]);

  assert.equal(response.status, 200);
  assert.equal(body.errorCode, 0);
  assert.equal(body.data.originalName, 'single.txt');
  assert.equal(body.data.fileExt, '.txt');
});

test('multi upload still succeeds without progress tracking', async (t) => {
  const { baseUrl } = await createUploadHarness(t);
  const { response, body } = await postFiles(`${baseUrl}/api/uploadMulti`, [
    { name: 'first.txt', contents: 'alpha' },
    { name: 'second.txt', contents: 'beta' },
  ]);

  assert.equal(response.status, 200);
  assert.equal(body.errorCode, 0);
  assert.equal(body.data.length, 2);
  assert.deepEqual(body.data.map((item) => item.originalName), ['first.txt', 'second.txt']);
});

test('successful multi upload gets one temp directory per file and removes all of them', async (t) => {
  const harness = await createUploadHarness(t);
  const { response, body } = await postFiles(`${harness.baseUrl}/api/uploadMulti`, [
    { name: 'first.txt', contents: 'alpha' },
    { name: 'second.txt', contents: 'beta' },
  ]);

  assert.equal(response.status, 200);
  assert.equal(body.errorCode, 0);
  assert.equal(harness.fileService.destinations.length, 2);
  assert.equal(new Set(harness.fileService.destinations).size, 2);
  assert.deepEqual(await uploadDirectories(harness.destPath), []);
});

test('processing failure removes every temp directory from a multi upload and maps to 9115', async (t) => {
  const harness = await createUploadHarness(t, { failProcessing: true });
  const { response, body } = await postFiles(`${harness.baseUrl}/api/uploadMulti`, [
    { name: 'first.txt', contents: 'alpha' },
    { name: 'second.txt', contents: 'beta' },
  ]);

  assert.equal(response.status, 200);
  assert.equal(body.errorCode, 9115);
  assert.equal(harness.fileService.destinations.length, 2);
  assert.deepEqual(await uploadDirectories(harness.destPath), []);
});

test('Multer size rejection removes the created temp directory', async (t) => {
  const harness = await createUploadHarness(t, { config: { allowedSize: 1 } });
  const { response, body } = await postFiles(`${harness.baseUrl}/api/upload`, [
    { name: 'too-large.txt', contents: 'x'.repeat(2 * 1024) },
  ]);

  assert.equal(response.status, 200);
  assert.equal(body.errorCode, 9113);
  assert.equal(harness.fileService.destinations.length, 1);
  assert.deepEqual(await uploadDirectories(harness.destPath), []);
});

test('aborted upload removes its partial file and marks uploadId failed', async (t) => {
  const progressManager = new ProgressManager({
    initialCleanupMs: 1_000,
    terminalCleanupMs: 1_000,
  });
  const harness = await createUploadHarness(t, { progressManager });
  const uploadId = 'aborted-upload-id';

  const { partialFileExisted } = await abortMultipartUpload(harness.baseUrl, harness.fileService, uploadId);
  assert.equal(partialFileExisted, true, 'the test must disconnect after a partial file exists');

  const settled = await waitFor(async () => {
    const snapshot = progressManager.getSnapshot(uploadId);
    return snapshot && snapshot.status === 'error' && (await uploadDirectories(harness.destPath)).length === 0;
  });

  assert.equal(settled, true, 'aborted upload did not settle and clean up before the deadline');
  assert.equal(progressManager.getSnapshot(uploadId).status, 'error');
  assert.deepEqual(await uploadDirectories(harness.destPath), []);
});

test('real FileService cleanup is idempotent through the upload middleware', async (t) => {
  const destPath = await fs.mkdtemp(path.join(os.tmpdir(), 'koa-real-upload-cleanup-'));
  const config = { ...buildConfig(destPath), imgServer: 'https://example.com' };
  const app = new Koa();
  app.context.db = createRealUploadDb();
  app.use(createUploadMiddleware(config, {
    fileService: new FileService(config),
  }));
  const server = app.listen(0);
  await once(server, 'listening');

  const warnings = [];
  const errors = [];
  const originalWarn = console.warn;
  const originalError = console.error;
  console.warn = (...args) => warnings.push(args.join(' '));
  console.error = (...args) => errors.push(args.join(' '));
  let response;
  let body;
  try {
    ({ response, body } = await postFiles(`http://127.0.0.1:${server.address().port}/api/upload`, [
      { name: 'real.txt', contents: 'real service payload' },
    ]));
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(destPath, { recursive: true, force: true });
  }

  assert.equal(response.status, 200);
  assert.equal(body.errorCode, 0);
  assert.equal(warnings.some((message) => /cleanup|remove directory/i.test(message)), false);
  assert.equal(errors.some((message) => /cleanup|remove directory/i.test(message)), false);
});

test('uploadId sent as multipart field is tracked after Multer parsing', async (t) => {
  const progressManager = new ProgressManager({
    initialCleanupMs: 10_000,
    terminalCleanupMs: 10_000,
  });
  const { baseUrl } = await createUploadHarness(t, { progressManager });

  const { response, body } = await postFiles(`${baseUrl}/api/upload`, [
    { name: 'tracked.txt', contents: 'tracked payload' },
  ], {
    uploadId: 'body-upload-id',
  });

  assert.equal(response.status, 200);
  assert.equal(body.errorCode, 0);

  const snapshot = progressManager.getSnapshot('body-upload-id');
  assert.ok(snapshot);
  assert.equal(snapshot.status, 'completed');
  assert.equal(snapshot.progress, 1);
  assert.equal(snapshot.result.originalName, 'tracked.txt');
});

function isNonDecreasing(values) {
  for (let i = 1; i < values.length; i += 1) {
    if (values[i] < values[i - 1]) {
      return false;
    }
  }
  return true;
}

test('streaming upload reports incremental progress via the req data hook', async (t) => {
  const progressManager = new ProgressManager({
    initialCleanupMs: 10_000,
    terminalCleanupMs: 10_000,
    progressThrottleMs: 0,
  });
  const { baseUrl } = await createUploadHarness(t, { progressManager });

  // Capture the progress value carried by every broadcast so we can assert the
  // sequence the SSE clients would have seen, independent of socket chunking.
  const captured = [];
  const originalBroadcast = progressManager.broadcastProgress.bind(progressManager);
  progressManager.broadcastProgress = (uploadId) => {
    const snapshot = progressManager.getSnapshot(uploadId);
    if (snapshot) {
      captured.push(snapshot.progress);
    }
    originalBroadcast(uploadId);
  };

  const payload = 'x'.repeat(512 * 1024);
  const { response, body } = await postFiles(`${baseUrl}/api/upload?uploadId=stream-upload`, [
    { name: 'big.txt', contents: payload },
  ]);

  assert.equal(response.status, 200);
  assert.equal(body.errorCode, 0);

  // startUpload emits progress 0; the data hook emits intermediate ticks in
  // (0, 0.9) as bytes arrive; markProcessing lands 0.9; complete lands 1.
  const intermediate = captured.filter((value) => value > 0 && value < 0.9);
  assert.ok(
    intermediate.length >= 2,
    `expected >= 2 intermediate progress values in (0, 0.9), got ${intermediate.length}: [${captured.join(', ')}]`,
  );
  assert.ok(isNonDecreasing(captured), `progress must be non-decreasing: [${captured.join(', ')}]`);
  assert.equal(captured[captured.length - 1], 1);
});

test('progress SSE route stays open and emits lifecycle events', async (t) => {
  const progressManager = new ProgressManager({
    initialCleanupMs: 10_000,
    terminalCleanupMs: 10_000,
  });
  const app = new Koa();
  const router = createProgressRouter(progressManager);
  app.use(router.routes());
  app.use(router.allowedMethods());

  const server = app.listen(0);
  await once(server, 'listening');

  const controller = new AbortController();
  t.after(() => {
    controller.abort();
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/progress/sse-upload`, {
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');

  const reader = response.body.getReader();
  t.after(async () => {
    try {
      await reader.cancel();
    } catch (error) {
      // Ignore cancellation errors after abort.
    }
  });

  const firstChunk = await readChunk(reader);
  assert.match(firstChunk, /"type":"connected"/);

  progressManager.startUpload('sse-upload', { fileSize: 100 });
  progressManager.markProcessing('sse-upload', { fileSize: 100, receivedBytes: 100 });

  const secondChunk = await readChunk(reader);
  assert.match(secondChunk, /"status":"(uploading|processing)"/);

  controller.abort();
});

