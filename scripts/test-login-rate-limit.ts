import assert from 'node:assert/strict';
import { checkLoginRateLimit, recordFailedLogin, clearLoginAttempts } from '../src/server/validation';

const username = 'admin-rate-limit-regression';
for (let i = 1; i <= 15; i += 1) {
  const ip = `198.51.100.${i}`;
  assert.equal(checkLoginRateLimit(ip, username).allowed, true);
  const result = recordFailedLogin(ip, username);
  assert.equal(result.isNowLocked, false, 'failed attempts from other networks must not lock the account');
}
assert.equal(
  checkLoginRateLimit('198.51.100.16', username).allowed,
  true,
  'an attacker must not lock out the real administrator by rotating IPs'
);

const singleIp = '203.0.113.77';
clearLoginAttempts(singleIp, username);
for (let i = 0; i < 5; i += 1) recordFailedLogin(singleIp, username);
const limited = checkLoginRateLimit(singleIp, username);
assert.equal(limited.allowed, false);
assert.ok((limited.retryAfterSeconds || 0) > 0);

clearLoginAttempts(singleIp, username);
assert.equal(checkLoginRateLimit(singleIp, username).allowed, true);
console.log('Login rate-limit regression checks passed.');
