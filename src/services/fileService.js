const path = require('path');
const md5File = require('md5-file');
const sharp = require('sharp');
const heicConvert = require('heic-convert');
const fs = require('fs').promises;
const { createDirectory, moveFile, removeDir } = require('../lib/utils');
const { normalizeUserId } = require('../lib/userIdentity');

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

  async runInTransaction(db, callback) {
    if (db && db.sequelize && typeof db.sequelize.transaction === 'function') {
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
   * Cleans up temporary upload directories.
   * @param {Object} file - The file object containing destination path.
   */
  async cleanUploadDir(file) {
    try {
      await removeDir(file.destination);
      await removeDir(file.destination.replace(/\d+\/$/, ''));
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

  /**
   * Processes a new file upload, handling storage and database creation.
   * @param {Object} file - File object from multer.
   * @param {string} md5Hash - MD5 hash of the file.
   * @param {Object} db - Database context.
   * @param {number} [maxNarrowSideOverride] - Optional override for max narrow side dimension.
   * @param {Object} [options] - Optional transaction and storage callback options.
   * @returns {Promise<Object>} Created file record.
   */
  async processNewFile(file, md5Hash, db, maxNarrowSideOverride, options = {}) {
    const storagePath = options.storagePath || this.getHashDir();
    let fileExtension = path.extname(file.filename || file.originalname);
    const destinationDir = path.join(this.config.destPath, storagePath);

    await createDirectory(destinationDir);
    let fullOutputPath;

    if (this.isImageFile(fileExtension)) {
      // For images, determine final extension first (HEIC -> JPG conversion)
      if (fileExtension.toLowerCase() === '.heic') {
        fileExtension = '.jpg';
      }

      const fileName = `${md5Hash}${fileExtension}`;
      fullOutputPath = path.join(destinationDir, fileName);

      // Process image files (rotation, format conversion, and resizing)
      if (options.onStoredPath) {
        options.onStoredPath(fullOutputPath);
      }
      await this.processImageFile(file, fullOutputPath, fileExtension, maxNarrowSideOverride);
    } else {
      // Handle non-image files
      const fileName = `${md5Hash}${fileExtension}`;
      fullOutputPath = path.join(destinationDir, fileName);
      if (options.onStoredPath) {
        options.onStoredPath(fullOutputPath);
      }
      await moveFile(file.path, fullOutputPath);
    }

    return await this.createNewFileRecord(
      storagePath,
      md5Hash,
      fileExtension,
      file.originalname,
      db,
      options.transaction
    );
  }

  async restoreExistingFile(file, existingFile, maxNarrowSideOverride) {
    const outputPath = this.getStoredFilePath(existingFile);
    await createDirectory(path.dirname(outputPath));

    if (this.isImageFile(existingFile.fileExt)) {
      await this.processImageFile(file, outputPath, existingFile.fileExt, maxNarrowSideOverride);
    } else {
      await moveFile(file.path, outputPath);
    }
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

    const md5Hash = this.calculateFileHash(file.path);
    let attempt = 0;
    const abandonedStoredPaths = new Set();

    while (true) {
      let newlyStoredPath = null;
      let transactionSucceeded = false;
      try {
        const fileRecord = await this.runInTransaction(db, async (transaction) => {
          const lookupOptions = {
            where: { md5: md5Hash },
            ...this.lockOptions(transaction)
          };
          let existingFile = await db.files.findOne(lookupOptions);

          if (existingFile) {
            if (!(await this.storedFileExists(existingFile))) {
              await this.restoreExistingFile(file, existingFile, maxNarrowSideOverride);
            }
            await this.updateExistingFile(existingFile, file, db, transaction);
            await this.recordUserUpload(existingFile, rawUserId, db, transaction);
            return existingFile;
          }

          const newFile = await this.processNewFile(file, md5Hash, db, maxNarrowSideOverride, {
            transaction,
            onStoredPath: (storedPath) => {
              newlyStoredPath = storedPath;
            }
          });
          await this.recordUserUpload(newFile, rawUserId, db, transaction);
          return newFile;
        });
        transactionSucceeded = true;

        await this.cleanUploadDir(file);

        const finalStoredPath = this.getStoredFilePath(fileRecord);
        for (const abandonedPath of abandonedStoredPaths) {
          if (abandonedPath === finalStoredPath) {
            continue;
          }
          try {
            await this.removeStoredFile(abandonedPath);
          } catch (cleanupError) {
            console.warn('Failed to cleanup an abandoned race file:', cleanupError);
          }
        }
        abandonedStoredPaths.clear();

        // Add URL to the response
        const fileData = typeof fileRecord.toJSON === 'function'
          ? fileRecord.toJSON()
          : { ...fileRecord };
        fileData.url = `${this.config.imgServer}/${this.thumbnailSize}${fileData.path}${fileData.md5}${fileData.fileExt}`;
        // Surface the multer file's original name and byte size so clients
        // (e.g. demo.html's displayResults) can show them. The model stores the
        // name as `fileName` and persists no size; these client-facing aliases
        // are populated from the upload, not the DB.
        fileData.originalName = file.originalname;
        fileData.fileSize = file.size;

        return fileData;
      } catch (error) {
        const isRaceError = this.isFirstUploadRaceError(error);
        if (!transactionSucceeded && newlyStoredPath) {
          let winner = null;
          if (isRaceError) {
            try {
              winner = await this.findExistingFile(md5Hash, db);
            } catch (lookupError) {
              console.warn('Failed to inspect the winning duplicate file:', lookupError);
            }
          }

          const winnerPath = winner && this.getStoredFilePath(winner);
          if (!isRaceError || (winnerPath && winnerPath !== newlyStoredPath)) {
            try {
              await this.removeStoredFile(newlyStoredPath);
            } catch (cleanupError) {
              console.warn('Failed to cleanup a newly stored file:', cleanupError);
            }
          } else if (!winnerPath) {
            // The surviving transaction may not have committed yet. Defer
            // cleanup until the retry identifies the winner, so a colliding
            // random directory can never make the loser delete its file.
            abandonedStoredPaths.add(newlyStoredPath);
          }
        }

        if (isRaceError && attempt === 0) {
          attempt += 1;
          continue;
        }

        // Ensure cleanup happens even if processing fails.
        try {
          await this.cleanUploadDir(file);
        } catch (cleanupError) {
          console.warn('Failed to cleanup after processing error:', cleanupError);
        }
        throw error;
      }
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
