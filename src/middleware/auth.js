/**
 * API-key authentication and limit enforcement.
 *
 * A request presents its key as `Authorization: Bearer sk-...` (or `x-api-key`).
 * The middleware resolves it to a row, refuses unusable keys, enforces the
 * request/token limits inside the key's own window, and refuses models the key
 * is not allowed to use.
 *
 * @module deepai-gateway/middleware/auth
 */

import {
  allowsModel,
  categoryOf,
  hashKey,
  holdKeyRequest,
  inFlightKeyRequests,
  isUsable,
  overLimit,
} from '../keys.js';
import { keyUsage } from '../usage.js';
import { readAccount, touchAccount } from '../store.js';
import { ensureCatalog, findModel } from '../deepai/catalog.js';

/** Pull a gateway key out of the request headers. */
export function keyFromRequest(req) {
  const header = req.get('authorization');
  if (typeof header === 'string' && header !== '') {
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (match !== null) return match[1].trim();
  }
  const direct = req.get('x-api-key');
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim();
  return undefined;
}

/** OpenAI-shaped error body. */
export function apiError(res, status, message, code, type = 'invalid_request_error') {
  return res.status(status).json({ error: { message, type, code, param: null } });
}

/**
 * Build the authentication middleware.
 *
 * The lookup and the `last_used_at` touch are prepared once and reused: on a
 * streaming hot path, re-preparing them per request costs roughly eight times
 * as much as running them.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{hold?: boolean}} [options] - `hold` reserves an in-flight slot for completion routes.
 */
export function authenticate(db, options = {}) {
  const selectKey = db.prepare('SELECT * FROM api_keys WHERE key_hash = ?');
  const touchKey = db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?');

  return (req, res, next) => {
    const presented = keyFromRequest(req);
    if (presented === undefined) {
      return apiError(
        res,
        401,
        'Missing API key. Pass it as "Authorization: Bearer sk-...".',
        'missing_api_key',
        'authentication_error',
      );
    }
    if (!presented.startsWith('sk-')) {
      return apiError(res, 401, 'Malformed API key.', 'invalid_api_key', 'authentication_error');
    }

    const row = selectKey.get(hashKey(presented));
    if (row === undefined) {
      return apiError(res, 401, 'Unknown API key.', 'invalid_api_key', 'authentication_error');
    }
    if (!isUsable(row)) {
      const reason = row.revoked_at ? 'revoked' : 'expired';
      return apiError(res, 401, `This API key is ${reason}.`, `key_${reason}`, 'authentication_error');
    }

    const usage = keyUsage(db, row.id, row.limit_window);
    if (overLimit(row, usage)) {
      return apiError(
        res,
        429,
        `This API key reached its ${row.limit_window} limit.`,
        'key_limit_reached',
        'rate_limit_error',
      );
    }

    if (options.hold === true && reserveCompletion(db, res, row) === undefined) return;

req.gatewayKey = row;
    req.gatewayKeyUsage = usage;
    touchKey.run(Date.now(), row.id);
    /*
     * Traffic through a key is the account being used, so it counts as activity for the
     * inactivity sweep. Without this an account whose owner never opens the dashboard but
     * whose key serves requests every day would look abandoned. Throttled inside.
     */
    touchAccount(db, row.owner_username);
    next();
  };
}

/**
 * Reserve one in-flight completion slot for a key, answering the client when there is none.
 *
 * The usage table only learns about a request after it ends, so without a reservation two
 * concurrent calls through a key with a request limit of one both read zero and both proceed.
 * The reservation counts as the new request itself, so the last allowed slot is still granted.
 * It is released when the response finishes or the client goes away.
 *
 * Shared with the Anthropic surface, which resolves keys through its own shape-specific error
 * helpers and so cannot reuse {@link authenticate} directly.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {import('express').Response} res
 * @param {object} row - a resolved `api_keys` row.
 * @returns {object|undefined} truthy when the slot was reserved; a response has been sent otherwise.
 */
export function reserveCompletion(db, res, row) {
  const usage = keyUsage(db, row.id, row.limit_window);
  const hold = holdKeyRequest(row);
  if (hold === undefined) {
    apiError(
      res,
      503,
      'The gateway is at its concurrent request limit. Retry shortly.',
      'server_busy',
      'rate_limit_error',
    );
    return undefined;
  }
  res.once('finish', hold.release);
  res.once('close', hold.release);
  const requested = Number(usage.requests) + inFlightKeyRequests(row.id) - 1;
  if (row.limit_requests !== null && row.limit_requests !== undefined
    && requested >= row.limit_requests) {
    hold.release();
    apiError(
      res,
      429,
      `This API key reached its ${row.limit_window} limit.`,
      'key_limit_reached',
      'rate_limit_error',
    );
    return undefined;
  }
  return hold;
}

/**
 * Reject a model the key is not allowed to use. Runs after the body is parsed.
 *
 * The effective model is resolved here, applying the same default the request
 * handler would, and checked against the allow-list. Checking the raw field let
 * a restricted key bypass its own restriction: `model` omitted, set to `''`, or
 * sent as a non-string all read as "no model requested", passed the gate, and
 * were then served with the fallback model - which the key was never entitled
 * to.
 *
 * @param {string} fallback - model used when the request does not name one.
 */
export function enforceModel(db, fallback) {
  return async (req, res, next) => {
    const raw = req.body?.model;
    const requested = typeof raw === 'string' && raw !== '' ? raw : fallback;
    const row = req.gatewayKey;
    const category = categoryOf(row);
    let model;
    if (category === 'free' || category === 'paid') {
      /*
       * A tiered key follows the catalog, so the entry is the answer: its own `premier` flag,
       * not a copy of the list taken when the key was made. A catalog that cannot be read is a
       * 503 here, the same as in the handler that would have needed it a moment later.
       */
      try {
        const models = await ensureCatalog(
          AbortSignal.timeout(10_000),
          () => readAccount(db, row.owner_username ?? '')?.apiKey,
        );
        model = findModel(models, requested);
      } catch (error) {
        return apiError(
          res,
          503,
          String(error?.message ?? error),
          'catalog_unavailable',
          'api_error',
        );
      }
    }
    if (allowsModel(row, requested, model)) return next();
    return apiError(
      res,
      403,
      `This API key may not use model "${requested}".`,
      'model_not_allowed',
      'permission_error',
    );
  };
}
