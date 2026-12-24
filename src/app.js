const Koa = require('koa');
const Router = require('koa-router');
const views = require('koa-views');
const path = require('path');
const config = require('./config/appConfig');
const { createJwtMiddleware } = require('./middlewares/jwtMiddleware');
const createUploadEntitlementMiddleware = require('./middlewares/uploadEntitlement');
const { createBrowserCorsMiddleware } = require('./middlewares/browserCors');
const createUploadMiddleware = require('./upload/progressAwareUploader');
const { createProgressRouter, progressManager: defaultProgressManager } = require('./routes/progressRoutes');
const FileService = require('./services/fileService');
const { createFileReleaseRouter } = require('./routes/fileReleaseRoutes');

function createApp(options = {}) {
  const app = new Koa();
  const router = new Router();
  const appConfig = options.config || config;
  const progressManager = options.progressManager || defaultProgressManager;
  const fileService = options.fileService || new FileService(appConfig);

  app.port = process.env.PORT || 3000;
  app.context.db = options.db || require('./models');
  app.context.progressManager = progressManager;

  app.use(createBrowserCorsMiddleware(options));
  app.use(createJwtMiddleware(appConfig));
  app.use(createUploadEntitlementMiddleware(appConfig, {
    fetch: options.entitlementFetch,
    logger: options.logger,
    timeoutMs: options.entitlementTimeoutMs,
  }));
  app.use(createUploadMiddleware(appConfig, { progressManager, fileService }));
  app.use(views(path.join(__dirname, 'fileServer')));

  const routes = require('./routes/index');
  const progressRouter = createProgressRouter(progressManager);
  const fileReleaseRouter = createFileReleaseRouter(appConfig, { fileService });
  router.use(routes.routes());
  router.use(routes.allowedMethods());
  router.use(progressRouter.routes());
  router.use(progressRouter.allowedMethods());
  router.use(fileReleaseRouter.routes());
  router.use(fileReleaseRouter.allowedMethods());

  app.use(router.routes());
  app.use(router.allowedMethods());

  return app;
}

const app = createApp();

if (require.main === module) {
  const server = app.listen(app.port, () => {
    console.log('This upload server is listening on port: %d', server.address().port);
  });
}

module.exports = app;
module.exports.createApp = createApp;
