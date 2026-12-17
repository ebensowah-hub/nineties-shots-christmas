import assert from 'node:assert/strict';
import { validateFinancialFields, checkRateDeviation } from '../src/server/validation';

const valid = validateFinancialFields({
  quoteAmount: '100.00',
  depositAmount: '25.005',
  additionalPayment: 10,
  finalPayment: 0,
  refundAmount: 5,
  originalAmount: 100,
  exchangeRate: 1.25
});
assert.equal(valid.valid, true);
assert.equal(valid.sanitized.depositAmount, 25.01);
assert.equal(valid.sanitized.totalPaid, 30.01);
assert.equal(valid.sanitized.isOverpayment, false);

const overpayment = validateFinancialFields({
  quoteAmount: 50,
  depositAmount: 40,
  additionalPayment: 20,
  finalPayment: 0,
  refundAmount: 0
});
assert.equal(overpayment.valid, true);
assert.equal(overpayment.sanitized.isOverpayment, true);

const excessiveRefund = validateFinancialFields({
  quoteAmount: 100,
  depositAmount: 20,
  additionalPayment: 0,
  finalPayment: 0,
  refundAmount: 21
});
assert.equal(excessiveRefund.valid, false);
assert.ok(excessiveRefund.errors.some(error => error.includes('cannot exceed')));

for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1_000_000_000_001]) {
  const result = validateFinancialFields({ quoteAmount: invalid });
  assert.equal(result.valid, false, 'invalid quote amount must be rejected: ' + String(invalid));
}

const invalidRate = validateFinancialFields({ quoteAmount: 100, exchangeRate: 0 });
assert.equal(invalidRate.valid, false);
assert.ok(invalidRate.errors.some(error => error.includes('Exchange rate')));

const deviation = checkRateDeviation(15, 10);
assert.equal(deviation.isFlagged, true);
assert.equal(deviation.deviationPercent, 50);

console.log('Financial integrity tests passed: rounding, non-finite/negative/oversized amounts, refunds, overpayments, exchange rates, and deviation flags.');
