/**
 * Server-side validation, rate-limiting, and financial integrity helpers
 */

// ==================== LOGIN RATE LIMITER ====================
// Limits are process-local. Keep the map bounded and avoid username-wide lockouts:
// otherwise an unauthenticated attacker could deliberately lock out the real admin.
interface LoginAttemptRecord {
  attempts: number[];
  lastSeenAt: number;
}

const ipUserAttempts = new Map<string, LoginAttemptRecord>();
const ipFailureAttempts = new Map<string, number[]>();
const MAX_TRACKED_LOGIN_KEYS = 10_000;
const MAX_TRACKED_LOGIN_IPS = 5_000;

// IP + Username: 5 attempts per 15 minutes
const MAX_IP_USER_ATTEMPTS = 5;
const IP_USER_WINDOW_MS = 15 * 60 * 1000;
// Independent network-wide limit prevents attackers rotating usernames.
const MAX_IP_ATTEMPTS = 20;
const IP_WINDOW_MS = 15 * 60 * 1000;

function pruneLoginAttempts(now: number): void {
  for (const [ip, attempts] of ipFailureAttempts) {
    const active = attempts.filter(timestamp => now - timestamp < IP_WINDOW_MS);
    if (active.length === 0) ipFailureAttempts.delete(ip);
    else ipFailureAttempts.set(ip, active);
  }
  while (ipFailureAttempts.size >= MAX_TRACKED_LOGIN_IPS) {
    const oldestIp = ipFailureAttempts.keys().next().value;
    if (oldestIp === undefined) break;
    ipFailureAttempts.delete(oldestIp);
  }
  for (const [key, record] of ipUserAttempts) {
    record.attempts = record.attempts.filter(timestamp => now - timestamp < IP_USER_WINDOW_MS);
    if (record.attempts.length === 0) ipUserAttempts.delete(key);
  }
  while (ipUserAttempts.size >= MAX_TRACKED_LOGIN_KEYS) {
    const oldestKey = ipUserAttempts.keys().next().value;
    if (oldestKey === undefined) break;
    ipUserAttempts.delete(oldestKey);
  }
}

function cleanLoginIp(ip: string): string {
  return (ip || 'unknown').slice(0, 128);
}

function loginKey(ip: string, username: string): string {
  const cleanIp = cleanLoginIp(ip);
  const cleanUser = (username || '').trim().toLowerCase().slice(0, 128);
  return JSON.stringify([cleanIp, cleanUser]);
}

export function checkLoginRateLimit(ip: string, username: string): {
  allowed: boolean;
  isAccountLockout?: boolean;
  retryAfterSeconds?: number;
  attemptsLeft?: number;
  message?: string;
} {
  const now = Date.now();
  const cleanIp = cleanLoginIp(ip);
  const ipAttempts = (ipFailureAttempts.get(cleanIp) || []).filter(timestamp => now - timestamp < IP_WINDOW_MS);
  if (ipAttempts.length === 0) ipFailureAttempts.delete(cleanIp);
  else ipFailureAttempts.set(cleanIp, ipAttempts);
  if (ipAttempts.length >= MAX_IP_ATTEMPTS) {
    return {
      allowed: false,
      isAccountLockout: false,
      retryAfterSeconds: Math.max(1, Math.ceil((IP_WINDOW_MS - (now - ipAttempts[0])) / 1000)),
      message: 'Too many failed login attempts from this network. Please try again later.'
    };
  }

  const key = loginKey(ip, username);
  const record = ipUserAttempts.get(key);
  if (!record) return { allowed: true, attemptsLeft: MAX_IP_USER_ATTEMPTS };
  record.attempts = record.attempts.filter(timestamp => now - timestamp < IP_USER_WINDOW_MS);
  record.lastSeenAt = now;
  if (record.attempts.length === 0) {
    ipUserAttempts.delete(key);
    return { allowed: true, attemptsLeft: MAX_IP_USER_ATTEMPTS };
  }
  if (record.attempts.length >= MAX_IP_USER_ATTEMPTS) {
    const oldest = record.attempts[0];
    return {
      allowed: false,
      isAccountLockout: false,
      retryAfterSeconds: Math.max(1, Math.ceil((IP_USER_WINDOW_MS - (now - oldest)) / 1000)),
      message: 'Too many login attempts from this network. Please try again after 15 minutes.'
    };
  }
  return { allowed: true, attemptsLeft: MAX_IP_USER_ATTEMPTS - record.attempts.length };
}

export function recordFailedLogin(ip: string, username: string): { isNowLocked: boolean; shouldAudit: boolean } {
  const now = Date.now();
  const key = loginKey(ip, username);
  const cleanIp = cleanLoginIp(ip);
  pruneLoginAttempts(now);
  const record = ipUserAttempts.get(key) || { attempts: [], lastSeenAt: now };
  record.attempts = record.attempts.filter(timestamp => now - timestamp < IP_USER_WINDOW_MS);
  const shouldAudit = record.attempts.length === 0;
  record.attempts.push(now);
  record.lastSeenAt = now;
  ipUserAttempts.set(key, record);
  const networkAttempts = (ipFailureAttempts.get(cleanIp) || []).filter(timestamp => now - timestamp < IP_WINDOW_MS);
  networkAttempts.push(now);
  ipFailureAttempts.set(cleanIp, networkAttempts);
  return { isNowLocked: false, shouldAudit };
}

export function clearLoginAttempts(ip: string, username: string): void {
  ipUserAttempts.delete(loginKey(ip, username));
}

// ==================== FINANCIAL VALIDATION ====================
export interface FinancialValidationResult {
  valid: boolean;
  errors: string[];
  sanitized: {
    quoteAmount: number;
    depositAmount: number;
    additionalPayment: number;
    finalPayment: number;
    refundAmount: number;
    originalAmount?: number;
    exchangeRate?: number;
    totalPaid: number;
    isOverpayment: boolean;
  };
}

function parseNonNegativeNumber(val: any, fieldName: string, errors: string[], defaultValue: number = 0): number {
  if (val === undefined || val === null || val === '') {
    return defaultValue;
  }
  const num = Number(val);
  if (isNaN(num)) {
    errors.push(`${fieldName} must be a valid numeric value.`);
    return defaultValue;
  }
  if (num < 0) {
    errors.push(`${fieldName} cannot be negative (received ${num}).`);
    return defaultValue;
  }
  if (!isFinite(num) || num > 1_000_000_000_000) {
    errors.push(`${fieldName} must be a finite number no greater than 1,000,000,000,000.`);
    return defaultValue;
  }
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

export function validateFinancialFields(body: any): FinancialValidationResult {
  const errors: string[] = [];

  const quoteAmount = parseNonNegativeNumber(body.quoteAmount, 'Quote Amount', errors, 0);
  const depositAmount = parseNonNegativeNumber(body.depositAmount, 'Deposit Amount', errors, 0);
  const additionalPayment = parseNonNegativeNumber(body.additionalPayment, 'Additional Payment', errors, 0);
  const finalPayment = parseNonNegativeNumber(body.finalPayment, 'Final Payment', errors, 0);
  const refundAmount = parseNonNegativeNumber(body.refundAmount, 'Refund Amount', errors, 0);

  let originalAmount: number | undefined = undefined;
  if (body.originalAmount !== undefined && body.originalAmount !== null && body.originalAmount !== '') {
    originalAmount = parseNonNegativeNumber(body.originalAmount, 'Original Amount', errors, 0);
  }

  let exchangeRate: number | undefined = undefined;
  if (body.exchangeRate !== undefined && body.exchangeRate !== null && body.exchangeRate !== '') {
    const rate = Number(body.exchangeRate);
    if (isNaN(rate) || rate <= 0 || !isFinite(rate) || rate > 1_000_000_000) {
      errors.push('Exchange rate must be a positive non-zero number.');
    } else {
      exchangeRate = Math.round(rate * 10000) / 10000;
    }
  }

  const totalCollected = Math.round((depositAmount + additionalPayment + finalPayment) * 100) / 100;

  // Validate that refund does not exceed total money collected
  if (refundAmount > totalCollected) {
    errors.push(
      `Refund amount (GH₵${refundAmount.toFixed(2)}) cannot exceed total payments collected (GH₵${totalCollected.toFixed(2)}).`
    );
  }

  const totalPaid = Math.max(0, Math.round((totalCollected - refundAmount) * 100) / 100);
  const isOverpayment = quoteAmount > 0 && totalPaid > quoteAmount;

  return {
    valid: errors.length === 0,
    errors,
    sanitized: {
      quoteAmount,
      depositAmount,
      additionalPayment,
      finalPayment,
      refundAmount,
      originalAmount,
      exchangeRate,
      totalPaid,
      isOverpayment
    }
  };
}

// ==================== MANUAL CURRENCY DEVIATION ====================
export function checkRateDeviation(manualRate: number, liveRate: number): { isFlagged: boolean; deviationPercent: number; warning?: string } {
  if (!liveRate || liveRate <= 0 || !manualRate || manualRate <= 0) {
    return { isFlagged: false, deviationPercent: 0 };
  }

  const deviation = Math.abs(manualRate - liveRate) / liveRate;
  const deviationPercent = Math.round(deviation * 100);

  if (deviation > 0.20) { // Greater than 20% deviation threshold
    return {
      isFlagged: true,
      deviationPercent,
      warning: `Manual rate (${manualRate}) deviates by ${deviationPercent}% from the live market reference rate (${liveRate.toFixed(4)} GHS).`
    };
  }

  return { isFlagged: false, deviationPercent };
}
