const fs = require('fs/promises')

// Create a directory (like `mkdir -p`)
async function createDirectory(dirPath) {
  try {
    await fs.mkdir(dirPath, { recursive: true })
  } catch (error) {
    console.error(`Failed to create directory: ${dirPath}`, error)
    throw error
  }
}

// Remove a file
async function removeFile(filePath) {
  try {
    await fs.unlink(filePath)
  } catch (error) {
    console.error(`Failed to remove file: ${filePath}`, error)
    throw error
  }
}

// Remove a directory (like `rmdir`)
async function removeDir(dirPath) {
  try {
    await fs.rm(dirPath, { recursive: true, force: true })
  } catch (error) {
    console.error(`Failed to remove directory: ${dirPath}`, error)
    throw error
  }
}

module.exports = {
  createDirectory,
  removeFile,
  removeDir,
}
