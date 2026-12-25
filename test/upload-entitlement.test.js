const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const Koa = require('koa');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'upload-entitlement-test-secret';
process.env.DESTINATION = process.env.DESTINATION || '/tmp/koa-entitlement-test-dest';
process.env.IMG_SERVER = process.env.IMG_SERVER || 'https://example.com';
process.env.HAPPYNOTES_API_BASE_URL = process.env.HAPPYNOTES_API_BASE_URL || 'https://api.happynotes.test';

const { createJwtMiddleware } = require('../src/middlewares/jwtMiddleware');
const createUploadEntitlementMiddleware = require('../src/middlewares/uploadEntitlement');
const createUploadMiddleware = require('../src/upload/progressAwareUploader');
const { createApp } = require('../src/app');

const JWT_SECRET = process.env.JWT_SECRET;
const AUTHORIZATION = `Bearer ${jwt.sign({ sub: 'user-1' }, JWT_SECRET)}`;

function buildConfig(destPath) {
  return {
    allowedSize: 1024,
    allowedExt: ['.txt'],
    destPath,
    fileFieldName: 'img',
    apiUri: '/api/upload',
    apiUriMulti: '/api/uploadMulti',
    jwtSecret: JWT_SECRET,
    happyNotesApiBaseUrl: 'https://api.happynotes.test/',
    maxImageNarrowSide: 1600,
  };
}

function createMockFileService(destPath) {
  return {
    async createUploadDir() {
      const uploadRoot = path.join(destPath, 'tmp', 'uploadedFiles');
      await fs.mkdir(uploadRoot, { recursive: true });
      return fs.mkdtemp(path.join(uploadRoot, 'upload-'));
    },
    async processFiles(files) {
      return files.map((file) => ({
        originalName: file.originalname,
        fileSize: file.size,
      }));
    },
  };
}

function entitlementResponse(plan, status = 200, data = {}) {
  return {
    status,
    async json() {
      return { data: { plan, ...data } };
    },
  };
}

async function createHarness(t, options = {}) {
  const destPath = await fs.mkdtemp(path.join(os.tmpdir(), 'koa-entitlement-test-'));
  const config = buildConfig(destPath);
  const app = new Koa();
  const calls = [];
  const warnings = [];
  const entitlementFetch = options.fetch || (async () => entitlementResponse(options.plan || 'trial'));
  const fetchWithCalls = async (url, request) => {
    calls.push({ url, request });
    return entitlementFetch(url, request);
  };

  app.context.db = {};
  app.use(createJwtMiddleware(config));
  app.use(createUploadEntitlementMiddleware(config, {
    fetch: fetchWithCalls,
    logger: { warn: (message) => warnings.push(message) },
    timeoutMs: options.timeoutMs,
  }));
  app.use(createUploadMiddleware(config, {
    fileService: createMockFileService(destPath),
  }));

  const server = app.listen(0);
  await once(server, 'listening');

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(destPath, { recursive: true, force: true });
  });

  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    calls,
    destPath,
    warnings,
  };
}

async function postFile(baseUrl, uploadPath = '/api/upload') {
  const form = new FormData();
  form.append('img', new Blob(['test image bytes'], { type: 'text/plain' }), 'test.txt');

  return fetch(`${baseUrl}${uploadPath}`, {
    method: 'POST',
    headers: { Authorization: AUTHORIZATION },
    body: form,
  });
}

async function storedEntries(destPath) {
  return fs.readdir(destPath);
}

test('free users are rejected before either upload endpoint can store a file', async (t) => {
  for (const uploadPath of ['/api/upload', '/api/uploadMulti']) {
    await t.test(uploadPath, async (t) => {
      const harness = await createHarness(t, { plan: 'free' });
      const response = await postFile(harness.baseUrl, uploadPath);
      const body = await response.json();

      assert.equal(response.status, 403);
      assert.equal(body.errorCode, 110);
      assert.equal(body.msg, 'An active entitlement is required for this action.');
      assert.deepEqual(await storedEntries(harness.destPath), []);
      assert.equal(harness.calls.length, 1);
      assert.equal(harness.calls[0].url, 'https://api.happynotes.test/Entitlement/Status');
      assert.equal(harness.calls[0].request.headers.Authorization, AUTHORIZATION);
    });
  }
});

test('expired premium normalized to free is rejected before storage', async (t) => {
  const harness = await createHarness(t, {
    fetch: async () => entitlementResponse('free', 200, { premiumExpiresAt: 0 }),
  });
  const response = await postFile(harness.baseUrl);
  const body = await response.json();

  assert.equal(response.status, 403);
  assert.equal(body.errorCode, 110);
  assert.deepEqual(await storedEntries(harness.destPath), []);
});

for (const plan of ['trial', 'premium', 'lifetime']) {
  test(`${plan} users can upload`, async (t) => {
    const harness = await createHarness(t, { plan });
    const response = await postFile(harness.baseUrl);
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.errorCode, 0);
    assert.equal(body.data.originalName, 'test.txt');
    assert.deepEqual(await storedEntries(harness.destPath), ['tmp']);
  });
}

test('an unreachable entitlement API fails open and logs a warning', async (t) => {
  const harness = await createHarness(t, {
    fetch: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  const response = await postFile(harness.baseUrl);

  assert.equal(response.status, 200);
  assert.equal((await response.json()).errorCode, 0);
  assert.equal(harness.warnings.length, 1);
  assert.match(harness.warnings[0], /ECONNREFUSED/);
});

test('an entitlement API 5xx fails open and logs a warning', async (t) => {
  const harness = await createHarness(t, {
    fetch: async () => entitlementResponse('free', 503),
  });
  const response = await postFile(harness.baseUrl);

  assert.equal(response.status, 200);
  assert.equal((await response.json()).errorCode, 0);
  assert.equal(harness.warnings.length, 1);
  assert.match(harness.warnings[0], /HTTP 503/);
});

test('a 4xx entitlement API fails closed before storage', async (t) => {
  const harness = await createHarness(t, {
    fetch: async () => entitlementResponse('free', 401),
  });
  const response = await postFile(harness.baseUrl);
  const body = await response.json();

  assert.equal(response.status, 403);
  assert.equal(body.errorCode, 110);
  assert.deepEqual(await storedEntries(harness.destPath), []);
});

test('a black-holed entitlement API times out, fails open, and logs a warning', async (t) => {
  const harness = await createHarness(t, {
    timeoutMs: 5,
    fetch: async (_url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  });
  const response = await postFile(harness.baseUrl);

  assert.equal(response.status, 200);
  assert.equal((await response.json()).errorCode, 0);
  assert.equal(harness.warnings.length, 1);
  assert.match(harness.warnings[0], /timed out|aborted|abort/i);
});

test('a body-read timeout fails open, logs a warning, and stores the upload', async (t) => {
  const harness = await createHarness(t, {
    timeoutMs: 20,
    fetch: async (_url, { signal }) => ({
      status: 200,
      json: () => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    }),
  });
  const response = await postFile(harness.baseUrl);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.errorCode, 0);
  assert.deepEqual(await storedEntries(harness.destPath), ['tmp']);
  assert.equal(harness.warnings.length, 1);
  assert.match(harness.warnings[0], /body|aborted|abort|timeout/i);
});

test('an unknown plan does not bypass the entitlement gate', async (t) => {
  const harness = await createHarness(t, { plan: 'enterprise' });
  const response = await postFile(harness.baseUrl);
  const body = await response.json();

  assert.equal(response.status, 403);
  assert.equal(body.errorCode, 110);
  assert.deepEqual(await storedEntries(harness.destPath), []);
});

test('GET requests do not call the entitlement API', async (t) => {
  const harness = await createHarness(t, { plan: 'free' });
  const response = await fetch(`${harness.baseUrl}/existing/image.png`);

  assert.equal(response.status, 404);
  assert.equal(harness.calls.length, 0);
});

test('createApp wires the entitlement gate before Multer storage', async (t) => {
  const destPath = await fs.mkdtemp(path.join(os.tmpdir(), 'koa-create-app-entitlement-test-'));
  const calls = [];
  const config = buildConfig(destPath);
  const app = createApp({
    config,
    db: {},
    entitlementFetch: async (url, request) => {
      calls.push({ url, request });
      return entitlementResponse('free');
    },
    logger: { warn() {} },
  });
  const server = app.listen(0);
  await once(server, 'listening');

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(destPath, { recursive: true, force: true });
  });

  const response = await postFile(`http://127.0.0.1:${server.address().port}`);
  const body = await response.json();

  assert.equal(response.status, 403);
  assert.equal(body.errorCode, 110);
  assert.equal(calls.length, 1);
  assert.deepEqual(await storedEntries(destPath), []);
});
