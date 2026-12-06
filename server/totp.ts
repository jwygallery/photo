import crypto from 'node:crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/**
 * Encodes raw bytes into RFC 4648 Base32 (uppercase, no padding).
 */
export function encodeBase32(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';

  for (let i = 0; i < buffer.length; i += 1) {
    value = (value << 8) | buffer[i];
    bits += 8;

    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }

  return output;
}

/**
 * Normalizes a Base32 secret (removes spaces/hyphens, strips trailing padding, uppercases).
 * Throws if invalid characters are present.
 */
export function normalizeBase32Secret(secret: string): string {
  const cleaned = (secret || '').replace(/[\s-]+/g, '').replace(/=+$/g, '').toUpperCase();
  if (!cleaned || !/^[A-Z2-7]+$/.test(cleaned)) {
    throw new Error('Invalid Base32 TOTP secret.');
  }
  return cleaned;
}

/**
 * Decodes an RFC 4648 Base32 string into raw bytes.
 */
export function decodeBase32(base32: string): Buffer {
  const cleaned = normalizeBase32Secret(base32);
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (let i = 0; i < cleaned.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (idx === -1) {
      throw new Error('Invalid Base32 character.');
    }
    value = (value << 5) | idx;
    bits += 5;

    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}

/**
 * Generates a cryptographically random 160-bit Base32 TOTP secret (32 characters).
 */
export function generateBase32Secret(byteLength: number = 20): string {
  return encodeBase32(crypto.randomBytes(byteLength));
}

/**
 * Computes a 6-digit RFC 6238 TOTP code for a given counter step.
 */
export function computeTotpForCounter(
  secret: string,
  counter: number,
  digits: number = 6
): string {
  const key = decodeBase32(secret);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter), 0);

  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binaryCode =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  const mod = 10 ** digits;
  return String(binaryCode % mod).padStart(digits, '0');
}

/**
 * Computes the current 6-digit RFC 6238 TOTP code at a given timestamp.
 */
export function computeTotpToken(
  secret: string,
  timeMs: number = Date.now(),
  stepSeconds: number = 30,
  digits: number = 6
): string {
  const counter = Math.floor(timeMs / 1000 / stepSeconds);
  return computeTotpForCounter(secret, counter, digits);
}

/**
 * Verifies a 6-digit Google OTP (TOTP) code in constant time across ±window steps.
 * Enforces replay protection via `lastAcceptedStep` so a used 30-second code cannot be reused.
 */
export function verifyTotpCode(
  secret: string,
  candidateCode: string,
  options: {
    timeMs?: number;
    stepSeconds?: number;
    window?: number;
    lastAcceptedStep?: number | null;
  } = {}
): { valid: boolean; matchedStep: number | null } {
  const cleanCode = (candidateCode || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(cleanCode)) {
    return { valid: false, matchedStep: null };
  }

  let normalizedSecret: string;
  try {
    normalizedSecret = normalizeBase32Secret(secret);
  } catch {
    return { valid: false, matchedStep: null };
  }

  const timeMs = options.timeMs ?? Date.now();
  const stepSeconds = options.stepSeconds ?? 30;
  const window = options.window ?? 1;
  const currentStep = Math.floor(timeMs / 1000 / stepSeconds);

  const candidateBuf = Buffer.from(cleanCode, 'utf8');
  let matchedStep: number | null = null;

  for (let delta = -window; delta <= window; delta += 1) {
    const step = currentStep + delta;
    if (step < 0) continue;

    const expectedCode = computeTotpForCounter(normalizedSecret, step, 6);
    const expectedBuf = Buffer.from(expectedCode, 'utf8');
    if (
      candidateBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(candidateBuf, expectedBuf)
    ) {
      matchedStep = step;
      break;
    }
  }

  if (matchedStep === null) {
    return { valid: false, matchedStep: null };
  }

  // Prevent replay of already-used TOTP codes within the same 30s time step
  if (
    typeof options.lastAcceptedStep === 'number' &&
    matchedStep <= options.lastAcceptedStep
  ) {
    return { valid: false, matchedStep: null };
  }

  return { valid: true, matchedStep };
}

/**
 * Builds an otpauth:// URI compatible with Google Authenticator (Google OTP).
 */
export function buildOtpAuthUri(options: {
  secret: string;
  accountName: string;
  issuer: string;
}): string {
  const normalizedSecret = normalizeBase32Secret(options.secret);
  const issuer = options.issuer.trim() || 'JWY Photobook';
  const account = options.accountName.trim() || 'curator';
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const params = new URLSearchParams({
    secret: normalizedSecret,
    issuer,
    algorithm: 'SHA1',
    digits: '6',
    period: '30',
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}
