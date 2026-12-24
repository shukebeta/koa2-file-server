const Router = require('koa-router');
const { ErrorResult, SuccessResult } = require('../api/ApiResult');
const FileService = require('../services/fileService');
const { createFileReleaseJwtMiddleware } = require('../middlewares/jwtMiddleware');

function createFileReleaseRouter(config, options = {}) {
  const router = new Router();
  const fileService = options.fileService || new FileService(config);
  const authenticateRelease = createFileReleaseJwtMiddleware(config);

  router.get('/api/users/:userId/files', authenticateRelease, async (ctx) => {
    try {
      const data = await fileService.listUserFiles(Number(ctx.params.userId), ctx.db);
      ctx.body = SuccessResult(data);
    } catch (error) {
      console.error('File list error:', error);
      ctx.status = 500;
      ctx.body = ErrorResult(9115, error.message || 'Unable to list uploaded files');
    }
  });

  router.delete('/api/users/:userId/files/:md5', authenticateRelease, async (ctx) => {
    try {
      const deleteFile = ctx.query.deleteFile === 'true';
      const result = await fileService.releaseUserFile(
        Number(ctx.params.userId),
        ctx.params.md5,
        deleteFile,
        ctx.db
      );
      ctx.body = SuccessResult({ result });
    } catch (error) {
      console.error('File release error:', error);
      ctx.status = 500;
      ctx.body = ErrorResult(9115, error.message || 'Unable to release uploaded file');
    }
  });

  return router;
}

module.exports = createFileReleaseRouter;
module.exports.createFileReleaseRouter = createFileReleaseRouter;
