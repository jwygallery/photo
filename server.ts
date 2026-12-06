import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';

const PORT = Number(process.env.PORT || 3000);
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const DRIVE_ID_REGEX = /^[a-zA-Z0-9_-]{5,128}$/;
const DEFAULT_PHOTO_FOLDER_NAME = '사진';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

// Ephemeral HMAC key fallback when SESSION_SECRET is not provided in environment
const SESSION_SIGNING_KEY =
  process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length >= 16
    ? process.env.SESSION_SECRET.trim()
    : crypto.randomBytes(32).toString('hex');

// One-time first-run claimed password hash (used ONLY when process.env.ADMIN_PASSWORD is unset)
interface ClaimedPasswordHash {
  salt: string;
  hashHex: string;
}
let claimedAdminPassword: ClaimedPasswordHash | null = null;

// In-memory login rate limiter per IP (10 failed attempts per 15-minute window)
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const loginAttemptsByIp = new Map<string, { count: number; resetAt: number }>();

function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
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
// Admin Password & Signed Bearer Session Token Helpers
// ============================================================================

function isEnvAdminPasswordConfigured(): boolean {
  return Boolean(process.env.ADMIN_PASSWORD && process.env.ADMIN_PASSWORD.trim().length > 0);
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
  if (claimedAdminPassword) {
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

function issueAdminSessionToken(): { token: string; expiresAt: number } {
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  const payload = base64UrlEncode(
    JSON.stringify({
      sub: 'curator-admin',
      iat: now,
      exp: expiresAt,
      nonce: crypto.randomBytes(12).toString('hex'),
    })
  );
  const sig = base64UrlEncode(
    crypto.createHmac('sha256', SESSION_SIGNING_KEY).update(payload).digest()
  );
  return { token: `${payload}.${sig}`, expiresAt };
}

function verifyAdminSessionToken(token: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return false;

  const expectedSig = base64UrlEncode(
    crypto.createHmac('sha256', SESSION_SIGNING_KEY).update(payloadB64).digest()
  );
  const a = Buffer.from(sigB64, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return false;
  }

  try {
    const parsed = JSON.parse(base64UrlDecode(payloadB64).toString('utf8')) as {
      sub?: string;
      exp?: number;
    };
    return parsed.sub === 'curator-admin' && typeof parsed.exp === 'number' && Date.now() < parsed.exp;
  } catch {
    return false;
  }
}

function extractBearerToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice('Bearer '.length).trim();
  return token || null;
}

function requireAdminAuth(req: Request, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  if (!token || !verifyAdminSessionToken(token)) {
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
      scope: 'https://www.googleapis.com/auth/drive',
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
      adminPasswordConfigured: isEnvAdminPasswordConfigured() || Boolean(claimedAdminPassword),
    });
  });

  // Public admin auth status (tells login modal whether first-run setup is needed)
  app.get('/api/admin/status', (_req: Request, res: Response) => {
    const envConfigured = isEnvAdminPasswordConfigured();
    const setupRequired = !envConfigured && !claimedAdminPassword;
    res.json({
      envConfigured,
      setupRequired,
      serviceAccountConfigured: Boolean(loadServiceAccountCredentials()),
    });
  });

  // One-time first-run password claim route (ONLY active when ADMIN_PASSWORD env is unset & not yet claimed)
  app.post('/api/admin/setup', (req: Request, res: Response) => {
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

    claimedAdminPassword = hashPasswordScrypt(password);
    const session = issueAdminSessionToken();
    res.json({
      token: session.token,
      expiresAt: session.expiresAt,
      setupClaimed: true,
    });
  });

  // Server-side admin password login
  app.post('/api/admin/login', (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (isRateLimited(ip)) {
      res.status(429).json({
        error: 'Too many login attempts. Please wait 15 minutes and try again.',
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
      res.status(401).json({ error: 'Incorrect password. Please try again.' });
      return;
    }

    clearLoginAttempts(ip);
    const session = issueAdminSessionToken();
    res.json({
      token: session.token,
      expiresAt: session.expiresAt,
    });
  });

  // Session verification endpoint
  app.get('/api/admin/session', requireAdminAuth, (_req: Request, res: Response) => {
    res.json({ authenticated: true });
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

  // Mount Vite dev middleware in development, or serve built static dist/ in production
  if (!IS_PRODUCTION) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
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

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT} (${IS_PRODUCTION ? 'production' : 'development'})`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
