import { HttpError } from '../http/error.js';
import { UpstreamError } from '../upstream/wire.js';

export class ApiError extends Error {
  constructor(status, code, message, options = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.type = options.type ?? (status >= 500 ? 'server_error' : 'invalid_request_error');
    this.param = options.param ?? null;
    this.retryAfter = options.retryAfter;
  }
}

export function apiError(status, code, message, options) {
  return new ApiError(status, code, message, options);
}

export function describeFailure(error) {
  if (error instanceof ApiError) {
    return {
      status: error.status,
      code: error.code,
      message: error.message,
      ...(Number.isFinite(error.retryAfter) ? { retryAfter: error.retryAfter } : {}),
    };
  }
  if (error instanceof HttpError) {
    return {
      status: error.status,
      code: error.code,
      message: error.expose === false ? 'The request could not be processed.' : error.message,
      ...(error.headers === undefined ? {} : { headers: error.headers }),
    };
  }
  if (error instanceof UpstreamError) {
    switch (error.code) {
      case 'AUTH':
        return { status: 502, code: 'upstream_auth', message: 'The gateway could not authenticate with the upstream provider.' };
      case 'RATE_LIMIT':
        return {
          status: 429,
          code: 'rate_limit_exceeded',
          message: 'The upstream provider is rate limiting this gateway. Try again shortly.',
          ...(error.retryAfterMs ? { retryAfter: Math.ceil(error.retryAfterMs / 1000) } : {}),
        };
      case 'CAPACITY':
        return {
          status: 503,
          code: 'model_busy',
          message: 'The model is busy right now. Try again in a moment.',
          retryAfter: error.retryAfterMs ? Math.ceil(error.retryAfterMs / 1000) : 2,
        };
      case 'TIMEOUT':
      case 'IDLE_TIMEOUT':
        return { status: 504, code: 'upstream_timeout', message: 'The upstream provider did not answer in time.' };
      case 'LANE_OUTDATED':
        return { status: 503, code: 'upstream_outdated', message: 'The gateway needs an update to talk to the upstream provider.' };
      case 'NO_KEY':
        return { status: 503, code: 'not_configured', message: 'This gateway has no upstream credentials configured.' };
      case 'ABORTED':
        return { status: 499, code: 'client_closed', message: 'The client closed the request.' };
      case 'TRANSPORT':
        return { status: 502, code: 'upstream_unreachable', message: 'The gateway could not reach the upstream provider.' };
      default:
        return { status: 502, code: 'upstream_error', message: 'The upstream provider returned an error.' };
    }
  }
  return { status: 500, code: 'internal_error', message: 'The gateway hit an unexpected error.' };
}

export function openAIErrorBody(failure) {
  return { error: { message: failure.message, type: failure.status >= 500 ? 'server_error' : 'invalid_request_error', param: failure.param ?? null, code: failure.code } };
}

export function anthropicErrorBody(failure) {
  return { type: 'error', error: { type: anthropicErrorType(failure), message: failure.message } };
}

function anthropicErrorType(failure) {
  switch (failure.status) {
    case 400: return 'invalid_request_error';
    case 401: return 'authentication_error';
    case 403: return 'permission_error';
    case 404: return 'not_found_error';
    case 413: return 'request_too_large';
    case 429: return 'rate_limit_error';
    case 529: return 'overloaded_error';
    default: return 'api_error';
  }
}
