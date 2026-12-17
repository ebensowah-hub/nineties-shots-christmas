import type { Response } from 'express';

export function sendStorageAwareError(res: Response, err: any, fallbackMessage: string): void {
  if (err?.type === 'entity.too.large' || err?.status === 413) {
    res.status(413).json({
      error: 'PAYLOAD_TOO_LARGE',
      message: 'Request body exceeds the 1 MB limit.'
    });
    return;
  }
  if (err?.type === 'entity.parse.failed') {
    res.status(400).json({
      error: 'INVALID_JSON',
      message: 'Request body must contain valid JSON.'
    });
    return;
  }
  if (err?.code === 'CLIENT_IDENTITY_CONFLICT') {
    res.status(409).json({
      error: 'CLIENT_IDENTITY_CONFLICT',
      message: 'The supplied email and phone identify different client records. Please review the client details before continuing.'
    });
    return;
  }
  if (err?.code === 'STORAGE_UNAVAILABLE') {
    res.status(503).json({
      error: 'STORAGE_UNAVAILABLE',
      message: 'Durable storage is temporarily unavailable. Please try again shortly.'
    });
    return;
  }
  res.status(500).json({ error: fallbackMessage });
}
