const jwt = require('jsonwebtoken');
const defaultConfig = require('../config/appConfig');
const { NAME_IDENTIFIER_CLAIM, sameUserId } = require('../lib/userIdentity');

function unauthorized(ctx, message = 'Invalid or expired token') {
  ctx.status = 401;
  ctx.body = { error: message };
}

function forbidden(ctx, message = 'Invalid file release token') {
  ctx.status = 403;
  ctx.body = { error: message };
}

/**
 * Creates conditional JWT middleware for the configured upload endpoints.
 */
function createJwtMiddleware(config = defaultConfig) {
  /**
   * JWT Middleware for authentication.
   * Validates JWT tokens in the Authorization header of incoming requests conditionally
   * for specific upload endpoints. If valid, attaches user information to the context;
   * otherwise, returns an unauthorized response.
   */
  const jwtMiddleware = async (ctx, next) => {
    const authHeader = ctx.headers['authorization'];

    if (!authHeader) {
      ctx.status = 401;
      ctx.body = { error: 'Authorization header is missing' };
      return;
    }

    const token = authHeader.split(' ')[1];

    try {
      // Verify JWT Token
      ctx.state.user = jwt.verify(token, config.jwtSecret); // Store decoded user info in ctx.state.user for downstream use
      await next(); // Verification successful, proceed to next middleware
    } catch (err) {
      ctx.status = 403; // Token invalid or expired
      ctx.body = { error: 'Invalid or expired token' };
    }
  };

  /**
   * Conditional JWT Middleware to apply authentication only for upload endpoints.
   */
  return async (ctx, next) => {
    if ((ctx.path === config.apiUri || ctx.path === config.apiUriMulti) && ctx.method === 'POST') {
      await jwtMiddleware(ctx, next);
    } else {
      await next();
    }
  };
}

/**
 * Authenticates the file-release routes independently from the upload gate.
 * Login tokens are deliberately rejected even when they are otherwise valid.
 */
function createFileReleaseJwtMiddleware(config = defaultConfig) {
  return async (ctx, next) => {
    const authHeader = ctx.headers['authorization'];
    if (!authHeader) {
      unauthorized(ctx, 'Authorization header is missing');
      return;
    }

    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    if (!match) {
      unauthorized(ctx);
      return;
    }

    let user;
    try {
      user = jwt.verify(match[1], config.jwtSecret);
    } catch (error) {
      unauthorized(ctx);
      return;
    }

    if (!user || typeof user !== 'object'
      || user.purpose !== 'file-release'
      || !sameUserId(user[NAME_IDENTIFIER_CLAIM], ctx.params.userId)) {
      forbidden(ctx);
      return;
    }

    ctx.state.user = user;
    await next();
  };
}

const conditionalJwtMiddleware = createJwtMiddleware();

module.exports = conditionalJwtMiddleware;
module.exports.createJwtMiddleware = createJwtMiddleware;
module.exports.createFileReleaseJwtMiddleware = createFileReleaseJwtMiddleware;
module.exports.NAME_IDENTIFIER_CLAIM = NAME_IDENTIFIER_CLAIM;
