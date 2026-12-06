import { GoogleDriveFile } from '../types/photobook.ts';
import { buildApiUrl, getAdminToken } from './adminAuth.ts';

export const RESTRICTED_ROOT_FOLDER_NAME = '사진';

export interface GoogleDriveFolder {
  id: string;
  name: string;
  createdTime?: string;
  modifiedTime?: string;
}

export interface ServiceAccountDriveStatus {
  configured: boolean;
  serviceAccountEmail: string | null;
  rootFolderIdConfigured: boolean;
}

export interface SharedDriveRootResponse {
  folders: GoogleDriveFolder[];
  rootFolder: GoogleDriveFolder | null;
}

export interface SharedFolderContentsResponse {
  folder: GoogleDriveFolder;
  subfolders: GoogleDriveFolder[];
  images: GoogleDriveFile[];
}

/**
 * Escapes single quotes and backslashes for Google Drive API `q` query literals.
 */
export function escapeDriveQueryLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Validates that a target folder stays strictly within the designated root photo folder tree.
 */
export function isFolderWithinRestrictedTree(
  folderId: string,
  rootFolderId: string | null,
  ancestorFolderIds: string[] = []
): boolean {
  if (!folderId || !rootFolderId) return false;
  if (folderId === rootFolderId) return true;
  return ancestorFolderIds.includes(rootFolderId);
}

/**
 * Parses a Google Drive folder ID from a folder share URL, drive URL, or raw ID.
 */
export function extractFolderId(input: string): string {
  const trimmed = input.trim();
  const match = trimmed.match(/folders\/([a-zA-Z0-9_-]+)/);
  if (match && match[1]) {
    return match[1];
  }
  const matchIdParam = trimmed.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (matchIdParam && matchIdParam[1]) {
    return matchIdParam[1];
  }
  return trimmed;
}

function getRequiredAdminAuthHeader(): Record<string, string> {
  const token = getAdminToken();
  if (!token) {
    throw new Error('Admin session expired. Please log in again.');
  }
  return {
    Authorization: `Bearer ${token}`,
  };
}

/**
 * Checks whether the backend Service Account is configured and returns its client_email.
 */
export async function fetchServiceAccountStatus(): Promise<ServiceAccountDriveStatus> {
  const res = await fetch(buildApiUrl('/api/drive/status'), {
    headers: {
      ...getRequiredAdminAuthHeader(),
      Accept: 'application/json',
    },
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `Failed to check Service Account status (${res.status}).`);
  }
  return data as ServiceAccountDriveStatus;
}

/**
 * Loads the shared root photo folder(s) visible to the Google Service Account.
 * Only folders explicitly shared with the Service Account's client_email appear here.
 */
export async function fetchSharedRootFolders(
  preferredName: string = RESTRICTED_ROOT_FOLDER_NAME
): Promise<SharedDriveRootResponse> {
  const url = buildApiUrl(`/api/drive/root?name=${encodeURIComponent(preferredName)}`);
  const res = await fetch(url, {
    headers: {
      ...getRequiredAdminAuthHeader(),
      Accept: 'application/json',
    },
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `Failed to load shared folders (${res.status}).`);
  }
  return data as SharedDriveRootResponse;
}

/**
 * Loads all subfolders and image files inside a shared folder (or any of its descendants).
 */
export async function fetchSharedFolderContents(
  folderId: string
): Promise<SharedFolderContentsResponse> {
  const url = buildApiUrl(`/api/drive/folders/${encodeURIComponent(folderId)}/contents`);
  const res = await fetch(url, {
    headers: {
      ...getRequiredAdminAuthHeader(),
      Accept: 'application/json',
    },
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `Failed to load folder contents (${res.status}).`);
  }
  return data as SharedFolderContentsResponse;
}

/**
 * Fetches an authenticated thumbnail preview via the Service Account proxy as a local Blob URL.
 */
export async function fetchDriveThumbnailBlobUrl(fileId: string): Promise<string> {
  const url = buildApiUrl(`/api/drive/thumbnail/${encodeURIComponent(fileId)}`);
  const res = await fetch(url, {
    headers: getRequiredAdminAuthHeader(),
  });

  if (!res.ok) {
    throw new Error(`Failed to load thumbnail (${res.status}).`);
  }

  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

/**
 * Fetches full-resolution image content via the Service Account proxy and converts it to a Data URL.
 */
export async function fetchDriveImageAsDataUrl(fileId: string): Promise<string> {
  const url = buildApiUrl(`/api/drive/media/${encodeURIComponent(fileId)}`);
  const res = await fetch(url, {
    headers: getRequiredAdminAuthHeader(),
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData?.error || `Failed to download Drive image (${res.status}).`);
  }

  const blob = await res.blob();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result as string);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

/**
 * Fetches full-resolution image content via the Service Account proxy as a Blob URL.
 */
export async function fetchDriveImageBlobUrl(fileId: string): Promise<string> {
  const url = buildApiUrl(`/api/drive/media/${encodeURIComponent(fileId)}`);
  const res = await fetch(url, {
    headers: getRequiredAdminAuthHeader(),
  });

  if (!res.ok) {
    throw new Error(`Failed to load Drive image media (${res.status}).`);
  }

  const blob = await res.blob();
  return URL.createObjectURL(blob);
}
