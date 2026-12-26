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
  if (err?.code === 'INVALID_FINANCIAL_VALUE') {
    res.status(400).json({
      error: 'INVALID_FINANCIAL_VALUE',
      message: err?.message || 'One or more supplied values are invalid.'
    });
    return;
  }
  if (err?.code === 'RECORD_NOT_FOUND') {
    res.status(404).json({
      error: 'RECORD_NOT_FOUND',
      message: err?.message || 'The requested record or related record could not be found.'
    });
    return;
  }
  if (err?.code === 'IDEMPOTENCY_CONFLICT') {
    res.status(409).json({
      error: 'IDEMPOTENCY_CONFLICT',
      message: err?.message || 'This request key was already used with different financial details.'
    });
    return;
  }
  if (err?.code === 'CLIENT_LINK_REVIEW_REQUIRED') {
    res.status(409).json({
      error: 'CLIENT_LINK_REVIEW_REQUIRED',
      message: err?.message || 'This legacy booking needs an explicit client-link review before the operation can continue.'
    });
    return;
  }
  if (err?.code === 'FINANCIAL_RECORD_LOCKED' || err?.code === 'DUPLICATE_CONVERSION') {
    res.status(409).json({
      error: err.code,
      message: err?.message || 'The requested operation conflicts with existing records.'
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
