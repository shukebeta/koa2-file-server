process.env.JWT_SECRET = process.env.JWT_SECRET || 'file-release-test-secret';
process.env.DESTINATION = process.env.DESTINATION || '/tmp/file-release-test-dest';
process.env.IMG_SERVER = process.env.IMG_SERVER || 'https://example.com';
process.env.HAPPYNOTES_API_BASE_URL = process.env.HAPPYNOTES_API_BASE_URL || 'https://api.happynotes.test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { once } = require('node:events');
const Koa = require('koa');
const jwt = require('jsonwebtoken');

const FileService = require('../src/services/fileService');
const { createFileReleaseRouter } = require('../src/routes/fileReleaseRoutes');
const { NAME_IDENTIFIER_CLAIM } = require('../src/lib/userIdentity');

const SECRET = process.env.JWT_SECRET;

function literal(expression) {
  return { __literal: expression };
}

function withJson(record) {
  return {
    ...record,
    toJSON() {
      return { ...this };
    },
  };
}

function createMemoryDb({ files = [], uploads = [], missingUploadTable = false } = {}) {
  const fileRows = files.map(withJson);
  const uploadRows = uploads.map(withJson);
  let nextFileId = fileRows.reduce((max, row) => Math.max(max, Number(row.id) || 0), 0) + 1;
  let nextUploadId = uploadRows.reduce((max, row) => Math.max(max, Number(row.id) || 0), 0) + 1;

  const match = (row, where) => Object.entries(where).every(([key, value]) => row[key] === value);
  const missingTable = () => {
    const error = new Error("Table 'test.FileUpload' doesn't exist");
    error.original = { errno: 1146, sqlMessage: "Table 'test.FileUpload' doesn't exist" };
    throw error;
  };

  const db = {
    sequelize: {
      literal,
      async transaction(optionsOrCallback, maybeCallback) {
        const callback = typeof optionsOrCallback === 'function'
          ? optionsOrCallback
          : maybeCallback;
        return callback({ LOCK: { UPDATE: 'UPDATE' } });
      },
    },
    files: {
      async findOne({ where }) {
        return fileRows.find((row) => match(row, where)) || null;
      },
      async create(values) {
        const row = withJson({ ...values, id: values.id || nextFileId++ });
        fileRows.push(row);
        return row;
      },
      async update(values, { where }) {
        const row = fileRows.find((candidate) => match(candidate, where));
        if (!row) return [0];
        for (const [key, value] of Object.entries(values)) {
          if (value && value.__literal === 'RefCount + 1') {
            // FileService updates its in-memory record after this database
            // update; do not mutate the same fake object twice.
          } else if (value && /^RefCount - \d+$/.test(value.__literal || '')) {
            const count = Number(value.__literal.match(/\d+$/)[0]);
            row.refCount = row.refCount === null ? null : Number(row.refCount) - count;
          } else {
            row[key] = value;
          }
        }
        return [1];
      },
      async destroy({ where }) {
        const index = fileRows.findIndex((candidate) => match(candidate, where));
        if (index >= 0) fileRows.splice(index, 1);
        return index >= 0 ? 1 : 0;
      },
    },
    fileUploads: {
      async findOne({ where }) {
        if (missingUploadTable) missingTable();
        return uploadRows.find((row) => match(row, where)) || null;
      },
      async findAll() {
        if (missingUploadTable) missingTable();
        return uploadRows.map((row) => ({
          ...row,
          file: fileRows.find((file) => file.id === row.fileId),
        }));
      },
      async create(values) {
        if (missingUploadTable) missingTable();
        const row = withJson({ ...values, id: nextUploadId++ });
        uploadRows.push(row);
        return row;
      },
      async update(values, { where }) {
        if (missingUploadTable) missingTable();
        const row = uploadRows.find((candidate) => match(candidate, where));
        if (!row) return [0];
        for (const [key, value] of Object.entries(values)) {
          if (value && value.__literal === 'UploadCount + 1') {
            row.uploadCount = Number(row.uploadCount) + 1;
          } else {
            row[key] = value;
          }
        }
        return [1];
      },
      async count({ where }) {
        if (missingUploadTable) missingTable();
        return uploadRows.filter((row) => match(row, where)).length;
      },
      async destroy({ where }) {
        if (missingUploadTable) missingTable();
        const index = uploadRows.findIndex((candidate) => match(candidate, where));
        if (index >= 0) uploadRows.splice(index, 1);
        return index >= 0 ? 1 : 0;
      },
    },
    _rows: { files: fileRows, uploads: uploadRows },
  };
  return db;
}

async function createUpload(t, service, db, { name = 'payload.txt', contents = 'shared bytes', userId } = {}) {
  const root = service.config.destPath;
  const destination = path.join(root, 'tmp', 'uploadedFiles', '11', '22');
  await fs.mkdir(destination, { recursive: true });
  const filePath = path.join(destination, name);
  await fs.writeFile(filePath, contents);
  const file = {
    path: filePath,
    destination: `${destination}/`,
    originalname: name,
    filename: name,
    size: Buffer.byteLength(contents),
  };
  return service.processSingleFile(file, db, undefined, userId);
}

function token(userId, purpose = 'file-release', secret = SECRET) {
  return jwt.sign({
    purpose,
    [NAME_IDENTIFIER_CLAIM]: String(userId),
  }, secret);
}

async function startReleaseApp(t, fileService, db) {
  const app = new Koa();
  app.context.db = db;
  const router = createFileReleaseRouter({ jwtSecret: SECRET }, { fileService });
  app.use(router.routes());
  app.use(router.allowedMethods());
  const server = app.listen(0);
  await once(server, 'listening');
  t.after(async () => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('uploads attribute first, repeated, and second-user uploads independently', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'file-release-service-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const service = new FileService({ destPath: root, imgServer: 'https://example.com', maxImageNarrowSide: 1600 });
  const db = createMemoryDb();

  const first = await createUpload(t, service, db, { userId: '7' });
  const secondSameUser = await createUpload(t, service, db, { userId: '7' });
  const secondUser = await createUpload(t, service, db, { userId: '8' });

  assert.equal(first.md5, secondSameUser.md5);
  assert.equal(secondSameUser.refCount, 2);
  assert.equal(secondUser.refCount, 3);
  assert.deepEqual(
    db._rows.uploads.map((row) => ({ fileId: row.fileId, userId: row.userId, uploadCount: row.uploadCount })),
    [{ fileId: first.id, userId: 7, uploadCount: 2 }, { fileId: first.id, userId: 8, uploadCount: 1 }]
  );
});

test('invalid user identity and a missing FileUpload table fail open for upload attribution', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'file-release-fallback-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const service = new FileService({ destPath: root, imgServer: 'https://example.com', maxImageNarrowSide: 1600 });

  const invalidDb = createMemoryDb();
  const invalid = await createUpload(t, service, invalidDb, { userId: 'not-a-number' });
  assert.equal(invalidDb._rows.uploads.length, 0);
  assert.equal(invalid.refCount, 1);

  const missingDb = createMemoryDb({ missingUploadTable: true });
  const missing = await createUpload(t, service, missingDb, { userId: '7' });
  assert.equal(missingDb._rows.uploads.length, 0);
  assert.equal(missing.refCount, 1);
});

test('a duplicate upload restores a missing stored file at its recorded path', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'file-release-restore-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const service = new FileService({ destPath: root, imgServer: 'https://example.com', maxImageNarrowSide: 1600 });
  const contents = 'restored bytes';
  const md5 = service.calculateFileHash(await (async () => {
    const temp = path.join(root, 'hash-source.txt');
    await fs.writeFile(temp, contents);
    return temp;
  })());
  const record = {
    id: 41,
    path: '/12/34/',
    md5,
    fileExt: '.txt',
    refCount: 1,
    fileName: 'old.txt',
    updatedAt: null,
  };
  const db = createMemoryDb({ files: [record] });

  const response = await createUpload(t, service, db, {
    userId: '7',
    name: 'payload.png',
    contents,
  });
  const storedPath = path.join(root, record.path, `${md5}.txt`);
  assert.equal(await fs.readFile(storedPath, 'utf8'), contents);
  await assert.rejects(fs.stat(path.join(root, record.path, `${md5}.png`)), { code: 'ENOENT' });
  assert.equal(response.refCount, 2);
});

test('a processing failure never overwrites existing stored content', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'file-release-processing-failure-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const service = new FileService({ destPath: root, imgServer: 'https://example.com', maxImageNarrowSide: 1600 });
  const existingBytes = 'existing stored bytes';
  const uploadBytes = 'candidate bytes that fail processing';
  const md5Hash = crypto.createHash('md5').update(uploadBytes).digest('hex');
  const storedPath = path.join(root, '12', '34');
  await fs.mkdir(storedPath, { recursive: true });
  const finalPath = path.join(storedPath, `${md5Hash}.png`);
  await fs.writeFile(finalPath, existingBytes);

  const record = { id: 51, path: '/12/34/', md5: md5Hash, fileExt: '.png', refCount: 1 };
  const db = createMemoryDb({ files: [record] });
  const originalFindOne = db.files.findOne;
  let firstLookup = true;
  db.files.findOne = async (options) => {
    if (firstLookup && options.where.md5 === md5Hash) {
      firstLookup = false;
      return null;
    }
    return originalFindOne(options);
  };
  service.processImageFile = async () => {
    throw new Error('processing failed');
  };

  const destination = path.join(root, 'tmp', 'uploadedFiles', 'upload-failure');
  await fs.mkdir(destination, { recursive: true });
  const sourcePath = path.join(destination, 'broken.png');
  await fs.writeFile(sourcePath, uploadBytes);
  const file = {
    path: sourcePath,
    destination,
    originalname: 'broken.png',
    filename: 'broken.png',
    size: Buffer.byteLength(uploadBytes),
  };

  await assert.rejects(service.processSingleFile(file, db), /processing failed/);
  assert.equal(await fs.readFile(finalPath, 'utf8'), existingBytes);
  assert.equal(db._rows.files.length, 1);
  await assert.rejects(fs.stat(destination), { code: 'ENOENT' });
});

test('an MD5 unique race removes only the losing stored path and retries the winner', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'file-release-race-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const service = new FileService({ destPath: root, imgServer: 'https://example.com', maxImageNarrowSide: 1600 });
  service.getHashDir = () => '/11/11/';
  const winner = withJson({
    id: 9,
    path: '/22/22/',
    md5: 'unused',
    fileExt: '.txt',
    refCount: 1,
    fileName: 'winner.txt',
    updatedAt: null,
  });
  const db = createMemoryDb({ files: [] });
  let firstLookup = true;
  const originalFindOne = db.files.findOne;
  db.files.findOne = async ({ where }) => {
    if (where.md5 && firstLookup) {
      firstLookup = false;
      return null;
    }
    return originalFindOne({ where });
  };
  db.files.create = async () => {
    winner.md5 = crypto.createHash('md5').update('winner bytes').digest('hex');
    await fs.mkdir(path.join(root, '22', '22'), { recursive: true });
    await fs.writeFile(path.join(root, '22', '22', `${winner.md5}.txt`), 'winner bytes');
    db._rows.files.push(winner);
    const error = new Error('Duplicate entry for key Md5');
    error.name = 'SequelizeUniqueConstraintError';
    error.fields = { Md5: winner.md5 };
    throw error;
  };

  const response = await createUpload(t, service, db, { userId: '7', name: 'race.txt', contents: 'winner bytes' });
  assert.equal(response.id, winner.id);
  assert.equal(await fs.stat(path.join(root, '22', '22', `${winner.md5}.txt`)).then(() => true), true);
  await assert.rejects(fs.stat(path.join(root, '11', '11', `${winner.md5}.txt`)), { code: 'ENOENT' });
});

test('release keeps shared files and deletes the sole upload only when permitted', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'file-release-delete-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const service = new FileService({ destPath: root, imgServer: 'https://example.com', maxImageNarrowSide: 1600 });
  const storedPath = path.join(root, '12', '34');
  await fs.mkdir(storedPath, { recursive: true });
  await fs.writeFile(path.join(storedPath, 'abc.txt'), 'stored');
  const file = { id: 1, path: '/12/34/', md5: 'abc', fileExt: '.txt', refCount: 3 };
  const db = createMemoryDb({
    files: [file],
    uploads: [
      { id: 10, fileId: 1, userId: 7, uploadCount: 2 },
      { id: 11, fileId: 1, userId: 8, uploadCount: 1 },
    ],
  });

  assert.equal(await service.releaseUserFile(7, 'abc', true, db), 'kept');
  assert.equal(db._rows.files[0].refCount, 1);
  assert.deepEqual(db._rows.uploads.map((row) => row.userId), [8]);
  assert.equal(await fs.readFile(path.join(storedPath, 'abc.txt'), 'utf8'), 'stored');
  assert.deepEqual(await service.listUserFiles(8, db), [{ md5: 'abc' }]);

  const soleDb = createMemoryDb({
    files: [{ id: 2, path: '/12/34/', md5: 'sole', fileExt: '.txt', refCount: 2 }],
    uploads: [{ id: 12, fileId: 2, userId: 7, uploadCount: 2 }],
  });
  await fs.writeFile(path.join(storedPath, 'sole.txt'), 'sole');
  assert.equal(await service.releaseUserFile(7, 'sole', true, soleDb), 'deleted');
  assert.equal(soleDb._rows.files.length, 0);
  assert.equal(soleDb._rows.uploads.length, 0);
  assert.equal(await fs.stat(path.join(storedPath, 'sole.txt')).then(() => true, () => false), false);
  assert.equal(await service.releaseUserFile(7, 'sole', true, soleDb), 'absent');

  for (const [label, refCount, deleteFile] of [
    ['higher-refcount', 3, true],
    ['null-refcount', null, true],
    ['delete-false', 1, false],
    ['delete-missing', 1, undefined],
  ]) {
    const md5Hash = `${label}-md5`;
    const filePath = path.join(storedPath, `${label}.txt`);
    await fs.writeFile(filePath, label);
    const conditionDb = createMemoryDb({
      files: [{ id: 20, path: '/12/34/', md5: md5Hash, fileExt: '.txt', refCount }],
      uploads: [{ id: 30, fileId: 20, userId: 7, uploadCount: 1 }],
    });

    assert.equal(await service.releaseUserFile(7, md5Hash, deleteFile, conditionDb), 'kept', label);
    assert.equal(conditionDb._rows.uploads.length, 0, label);
    assert.equal(conditionDb._rows.files[0].refCount, refCount === null ? null : refCount - 1, label);
    assert.equal(await fs.readFile(filePath, 'utf8'), label, label);
  }

  const unlinkErrorPath = path.join(storedPath, 'unlink-error.txt');
  await fs.mkdir(unlinkErrorPath, { recursive: true });
  const unlinkErrorDb = createMemoryDb({
    files: [{ id: 40, path: '/12/34/', md5: 'unlink-error', fileExt: '.txt', refCount: 1 }],
    uploads: [{ id: 41, fileId: 40, userId: 7, uploadCount: 1 }],
  });
  await assert.rejects(service.releaseUserFile(7, 'unlink-error', true, unlinkErrorDb));
  assert.equal(unlinkErrorDb._rows.files.length, 1);
  assert.equal(unlinkErrorDb._rows.uploads.length, 1);
});

test('release routes enforce purpose and user binding, then return the service result', async (t) => {
  let releaseCalls = 0;
  const service = {
    async listUserFiles(userId) {
      return [{ md5: `for-${userId}` }];
    },
    async releaseUserFile() {
      releaseCalls += 1;
      return 'kept';
    },
  };
  const baseUrl = await startReleaseApp(t, service, {});

  const noToken = await fetch(`${baseUrl}/api/users/7/files`);
  assert.equal(noToken.status, 401);

  const invalid = await fetch(`${baseUrl}/api/users/7/files`, {
    headers: { Authorization: 'Bearer not-a-token' },
  });
  assert.equal(invalid.status, 401);

  const loginToken = await fetch(`${baseUrl}/api/users/7/files`, {
    headers: { Authorization: `Bearer ${token(7, 'login')}` },
  });
  assert.equal(loginToken.status, 403);

  const otherUser = await fetch(`${baseUrl}/api/users/7/files`, {
    headers: { Authorization: `Bearer ${token(8)}` },
  });
  assert.equal(otherUser.status, 403);

  const loginDelete = await fetch(`${baseUrl}/api/users/7/files/abc`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token(7, 'login')}` },
  });
  assert.equal(loginDelete.status, 403);

  const otherUserDelete = await fetch(`${baseUrl}/api/users/7/files/abc`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token(8)}` },
  });
  assert.equal(otherUserDelete.status, 403);
  assert.equal(releaseCalls, 0, 'unauthorized DELETE requests must not reach the release service');

  const valid = await fetch(`${baseUrl}/api/users/7/files`, {
    headers: { Authorization: `Bearer ${token(7)}` },
  });
  assert.equal(valid.status, 200);
  assert.deepEqual((await valid.json()).data, [{ md5: 'for-7' }]);

  const released = await fetch(`${baseUrl}/api/users/7/files/abc?deleteFile=false`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token(7)}` },
  });
  assert.equal(released.status, 200);
  assert.equal((await released.json()).data.result, 'kept');
  assert.equal(releaseCalls, 1);
});
