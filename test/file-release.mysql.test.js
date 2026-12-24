const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Sequelize = require('sequelize');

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

test('MySQL 8 release/upload race preserves every returned upload URL', { skip: !mysqlUrl }, async (t) => {
  const sequelize = new Sequelize.Sequelize(mysqlUrl, {
    logging: false,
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
    await sequelize.query('DROP TABLE IF EXISTS FileUpload, Files');
    await sequelize.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  await sequelize.authenticate();
  await prepareSchema(sequelize);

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
});
