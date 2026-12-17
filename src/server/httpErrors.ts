import type { Response } from 'express';

export function sendStorageAwareError(res: Response, err: any, fallbackMessage: string): void {
  if (err?.code === 'STORAGE_UNAVAILABLE') {
    res.status(503).json({
      error: 'STORAGE_UNAVAILABLE',
      message: 'Durable storage is temporarily unavailable. Please try again shortly.'
    });
    return;
  }
  res.status(500).json({ error: fallbackMessage });
}
