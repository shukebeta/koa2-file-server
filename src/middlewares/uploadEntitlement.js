const { ErrorResult } = require('../api/ApiResult');

const ENTITLEMENT_STATUS_PATH = '/Entitlement/Status';
const ENTITLEMENT_REQUIRED_MESSAGE = 'An active entitlement is required for this action.';
const ENTITLED_PLANS = new Set(['trial', 'premium', 'lifetime']);
const DEFAULT_TIMEOUT_MS = 5_000;

/**
 * Checks the caller's HappyNotes entitlement before an upload reaches Multer.
 *
 * Transport failures and API 5xx responses deliberately fail open so an
 * entitlement-service outage does not block uploads. A response that is
 * available but does not positively identify an entitled plan fails closed.
 */
function createUploadEntitlementMiddleware(config = {}, deps = {}) {
  const fetchImpl = deps.fetch || globalThis.fetch;
  const logger = deps.logger || console;
  const timeoutMs = normalizeTimeout(deps.timeoutMs);

  return async (ctx, next) => {
    if (!isUploadRequest(ctx, config)) {
      return next();
    }

    const signal = createTimeoutSignal(timeoutMs);
    let response;
    try {
      response = await fetchImpl(getEntitlementStatusUrl(config.happyNotesApiBaseUrl), {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: ctx.headers.authorization,
        },
        signal,
      });
    } catch (error) {
      warn(logger, `HappyNotes entitlement check failed; allowing upload: ${describeError(error)}`);
      return next();
    }

    const status = Number(response && response.status);
    if (status >= 500) {
      warn(logger, `HappyNotes entitlement API returned HTTP ${status}; allowing upload.`);
      return next();
    }

    if (status < 200 || status >= 300 || !response || typeof response.json !== 'function') {
      warn(logger, `HappyNotes entitlement API returned an invalid response (HTTP ${status}).`);
      return rejectUpload(ctx);
    }

    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      if (signal && signal.aborted) {
        warn(logger, `HappyNotes entitlement response body read aborted; allowing upload: ${describeError(error)}`);
        return next();
      }

      warn(logger, `HappyNotes entitlement response could not be parsed: ${describeError(error)}`);
      return rejectUpload(ctx);
    }

    const plan = payload && payload.data && payload.data.plan;
    if (!ENTITLED_PLANS.has(plan)) {
      return rejectUpload(ctx);
    }

    return next();
  };
}

function isUploadRequest(ctx, config) {
  return ctx.method === 'POST' && (ctx.path === config.apiUri || ctx.path === config.apiUriMulti);
}

function getEntitlementStatusUrl(baseUrl) {
  return `${String(baseUrl).replace(/\/+$/, '')}${ENTITLEMENT_STATUS_PATH}`;
}

function createTimeoutSignal(timeoutMs) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(timeoutMs);
  }

  return undefined;
}

function normalizeTimeout(value) {
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS;
}

function describeError(error) {
  if (error && typeof error.message === 'string') {
    return error.message;
  }

  return String(error);
}

function rejectUpload(ctx) {
  ctx.status = 403;
  ctx.body = ErrorResult(110, ENTITLEMENT_REQUIRED_MESSAGE);
}

function warn(logger, message) {
  try {
    if (logger && typeof logger.warn === 'function') {
      logger.warn(message);
    }
  } catch (error) {
    // Logging must never turn the entitlement gate into an upload failure.
  }
}

module.exports = createUploadEntitlementMiddleware;
module.exports.createUploadEntitlementMiddleware = createUploadEntitlementMiddleware;
module.exports.ENTITLEMENT_REQUIRED_MESSAGE = ENTITLEMENT_REQUIRED_MESSAGE;
