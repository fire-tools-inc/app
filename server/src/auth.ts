import { timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { sendError, apiError } from './http.js';

/**
 * Compares two secrets in constant time. Both are zero-padded to the longer
 * length so the comparison never short-circuits on a length mismatch.
 */
export const tokensMatch = (supplied: string, expected: string): boolean => {
  const a = Buffer.from(supplied, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  const length = Math.max(a.length, b.length, 1);
  const paddedA = Buffer.alloc(length);
  const paddedB = Buffer.alloc(length);
  a.copy(paddedA);
  b.copy(paddedB);
  return timingSafeEqual(paddedA, paddedB) && a.length === b.length;
};

/** Extracts the credentials of an `Authorization: Bearer <token>` header without a backtracking regex. */
export const bearerToken = (header: string): string | undefined => {
  const value = header.trim();
  const separator = value.search(/\s/);
  if (separator < 0 || value.slice(0, separator).toLowerCase() !== 'bearer') return undefined;
  return value.slice(separator).trim() || undefined;
};

const authenticatedRequests = new WeakSet<object>();

/**
 * Marks a request as already authenticated by another layer (the device
 * gateway checks per-device tokens) so `requireBearerToken` lets it through.
 */
export const markAuthenticated = (req: Request): void => {
  authenticatedRequests.add(req);
};

const isPublicRequest = (req: Request): boolean =>
  req.method === 'OPTIONS' || ((req.method === 'GET' || req.method === 'HEAD') && req.path === '/health');

/**
 * Requires `Authorization: Bearer <token>` on every request it guards except
 * CORS preflights and the health probe. Mount it on the /api/v1 router.
 * `secondaryToken` is read per request, so a revocable token (e.g. desktop
 * API access) stops working as soon as it returns null.
 */
export const requireBearerToken = (token: string, secondaryToken?: () => string | null) =>
  (req: Request, res: Response, next: NextFunction): void => {
    if (isPublicRequest(req) || authenticatedRequests.has(req)) {
      next();
      return;
    }
    const supplied = bearerToken(req.header('authorization') ?? '');
    const secondary = secondaryToken?.() ?? null;
    if (supplied && (tokensMatch(supplied, token) || (secondary !== null && tokensMatch(supplied, secondary)))) {
      next();
      return;
    }
    res.setHeader('WWW-Authenticate', 'Bearer');
    sendError(res, apiError(401, 'unauthorized', 'A valid bearer token is required. Send Authorization: Bearer <token>.'));
  };
