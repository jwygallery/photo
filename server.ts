import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import {
  buildOtpAuthUri,
  generateBase32Secret,
  normalizeBase32Secret,
  verifyTotpCode,
} from './server/totp.ts';

const PORT = Number(process.env.PORT || 3000);
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const DRIVE_ID_REGEX = /^[a-zA-Z0-9_-]{5,128}$/;
const DEFAULT_PHOTO_FOLDER_NAME = '사진';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const OTP_SETUP_TTL_MS = 10 * 60 * 1000; // 10 minutes
const DRIVE_ANCESTOR_CACHE_TTL_MS = 60 * 1000; // 60 seconds

// Ephemeral HMAC key fallback when SESSION_SECRET is not provided in environment
const SESSION_SIGNING_KEY =
  process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length >= 16
    ? process.env.SESSION_SECRET.trim()
    : crypto.randomBytes(32).toString('hex');

// One-time first-run claimed password hash (dev/preview ONLY when ADMIN_PASSWORD is unset)
interface ClaimedPasswordHash {
  salt: string;
  hashHex: string;
}
let claimedAdminPassword: ClaimedPasswordHash | null = null;

// Google OTP (TOTP) runtime state
let claimedTotpSecret: string | null = null;
let lastAcceptedTotpStep: number | null = null;
const pendingTotpEnrollments = new Map<string, { secret: string; expiresAt: number }>();

// Revoked session nonces (populated on explicit logout)
const revokedSessionNonces = new Map<string, number>();

// In-memory login & OTP rate limiter per IP (10 failed attempts per 15-minute window)
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const loginAttemptsByIp = new Map<string, { count: number; resetAt: number }>();

function getClientIp(req: Request): string {
  // Relies on Express `trust proxy` setting rather than trusting raw spoofable headers directly
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const entry = loginAttemptsByIp.get(ip);
  if (!entry || now > entry.resetAt) {
    return false;
  }
  return entry.count >= LOGIN_MAX_ATTEMPTS;
}

function recordFailedLogin(ip: string): void {
  const now = Date.now();
  const entry = loginAttemptsByIp.get(ip);
  if (!entry || now > entry.resetAt) {
    loginAttemptsByIp.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function clearLoginAttempts(ip: string): void {
  loginAttemptsByIp.delete(ip);
}

// ============================================================================
// CORS Allowlist (Explicit Origins Only — Never Wildcard `*` on Auth Routes)
// ============================================================================

function buildAllowedOrigins(): Set<string> {
  const origins = new Set<string>();

  const envList = process.env.ALLOWED_ORIGINS || '';
  for (const raw of envList.split(',')) {
    const trimmed = raw.trim().replace(/\/$/, '');
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      origins.add(trimmed);
    }
  }

  // Derive GitHub Pages origin from VITE_GITHUB_REPO if available (e.g. jwygallery/photo -> https://jwygallery.github.io)
  const repoEnv = (process.env.VITE_GITHUB_REPO || 'jwygallery/photo').trim();
  const owner = repoEnv.split('/')[0];
  if (owner && /^[a-zA-Z0-9-]+$/.test(owner)) {
    origins.add(`https://${owner.toLowerCase()}.github.io`);
  }

  if (process.env.APP_URL) {
    try {
      origins.add(new URL(process.env.APP_URL).origin);
    } catch {
      // Ignore malformed APP_URL
    }
  }

  if (!IS_PRODUCTION) {
    origins.add('http://localhost:3000');
    origins.add('http://127.0.0.1:3000');
  }

  return origins;
}

const ALLOWED_ORIGINS = buildAllowedOrigins();

// ============================================================================
// Admin Password, Google OTP (TOTP) & Signed Bearer Session Token Helpers
// ============================================================================

function isEnvAdminPasswordConfigured(): boolean {
  return Boolean(process.env.ADMIN_PASSWORD && process.env.ADMIN_PASSWORD.trim().length > 0);
}

function getEnvTotpSecret(): string | null {
  const raw = process.env.ADMIN_TOTP_SECRET?.trim();
  if (!raw) return null;
  try {
    return normalizeBase32Secret(raw);
  } catch {
    return null;
  }
}

function isEnvTotpSecretConfigured(): boolean {
  return Boolean(getEnvTotpSecret());
}

function getActiveTotpSecret(): string | null {
  return getEnvTotpSecret() || claimedTotpSecret;
}

function verifyPasswordConstantTime(candidate: string, expected: string): boolean {
  const candidateDigest = crypto.createHash('sha256').update(candidate).digest();
  const expectedDigest = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(candidateDigest, expectedDigest);
}

function hashPasswordScrypt(password: string): ClaimedPasswordHash {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64);
  return { salt, hashHex: derived.toString('hex') };
}

function verifyPasswordScrypt(password: string, record: ClaimedPasswordHash): boolean {
  const derived = crypto.scryptSync(password, record.salt, 64);
  const stored = Buffer.from(record.hashHex, 'hex');
  if (derived.length !== stored.length) return false;
  return crypto.timingSafeEqual(derived, stored);
}

function verifyAdminPassword(candidate: string): boolean {
  if (isEnvAdminPasswordConfigured()) {
    return verifyPasswordConstantTime(candidate, process.env.ADMIN_PASSWORD!.trim());
  }
  if (!IS_PRODUCTION && claimedAdminPassword) {
    return verifyPasswordScrypt(candidate, claimedAdminPassword);
  }
  return false;
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(input: string): Buffer {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64');
}

function signPayloadToken(payloadObj: Record<string, unknown>): string {
  const payload = base64UrlEncode(JSON.stringify(payloadObj));
  const sig = base64UrlEncode(
    crypto.createHmac('sha256', SESSION_SIGNING_KEY).update(payload).digest()
  );
  return `${payload}.${sig}`;
}

function verifySignedPayloadToken(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  const expectedSig = base64UrlEncode(
    crypto.createHmac('sha256', SESSION_SIGNING_KEY).update(payloadB64).digest()
  );
  const a = Buffer.from(sigB64, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const parsed = JSON.parse(base64UrlDecode(payloadB64).toString('utf8')) as Record<
      string,
      unknown
    >;
    if (typeof parsed.exp !== 'number' || Date.now() >= parsed.exp) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function cleanupExpiredMaps(): void {
  const now = Date.now();
  for (const [id, entry] of pendingTotpEnrollments.entries()) {
    if (now >= entry.expiresAt) {
      pendingTotpEnrollments.delete(id);
    }
  }
  for (const [nonce, exp] of revokedSessionNonces.entries()) {
    if (now >= exp) {
      revokedSessionNonces.delete(nonce);
    }
  }
}

function issueAdminSessionToken(): { token: string; expiresAt: number } {
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  const nonce = crypto.randomBytes(12).toString('hex');
  const token = signPayloadToken({
    sub: 'curator-admin',
    iat: now,
    exp: expiresAt,
    nonce,
  });
  return { token, expiresAt };
}

function verifyAdminSessionToken(token: string): { valid: boolean; nonce?: string; exp?: number } {
  const parsed = verifySignedPayloadToken(token);
  if (!parsed) return { valid: false };
  if (parsed.sub !== 'curator-admin' || typeof parsed.nonce !== 'string') {
    return { valid: false };
  }
  if (revokedSessionNonces.has(parsed.nonce)) {
    return { valid: false };
  }
  return {
    valid: true,
    nonce: parsed.nonce,
    exp: typeof parsed.exp === 'number' ? parsed.exp : undefined,
  };
}

function createPendingOtpEnrollment(): {
  otpSetupToken: string;
  secret: string;
  otpauthUri: string;
  expiresAt: number;
} {
  cleanupExpiredMaps();
  const secret = generateBase32Secret(20);
  const enrollmentId = crypto.randomBytes(16).toString('hex');
  const expiresAt = Date.now() + OTP_SETUP_TTL_MS;

  pendingTotpEnrollments.set(enrollmentId, { secret, expiresAt });

  const otpSetupToken = signPayloadToken({
    sub: 'otp-setup',
    enrollmentId,
    iat: Date.now(),
    exp: expiresAt,
  });

  const otpauthUri = buildOtpAuthUri({
    secret,
    accountName: 'curator@jwy-photobook',
    issuer: 'JWY Photobook',
  });

  return {
    otpSetupToken,
    secret,
    otpauthUri,
    expiresAt,
  };
}

function extractBearerToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice('Bearer '.length).trim();
  return token || null;
}

function requireAdminAuth(req: Request, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  if (!token || !verifyAdminSessionToken(token).valid) {
    res.status(401).json({ error: 'Admin authentication required. Please log in again.' });
    return;
  }
  next();
}

// ============================================================================
// Google Service Account Credentials & Token Exchange (Pure Node Crypto RS256)
// ============================================================================

interface ServiceAccountCredentials {
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
}

interface CachedServiceAccountToken {
  accessToken: string;
  expiresAt: number;
}

let cachedSaToken: CachedServiceAccountToken | null = null;
const verifiedDriveItemCache = new Map<string, number>();

function loadServiceAccountCredentials(): ServiceAccountCredentials | null {
  const rawJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  if (rawJson) {
    let parsedText = rawJson;
    if (!parsedText.startsWith('{')) {
      try {
        parsedText = Buffer.from(parsedText, 'base64').toString('utf8');
      } catch {
        return null;
      }
    }
    try {
      const parsed = JSON.parse(parsedText) as {
        client_email?: string;
        private_key?: string;
        token_uri?: string;
      };
      if (parsed.client_email && parsed.private_key) {
        let safeTokenUri = 'https://oauth2.googleapis.com/token';
        if (typeof parsed.token_uri === 'string') {
          try {
            const u = new URL(parsed.token_uri);
            if (u.protocol === 'https:' && u.hostname === 'oauth2.googleapis.com') {
              safeTokenUri = u.toString();
            }
          } catch {
            // Keep default Google OAuth token URI
          }
        }
        return {
          clientEmail: parsed.client_email.trim(),
          privateKey: parsed.private_key.replace(/\\n/g, '\n'),
          tokenUri: safeTokenUri,
        };
      }
    } catch {
      return null;
    }
  }

  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL?.trim();
  const key = process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY?.trim();
  if (email && key) {
    return {
      clientEmail: email,
      privateKey: key.replace(/\\n/g, '\n'),
      tokenUri: 'https://oauth2.googleapis.com/token',
    };
  }

  return null;
}

async function getServiceAccountAccessToken(): Promise<string> {
  if (cachedSaToken && Date.now() < cachedSaToken.expiresAt - 5 * 60 * 1000) {
    return cachedSaToken.accessToken;
  }

  const creds = loadServiceAccountCredentials();
  if (!creds) {
    throw new Error(
      'Google Service Account credentials are not configured on the server. Set GOOGLE_SERVICE_ACCOUNT_JSON in server secrets.'
    );
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claimSet = base64UrlEncode(
    JSON.stringify({
      iss: creds.clientEmail,
      // Read-only Drive scope: admin console only browses and imports photos, never deletes or alters originals
      scope: 'https://www.googleapis.com/auth/drive.readonly',
      aud: creds.tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );

  const unsignedJwt = `${header}.${claimSet}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsignedJwt);
  signer.end();
  const signature = base64UrlEncode(signer.sign(creds.privateKey));
  const assertion = `${unsignedJwt}.${signature}`;

  const tokenRes = await fetch(creds.tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });

  if (!tokenRes.ok) {
    const errText = await tokenRes.text();
    throw new Error(`Service Account OAuth token exchange failed (${tokenRes.status}): ${errText}`);
  }

  const data = (await tokenRes.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) {
    throw new Error('Google OAuth token response did not contain access_token.');
  }

  const ttlMs = (typeof data.expires_in === 'number' ? data.expires_in : 3600) * 1000;
  cachedSaToken = {
    accessToken: data.access_token,
    expiresAt: Date.now() + ttlMs,
  };

  return data.access_token;
}

function escapeDriveQuery(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function validateDriveId(id: string): string | null {
  const trimmed = (id || '').trim();
  return DRIVE_ID_REGEX.test(trimmed) ? trimmed : null;
}

async function driveJsonFetch(url: string, accessToken: string): Promise<any> {
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    },
  });
  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Google Drive API error (${res.status}): ${errBody}`);
  }
  return res.json();
}

async function listAllDriveItems(
  accessToken: string,
  q: string,
  fields: string,
  orderBy: string = 'name'
): Promise<any[]> {
  const results: any[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < 5; page += 1) {
    const params = new URLSearchParams({
      q,
      fields: `nextPageToken,files(${fields})`,
      pageSize: '100',
      orderBy,
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (pageToken) {
      params.set('pageToken', pageToken);
    }

    const data = await driveJsonFetch(
      `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
      accessToken
    );

    if (Array.isArray(data.files)) {
      results.push(...data.files);
    }
    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }

  return results;
}

/**
 * Resolves the allowed top-level Drive folder IDs.
 * If GOOGLE_DRIVE_ROOT_FOLDER_ID is configured, strictly pins to that folder ID only.
 */
async function getAllowedRootFolderIds(accessToken: string): Promise<Set<string>> {
  const pinnedRootId = process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID?.trim();
  if (pinnedRootId) {
    const safeId = validateDriveId(pinnedRootId);
    return safeId ? new Set([safeId]) : new Set();
  }

  const sharedFolders = await listAllDriveItems(
    accessToken,
    "sharedWithMe = true and mimeType = 'application/vnd.google-apps.folder' and trashed = false",
    'id,name',
    'modifiedTime desc'
  );

  if (sharedFolders.length > 0) {
    return new Set(sharedFolders.map((f) => f.id).filter(Boolean));
  }

  const visibleFolders = await listAllDriveItems(
    accessToken,
    "mimeType = 'application/vnd.google-apps.folder' and trashed = false",
    'id,name',
    'modifiedTime desc'
  );

  return new Set(visibleFolders.map((f) => f.id).filter(Boolean));
}

/**
 * Verifies on the server that a requested folder or file belongs strictly within
 * an allowed shared root folder tree (prevents arbitrary ID probing outside '사진').
 */
async function assertDriveItemWithinAllowedRoot(
  accessToken: string,
  targetId: string
): Promise<boolean> {
  const cachedUntil = verifiedDriveItemCache.get(targetId);
  if (cachedUntil && Date.now() < cachedUntil) {
    return true;
  }

  const allowedRoots = await getAllowedRootFolderIds(accessToken);
  if (allowedRoots.size === 0) return false;
  if (allowedRoots.has(targetId)) {
    verifiedDriveItemCache.set(targetId, Date.now() + DRIVE_ANCESTOR_CACHE_TTL_MS);
    return true;
  }

  const visited = new Set<string>();
  const queue: Array<{ id: string; depth: number }> = [{ id: targetId, depth: 0 }];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current.id) || current.depth > 12) continue;
    visited.add(current.id);

    const meta = await driveJsonFetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
        current.id
      )}?supportsAllDrives=true&fields=id,parents,trashed`,
      accessToken
    );

    if (meta?.trashed) continue;
    if (allowedRoots.has(meta.id)) {
      verifiedDriveItemCache.set(targetId, Date.now() + DRIVE_ANCESTOR_CACHE_TTL_MS);
      return true;
    }

    if (Array.isArray(meta?.parents)) {
      for (const parentId of meta.parents) {
        if (typeof parentId === 'string') {
          if (allowedRoots.has(parentId)) {
            verifiedDriveItemCache.set(targetId, Date.now() + DRIVE_ANCESTOR_CACHE_TTL_MS);
            return true;
          }
          if (!visited.has(parentId)) {
            queue.push({ id: parentId, depth: current.depth + 1 });
          }
        }
      }
    }
  }

  return false;
}

// ============================================================================
// Express Application & API Routes
// ============================================================================

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  // Strict CORS allowlist for cross-origin GitHub Pages frontend -> API server
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin && ALLOWED_ORIGINS.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // Public health check (booleans only, never exposes secrets)
  app.get('/api/health', (_req: Request, res: Response) => {
    const creds = loadServiceAccountCredentials();
    res.json({
      ok: true,
      serviceAccountConfigured: Boolean(creds),
      adminPasswordConfigured:
        isEnvAdminPasswordConfigured() || (!IS_PRODUCTION && Boolean(claimedAdminPassword)),
      totpConfigured: Boolean(getActiveTotpSecret()),
    });
  });

  // Public admin auth status (tells login modal whether password setup or Google OTP is active)
  app.get('/api/admin/status', (_req: Request, res: Response) => {
    const envConfigured = isEnvAdminPasswordConfigured();
    const setupRequired = !IS_PRODUCTION && !envConfigured && !claimedAdminPassword;
    const productionConfigMissing = IS_PRODUCTION && !envConfigured;
    res.json({
      envConfigured,
      setupRequired,
      productionConfigMissing,
      totpConfigured: Boolean(getActiveTotpSecret()),
      totpEnvConfigured: isEnvTotpSecretConfigured(),
      serviceAccountConfigured: Boolean(loadServiceAccountCredentials()),
    });
  });

  // One-time first-run password claim route (disabled in production; dev/preview only when ADMIN_PASSWORD is unset)
  app.post('/api/admin/setup', (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (isRateLimited(ip)) {
      res.status(429).json({
        error: 'Too many attempts. Please wait 15 minutes and try again.',
      });
      return;
    }

    if (IS_PRODUCTION) {
      res.status(403).json({
        error: 'Initial setup from browser is disabled in production. Set ADMIN_PASSWORD in server secrets.',
      });
      return;
    }

    if (isEnvAdminPasswordConfigured() || claimedAdminPassword) {
      res.status(409).json({
        error: 'Admin password is already configured. Please sign in normally.',
      });
      return;
    }

    const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
    if (password.length < 6) {
      res.status(400).json({ error: 'Password must be at least 6 characters long.' });
      return;
    }

    const activeTotp = getActiveTotpSecret();
    if (activeTotp) {
      const otpCode = typeof req.body?.otpCode === 'string' ? req.body.otpCode.trim() : '';
      const otpCheck = verifyTotpCode(activeTotp, otpCode, {
        lastAcceptedStep: lastAcceptedTotpStep,
      });
      if (!otpCheck.valid) {
        recordFailedLogin(ip);
        res.status(401).json({ error: 'Valid 6-digit Google OTP code is required.' });
        return;
      }
      lastAcceptedTotpStep = otpCheck.matchedStep;
      claimedAdminPassword = hashPasswordScrypt(password);
      clearLoginAttempts(ip);
      const session = issueAdminSessionToken();
      res.json({
        token: session.token,
        expiresAt: session.expiresAt,
        setupClaimed: true,
        totpEnvConfigured: isEnvTotpSecretConfigured(),
      });
      return;
    }

    claimedAdminPassword = hashPasswordScrypt(password);
    clearLoginAttempts(ip);

    // Require Google OTP enrollment before granting full curator session
    const enrollment = createPendingOtpEnrollment();
    res.json({
      requiresOtpSetup: true,
      otpSetupToken: enrollment.otpSetupToken,
      otpauthUri: enrollment.otpauthUri,
      secret: enrollment.secret,
      expiresAt: enrollment.expiresAt,
      setupClaimed: true,
    });
  });

  // Server-side admin password + Google OTP (TOTP) login
  app.post('/api/admin/login', (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (isRateLimited(ip)) {
      res.status(429).json({
        error: 'Too many login attempts. Please wait 15 minutes and try again.',
      });
      return;
    }

    if (IS_PRODUCTION && !isEnvAdminPasswordConfigured()) {
      res.status(503).json({
        error: 'Server configuration incomplete: ADMIN_PASSWORD is not set in production environment.',
      });
      return;
    }

    if (!isEnvAdminPasswordConfigured() && !claimedAdminPassword) {
      res.status(409).json({
        error: 'Admin password has not been set yet. Complete initial setup first.',
        setupRequired: true,
      });
      return;
    }

    const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
    if (!password) {
      res.status(400).json({ error: 'Please enter your password.' });
      return;
    }

    if (!verifyAdminPassword(password)) {
      recordFailedLogin(ip);
      res.status(401).json({ error: 'Invalid password or Google OTP code.' });
      return;
    }

    const activeTotp = getActiveTotpSecret();
    if (!activeTotp) {
      // Password verified, but Google OTP is not yet enrolled -> issue short-lived enrollment token
      clearLoginAttempts(ip);
      const enrollment = createPendingOtpEnrollment();
      res.json({
        requiresOtpSetup: true,
        otpSetupToken: enrollment.otpSetupToken,
        otpauthUri: enrollment.otpauthUri,
        secret: enrollment.secret,
        expiresAt: enrollment.expiresAt,
      });
      return;
    }

    const otpCode = typeof req.body?.otpCode === 'string' ? req.body.otpCode.trim() : '';
    if (!otpCode) {
      res.status(400).json({
        error: 'Please enter your 6-digit Google OTP verification code.',
        totpRequired: true,
      });
      return;
    }

    const otpResult = verifyTotpCode(activeTotp, otpCode, {
      lastAcceptedStep: lastAcceptedTotpStep,
    });
    if (!otpResult.valid) {
      recordFailedLogin(ip);
      res.status(401).json({ error: 'Invalid password or Google OTP code.' });
      return;
    }

    lastAcceptedTotpStep = otpResult.matchedStep;
    clearLoginAttempts(ip);
    const session = issueAdminSessionToken();
    res.json({
      token: session.token,
      expiresAt: session.expiresAt,
      totpEnvConfigured: isEnvTotpSecretConfigured(),
    });
  });

  // Confirm first-run Google OTP (TOTP) enrollment using the 6-digit code from Google Authenticator
  app.post('/api/admin/otp/confirm', (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (isRateLimited(ip)) {
      res.status(429).json({
        error: 'Too many verification attempts. Please wait 15 minutes and try again.',
      });
      return;
    }

    if (getActiveTotpSecret()) {
      res.status(409).json({
        error: 'Google OTP is already active. Please log in with your password and 6-digit code.',
      });
      return;
    }

    const setupToken =
      extractBearerToken(req) ||
      (typeof req.body?.otpSetupToken === 'string' ? req.body.otpSetupToken.trim() : '');
    const parsed = setupToken ? verifySignedPayloadToken(setupToken) : null;
    if (!parsed || parsed.sub !== 'otp-setup' || typeof parsed.enrollmentId !== 'string') {
      res.status(401).json({ error: 'OTP setup session expired. Please sign in with your password again.' });
      return;
    }

    const pending = pendingTotpEnrollments.get(parsed.enrollmentId);
    if (!pending || Date.now() >= pending.expiresAt) {
      pendingTotpEnrollments.delete(parsed.enrollmentId);
      res.status(401).json({ error: 'OTP setup expired. Please start login again.' });
      return;
    }

    const otpCode = typeof req.body?.otpCode === 'string' ? req.body.otpCode.trim() : '';
    const otpResult = verifyTotpCode(pending.secret, otpCode, {
      lastAcceptedStep: lastAcceptedTotpStep,
    });

    if (!otpResult.valid) {
      recordFailedLogin(ip);
      res.status(401).json({
        error: 'Invalid 6-digit Google OTP code. Check the code in Google Authenticator and try again.',
      });
      return;
    }

    claimedTotpSecret = pending.secret;
    lastAcceptedTotpStep = otpResult.matchedStep;
    pendingTotpEnrollments.delete(parsed.enrollmentId);
    clearLoginAttempts(ip);

    const session = issueAdminSessionToken();
    res.json({
      token: session.token,
      expiresAt: session.expiresAt,
      totpActivated: true,
      totpEnvConfigured: isEnvTotpSecretConfigured(),
    });
  });

  // Explicit logout: immediately revokes current admin Bearer token on server
  app.post('/api/admin/logout', requireAdminAuth, (req: Request, res: Response) => {
    const token = extractBearerToken(req);
    if (token) {
      const check = verifyAdminSessionToken(token);
      if (check.valid && check.nonce) {
        revokedSessionNonces.set(check.nonce, check.exp || Date.now() + SESSION_TTL_MS);
      }
    }
    cleanupExpiredMaps();
    res.json({ loggedOut: true });
  });

  // Session verification endpoint
  app.get('/api/admin/session', requireAdminAuth, (_req: Request, res: Response) => {
    res.json({
      authenticated: true,
      totpConfigured: Boolean(getActiveTotpSecret()),
      totpEnvConfigured: isEnvTotpSecretConfigured(),
    });
  });

  // Authenticated Service Account status (returns client_email so admin knows what email to share '사진' with)
  app.get('/api/drive/status', requireAdminAuth, (_req: Request, res: Response) => {
    const creds = loadServiceAccountCredentials();
    res.json({
      configured: Boolean(creds),
      serviceAccountEmail: creds?.clientEmail || null,
      rootFolderIdConfigured: Boolean(process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID?.trim()),
    });
  });

  // List shared root photo folder(s) accessible to the Service Account
  app.get('/api/drive/root', requireAdminAuth, async (req: Request, res: Response) => {
    try {
      const accessToken = await getServiceAccountAccessToken();
      const pinnedRootId = process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID?.trim();

      if (pinnedRootId) {
        const safeId = validateDriveId(pinnedRootId);
        if (!safeId) {
          res.status(400).json({ error: 'Configured GOOGLE_DRIVE_ROOT_FOLDER_ID is invalid.' });
          return;
        }
        const folder = await driveJsonFetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
            safeId
          )}?supportsAllDrives=true&fields=${encodeURIComponent(
            'id,name,createdTime,modifiedTime,mimeType'
          )}`,
          accessToken
        );
        res.json({
          folders: [folder],
          rootFolder: folder,
        });
        return;
      }

      const preferredName =
        typeof req.query.name === 'string' && req.query.name.trim()
          ? req.query.name.trim()
          : DEFAULT_PHOTO_FOLDER_NAME;

      // 1. Prioritize explicitly shared top-level folders (sharedWithMe = true)
      const sharedFolders = await listAllDriveItems(
        accessToken,
        "sharedWithMe = true and mimeType = 'application/vnd.google-apps.folder' and trashed = false",
        'id,name,createdTime,modifiedTime',
        'modifiedTime desc'
      );

      // 2. Fallback: any folders visible to this Service Account (e.g., inside Shared Drives)
      const folders =
        sharedFolders.length > 0
          ? sharedFolders
          : await listAllDriveItems(
              accessToken,
              "mimeType = 'application/vnd.google-apps.folder' and trashed = false",
              'id,name,createdTime,modifiedTime',
              'modifiedTime desc'
            );

      const exactPreferred = folders.find((f) => f.name === preferredName);
      const partialPreferred = folders.find(
        (f) =>
          typeof f.name === 'string' &&
          (f.name.includes(preferredName) || f.name.toLowerCase().includes('photo'))
      );

      res.json({
        folders,
        rootFolder: exactPreferred || partialPreferred || folders[0] || null,
      });
    } catch (err: any) {
      res.status(500).json({
        error: err?.message || 'Failed to query shared Google Drive folders via Service Account.',
      });
    }
  });

  // List subfolders and images inside any shared folder or descendant subfolder
  app.get(
    '/api/drive/folders/:folderId/contents',
    requireAdminAuth,
    async (req: Request, res: Response) => {
      const folderId = validateDriveId(String(req.params.folderId || ''));
      if (!folderId) {
        res.status(400).json({ error: 'Invalid Google Drive folder ID.' });
        return;
      }

      try {
        const accessToken = await getServiceAccountAccessToken();
        const isAllowed = await assertDriveItemWithinAllowedRoot(accessToken, folderId);
        if (!isAllowed) {
          res.status(403).json({
            error: 'Access denied: folder is outside the allowed shared photo root.',
          });
          return;
        }

        const safeId = escapeDriveQuery(folderId);

        const [folder, subfolders, images] = await Promise.all([
          driveJsonFetch(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
              folderId
            )}?supportsAllDrives=true&fields=${encodeURIComponent(
              'id,name,createdTime,modifiedTime,mimeType'
            )}`,
            accessToken
          ),
          listAllDriveItems(
            accessToken,
            `'${safeId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
            'id,name,createdTime,modifiedTime',
            'name'
          ),
          listAllDriveItems(
            accessToken,
            `'${safeId}' in parents and mimeType contains 'image/' and trashed = false`,
            'id,name,mimeType,thumbnailLink,webContentLink,webViewLink,createdTime,modifiedTime,size,imageMediaMetadata',
            'name'
          ),
        ]);

        res.json({
          folder,
          subfolders,
          images,
        });
      } catch (err: any) {
        res.status(500).json({
          error: err?.message || 'Failed to list contents of shared folder.',
        });
      }
    }
  );

  // Stream authenticated thumbnail preview for an image inside the shared folder
  app.get(
    '/api/drive/thumbnail/:fileId',
    requireAdminAuth,
    async (req: Request, res: Response) => {
      const fileId = validateDriveId(String(req.params.fileId || ''));
      if (!fileId) {
        res.status(400).json({ error: 'Invalid Google Drive file ID.' });
        return;
      }

      try {
        const accessToken = await getServiceAccountAccessToken();
        const isAllowed = await assertDriveItemWithinAllowedRoot(accessToken, fileId);
        if (!isAllowed) {
          res.status(403).json({
            error: 'Access denied: file is outside the allowed shared photo root.',
          });
          return;
        }

        const meta = await driveJsonFetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
            fileId
          )}?supportsAllDrives=true&fields=id,mimeType,thumbnailLink`,
          accessToken
        );

        if (!meta?.mimeType || !String(meta.mimeType).startsWith('image/')) {
          res.status(400).json({ error: 'Requested Drive file is not an image.' });
          return;
        }

        // Try Google-generated thumbnail first for fast preview loading (strict host allowlist)
        if (typeof meta.thumbnailLink === 'string') {
          try {
            const thumbParsed = new URL(meta.thumbnailLink.replace(/=s\d+/, '=s600'));
            const hostAllowed =
              thumbParsed.protocol === 'https:' &&
              (thumbParsed.hostname.endsWith('.googleusercontent.com') ||
                thumbParsed.hostname.endsWith('.google.com'));
            if (hostAllowed) {
              const thumbRes = await fetch(thumbParsed.toString(), {
                headers: { Authorization: `Bearer ${accessToken}` },
              });
              if (thumbRes.ok) {
                const buf = Buffer.from(await thumbRes.arrayBuffer());
                res.setHeader('Content-Type', thumbRes.headers.get('content-type') || 'image/jpeg');
                res.setHeader('Cache-Control', 'private, max-age=300');
                res.send(buf);
                return;
              }
            }
          } catch {
            // Fall through to direct media stream
          }
        }

        // Fallback to direct media stream
        const mediaRes = await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
            fileId
          )}?alt=media&supportsAllDrives=true`,
          {
            headers: { Authorization: `Bearer ${accessToken}` },
          }
        );

        if (!mediaRes.ok) {
          res.status(mediaRes.status).json({ error: 'Failed to load image thumbnail.' });
          return;
        }

        const buf = Buffer.from(await mediaRes.arrayBuffer());
        res.setHeader('Content-Type', mediaRes.headers.get('content-type') || meta.mimeType);
        res.setHeader('Cache-Control', 'private, max-age=300');
        res.send(buf);
      } catch (err: any) {
        res.status(500).json({ error: err?.message || 'Failed to fetch Drive thumbnail.' });
      }
    }
  );

  // Stream full-resolution image binary for monograph creation
  app.get(
    '/api/drive/media/:fileId',
    requireAdminAuth,
    async (req: Request, res: Response) => {
      const fileId = validateDriveId(String(req.params.fileId || ''));
      if (!fileId) {
        res.status(400).json({ error: 'Invalid Google Drive file ID.' });
        return;
      }

      try {
        const accessToken = await getServiceAccountAccessToken();
        const isAllowed = await assertDriveItemWithinAllowedRoot(accessToken, fileId);
        if (!isAllowed) {
          res.status(403).json({
            error: 'Access denied: file is outside the allowed shared photo root.',
          });
          return;
        }

        const meta = await driveJsonFetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
            fileId
          )}?supportsAllDrives=true&fields=id,mimeType`,
          accessToken
        );

        if (!meta?.mimeType || !String(meta.mimeType).startsWith('image/')) {
          res.status(400).json({ error: 'Requested Drive file is not an image.' });
          return;
        }

        const mediaRes = await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
            fileId
          )}?alt=media&supportsAllDrives=true`,
          {
            headers: { Authorization: `Bearer ${accessToken}` },
          }
        );

        if (!mediaRes.ok) {
          res.status(mediaRes.status).json({ error: 'Failed to download Drive image media.' });
          return;
        }

        const buf = Buffer.from(await mediaRes.arrayBuffer());
        res.setHeader('Content-Type', mediaRes.headers.get('content-type') || meta.mimeType);
        res.setHeader('Cache-Control', 'private, max-age=300');
        res.send(buf);
      } catch (err: any) {
        res.status(500).json({ error: err?.message || 'Failed to download Drive image.' });
      }
    }
  );

  // Serve local data/photobooks.json cleanly in both dev & prod
  const dataDir = path.resolve(process.cwd(), 'data');
  if (fs.existsSync(dataDir)) {
    app.use('/data', express.static(dataDir));
  }

  const httpServer = http.createServer(app);

  // Mount Vite dev middleware in development, or serve built static dist/ in production
  if (!IS_PRODUCTION) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        hmr: process.env.DISABLE_HMR === 'true' ? false : { server: httpServer },
        ws: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT} (${IS_PRODUCTION ? 'production' : 'development'})`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
