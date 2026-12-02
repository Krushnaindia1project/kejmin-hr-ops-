import {
  deleteObject,
  getBlob,
  getDownloadURL,
  ref,
  uploadBytes,
  uploadBytesResumable,
} from 'firebase/storage';
import { auth, storage } from '../firebase';
import {
  formatFileSize,
  getFileKindLabel,
  getInAppPreviewKind,
  InAppPreviewKind,
  inferMimeTypeFromFileName,
  isSafeHttpUrl,
} from './driveService';

export {
  formatFileSize,
  getFileKindLabel,
  getInAppPreviewKind,
  inferMimeTypeFromFileName,
  isSafeHttpUrl,
};
export type { InAppPreviewKind };

export type StorageSetupIssueCode = 'NOT_ENABLED' | 'UNAUTHORIZED' | 'UNAUTHENTICATED' | 'NETWORK';

export class FirebaseStorageSetupError extends Error {
  readonly code: StorageSetupIssueCode;

  constructor(code: StorageSetupIssueCode, message: string) {
    super(message);
    this.name = 'FirebaseStorageSetupError';
    this.code = code;
  }
}

export const SHARE_STORAGE_FOLDER = 'krushna kejmin project';

const SINGLE_SHOT_UPLOAD_LIMIT_BYTES = 8 * 1024 * 1024; // 8 MB -> 1 HTTP round-trip
const DIRECT_FETCH_TIMEOUT_MS = 60_000;
const SMALL_BLOB_DIRECT_SAVE_LIMIT_BYTES = 2 * 1024 * 1024; // <= 2 MB: instant CDN blob save
const MAX_CACHE_ENTRIES = 12;
const MAX_CACHE_FILE_BYTES = 25 * 1024 * 1024; // 25 MB per file
const MAX_CACHE_TOTAL_BYTES = 60 * 1024 * 1024; // 60 MB total in-memory RAM cache

interface CachedBlobEntry {
  blob: Blob;
  contentType: string;
  sizeBytes: number;
}

const blobCache = new Map<string, CachedBlobEntry>();
let totalCachedBytes = 0;
const inFlightFetches = new Map<string, Promise<{ blob: Blob; contentType: string }>>();

function evictOldestCacheEntry(): void {
  const oldestKey = blobCache.keys().next().value;
  if (!oldestKey) return;
  const entry = blobCache.get(oldestKey);
  blobCache.delete(oldestKey);
  if (entry) {
    totalCachedBytes = Math.max(0, totalCachedBytes - entry.sizeBytes);
  }
}

export function getCachedFileBlob(
  storagePath: string
): { blob: Blob; contentType: string } | null {
  if (!storagePath) return null;
  const hit = blobCache.get(storagePath);
  if (!hit) return null;
  // Refresh LRU recency
  blobCache.delete(storagePath);
  blobCache.set(storagePath, hit);
  return { blob: hit.blob, contentType: hit.contentType };
}

export function cacheFileBlob(storagePath: string, blob: Blob, contentType: string): void {
  if (!storagePath || !blob || blob.size <= 0 || blob.size > MAX_CACHE_FILE_BYTES) return;
  const existing = blobCache.get(storagePath);
  if (existing) {
    blobCache.delete(storagePath);
    totalCachedBytes = Math.max(0, totalCachedBytes - existing.sizeBytes);
  }
  while (
    blobCache.size >= MAX_CACHE_ENTRIES ||
    (totalCachedBytes + blob.size > MAX_CACHE_TOTAL_BYTES && blobCache.size > 0)
  ) {
    evictOldestCacheEntry();
  }
  if (totalCachedBytes + blob.size <= MAX_CACHE_TOTAL_BYTES) {
    blobCache.set(storagePath, {
      blob,
      contentType: contentType || blob.type || 'application/octet-stream',
      sizeBytes: blob.size,
    });
    totalCachedBytes += blob.size;
  }
}

export function invalidateCachedFileBlob(storagePath: string): void {
  if (!storagePath) return;
  const existing = blobCache.get(storagePath);
  if (existing) {
    blobCache.delete(storagePath);
    totalCachedBytes = Math.max(0, totalCachedBytes - existing.sizeBytes);
  }
}

export interface FirebaseStorageUploadResult {
  storagePath: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  downloadUrl: string;
}

export function isFirebaseStoragePath(id?: string | null): boolean {
  return (
    typeof id === 'string' &&
    (id.startsWith(`${SHARE_STORAGE_FOLDER}/`) || id.startsWith('sf/'))
  );
}

export function sanitizeStorageFileName(fileName?: string): string {
  return (fileName || '')
    .trim()
    .replace(/[\\/?#[\]*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .slice(0, 60);
}

export function buildShareStoragePath(fileId: string, fileName?: string): string {
  const cleanId = fileId.trim();
  if (!cleanId) {
    throw new Error('Invalid Share Folder file identifier.');
  }
  if (cleanId.startsWith(`${SHARE_STORAGE_FOLDER}/`) || cleanId.startsWith('sf/')) {
    return cleanId.slice(0, 128);
  }
  const safeName = sanitizeStorageFileName(fileName);
  const full = safeName
    ? `${SHARE_STORAGE_FOLDER}/${cleanId}_${safeName}`
    : `${SHARE_STORAGE_FOLDER}/${cleanId}`;
  return full.slice(0, 128);
}

export function getConfiguredStorageBucket(): string {
  return storage.app.options.storageBucket || 'gen-lang-client-0706998063.firebasestorage.app';
}

export function getConfiguredStorageFolderUri(): string {
  return `gs://${getConfiguredStorageBucket()}/${SHARE_STORAGE_FOLDER}`;
}

function translateStorageError(err: unknown, fallbackMessage: string): Error {
  if (err instanceof FirebaseStorageSetupError) return err;

  const rawCode =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code || '')
      : '';
  const serverResponse =
    typeof err === 'object' && err !== null && 'serverResponse' in err
      ? String((err as { serverResponse?: unknown }).serverResponse || '')
      : '';
  const rawMessage = err instanceof Error ? err.message : String(err || fallbackMessage);
  const combined = `${rawCode} ${rawMessage} ${serverResponse}`.toLowerCase();
  const folderUri = getConfiguredStorageFolderUri();

  if (
    rawCode === 'storage/unauthenticated' ||
    combined.includes('unauthenticated') ||
    !auth.currentUser
  ) {
    return new FirebaseStorageSetupError(
      'UNAUTHENTICATED',
      'Please sign in to KEJMIN OPS before accessing Firebase Storage.'
    );
  }

  if (
    rawCode === 'storage/bucket-not-found' ||
    rawCode === 'storage/project-not-found' ||
    combined.includes('does not exist') ||
    combined.includes('"code": 404') ||
    combined.includes('"code":404') ||
    (rawCode === 'storage/unknown' && combined.includes('not found'))
  ) {
    return new FirebaseStorageSetupError(
      'NOT_ENABLED',
      `Firebase Storage folder (${folderUri}) could not be reached. Verify Storage is enabled in Firebase Console and try again.`
    );
  }

  if (
    rawCode === 'storage/unauthorized' ||
    combined.includes('permission') ||
    combined.includes('403')
  ) {
    return new FirebaseStorageSetupError(
      'UNAUTHORIZED',
      `Firebase Storage rules blocked access to ${folderUri}. Publish the rules from storage.rules in Firebase Console -> Storage -> Rules to allow authenticated users.`
    );
  }

  if (rawCode === 'storage/canceled') {
    return new Error('Upload was cancelled.');
  }

  if (rawCode === 'storage/retry-limit-exceeded') {
    return new Error(
      'Network connection was interrupted for too long during transfer. Please check your connection and retry.'
    );
  }

  if (rawCode === 'storage/object-not-found') {
    return new Error('This file no longer exists in Firebase Storage.');
  }

  return new Error(rawMessage || fallbackMessage);
}

/**
 * Uploads any browser File or Blob directly to Firebase Storage:
 * - Files <= 8 MB use single-request `uploadBytes` (minimal round-trips)
 * - Larger files use chunked `uploadBytesResumable` with NO size limit
 */
export async function uploadFileToFirebaseStorage(params: {
  file: Blob | File;
  fileId: string;
  fileName?: string;
  mimeType?: string;
  onProgress?: (percent: number, bytesTransferred: number, totalBytes: number) => void;
}): Promise<FirebaseStorageUploadResult> {
  if (!auth.currentUser) {
    throw new FirebaseStorageSetupError(
      'UNAUTHENTICATED',
      'Please sign in first to upload files to Firebase Storage.'
    );
  }

  const resolvedName =
    (params.fileName || (params.file instanceof File ? params.file.name : '') || 'uploaded-file')
      .trim()
      .slice(0, 200) || 'uploaded-file';
  const resolvedMime = inferMimeTypeFromFileName(
    resolvedName,
    params.mimeType || params.file.type || 'application/octet-stream'
  );
  const storagePath = buildShareStoragePath(params.fileId, resolvedName);
  const storageRef = ref(storage, storagePath);
  const totalSize = params.file.size;
  const metadata = {
    contentType: resolvedMime,
    customMetadata: {
      originalName: resolvedName,
    },
  };

  let uploadedRef = storageRef;

  if (totalSize <= SINGLE_SHOT_UPLOAD_LIMIT_BYTES) {
    if (params.onProgress) {
      params.onProgress(20, Math.round(totalSize * 0.2), totalSize);
    }
    try {
      const snap = await uploadBytes(storageRef, params.file, metadata);
      uploadedRef = snap.ref;
      if (params.onProgress) {
        params.onProgress(95, totalSize, totalSize);
      }
    } catch (err) {
      throw translateStorageError(err, 'Failed to upload file to Firebase Storage.');
    }
  } else {
    const task = uploadBytesResumable(storageRef, params.file, metadata);

    await new Promise<void>((resolve, reject) => {
      task.on(
        'state_changed',
        (snapshot) => {
          if (!params.onProgress) return;
          const total = snapshot.totalBytes || totalSize || 1;
          const pct =
            total > 0
              ? Math.min(99, Math.max(1, Math.round((snapshot.bytesTransferred / total) * 100)))
              : 100;
          params.onProgress(pct, snapshot.bytesTransferred, snapshot.totalBytes || totalSize);
        },
        (err) => {
          reject(translateStorageError(err, 'Failed to upload file to Firebase Storage.'));
        },
        () => {
          resolve();
        }
      );
    });
    uploadedRef = task.snapshot.ref;
  }

  let downloadUrl = '';
  try {
    downloadUrl = await getDownloadURL(uploadedRef);
  } catch (err) {
    throw translateStorageError(err, 'Uploaded file, but could not generate Firebase download URL.');
  }

  if (params.onProgress) {
    params.onProgress(100, totalSize, totalSize);
  }

  // Warm the in-memory cache so opening/downloading right after upload is 0 ms
  cacheFileBlob(storagePath, params.file, resolvedMime);

  return {
    storagePath,
    name: resolvedName,
    mimeType: resolvedMime,
    sizeBytes: totalSize,
    downloadUrl,
  };
}

/**
 * Replaces / overwrites an existing object in Firebase Storage in-place with NO size limit.
 */
export async function replaceFirebaseStorageFile(params: {
  storagePath: string;
  content: Blob | File;
  fileName?: string;
  mimeType?: string;
  onProgress?: (percent: number, bytesTransferred: number, totalBytes: number) => void;
}): Promise<FirebaseStorageUploadResult> {
  invalidateCachedFileBlob(params.storagePath);
  return uploadFileToFirebaseStorage({
    file: params.content,
    fileId: params.storagePath,
    fileName: params.fileName,
    mimeType: params.mimeType,
    onProgress: params.onProgress,
  });
}

export const FIREBASE_STORAGE_RULES_TEXT = `rules_version = '2';

service firebase.storage {
  match /b/{bucket}/o {
    match /{baseFolder} {
      allow read, write: if request.auth != null
        && (baseFolder == 'krushna kejmin project' || baseFolder == 'sf');
    }
    match /{baseFolder}/{allPaths=**} {
      allow read, write: if request.auth != null
        && (baseFolder == 'krushna kejmin project' || baseFolder == 'sf');
    }
  }
}`;

function isFirebaseCdnUrl(url?: string): boolean {
  if (!isSafeHttpUrl(url)) return false;
  try {
    const parsed = new URL(url!.trim());
    return (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'firebasestorage.googleapis.com' ||
        parsed.hostname.endsWith('.firebasestorage.app') ||
        parsed.hostname === 'storage.googleapis.com')
    );
  } catch {
    return false;
  }
}

async function fetchDirectUrlWithTimeout(
  url: string,
  fallbackMimeType?: string,
  timeoutMs = DIRECT_FETCH_TIMEOUT_MS
): Promise<{ blob: Blob; contentType: string }> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      cache: 'default',
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    const blob = await res.blob();
    const contentType = (
      res.headers.get('content-type') ||
      blob.type ||
      fallbackMimeType ||
      'application/octet-stream'
    )
      .split(';')[0]
      .trim();
    return { blob, contentType };
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * Fast Blob retrieval:
 * 1. In-memory LRU RAM cache (0 ms)
 * 2. Deduplicated in-flight request
 * 3. Direct Firebase CDN tokenized URL fetch (zero `getIdToken`, zero CORS preflight, zero 120s SDK retry loop)
 * 4. Fresh `getDownloadURL` / authenticated `getBlob` fallback if direct URL is missing or stale
 */
export async function fetchFirebaseStorageBlob(params: {
  storagePath: string;
  downloadUrl?: string;
  mimeType?: string;
}): Promise<{ blob: Blob; contentType: string }> {
  if (!auth.currentUser) {
    throw new FirebaseStorageSetupError(
      'UNAUTHENTICATED',
      'Please sign in first to view files from Firebase Storage.'
    );
  }

  const cleanPath = buildShareStoragePath(params.storagePath);
  const cached = getCachedFileBlob(cleanPath);
  if (cached) {
    return cached;
  }

  const existingInFlight = inFlightFetches.get(cleanPath);
  if (existingInFlight) {
    return existingInFlight;
  }

  const runFetch = async (): Promise<{ blob: Blob; contentType: string }> => {
    const directUrl = isFirebaseCdnUrl(params.downloadUrl) ? params.downloadUrl!.trim() : '';

    if (directUrl) {
      try {
        const result = await fetchDirectUrlWithTimeout(directUrl, params.mimeType);
        cacheFileBlob(cleanPath, result.blob, result.contentType);
        return result;
      } catch (directErr) {
        const status = (directErr as { status?: number })?.status;
        if (status === 404) {
          throw new Error('This file no longer exists in Firebase Storage.');
        }
        // Fall through to SDK refresh/getBlob fallback
      }
    }

    const storageRef = ref(storage, cleanPath);

    try {
      const freshUrl = await getDownloadURL(storageRef);
      if (freshUrl && freshUrl !== directUrl && isFirebaseCdnUrl(freshUrl)) {
        const result = await fetchDirectUrlWithTimeout(freshUrl, params.mimeType);
        cacheFileBlob(cleanPath, result.blob, result.contentType);
        return result;
      }
    } catch {
      // Fall through to authenticated getBlob
    }

    try {
      await auth.currentUser?.getIdToken().catch(() => {});
      const blob = await getBlob(storageRef);
      const contentType = (
        blob.type ||
        params.mimeType ||
        'application/octet-stream'
      )
        .split(';')[0]
        .trim();
      cacheFileBlob(cleanPath, blob, contentType);
      return { blob, contentType };
    } catch (sdkErr) {
      throw translateStorageError(sdkErr, 'Could not load file from Firebase Storage.');
    }
  };

  const promise = runFetch().finally(() => {
    inFlightFetches.delete(cleanPath);
  });
  inFlightFetches.set(cleanPath, promise);
  return promise;
}

/**
 * Silent best-effort hover prefetch for small/medium Share Folder files.
 */
export async function prefetchFirebaseStorageFile(params: {
  storagePath: string;
  downloadUrl?: string;
  mimeType?: string;
  sizeBytes?: number;
}): Promise<void> {
  if (!auth.currentUser || !isFirebaseStoragePath(params.storagePath)) return;
  if (typeof params.sizeBytes === 'number' && params.sizeBytes > 15 * 1024 * 1024) return;
  if (getCachedFileBlob(params.storagePath)) return;
  try {
    await fetchFirebaseStorageBlob({
      storagePath: params.storagePath,
      downloadUrl: params.downloadUrl,
      mimeType: params.mimeType,
    });
  } catch {
    // Silent background optimization
  }
}

function triggerBrowserAnchorDownload(
  href: string,
  fileName: string,
  openInNewTab = false
): void {
  const a = document.createElement('a');
  a.href = href;
  a.download = fileName || 'download';
  if (openInNewTab) {
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
  }
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

async function requestShareDownloadTicket(params: {
  url: string;
  fileName: string;
  mimeType?: string;
}): Promise<string> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new FirebaseStorageSetupError(
      'UNAUTHENTICATED',
      'Please sign in first to download files from Firebase Storage.'
    );
  }
  const idToken = await currentUser.getIdToken();
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch('/api/share/download-ticket', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        url: params.url,
        fileName: params.fileName || 'download',
        mimeType: params.mimeType || 'application/octet-stream',
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const payload = (await res.json()) as { downloadPath?: unknown };
    if (
      typeof payload.downloadPath !== 'string' ||
      !payload.downloadPath.startsWith('/api/share/download/')
    ) {
      throw new Error('Invalid download ticket response.');
    }
    return payload.downloadPath;
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * Triggers an instant in-app browser download directly from Firebase Storage.
 * - Cached files: 0 ms instant save from RAM cache
 * - Small files (<= 2 MB): instant CDN Blob save (~50 ms)
 * - Larger files (> 2 MB or unknown size): immediate native browser stream via
 *   same-origin /api/share/download/:ticket (starts in <100 ms, full line speed, zero JS RAM buffering)
 */
export async function downloadFirebaseStorageFile(params: {
  storagePath: string;
  downloadUrl?: string;
  fileName: string;
  mimeType?: string;
  sizeBytes?: number;
}): Promise<void> {
  if (!auth.currentUser) {
    throw new FirebaseStorageSetupError(
      'UNAUTHENTICATED',
      'Please sign in first to download files from Firebase Storage.'
    );
  }

  const cleanPath = buildShareStoragePath(params.storagePath);
  const safeFileName = params.fileName || 'download';

  // 1. Instant 0 ms save if already cached in RAM (e.g. just uploaded or previewed)
  const cached = getCachedFileBlob(cleanPath);
  if (cached) {
    const objectUrl = URL.createObjectURL(cached.blob);
    try {
      triggerBrowserAnchorDownload(objectUrl, safeFileName);
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 15_000);
    }
    return;
  }

  const isSmallFile =
    typeof params.sizeBytes === 'number' &&
    params.sizeBytes > 0 &&
    params.sizeBytes <= SMALL_BLOB_DIRECT_SAVE_LIMIT_BYTES;

  // 2. For larger files (> 2 MB or unknown size), start native streaming download immediately
  if (!isSmallFile) {
    let url = isFirebaseCdnUrl(params.downloadUrl) ? params.downloadUrl!.trim() : '';
    if (!url) {
      try {
        url = await getDownloadURL(ref(storage, cleanPath));
      } catch (err) {
        throw translateStorageError(err, 'Could not start file download from Firebase Storage.');
      }
    }

    try {
      const downloadPath = await requestShareDownloadTicket({
        url,
        fileName: safeFileName,
        mimeType: params.mimeType,
      });
      triggerBrowserAnchorDownload(downloadPath, safeFileName, false);
      return;
    } catch {
      // Fallback below if ticket creation fails
      if (typeof params.sizeBytes === 'number' && params.sizeBytes > 100 * 1024 * 1024) {
        triggerBrowserAnchorDownload(url, safeFileName, true);
        return;
      }
    }
  }

  // 3. Small files (<= 2 MB) or fallback: fetch Blob (generous timeout) and save cleanly
  const { blob } = await fetchFirebaseStorageBlob({
    storagePath: cleanPath,
    downloadUrl: params.downloadUrl,
    mimeType: params.mimeType,
  });

  const objectUrl = URL.createObjectURL(blob);
  try {
    triggerBrowserAnchorDownload(objectUrl, safeFileName);
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 15_000);
  }
}

/**
 * Deletes an object from Firebase Storage (ignores missing object if already cleaned up).
 */
export async function deleteFirebaseStorageFile(storagePath: string): Promise<void> {
  invalidateCachedFileBlob(storagePath);
  if (!isFirebaseStoragePath(storagePath)) return;
  const storageRef = ref(storage, storagePath);
  try {
    await deleteObject(storageRef);
  } catch (err: unknown) {
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code || '')
        : '';
    if (code === 'storage/object-not-found') {
      return;
    }
    throw translateStorageError(err, 'Could not delete file from Firebase Storage.');
  }
}
