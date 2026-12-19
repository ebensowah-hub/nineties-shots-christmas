import type { NextFunction, Request, Response } from 'express';

export function createCorsMiddleware(
  configuredOrigins: string = process.env.CORS_ORIGINS || '',
  isProduction: boolean = process.env.NODE_ENV === 'production'
) {
  const allowedOrigins = new Set(
    configuredOrigins.split(',').map(origin => origin.trim()).filter(Boolean)
  );

  if (!isProduction) {
    allowedOrigins.add('http://localhost:5173');
    allowedOrigins.add('http://localhost:4173');
  }

  return (req: Request, res: Response, next: NextFunction): void => {
    const origin = req.headers.origin;

    if (!origin) {
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
      next();
      return;
    }

    // Same-origin browser requests do not need CORS permission. This API is
    // served by the same Render host as the frontend, so do not require that
    // host to be duplicated in CORS_ORIGINS.
    try {
      const requestOrigin = new URL(origin);
      const requestHost = req.get('host');
      if (
        requestHost &&
        requestOrigin.host.toLowerCase() === requestHost.toLowerCase() &&
        requestOrigin.protocol === `${req.protocol}:`
      ) {
        if (req.method === 'OPTIONS') {
          res.status(204).end();
          return;
        }
        next();
        return;
      }
    } catch {
      // Invalid Origin values are rejected by the explicit allowlist below.
    }

    res.setHeader('Vary', 'Origin');
    if (!allowedOrigins.has(origin)) {
      res.status(403).json({ error: 'ORIGIN_NOT_ALLOWED' });
      return;
    }

    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Admin-Token');
    res.setHeader('Access-Control-Max-Age', '600');

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    next();
  };
}
