/**
 * Client-side admin session management.
 * Keeps the server-issued Bearer session token strictly in JS memory
 * (never in localStorage or sessionStorage).
 */

let inMemoryAdminToken: string | null = null;
let inMemoryTokenExpiresAt = 0;

export interface AdminAuthStatus {
  envConfigured: boolean;
  setupRequired: boolean;
  serviceAccountConfigured: boolean;
}

/**
 * Resolves the backend API base URL.
 * - Same-origin (`''`) on Cloud Run / AI Studio preview
 * - Configured `VITE_API_BASE_URL` when hosted statically on GitHub Pages
 */
export function getApiBaseUrl(): string {
  const envBase = ((import.meta as any).env?.VITE_API_BASE_URL || '').trim();
  if (!envBase) return '';
  return envBase.replace(/\/+$/, '');
}

export function buildApiUrl(apiPath: string): string {
  const normalizedPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
  return `${getApiBaseUrl()}${normalizedPath}`;
}

export function getAdminToken(): string | null {
  if (!inMemoryAdminToken) return null;
  if (inMemoryTokenExpiresAt && Date.now() >= inMemoryTokenExpiresAt) {
    inMemoryAdminToken = null;
    inMemoryTokenExpiresAt = 0;
    return null;
  }
  return inMemoryAdminToken;
}

export function isAdminAuthenticated(): boolean {
  return Boolean(getAdminToken());
}

export function clearAdminSession(): void {
  inMemoryAdminToken = null;
  inMemoryTokenExpiresAt = 0;
}

export async function fetchAdminAuthStatus(): Promise<AdminAuthStatus> {
  const res = await fetch(buildApiUrl('/api/admin/status'), {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });

  if (!res.ok) {
    throw new Error(`Authentication server unavailable (${res.status}).`);
  }

  return (await res.json()) as AdminAuthStatus;
}

export async function setupInitialAdminPassword(password: string): Promise<void> {
  const res = await fetch(buildApiUrl('/api/admin/setup'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ password }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.token) {
    throw new Error(data?.error || `Initial admin setup failed (${res.status}).`);
  }

  inMemoryAdminToken = String(data.token);
  inMemoryTokenExpiresAt = typeof data.expiresAt === 'number' ? data.expiresAt : Date.now() + 12 * 60 * 60 * 1000;
}

export async function loginAdminWithPassword(password: string): Promise<void> {
  const res = await fetch(buildApiUrl('/api/admin/login'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ password }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.token) {
    throw new Error(data?.error || `Login failed (${res.status}).`);
  }

  inMemoryAdminToken = String(data.token);
  inMemoryTokenExpiresAt = typeof data.expiresAt === 'number' ? data.expiresAt : Date.now() + 12 * 60 * 60 * 1000;
}
