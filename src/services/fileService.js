const path = require('path');
const md5File = require('md5-file');
const sharp = require('sharp');
const heicConvert = require('heic-convert');
const fs = require('fs').promises;
const { Transaction } = require('sequelize');
const { createDirectory, removeDir } = require('../lib/utils');
const { normalizeUserId } = require('../lib/userIdentity');

const UPLOAD_TRANSACTION_OPTIONS = {
  isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED
};
const MAX_UPLOAD_ATTEMPTS = 5;
const CANDIDATE_REQUIRED = 'UPLOAD_CANDIDATE_REQUIRED';

/**
 * Service for handling file processing and database operations related to file uploads.
 * This includes calculating file hashes, managing file storage, and updating database records.
 */
class FileService {
  constructor(config) {
    this.config = config;
    this.imageExtensions = ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.tiff', '.heic'];
    this.heicQuality = 0.7;
    this.thumbnailSize = 320;
  }

  transactionOptions(options = {}, transaction) {
    if (!transaction) {
      return options;
    }

    return { ...options, transaction };
  }

  lockOptions(transaction) {
    if (!transaction) {
      return {};
    }

    const options = { transaction };
    if (transaction.LOCK && transaction.LOCK.UPDATE) {
      options.lock = transaction.LOCK.UPDATE;
    } else {
      options.lock = 'UPDATE';
    }
    return options;
  }

  async runInTransaction(db, callback, options = null) {
    if (db && db.sequelize && typeof db.sequelize.transaction === 'function') {
      if (options) {
        return db.sequelize.transaction(options, callback);
      }
      return db.sequelize.transaction(callback);
    }
    return callback(null);
  }

  fileUploadsModel(db) {
    return db && (db.fileUploads || db.fileUpload);
  }

  /**
   * Generates a random hash directory path for file storage.
   * @returns {string} A directory path with random digits.
   */
  getHashDir() {
    const getRandInt = () => Math.floor(Math.random() * 10);
    return `/${getRandInt()}${getRandInt()}/${getRandInt()}${getRandInt()}/`;
  }

  /**
   * Creates a unique directory for one uploaded file.
   * @returns {Promise<string>} The per-file temporary upload directory.
   */
  async createUploadDir() {
    const uploadRoot = path.join(this.config.destPath, 'tmp', 'uploadedFiles');
    await createDirectory(uploadRoot);
    return fs.mkdtemp(path.join(uploadRoot, 'upload-'));
  }

  /**
   * Cleans up temporary upload directories.
   * @param {Object} file - The file object containing destination path.
   */
  async cleanUploadDir(file) {
    try {
      await removeDir(file.destination);
    } catch (error) {
      throw new Error(`Failed to clean upload directory: ${error.message}`);
    }
  }

  getStoredFilePath(fileRecord) {
    return path.join(this.config.destPath, fileRecord.path, `${fileRecord.md5}${fileRecord.fileExt}`);
  }

  async storedFileExists(fileRecord) {
    try {
      await fs.access(this.getStoredFilePath(fileRecord));
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') {
        return false;
      }
      throw error;
    }
  }

  async removeStoredFile(filePath) {
    try {
      await fs.unlink(filePath);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    }
  }

  isMissingFileUploadTableError(error) {
    const candidates = [error, error && error.parent, error && error.original];
    return candidates.some((candidate) => {
      if (!candidate) {
        return false;
      }
      const errno = Number(candidate.errno);
      const code = candidate.code;
      const message = candidate.sqlMessage || candidate.message || '';
      const missingTable = errno === 1146 || code === 'ER_NO_SUCH_TABLE';
      return missingTable && (!message || /FileUpload/i.test(message));
    });
  }

  isMd5UniqueConstraintError(error) {
    const candidates = [error, error && error.parent, error && error.original];
    return candidates.some((candidate) => {
      if (!candidate) {
        return false;
      }
      const fields = candidate.fields ? Object.keys(candidate.fields).join(' ') : '';
      const message = candidate.sqlMessage || candidate.message || '';
      const isDuplicate = candidate.name === 'SequelizeUniqueConstraintError'
        || candidate.code === 'ER_DUP_ENTRY'
        || /duplicate entry/i.test(message);
      return isDuplicate && /md5/i.test(`${fields} ${message}`);
    });
  }

  isLockDeadlockError(error) {
    const candidates = [error, error && error.parent, error && error.original];
    return candidates.some((candidate) => {
      if (!candidate) {
        return false;
      }
      return Number(candidate.errno) === 1213 || candidate.code === 'ER_LOCK_DEADLOCK';
    });
  }

  isFirstUploadRaceError(error) {
    return this.isMd5UniqueConstraintError(error) || this.isLockDeadlockError(error);
  }

  /**
   * Calculates MD5 hash for a file.
   * @param {string} filePath - Path to the file.
   * @returns {string} MD5 hash of the file.
   */
  calculateFileHash(filePath) {
    return md5File.sync(filePath);
  }

  /**
   * Checks if a file extension indicates an image file.
   * @param {string} extension - File extension including the dot.
   * @returns {boolean} True if the file is an image.
   */
  isImageFile(extension) {
    return this.imageExtensions.includes(extension.toLowerCase());
  }

  /**
   * Gets current Unix timestamp.
   * @returns {number} Current timestamp in seconds.
   */
  getCurrentTimestamp() {
    return Math.round(Date.now() / 1000);
  }

  /**
   * Finds existing file record by MD5 hash.
   * @param {string} md5Hash - MD5 hash to search for.
   * @param {Object} db - Database context.
   * @returns {Promise<Object|null>} Existing file record or null.
   */
  async findExistingFile(md5Hash, db, options = {}) {
    return await db.files.findOne({ where: { md5: md5Hash }, ...options });
  }

  /**
   * Updates reference count and metadata for existing file.
   * @param {Object} existingFile - Existing file record.
   * @param {Object} uploadedFile - New uploaded file data.
   * @param {Object} db - Database context.
   * @returns {Promise<Object>} Updated file record.
   */
  async updateExistingFile(existingFile, uploadedFile, db, transaction) {
    const timestamp = this.getCurrentTimestamp();

    await db.files.update({
      refCount: db.sequelize.literal('RefCount + 1'),
      updatedAt: timestamp,
      fileName: uploadedFile.originalname
    }, this.transactionOptions({ where: { id: existingFile.id } }, transaction));

    // Update local object to match database
    if (existingFile.refCount !== null && existingFile.refCount !== undefined) {
      existingFile.refCount = Number(existingFile.refCount) + 1;
    }
    existingFile.updatedAt = timestamp;
    existingFile.fileName = uploadedFile.originalname;

    return existingFile;
  }

  /**
   * Converts HEIC file to JPEG format.
   * @param {string} inputPath - Path to HEIC file.
   * @returns {Promise<string>} Path to converted JPEG file.
   */
  async convertHeicToJpeg(inputPath) {
    try {
      const inputBuffer = await fs.readFile(inputPath);
      const outputBuffer = await heicConvert({
        buffer: inputBuffer,
        format: 'JPEG',
        quality: this.heicQuality
      });
      
      const jpegPath = inputPath + '.jpg';
      await fs.writeFile(jpegPath, outputBuffer);
      return jpegPath;
    } catch (error) {
      console.error('HEIC to JPEG conversion failed:', error);
      throw error;
    }
  }

  /**
   * Resolves the max narrow side dimension, coercing and validating the override.
   * Query params arrive as strings, and `sharp.resize` throws on non-integer
   * dimensions; an uncoerced string override would crash processing. Invalid
   * input (non-numeric, non-positive, non-integer) falls back to the configured
   * default rather than erroring.
   * @param {string|number} [maxNarrowSideOverride] - Raw override value (e.g. a Koa query param).
   * @returns {number} A positive integer dimension.
   */
  resolveMaxNarrowSide(maxNarrowSideOverride) {
    const parsed = Number(maxNarrowSideOverride);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
    return this.config.maxImageNarrowSide;
  }

  /**
   * Processes image file with rotation and format conversion.
   * @param {Object} file - File object from multer.
   * @param {string} outputPath - Destination path for processed file.
   * @param {string} targetExtension - Target file extension after processing.
   * @param {string|number} [maxNarrowSideOverride] - Optional override for max narrow side dimension; coerced via {@link resolveMaxNarrowSide}.
   * @returns {Promise<void>}
   */
  async processImageFile(file, outputPath, targetExtension, maxNarrowSideOverride) {
    let sourcePath = file.path;
    let tempJpegPath = null;

    try {
      // Convert HEIC to JPEG if needed
      if (path.extname(file.filename || file.originalname).toLowerCase() === '.heic') {
        tempJpegPath = await this.convertHeicToJpeg(sourcePath);
        sourcePath = tempJpegPath;
      }

      let image = sharp(sourcePath);
      const metadata = await image.metadata();
      const { width, height } = metadata;

      const maxNarrowSide = this.resolveMaxNarrowSide(maxNarrowSideOverride);

      // Resize if the narrow side exceeds the maximum allowed dimension
      if (width && height && (Math.min(width, height) > maxNarrowSide)) {
        image = image.resize({
          width: width > height ? undefined : maxNarrowSide,
          height: height > width ? undefined : maxNarrowSide,
          withoutEnlargement: true // Ensures images are only shrunk, not enlarged
        });
      }

      // Apply rotation and save to final destination, preserving EXIF metadata.
      // Processing errors are intentionally allowed to propagate: a silent
      // fallback to the original bytes would write corrupt output (notably raw
      // HEIC bytes under the already-renamed .jpg path). The caller surfaces
      // the error (ErrorResult 9115) instead.
      await image.rotate().withMetadata().toFile(outputPath);

    } finally {
      // Clean up temporary JPEG file if created
      if (tempJpegPath) {
        try {
          await fs.unlink(tempJpegPath);
        } catch (cleanupError) {
          console.warn('Failed to cleanup temporary JPEG file:', cleanupError);
        }
      }
    }
  }

  /**
   * Creates a new file record in the database.
   * @param {string} filePath - Relative file path for storage.
   * @param {string} md5Hash - MD5 hash of the file.
   * @param {string} fileExtension - File extension.
   * @param {string} originalName - Original filename.
   * @param {Object} db - Database context.
   * @param {Object} [transaction] - Optional Sequelize transaction.
   * @returns {Promise<Object>} Created file record.
   */
  async createNewFileRecord(filePath, md5Hash, fileExtension, originalName, db, transaction) {
    const timestamp = this.getCurrentTimestamp();

    return await db.files.create({
      id: 0,
      path: filePath,
      md5: md5Hash,
      fileExt: fileExtension,
      refCount: 1,
      fileName: originalName,
      createdAt: timestamp,
      updatedAt: null
    }, this.transactionOptions({}, transaction));
  }

  resolveCandidateExtension(file, preferredExtension) {
    let fileExtension = preferredExtension || path.extname(file.filename || file.originalname);
    if (!preferredExtension && fileExtension.toLowerCase() === '.heic') {
      fileExtension = '.jpg';
    }
    return fileExtension;
  }

  async prepareUploadCandidate(file, md5Hash, maxNarrowSideOverride, preferredExtension) {
    const fileExtension = this.resolveCandidateExtension(file, preferredExtension);
    const candidatePath = path.join(file.destination, `${md5Hash}${fileExtension}`);

    if (this.isImageFile(fileExtension)) {
      await this.processImageFile(file, candidatePath, fileExtension, maxNarrowSideOverride);
    } else {
      // Keep the original upload in place. A later retry may need to render the
      // candidate using a different extension discovered under the row lock.
      await fs.copyFile(file.path, candidatePath);
    }

    return { path: candidatePath, fileExtension };
  }

  async publishUploadCandidate(candidate, fileRecord) {
    const outputPath = this.getStoredFilePath(fileRecord);
    await createDirectory(path.dirname(outputPath));
    await fs.rename(candidate.path, outputPath);
    return outputPath;
  }

  /**
   * Processes a new file upload, handling storage and database creation.
   * This compatibility wrapper publishes the prepared candidate only after
   * the record has been created.
   */
  async processNewFile(file, md5Hash, db, maxNarrowSideOverride, options = {}) {
    const candidate = await this.prepareUploadCandidate(
      file,
      md5Hash,
      maxNarrowSideOverride,
      options.fileExtension
    );
    const storagePath = options.storagePath || this.getHashDir();
    const fileRecord = await this.createNewFileRecord(
      storagePath,
      md5Hash,
      candidate.fileExtension,
      file.originalname,
      db,
      options.transaction
    );
    await this.publishUploadCandidate(candidate, fileRecord);
    return fileRecord;
  }

  async restoreExistingFile(file, existingFile, maxNarrowSideOverride) {
    const candidate = await this.prepareUploadCandidate(
      file,
      existingFile.md5,
      maxNarrowSideOverride,
      existingFile.fileExt
    );
    await this.publishUploadCandidate(candidate, existingFile);
  }

  async recordUserUpload(fileRecord, rawUserId, db, transaction) {
    const userId = normalizeUserId(rawUserId);
    const fileUploads = this.fileUploadsModel(db);
    if (userId === null || !fileUploads) {
      return false;
    }

    try {
      const lookupOptions = {
        where: { fileId: fileRecord.id, userId },
        ...this.lockOptions(transaction)
      };
      const existingUpload = await fileUploads.findOne(lookupOptions);
      const timestamp = this.getCurrentTimestamp();

      if (existingUpload) {
        await fileUploads.update({
          uploadCount: db.sequelize.literal('UploadCount + 1'),
          updatedAt: timestamp
        }, this.transactionOptions({ where: { id: existingUpload.id } }, transaction));
      } else {
        await fileUploads.create({
          fileId: fileRecord.id,
          userId,
          uploadCount: 1,
          createdAt: timestamp,
          updatedAt: null
        }, this.transactionOptions({}, transaction));
      }
      return true;
    } catch (error) {
      if (this.isMissingFileUploadTableError(error)) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Processes a single uploaded file.
   * @param {Object} file - File object from multer.
   * @param {Object} db - Database context.
   * @param {number} [maxNarrowSideOverride] - Optional override for max narrow side dimension.
   * @param {number|string} [rawUserId] - The uploader's nameidentifier claim.
   * @returns {Promise<Object>} Processed file record with URL.
   */
  async processSingleFile(file, db, maxNarrowSideOverride, rawUserId) {
    if (!file) {
      return null;
    }

    let candidate = null;
    try {
      const md5Hash = this.calculateFileHash(file.path);
      const hintedFile = await this.findExistingFile(md5Hash, db);

      if (!hintedFile || !(await this.storedFileExists(hintedFile))) {
        candidate = await this.prepareUploadCandidate(
          file,
          md5Hash,
          maxNarrowSideOverride,
          hintedFile && hintedFile.fileExt
        );
      }

      for (let attempt = 0; attempt < MAX_UPLOAD_ATTEMPTS; attempt += 1) {
        let publishedPath = null;
        try {
          const fileRecord = await this.runInTransaction(db, async (transaction) => {
            // This lookup intentionally has no lock: locking a missing md5
            // would recreate the InnoDB gap-lock deadlock this path avoids.
            const visibleFile = await this.findExistingFile(md5Hash, db, {
              transaction
            });
            let existingFile = visibleFile;

            // A row observed by the plain lookup must be locked before its
            // stored file and counters are inspected. If release deleted it
            // while we waited, retry outside the transaction with a candidate.
            if (visibleFile) {
              existingFile = await this.findExistingFile(
                md5Hash,
                db,
                this.lockOptions(transaction)
              );
              if (!existingFile) {
                throw this.candidateRequiredError();
              }
            }

            if (existingFile) {
              const hasStoredFile = await this.storedFileExists(existingFile);
              if (!hasStoredFile) {
                this.requireCandidate(candidate, existingFile.fileExt);
                await this.updateExistingFile(existingFile, file, db, transaction);
                await this.recordUserUpload(existingFile, rawUserId, db, transaction);
                publishedPath = await this.publishUploadCandidate(candidate, existingFile);
                candidate = null;
              } else {
                await this.updateExistingFile(existingFile, file, db, transaction);
                await this.recordUserUpload(existingFile, rawUserId, db, transaction);
              }
              return existingFile;
            }

            this.requireCandidate(candidate);
            const newFile = await this.createNewFileRecord(
              this.getHashDir(),
              md5Hash,
              candidate.fileExtension,
              file.originalname,
              db,
              transaction
            );
            await this.recordUserUpload(newFile, rawUserId, db, transaction);
            // Publish last. If COMMIT fails after this point, leave the file
            // in place because the database outcome is unknowable.
            publishedPath = await this.publishUploadCandidate(candidate, newFile);
            candidate = null;
            return newFile;
          }, UPLOAD_TRANSACTION_OPTIONS);

          const fileData = typeof fileRecord.toJSON === 'function'
            ? fileRecord.toJSON()
            : { ...fileRecord };
          fileData.url = `${this.config.imgServer}/${this.thumbnailSize}${fileData.path}${fileData.md5}${fileData.fileExt}`;
          // Surface the multer file's original name and byte size so clients
          // (e.g. demo.html's displayResults) can show them. The model stores the
          // name as fileName and persists no size; these client-facing aliases
          // are populated from the upload, not the DB.
          fileData.originalName = file.originalname;
          fileData.fileSize = file.size;

          return fileData;
        } catch (error) {
          // A published candidate means the transaction's commit outcome may
          // be unknown. Never retry or remove that final path in this case.
          if (publishedPath) {
            throw error;
          }

          if (error && error.code === CANDIDATE_REQUIRED) {
            if (candidate && error.fileExtension && candidate.fileExtension !== error.fileExtension) {
              try {
                await this.removeStoredFile(candidate.path);
              } catch (cleanupError) {
                console.warn('Failed to replace an upload candidate:', cleanupError);
              }
              candidate = null;
            }
            if (!candidate) {
              candidate = await this.prepareUploadCandidate(
                file,
                md5Hash,
                maxNarrowSideOverride,
                error.fileExtension
              );
            }
            continue;
          }

          if (this.isFirstUploadRaceError(error) && attempt + 1 < MAX_UPLOAD_ATTEMPTS) {
            continue;
          }
          throw error;
        }
      }

      throw new Error(`Upload retry limit exceeded for ${file.originalname}`);
    } finally {
      try {
        await this.cleanUploadDir(file);
      } catch (cleanupError) {
        console.warn('Failed to cleanup after upload:', cleanupError);
      }
    }
  }

  candidateRequiredError(fileExtension) {
    const error = new Error('An upload candidate is required');
    error.code = CANDIDATE_REQUIRED;
    error.fileExtension = fileExtension;
    return error;
  }

  requireCandidate(candidate, fileExtension) {
    if (!candidate || (fileExtension && candidate.fileExtension !== fileExtension)) {
      throw this.candidateRequiredError(fileExtension);
    }
  }

  async listUserFiles(userId, db) {
    const fileUploads = this.fileUploadsModel(db);
    if (!fileUploads) {
      throw new Error('FileUpload model is unavailable');
    }

    const rows = await fileUploads.findAll({
      where: { userId },
      include: [{
        model: db.files,
        as: 'file',
        attributes: ['md5'],
        required: true
      }]
    });

    return rows.map((row) => ({ md5: row.file.md5 }));
  }

  async releaseUserFile(userId, md5Hash, deleteFile, db) {
    const fileUploads = this.fileUploadsModel(db);
    if (!fileUploads) {
      throw new Error('FileUpload model is unavailable');
    }

    return this.runInTransaction(db, async (transaction) => {
      const file = await db.files.findOne({
        where: { md5: md5Hash },
        ...this.lockOptions(transaction)
      });
      if (!file) {
        return 'absent';
      }

      const upload = await fileUploads.findOne({
        where: { fileId: file.id, userId },
        ...this.lockOptions(transaction)
      });
      if (!upload) {
        return 'absent';
      }

      const remainingUploads = await fileUploads.count(
        this.transactionOptions({ where: { fileId: file.id } }, transaction)
      );
      const uploadCount = Number(upload.uploadCount);
      const refCount = file.refCount === null || file.refCount === undefined
        ? null
        : Number(file.refCount);
      const canDelete = deleteFile
        && remainingUploads === 1
        && refCount !== null
        && Number.isSafeInteger(uploadCount)
        && refCount === uploadCount;

      if (canDelete) {
        // The file must be unlinked before the transaction commits. ENOENT is
        // already the desired filesystem state; all other errors roll back.
        await this.removeStoredFile(this.getStoredFilePath(file));
        await fileUploads.destroy(this.transactionOptions({ where: { id: upload.id } }, transaction));
        await db.files.destroy(this.transactionOptions({ where: { id: file.id } }, transaction));
        return 'deleted';
      }

      if (refCount !== null && Number.isSafeInteger(uploadCount)) {
        await db.files.update({
          refCount: db.sequelize.literal(`RefCount - ${uploadCount}`)
        }, this.transactionOptions({ where: { id: file.id } }, transaction));
      }
      await fileUploads.destroy(this.transactionOptions({ where: { id: upload.id } }, transaction));
      return 'kept';
    });
  }

  /**
   * Processes uploaded files, calculating MD5 hash, checking for duplicates,
   * and storing file metadata in the database.
   * @param {Object|Array} files - Single file or array of file objects from multer.
   * @param {Object} db - Database context for operations.
   * @param {number} [maxNarrowSideOverride] - Optional override for max narrow side dimension.
   * @param {number|string} [rawUserId] - The uploader's nameidentifier claim.
   * @returns {Promise<Array>} Array of processed file metadata with URLs.
   */
  async processFiles(files, db, maxNarrowSideOverride, rawUserId) {
    // Normalize input to array
    const fileArray = Array.isArray(files) ? files : [files];
    
    // Filter out null/undefined files
    const validFiles = fileArray.filter(file => file != null);
    
    if (validFiles.length === 0) {
      return [];
    }

    // Process each file and collect results
    const results = [];
    for (const file of validFiles) {
      const processedFile = await this.processSingleFile(file, db, maxNarrowSideOverride, rawUserId);
      if (processedFile) {
        results.push(processedFile);
      }
    }

    return results;
  }
}

module.exports = FileService;
