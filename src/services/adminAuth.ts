/**
 * Client-side admin session management.
 * Keeps the server-issued Bearer session token strictly in JS memory
 * (never in localStorage or sessionStorage).
 */

let inMemoryAdminToken: string | null = null;
let inMemoryTokenExpiresAt = 0;
let inMemoryTotpEnvConfigured = true;

export interface AdminAuthStatus {
  envConfigured: boolean;
  setupRequired: boolean;
  productionConfigMissing?: boolean;
  totpConfigured: boolean;
  totpEnvConfigured: boolean;
  serviceAccountConfigured: boolean;
}

export type AdminAuthStepResult =
  | { status: 'authenticated'; totpEnvConfigured: boolean }
  | {
      status: 'otp_setup_required';
      otpSetupToken: string;
      otpauthUri: string;
      secret: string;
      expiresAt: number;
    };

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

export function isTotpPersistedInServerEnv(): boolean {
  return inMemoryTotpEnvConfigured;
}

export function clearAdminSession(): void {
  inMemoryAdminToken = null;
  inMemoryTokenExpiresAt = 0;
}

export async function logoutAdminSession(): Promise<void> {
  const token = getAdminToken();
  clearAdminSession();
  if (!token) return;
  try {
    await fetch(buildApiUrl('/api/admin/logout'), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    });
  } catch {
    // Token already cleared locally; ignore transient network error on logout
  }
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

export async function setupInitialAdminPassword(
  password: string,
  otpCode?: string
): Promise<AdminAuthStepResult> {
  const res = await fetch(buildApiUrl('/api/admin/setup'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ password, ...(otpCode ? { otpCode } : {}) }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `Initial admin setup failed (${res.status}).`);
  }

  if (data?.requiresOtpSetup && data?.otpSetupToken && data?.otpauthUri && data?.secret) {
    return {
      status: 'otp_setup_required',
      otpSetupToken: String(data.otpSetupToken),
      otpauthUri: String(data.otpauthUri),
      secret: String(data.secret),
      expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : Date.now() + 10 * 60 * 1000,
    };
  }

  if (!data?.token) {
    throw new Error('Authentication server did not return a session token.');
  }

  inMemoryAdminToken = String(data.token);
  inMemoryTokenExpiresAt =
    typeof data.expiresAt === 'number' ? data.expiresAt : Date.now() + 12 * 60 * 60 * 1000;
  inMemoryTotpEnvConfigured = Boolean(data.totpEnvConfigured);

  return {
    status: 'authenticated',
    totpEnvConfigured: inMemoryTotpEnvConfigured,
  };
}

export async function loginAdminWithPassword(
  password: string,
  otpCode?: string
): Promise<AdminAuthStepResult> {
  const res = await fetch(buildApiUrl('/api/admin/login'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ password, ...(otpCode ? { otpCode } : {}) }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `Login failed (${res.status}).`);
  }

  if (data?.requiresOtpSetup && data?.otpSetupToken && data?.otpauthUri && data?.secret) {
    return {
      status: 'otp_setup_required',
      otpSetupToken: String(data.otpSetupToken),
      otpauthUri: String(data.otpauthUri),
      secret: String(data.secret),
      expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : Date.now() + 10 * 60 * 1000,
    };
  }

  if (!data?.token) {
    throw new Error('Login failed: server did not return a session token.');
  }

  inMemoryAdminToken = String(data.token);
  inMemoryTokenExpiresAt =
    typeof data.expiresAt === 'number' ? data.expiresAt : Date.now() + 12 * 60 * 60 * 1000;
  inMemoryTotpEnvConfigured = Boolean(data.totpEnvConfigured);

  return {
    status: 'authenticated',
    totpEnvConfigured: inMemoryTotpEnvConfigured,
  };
}

export async function confirmGoogleOtpEnrollment(
  otpSetupToken: string,
  otpCode: string
): Promise<{ totpEnvConfigured: boolean }> {
  const res = await fetch(buildApiUrl('/api/admin/otp/confirm'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${otpSetupToken}`,
      Accept: 'application/json',
    },
    body: JSON.stringify({ otpCode }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.token) {
    throw new Error(data?.error || `Google OTP verification failed (${res.status}).`);
  }

  inMemoryAdminToken = String(data.token);
  inMemoryTokenExpiresAt =
    typeof data.expiresAt === 'number' ? data.expiresAt : Date.now() + 12 * 60 * 60 * 1000;
  inMemoryTotpEnvConfigured = Boolean(data.totpEnvConfigured);

  return { totpEnvConfigured: inMemoryTotpEnvConfigured };
}
