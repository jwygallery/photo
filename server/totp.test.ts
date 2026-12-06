import test from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeBase32,
  decodeBase32,
  generateBase32Secret,
  computeTotpToken,
  verifyTotpCode,
  buildOtpAuthUri,
} from './totp.ts';

test('Base32 encode/decode roundtrips RFC 4648 test vector', () => {
  const raw = Buffer.from('12345678901234567890', 'ascii');
  const encoded = encodeBase32(raw);
  assert.equal(encoded, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  const decoded = decodeBase32(encoded);
  assert.equal(decoded.toString('ascii'), '12345678901234567890');
});

test('computeTotpToken matches RFC 6238 SHA1 test vector at T=59s', () => {
  // RFC 6238 Appendix B test vector for SHA1 with secret "12345678901234567890" at 59s (counter = 1) -> 94287082 (8 digits) -> last 6 digits 287082
  const secret = encodeBase32(Buffer.from('12345678901234567890', 'ascii'));
  const code = computeTotpToken(secret, 59 * 1000, 30, 6);
  assert.equal(code, '287082');
});

test('verifyTotpCode accepts valid current/adjacent window codes and rejects invalid or replayed codes', () => {
  const secret = generateBase32Secret();
  const baseTime = 1_700_000_015_000; // mid-step
  const currentCode = computeTotpToken(secret, baseTime);
  const prevStepCode = computeTotpToken(secret, baseTime - 30_000);
  const farCode = computeTotpToken(secret, baseTime - 120_000);

  const ok = verifyTotpCode(secret, currentCode, { timeMs: baseTime });
  assert.equal(ok.valid, true);
  assert.ok(typeof ok.matchedStep === 'number');

  // Adjacent step (-30s) accepted within window=1
  const prevOk = verifyTotpCode(secret, prevStepCode, { timeMs: baseTime });
  assert.equal(prevOk.valid, true);

  // Code from 2 minutes ago is outside window=1
  const farRes = verifyTotpCode(secret, farCode, { timeMs: baseTime });
  assert.equal(farRes.valid, false);

  // Replay protection: reusing the same step or older step must fail
  const replayRes = verifyTotpCode(secret, currentCode, {
    timeMs: baseTime,
    lastAcceptedStep: ok.matchedStep,
  });
  assert.equal(replayRes.valid, false);

  // Malformed codes rejected
  assert.equal(verifyTotpCode(secret, '12345', { timeMs: baseTime }).valid, false);
  assert.equal(verifyTotpCode(secret, 'abcdef', { timeMs: baseTime }).valid, false);
});

test('buildOtpAuthUri produces valid Google Authenticator otpauth URI', () => {
  const uri = buildOtpAuthUri({
    secret: 'GEZD GNBV GY3T QOJQ',
    accountName: 'curator@jwygallery',
    issuer: 'JWY Photobook',
  });
  assert.ok(uri.startsWith('otpauth://totp/JWY%20Photobook:curator%40jwygallery?'));
  assert.ok(uri.includes('secret=GEZDGNBVGY3TQOJQ'));
  assert.ok(uri.includes('issuer=JWY+Photobook'));
  assert.ok(uri.includes('digits=6'));
  assert.ok(uri.includes('period=30'));
});
