import type { Request, Response, NextFunction } from 'express';

type PublicLimitRecord = { count: number; resetAt: number };

export function createPublicRateLimiter(maxRequests: number, windowMs: number, message: string) {
  if (!Number.isInteger(maxRequests) || maxRequests < 1 || !Number.isFinite(windowMs) || windowMs < 1) {
    throw new Error('Rate limiter requires positive request and time-window limits.');
  }
  const requests = new Map<string, PublicLimitRecord>();
  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const key = req.ip || req.socket?.remoteAddress || 'unknown';
    let record = requests.get(key);
    if (!record || record.resetAt <= now) {
      record = { count: 0, resetAt: now + windowMs };
      requests.set(key, record);
    }
    if (record.count >= maxRequests) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((record.resetAt - now) / 1000))));
      res.status(429).json({ error: 'RATE_LIMITED', message });
      return;
    }
    record.count += 1;
    if (requests.size > 10000) {
      for (const [entryKey, entry] of requests) {
        if (entry.resetAt <= now) requests.delete(entryKey);
      }
      if (requests.size > 10000) {
        const oldestKey = requests.keys().next().value;
        if (oldestKey) requests.delete(oldestKey);
      }
    }
    next();
  };
}

export function readBoundedString(value: unknown, field: string, maxLength: number, required = false): string {
  if (value === undefined || value === null) {
    if (required) throw new Error(field + ' is required.');
    return '';
  }
  if (typeof value !== 'string') throw new Error(field + ' must be text.');
  const clean = value.trim();
  if (required && !clean) throw new Error(field + ' is required.');
  if (clean.length > maxLength) throw new Error(field + ' is too long.');
  return clean;
}
