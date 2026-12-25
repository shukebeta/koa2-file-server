const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Sequelize = require('sequelize');
const sharp = require('sharp');

const FileService = require('../src/services/fileService');
const defineFiles = require('../src/models/files');
const defineFileUploads = require('../src/models/fileUploads');

const mysqlUrl = process.env.FILE_RELEASE_MYSQL_URL;

function md5(value) {
  return crypto.createHash('md5').update(value).digest('hex');
}

async function prepareSchema(sequelize) {
  await sequelize.query('DROP TABLE IF EXISTS FileUpload, Files');
  await sequelize.query(`
    CREATE TABLE Files (
      Id BIGINT NOT NULL AUTO_INCREMENT,
      Md5 CHAR(32) NOT NULL,
      Path CHAR(20) NOT NULL,
      FileName CHAR(128) NULL,
      FileExt CHAR(5) NOT NULL,
      RefCount INT NULL,
      CreatedAt BIGINT NULL,
      UpdatedAt BIGINT NULL,
      PRIMARY KEY (Id),
      UNIQUE KEY Md5 (Md5)
    ) ENGINE=InnoDB
  `);
  await sequelize.query(`
    CREATE TABLE FileUpload (
      Id BIGINT NOT NULL AUTO_INCREMENT,
      FileId BIGINT NOT NULL,
      UserId BIGINT NOT NULL,
      UploadCount INT NOT NULL,
      CreatedAt BIGINT NULL,
      UpdatedAt BIGINT NULL,
      PRIMARY KEY (Id),
      UNIQUE KEY FileUpload_FileId_UserId (FileId, UserId)
    ) ENGINE=InnoDB
  `);
}

async function listFilesRecursively(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listFilesRecursively(fullPath));
    } else {
      files.push(fullPath);
    }
  }
  return files;
}

async function createMysqlHarness(t) {
  const sequelize = new Sequelize.Sequelize(mysqlUrl, {
    logging: false,
    pool: { max: 8, min: 0 },
    dialectOptions: { allowPublicKeyRetrieval: true },
  });
  const files = defineFiles(sequelize, Sequelize.DataTypes);
  const fileUploads = defineFileUploads(sequelize, Sequelize.DataTypes);
  fileUploads.associate({ files });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'file-release-mysql-'));
  const service = new FileService({
    destPath: root,
    imgServer: 'https://example.com',
    maxImageNarrowSide: 1600,
  });
  const db = { sequelize, files, fileUploads };

  t.after(async () => {
    try {
      await sequelize.query('DROP TABLE IF EXISTS FileUpload, Files');
    } finally {
      await sequelize.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  await sequelize.authenticate();
  await prepareSchema(sequelize);
  return { sequelize, files, fileUploads, root, service, db };
}

async function createUploadFile(root, name, contents) {
  const uploadRoot = path.join(root, 'tmp', 'uploadedFiles');
  await fs.mkdir(uploadRoot, { recursive: true });
  const destination = await fs.mkdtemp(path.join(uploadRoot, 'upload-'));
  const uploadPath = path.join(destination, name);
  await fs.writeFile(uploadPath, contents);
  return {
    path: uploadPath,
    destination,
    originalname: name,
    filename: name,
    size: Buffer.byteLength(contents),
  };
}

async function createPngBuffer(seed) {
  return sharp({
    create: {
      width: 32,
      height: 32,
      channels: 3,
      background: {
        r: (seed * 37) % 256,
        g: (seed * 67) % 256,
        b: (seed * 97) % 256,
      },
    },
  }).png().toBuffer();
}

async function runWithConcurrency(items, limit, worker) {
  let nextIndex = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) {
        return;
      }
      await worker(items[index], index);
    }
  });
  await Promise.all(workers);
}

function countDeadlocks(service) {
  let deadlocks = 0;
  const original = service.isFirstUploadRaceError.bind(service);
  service.isFirstUploadRaceError = (error) => {
    if (service.isLockDeadlockError(error)) {
      deadlocks += 1;
    }
    return original(error);
  };
  return () => deadlocks;
}

test('MySQL 8 release/upload race preserves every returned upload URL', { skip: !mysqlUrl }, async (t) => {
  const { sequelize, files, fileUploads, root, service, db } = await createMysqlHarness(t);

  for (let iteration = 0; iteration < 50; iteration += 1) {
    await sequelize.query('DELETE FROM `FileUpload`');
    await sequelize.query('DELETE FROM `Files`');
    await fs.rm(path.join(root, 'tmp'), { recursive: true, force: true });
    await fs.rm(path.join(root, '00'), { recursive: true, force: true });
    await fs.mkdir(path.join(root, '00', '00'), { recursive: true });

    const contents = `race payload ${iteration}`;
    const hash = md5(contents);
    const storedPath = path.join(root, '00', '00', `${hash}.txt`);
    await fs.writeFile(storedPath, contents);
    const createdAt = Math.floor(Date.now() / 1000);
    const file = await files.create({
      path: '/00/00/',
      md5: hash,
      fileExt: '.txt',
      fileName: 'initial.txt',
      refCount: 1,
      createdAt,
      updatedAt: null,
    });
    await fileUploads.create({
      fileId: file.id,
      userId: 1,
      uploadCount: 1,
      createdAt,
      updatedAt: null,
    });
    if (iteration === 0) {
      assert.deepEqual(await service.listUserFiles(1, db), [{ md5: hash }]);
    }

    const destination = path.join(root, 'tmp', 'uploadedFiles', '11', '22');
    await fs.mkdir(destination, { recursive: true });
    const uploadPath = path.join(destination, 'same.txt');
    await fs.writeFile(uploadPath, contents);
    const uploadFile = {
      path: uploadPath,
      destination: `${destination}/`,
      originalname: 'same.txt',
      filename: 'same.txt',
      size: Buffer.byteLength(contents),
    };

    const [releaseResult, uploadResult] = await Promise.all([
      service.releaseUserFile(1, hash, true, db),
      service.processSingleFile(uploadFile, db, undefined, '2'),
    ]);

    assert.ok(['deleted', 'kept'].includes(releaseResult));
    const finalPath = path.join(root, uploadResult.path, `${uploadResult.md5}${uploadResult.fileExt}`);
    await assert.doesNotReject(fs.access(finalPath), `iteration ${iteration} returned a missing upload URL`);
  }

  for (let iteration = 0; iteration < 30; iteration += 1) {
    await sequelize.query('DELETE FROM `FileUpload`');
    await sequelize.query('DELETE FROM `Files`');
    await fs.rm(root, { recursive: true, force: true });
    await fs.mkdir(root, { recursive: true });

    const contents = `first-upload payload ${iteration}`;
    const createUploadFile = async (folder, name) => {
      const destination = path.join(root, 'tmp', 'uploadedFiles', folder, '22');
      await fs.mkdir(destination, { recursive: true });
      const uploadPath = path.join(destination, name);
      await fs.writeFile(uploadPath, contents);
      return {
        path: uploadPath,
        destination: `${destination}/`,
        originalname: name,
        filename: name,
        size: Buffer.byteLength(contents),
      };
    };

    const [firstUpload, secondUpload] = await Promise.all([
      service.processSingleFile(await createUploadFile('11', 'first.txt'), db, undefined, '1'),
      service.processSingleFile(await createUploadFile('33', 'second.txt'), db, undefined, '1'),
    ]);

    assert.equal(firstUpload.md5, secondUpload.md5, `iteration ${iteration} returned different MD5s`);
    const fileRows = await files.findAll();
    const uploadRows = await fileUploads.findAll();
    assert.equal(fileRows.length, 1, `iteration ${iteration} created multiple Files rows`);
    assert.equal(Number(fileRows[0].refCount), 2, `iteration ${iteration} has the wrong RefCount`);
    assert.equal(uploadRows.length, 1, `iteration ${iteration} created multiple FileUpload rows`);
    assert.equal(Number(uploadRows[0].uploadCount), 2, `iteration ${iteration} has the wrong UploadCount`);
    const storedFiles = await listFilesRecursively(root);
    assert.equal(storedFiles.length, 1, `iteration ${iteration} left an orphan file: ${storedFiles.join(', ')}`);
    await assert.doesNotReject(fs.access(storedFiles[0]), `iteration ${iteration} lost the stored file`);
  }
});

test('MySQL 8 handles 20 distinct images with eight concurrent workers', { skip: !mysqlUrl }, async (t) => {
  const { files, fileUploads, root, service, db } = await createMysqlHarness(t);
  const deadlockCount = countDeadlocks(service);
  const payloads = await Promise.all(Array.from({ length: 20 }, (_, index) => createPngBuffer(index + 1)));
  const results = [];

  await runWithConcurrency(payloads, 8, async (payload, index) => {
    const file = await createUploadFile(root, `distinct-${index}.png`, payload);
    results[index] = await service.processSingleFile(file, db, undefined, String(index + 1));
  });

  assert.equal(results.length, 20);
  assert.equal(new Set(results.map((result) => result.md5)).size, 20);
  assert.equal((await files.findAll()).length, 20);
  assert.equal((await fileUploads.findAll()).length, 20);
  assert.equal((await listFilesRecursively(root)).length, 20);
  assert.equal(deadlockCount(), 0);
});

test('MySQL 8 deduplicates eight concurrent uploads of one new image', { skip: !mysqlUrl }, async (t) => {
  const { files, fileUploads, root, service, db } = await createMysqlHarness(t);
  const deadlockCount = countDeadlocks(service);
  const payload = await createPngBuffer(41);
  const uploadFiles = await Promise.all(
    Array.from({ length: 8 }, (_, index) => createUploadFile(root, `same-${index}.png`, payload))
  );

  const results = await Promise.all(
    uploadFiles.map((file) => service.processSingleFile(file, db, undefined, '7'))
  );

  assert.equal(new Set(results.map((result) => result.path)).size, 1);
  assert.equal(new Set(results.map((result) => result.md5)).size, 1);
  const fileRows = await files.findAll();
  const uploadRows = await fileUploads.findAll();
  assert.equal(fileRows.length, 1);
  assert.equal(Number(fileRows[0].refCount), 8);
  assert.equal(uploadRows.length, 1);
  assert.equal(Number(uploadRows[0].uploadCount), 8);
  assert.equal((await listFilesRecursively(root)).length, 1);
  assert.equal(deadlockCount(), 0);
});

test('MySQL upload cleanup does not remove an unfinished sibling upload', { skip: !mysqlUrl }, async (t) => {
  const { root, service, db } = await createMysqlHarness(t);
  const first = await createUploadFile(root, 'first.png', await createPngBuffer(51));
  const second = await createUploadFile(root, 'second.png', await createPngBuffer(52));
  const originalProcessImageFile = service.processImageFile.bind(service);
  let enteredResolve;
  const entered = new Promise((resolve) => {
    enteredResolve = resolve;
  });
  let unblockResolve;
  const blocked = new Promise((resolve) => {
    unblockResolve = resolve;
  });
  service.processImageFile = async (file, ...args) => {
    if (file.path === second.path) {
      enteredResolve();
      await blocked;
    }
    return originalProcessImageFile(file, ...args);
  };

  const secondPromise = service.processSingleFile(second, db, undefined, '2');
  await entered;
  await service.processSingleFile(first, db, undefined, '1');
  await assert.doesNotReject(fs.access(second.path));
  await assert.rejects(fs.stat(first.destination), { code: 'ENOENT' });

  unblockResolve();
  await secondPromise;
  await assert.rejects(fs.stat(second.destination), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(path.join(root, 'tmp', 'uploadedFiles')), []);
});

test('MySQL image processing failure leaves no database row or final file', { skip: !mysqlUrl }, async (t) => {
  const { files, root, service, db } = await createMysqlHarness(t);
  const file = await createUploadFile(root, 'broken.png', Buffer.from('not a png'));

  await assert.rejects(service.processSingleFile(file, db), /unsupported image format/);
  assert.equal((await files.findAll()).length, 0);
  assert.deepEqual(await listFilesRecursively(root), []);
  await assert.rejects(fs.stat(file.destination), { code: 'ENOENT' });
});
