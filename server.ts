import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import dotenv from 'dotenv';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import nodemailer from 'nodemailer';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import {
  disconnectWhatsAppSession,
  ensureWhatsAppConnect,
  getServerWhatsAppState,
  initWhatsAppBridge,
  sendServerWhatsAppMessage,
} from './server/whatsappBridge.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface FirebaseAppletConfig {
  projectId: string;
  apiKey: string;
  firestoreDatabaseId?: string;
}

const firebaseConfigPath = path.resolve(__dirname, 'firebase-applet-config.json');
const firebaseConfig = JSON.parse(
  fs.readFileSync(firebaseConfigPath, 'utf8')
) as FirebaseAppletConfig;

const FIREBASE_PROJECT_ID = firebaseConfig.projectId;
const FIREBASE_API_KEY = firebaseConfig.apiKey;
const FIRESTORE_DATABASE_ID =
  firebaseConfig.firestoreDatabaseId || 'ai-studio-864da643-fbf0-4e48-b140-7c8b27d53828';
const BOOTSTRAP_ADMIN_EMAIL = 'krushna.hka2@gmail.com';

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const ROOT_FOLDER_NAME = 'KEJMIN OPS Shared Folder';
const RESUMABLE_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MiB per chunk (multiple of 256 KiB for Google Drive resumable API)
const MAX_CHUNK_BODY_BYTES = 16 * 1024 * 1024; // Safety bound per single HTTP chunk request
const LEGACY_SINGLE_UPLOAD_BYTES = 50 * 1024 * 1024;
const UPLOAD_SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours for huge multi-GB / TB uploads

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{5,128}$/;
const SAFE_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const SAFE_SESSION_ID_RE = /^[a-f0-9]{16,96}$/;

function inferMimeFromFileName(fileName: string): string {
  const clean = (fileName || '').trim();
  const ext = clean.includes('.') ? clean.split('.').pop()?.toLowerCase() || '' : '';
  switch (ext) {
    case 'jpg':
    case 'jpeg':
    case 'jfif':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'bmp':
      return 'image/bmp';
    case 'svg':
      return 'image/svg+xml';
    case 'ico':
      return 'image/x-icon';
    case 'pdf':
      return 'application/pdf';
    case 'xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    case 'xlsm':
      return 'application/vnd.ms-excel.sheet.macroEnabled.12';
    case 'xlsb':
      return 'application/vnd.ms-excel.sheet.binary.macroEnabled.12';
    case 'xls':
      return 'application/vnd.ms-excel';
    case 'docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case 'doc':
      return 'application/msword';
    case 'pptx':
      return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    case 'ppt':
      return 'application/vnd.ms-powerpoint';
    case 'csv':
      return 'text/csv';
    case 'txt':
    case 'log':
    case 'md':
    case 'ini':
    case 'sql':
    case 'yml':
    case 'yaml':
      return 'text/plain';
    case 'json':
      return 'application/json';
    case 'xml':
      return 'application/xml';
    case 'html':
    case 'htm':
      return 'text/html';
    case 'mp4':
      return 'video/mp4';
    case 'webm':
      return 'video/webm';
    case 'mov':
      return 'video/quicktime';
    case 'mp3':
      return 'audio/mpeg';
    case 'wav':
      return 'audio/wav';
    case 'ogg':
      return 'audio/ogg';
    case 'm4a':
      return 'audio/mp4';
    case 'zip':
      return 'application/zip';
    default:
      return 'application/octet-stream';
  }
}

interface ResumableUploadSession {
  uploadUrl?: string;
  vaultTempPath?: string;
  vaultTargetId?: string;
  storageMode: 'drive' | 'vault';
  uid: string;
  mode: 'create' | 'replace';
  fileName: string;
  mimeType: string;
  totalSize: number;
  parentDriveId?: string;
  description?: string;
  driveFileId?: string;
  createdAt: number;
  lastActivityAt: number;
}

const resumableUploadSessions = new Map<string, ResumableUploadSession>();

function pruneStaleUploadSessions(): void {
  const cutoff = Date.now() - UPLOAD_SESSION_TTL_MS;
  for (const [sid, session] of resumableUploadSessions.entries()) {
    if (session.lastActivityAt < cutoff) {
      if (session.vaultTempPath) {
        fs.promises.unlink(session.vaultTempPath).catch(() => {});
      }
      resumableUploadSessions.delete(sid);
    }
  }
}

interface VerifiedFirebaseUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  displayName: string;
}

interface AuthedRequest extends Request {
  fbUser?: VerifiedFirebaseUser;
  fbIdToken?: string;
}

interface CompanyDriveSession {
  accessToken: string;
  expiresAt: number;
  connectedByEmail: string;
  connectedByName: string;
  connectedAt: string;
  rootFolderId: string;
  rootFolderUrl: string;
}

interface EnvTokenCache {
  accessToken: string;
  expiresAt: number;
  rootFolderId: string;
  rootFolderUrl: string;
  accountEmail: string;
}

interface PersistedDriveState {
  session: CompanyDriveSession | null;
  manuallyDisconnected: boolean;
  lastConnectedEmail: string | null;
  hasConnectedOnce?: boolean;
  lastConnectedByName?: string | null;
  lastConnectedAt?: string | null;
  lastRootFolderId?: string | null;
  lastRootFolderUrl?: string | null;
}

interface PendingDriveFolder {
  virtualFolderId: string;
  name: string;
  parentId: string;
}

interface PendingDriveFileOp {
  vaultId: string;
  fileName: string;
  mimeType: string;
  parentId: string;
  description: string;
  sizeBytes: number;
  mode: 'create' | 'replace';
  targetDriveId?: string;
}

interface VaultMetaState {
  idAliases: Record<string, string>;
  pendingFolders: PendingDriveFolder[];
  pendingQueue: PendingDriveFileOp[];
}

const VAULT_MAX_MIRROR_BYTES = 100 * 1024 * 1024;
const DRIVE_STATE_DIR = path.resolve(__dirname, '.data');
const VAULT_FILES_DIR = path.join(DRIVE_STATE_DIR, 'vault-files');
const VAULT_META_FILE = path.join(DRIVE_STATE_DIR, 'vault-meta.enc');
const DRIVE_STATE_FILE = path.join(DRIVE_STATE_DIR, 'company-drive-session.enc');
const MAIL_STATE_FILE = path.join(DRIVE_STATE_DIR, 'company-mail-session.enc');
const MAIL_DRAFTS_VAULT_FILE = path.join(DRIVE_STATE_DIR, 'mail-drafts-vault.enc');
const LOGIN_VERSIONS_FILE = path.join(DRIVE_STATE_DIR, 'login-versions.enc');
const DRIVE_STATE_KEY = crypto.scryptSync(
  `${FIREBASE_PROJECT_ID}:${FIREBASE_API_KEY}:${FIRESTORE_DATABASE_ID}`,
  'kejmin-company-drive-v1',
  32
);

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const SAFE_GMAIL_ID_RE = /^[a-zA-Z0-9_-]{3,240}$/;
const SAFE_MAIL_RECORD_ID_RE = /^[a-zA-Z0-9_.:@-]{1,240}$/;
const SAFE_MAIL_STORAGE_PATH_RE = /^sf\/mail_attachments\/[a-zA-Z0-9_./-]{1,300}$/;
const SAFE_MIME_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
const SAFE_INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

function validateFirebaseStorageDownloadUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (host === 'firebasestorage.googleapis.com') {
      return parsed.pathname.startsWith('/v0/b/') ? parsed.toString() : null;
    }
    if (host === 'storage.googleapis.com') {
      return parsed.pathname.length > 1 ? parsed.toString() : null;
    }
    if (/^[a-z0-9-]+\.firebasestorage\.app$/.test(host)) {
      return parsed.pathname.length > 1 ? parsed.toString() : null;
    }
    return null;
  } catch {
    return null;
  }
}

const SAFE_EMP_ID_RE = /^[a-z0-9._]{3,20}$/;

function toSafeDocId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\./g, '__')
    .replace(/[^a-z0-9_-]/g, '_')
    .slice(0, 120);
}

// Tracks latest active loginVersion per employee docId (persisted encrypted on disk & synced by Admins)
const loginVersions = new Map<string, number>();

// Lightweight IP rate limiter for /api/auth/login-slot (60 requests per 60s per IP)
const loginSlotRateLimit = new Map<string, { count: number; resetAt: number }>();

function checkLoginSlotRateLimit(ip: string): boolean {
  const now = Date.now();
  if (loginSlotRateLimit.size > 2000) {
    for (const [k, v] of loginSlotRateLimit.entries()) {
      if (v.resetAt <= now) loginSlotRateLimit.delete(k);
    }
  }
  const entry = loginSlotRateLimit.get(ip);
  if (!entry || entry.resetAt <= now) {
    loginSlotRateLimit.set(ip, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (entry.count >= 60) return false;
  entry.count += 1;
  return true;
}

function saveLoginVersions(): void {
  try {
    fs.mkdirSync(DRIVE_STATE_DIR, { recursive: true, mode: 0o700 });
    const obj: Record<string, number> = {};
    for (const [k, v] of loginVersions.entries()) {
      obj[k] = v;
    }
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', DRIVE_STATE_KEY, iv);
    const plaintext = Buffer.from(JSON.stringify(obj), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    fs.writeFileSync(LOGIN_VERSIONS_FILE, Buffer.concat([iv, tag, encrypted]), { mode: 0o600 });
  } catch {
    // Non-fatal if filesystem is read-only
  }
}

function loadLoginVersions(): void {
  try {
    if (!fs.existsSync(LOGIN_VERSIONS_FILE)) return;
    const raw = fs.readFileSync(LOGIN_VERSIONS_FILE);
    if (raw.length < 29) return;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const encrypted = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', DRIVE_STATE_KEY, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(decrypted) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [docId, version] of Object.entries(parsed)) {
        if (
          SAFE_DOC_ID_RE.test(docId) &&
          typeof version === 'number' &&
          Number.isInteger(version) &&
          version >= 1 &&
          version <= 9999
        ) {
          loginVersions.set(docId, version);
        }
      }
    }
  } catch {
    // Ignore corrupt state file
  }
}

loadLoginVersions();

// Shared company Google Drive state (encrypted on server disk so it survives server restarts; never sent to browsers)
let companyDriveSession: CompanyDriveSession | null = null;
let driveManuallyDisconnected = false;
let hasConnectedDriveOnce = false;
let lastConnectedDriveEmail: string | null = null;
let lastConnectedDriveName: string | null = null;
let lastConnectedDriveAt: string | null = null;
let lastRootFolderId: string | null = null;
let lastRootFolderUrl: string | null = null;
let envDriveTokenCache: EnvTokenCache | null = null;
let envSecretsFailed = false;
let refreshTokenEnvFailed = false;
let serviceAccountEnvFailed = false;
let isFlushingDriveQueue = false;

const vaultMeta: VaultMetaState = {
  idAliases: {},
  pendingFolders: [],
  pendingQueue: [],
};

function getSafeVaultFilePath(itemId: string): string | null {
  if (!SAFE_ID_RE.test(itemId)) return null;
  const resolved = path.resolve(VAULT_FILES_DIR, `${itemId}.bin`);
  const basePrefix = VAULT_FILES_DIR + path.sep;
  if (!resolved.startsWith(basePrefix)) return null;
  return resolved;
}

function getSafeVaultTempPath(sessionId: string): string | null {
  if (!SAFE_SESSION_ID_RE.test(sessionId)) return null;
  const resolved = path.resolve(VAULT_FILES_DIR, `tmp_${sessionId}.part`);
  const basePrefix = VAULT_FILES_DIR + path.sep;
  if (!resolved.startsWith(basePrefix)) return null;
  return resolved;
}

function resolveDriveId(rawId: string): string {
  let cursor = rawId;
  const seen = new Set<string>();
  while (cursor && vaultMeta.idAliases[cursor] && !seen.has(cursor)) {
    seen.add(cursor);
    cursor = vaultMeta.idAliases[cursor];
  }
  return cursor;
}

function findExistingVaultFilePath(driveFileId: string): string | null {
  const candidates = [resolveDriveId(driveFileId), driveFileId];
  for (const id of candidates) {
    const p = getSafeVaultFilePath(id);
    if (p && fs.existsSync(p)) {
      return p;
    }
  }
  return null;
}

function saveVaultMeta(): void {
  try {
    fs.mkdirSync(DRIVE_STATE_DIR, { recursive: true, mode: 0o700 });
    fs.mkdirSync(VAULT_FILES_DIR, { recursive: true, mode: 0o700 });
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', DRIVE_STATE_KEY, iv);
    const plaintext = Buffer.from(JSON.stringify(vaultMeta), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    fs.writeFileSync(VAULT_META_FILE, Buffer.concat([iv, tag, encrypted]), { mode: 0o600 });
  } catch {
    // Non-fatal if filesystem is read-only
  }
}

function loadVaultMeta(): void {
  try {
    fs.mkdirSync(VAULT_FILES_DIR, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(VAULT_META_FILE)) return;
    const raw = fs.readFileSync(VAULT_META_FILE);
    if (raw.length < 29) return;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const encrypted = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', DRIVE_STATE_KEY, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(decrypted) as Partial<VaultMetaState>;
    if (parsed.idAliases && typeof parsed.idAliases === 'object') {
      for (const [k, v] of Object.entries(parsed.idAliases)) {
        if (SAFE_ID_RE.test(k) && typeof v === 'string' && SAFE_ID_RE.test(v)) {
          vaultMeta.idAliases[k] = v;
        }
      }
    }
    if (Array.isArray(parsed.pendingFolders)) {
      vaultMeta.pendingFolders = parsed.pendingFolders.filter(
        (f) => f && SAFE_ID_RE.test(f.virtualFolderId) && typeof f.name === 'string'
      );
    }
    if (Array.isArray(parsed.pendingQueue)) {
      vaultMeta.pendingQueue = parsed.pendingQueue.filter(
        (item) => item && SAFE_ID_RE.test(item.vaultId) && typeof item.fileName === 'string'
      );
    }
  } catch {
    // Ignore corrupt metadata
  }
}

loadVaultMeta();

function savePersistedDriveState(): void {
  try {
    fs.mkdirSync(DRIVE_STATE_DIR, { recursive: true, mode: 0o700 });
    const payload: PersistedDriveState = {
      session: companyDriveSession,
      manuallyDisconnected: driveManuallyDisconnected,
      lastConnectedEmail: lastConnectedDriveEmail,
      hasConnectedOnce: hasConnectedDriveOnce,
      lastConnectedByName: lastConnectedDriveName,
      lastConnectedAt: lastConnectedDriveAt,
      lastRootFolderId,
      lastRootFolderUrl,
    };
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', DRIVE_STATE_KEY, iv);
    const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const out = Buffer.concat([iv, tag, encrypted]);
    fs.writeFileSync(DRIVE_STATE_FILE, out, { mode: 0o600 });
  } catch {
    // Non-fatal if filesystem is read-only; in-memory session continues to work
  }
}

function loadPersistedDriveState(): void {
  try {
    if (!fs.existsSync(DRIVE_STATE_FILE)) return;
    const raw = fs.readFileSync(DRIVE_STATE_FILE);
    if (raw.length < 29) return;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const encrypted = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', DRIVE_STATE_KEY, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString(
      'utf8'
    );
    const parsed = JSON.parse(decrypted) as Partial<PersistedDriveState>;
    driveManuallyDisconnected = Boolean(parsed.manuallyDisconnected);
    hasConnectedDriveOnce = Boolean(parsed.hasConnectedOnce);
    lastConnectedDriveEmail =
      typeof parsed.lastConnectedEmail === 'string' && parsed.lastConnectedEmail.trim()
        ? parsed.lastConnectedEmail.trim()
        : null;
    lastConnectedDriveName =
      typeof parsed.lastConnectedByName === 'string' && parsed.lastConnectedByName.trim()
        ? parsed.lastConnectedByName.trim()
        : null;
    lastConnectedDriveAt =
      typeof parsed.lastConnectedAt === 'string' && parsed.lastConnectedAt.trim()
        ? parsed.lastConnectedAt.trim()
        : null;
    lastRootFolderId =
      typeof parsed.lastRootFolderId === 'string' && SAFE_ID_RE.test(parsed.lastRootFolderId)
        ? parsed.lastRootFolderId
        : null;
    lastRootFolderUrl =
      typeof parsed.lastRootFolderUrl === 'string' && parsed.lastRootFolderUrl.trim()
        ? parsed.lastRootFolderUrl.trim()
        : null;

    if (!driveManuallyDisconnected && parsed.session && typeof parsed.session.accessToken === 'string') {
      hasConnectedDriveOnce = true;
      lastConnectedDriveName = parsed.session.connectedByName || lastConnectedDriveName;
      lastConnectedDriveAt = parsed.session.connectedAt || lastConnectedDriveAt;
      lastRootFolderId = parsed.session.rootFolderId || lastRootFolderId;
      lastRootFolderUrl = parsed.session.rootFolderUrl || lastRootFolderUrl;
      if (
        typeof parsed.session.expiresAt === 'number' &&
        parsed.session.expiresAt > Date.now() + 10_000
      ) {
        companyDriveSession = parsed.session;
      }
    }
  } catch {
    // Ignore corrupt or incompatible state file
  }
}

loadPersistedDriveState();

// ===== Shared Official Company Gmail State & Encrypted Drafts Vault =====

interface CompanyMailSession {
  accessToken: string;
  expiresAt: number;
  accountEmail: string;
  connectedByName: string;
  connectedAt: string;
  scopes: string[];
}

interface CompanyMailAppPasswordConfig {
  email: string;
  appPassword: string;
  connectedByName: string;
  connectedAt: string;
}

interface EnvMailTokenCache {
  accessToken: string;
  expiresAt: number;
  accountEmail: string;
}

interface PersistedMailState {
  session: CompanyMailSession | null;
  appPasswordConfig?: CompanyMailAppPasswordConfig | null;
  manuallyDisconnected: boolean;
  lastConnectedEmail: string | null;
  hasConnectedOnce: boolean;
  lastConnectedByName: string | null;
  lastConnectedAt: string | null;
  lastSyncAt: string | null;
  grantedScopes: string[];
  deletedMailIds?: string[];
  extraAttachments?: Record<string, ServerMailAttachmentDetail[]>;
  removedAttachmentKeys?: Record<string, string[]>;
}

export interface ServerMailAttachmentDetail {
  id?: string;
  filename: string;
  mimeType?: string;
  sizeBytes?: number;
  attachmentId?: string;
  messageId?: string;
  contentId?: string;
  inline?: boolean;
  url?: string;
  storagePath?: string;
  uploadedBy?: string;
  uploadedAt?: string;
  dataUrl?: string;
}

export interface ServerGmailDraftRecord {
  id: string;
  sender: string;
  senderName: string;
  senderEmail?: string;
  recipient?: string;
  to?: string;
  cc?: string;
  subject: string;
  receivedAt: string;
  bodySnippet: string;
  rawBody: string;
  bodyHtml?: string;
  gmailMessageId?: string;
  threadId?: string;
  direction: 'draft' | 'sent';
  folder: 'drafts' | 'sent';
  status: 'draft' | 'sent';
  labels: string[];
  isDraft: boolean;
  draft: boolean;
  attachments?: string[];
  attachmentDetails?: ServerMailAttachmentDetail[];
}

let companyMailSession: CompanyMailSession | null = null;
let companyMailAppPassword: CompanyMailAppPasswordConfig | null = null;
let mailManuallyDisconnected = false;
let hasConnectedMailOnce = false;
let lastConnectedMailEmail: string | null = null;
let lastConnectedMailName: string | null = null;
let lastConnectedMailAt: string | null = null;
let lastMailSyncAt: string | null = null;
let lastMailGrantedScopes: string[] = [];
let envMailTokenCache: EnvMailTokenCache | null = null;
let envMailFailed = false;
let lastEnvMailError: string | null = null;
let lastEnvMailWarmAttemptAt = 0;
let mailDraftsVault: ServerGmailDraftRecord[] = [];
let mailSentVault: ServerGmailDraftRecord[] = [];
let mailDeletedIds: string[] = [];
let mailExtraAttachments: Record<string, ServerMailAttachmentDetail[]> = {};
let mailRemovedAttachmentKeys: Record<string, string[]> = {};

function savePersistedMailState(): void {
  try {
    fs.mkdirSync(DRIVE_STATE_DIR, { recursive: true, mode: 0o700 });
    const payload: PersistedMailState = {
      session: companyMailSession,
      appPasswordConfig: companyMailAppPassword,
      manuallyDisconnected: mailManuallyDisconnected,
      lastConnectedEmail: lastConnectedMailEmail,
      hasConnectedOnce: hasConnectedMailOnce,
      lastConnectedByName: lastConnectedMailName,
      lastConnectedAt: lastConnectedMailAt,
      lastSyncAt: lastMailSyncAt,
      grantedScopes: lastMailGrantedScopes,
      deletedMailIds: mailDeletedIds.slice(-2000),
      extraAttachments: mailExtraAttachments,
      removedAttachmentKeys: mailRemovedAttachmentKeys,
    };
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', DRIVE_STATE_KEY, iv);
    const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    fs.writeFileSync(MAIL_STATE_FILE, Buffer.concat([iv, tag, encrypted]), { mode: 0o600 });
  } catch {
    // Non-fatal if filesystem is read-only
  }
}

function loadPersistedMailState(): void {
  try {
    if (!fs.existsSync(MAIL_STATE_FILE)) return;
    const raw = fs.readFileSync(MAIL_STATE_FILE);
    if (raw.length < 29) return;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const encrypted = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', DRIVE_STATE_KEY, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(decrypted) as Partial<PersistedMailState>;
    mailManuallyDisconnected = Boolean(parsed.manuallyDisconnected);
    hasConnectedMailOnce = Boolean(parsed.hasConnectedOnce);
    lastConnectedMailEmail =
      typeof parsed.lastConnectedEmail === 'string' && parsed.lastConnectedEmail.trim()
        ? parsed.lastConnectedEmail.trim()
        : null;
    lastConnectedMailName =
      typeof parsed.lastConnectedByName === 'string' && parsed.lastConnectedByName.trim()
        ? parsed.lastConnectedByName.trim()
        : null;
    lastConnectedMailAt =
      typeof parsed.lastConnectedAt === 'string' && parsed.lastConnectedAt.trim()
        ? parsed.lastConnectedAt.trim()
        : null;
    lastMailSyncAt =
      typeof parsed.lastSyncAt === 'string' && parsed.lastSyncAt.trim()
        ? parsed.lastSyncAt.trim()
        : null;
    lastMailGrantedScopes = Array.isArray(parsed.grantedScopes)
      ? parsed.grantedScopes.map((s) => String(s)).filter(Boolean)
      : [];
    mailDeletedIds = Array.isArray(parsed.deletedMailIds)
      ? parsed.deletedMailIds
          .map((id) => String(id).trim())
          .filter((id) => SAFE_MAIL_RECORD_ID_RE.test(id))
          .slice(-2000)
      : [];
    if (parsed.extraAttachments && typeof parsed.extraAttachments === 'object' && !Array.isArray(parsed.extraAttachments)) {
      const cleanedMap: Record<string, ServerMailAttachmentDetail[]> = {};
      for (const [k, list] of Object.entries(parsed.extraAttachments).slice(0, 500)) {
        if (!SAFE_MAIL_RECORD_ID_RE.test(k) || !Array.isArray(list)) continue;
        cleanedMap[k] = list
          .filter((a): a is ServerMailAttachmentDetail => Boolean(a && typeof a === 'object' && typeof a.filename === 'string'))
          .slice(0, 25);
      }
      mailExtraAttachments = cleanedMap;
    }
    if (
      parsed.removedAttachmentKeys &&
      typeof parsed.removedAttachmentKeys === 'object' &&
      !Array.isArray(parsed.removedAttachmentKeys)
    ) {
      const cleanedRemoved: Record<string, string[]> = {};
      for (const [k, list] of Object.entries(parsed.removedAttachmentKeys).slice(0, 500)) {
        if (!SAFE_MAIL_RECORD_ID_RE.test(k) || !Array.isArray(list)) continue;
        cleanedRemoved[k] = list.map((x) => String(x)).filter(Boolean).slice(0, 50);
      }
      mailRemovedAttachmentKeys = cleanedRemoved;
    }

    if (
      !mailManuallyDisconnected &&
      parsed.appPasswordConfig &&
      typeof parsed.appPasswordConfig.email === 'string' &&
      typeof parsed.appPasswordConfig.appPassword === 'string' &&
      parsed.appPasswordConfig.email.includes('@') &&
      parsed.appPasswordConfig.appPassword.trim().length >= 8
    ) {
      companyMailAppPassword = {
        email: parsed.appPasswordConfig.email.trim(),
        appPassword: parsed.appPasswordConfig.appPassword.replace(/\s+/g, ''),
        connectedByName: parsed.appPasswordConfig.connectedByName || 'Official Mail',
        connectedAt: parsed.appPasswordConfig.connectedAt || new Date().toISOString(),
      };
      hasConnectedMailOnce = true;
      lastConnectedMailEmail = companyMailAppPassword.email;
      lastConnectedMailName = companyMailAppPassword.connectedByName;
      lastConnectedMailAt = companyMailAppPassword.connectedAt;
    }

    if (!mailManuallyDisconnected && parsed.session && typeof parsed.session.accessToken === 'string') {
      hasConnectedMailOnce = true;
      lastConnectedMailEmail = parsed.session.accountEmail || lastConnectedMailEmail;
      lastConnectedMailName = parsed.session.connectedByName || lastConnectedMailName;
      lastConnectedMailAt = parsed.session.connectedAt || lastConnectedMailAt;
      if (Array.isArray(parsed.session.scopes) && parsed.session.scopes.length > 0) {
        lastMailGrantedScopes = parsed.session.scopes;
      }
      if (
        typeof parsed.session.expiresAt === 'number' &&
        parsed.session.expiresAt > Date.now() + 10_000
      ) {
        companyMailSession = parsed.session;
      }
    }
  } catch {
    // Ignore corrupt state file
  }
}

function saveMailDraftsVault(drafts: ServerGmailDraftRecord[]): void {
  mailDraftsVault = drafts;
  try {
    fs.mkdirSync(DRIVE_STATE_DIR, { recursive: true, mode: 0o700 });
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', DRIVE_STATE_KEY, iv);
    const plaintext = Buffer.from(JSON.stringify(drafts), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    fs.writeFileSync(MAIL_DRAFTS_VAULT_FILE, Buffer.concat([iv, tag, encrypted]), { mode: 0o600 });
  } catch {
    // Non-fatal
  }
}

function loadMailDraftsVault(): void {
  try {
    if (!fs.existsSync(MAIL_DRAFTS_VAULT_FILE)) return;
    const raw = fs.readFileSync(MAIL_DRAFTS_VAULT_FILE);
    if (raw.length < 29) return;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const encrypted = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', DRIVE_STATE_KEY, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(decrypted);
    if (Array.isArray(parsed)) {
      mailDraftsVault = parsed.filter(
        (d): d is ServerGmailDraftRecord =>
          Boolean(d && typeof d === 'object' && typeof (d as ServerGmailDraftRecord).id === 'string')
      );
    }
  } catch {
    // Ignore corrupt cache
  }
}

loadPersistedMailState();
loadMailDraftsVault();

// Short-lived cache for verified Firebase ID tokens (30s max, keyed by SHA-256 hash)
const verifiedTokenCache = new Map<
  string,
  { user: VerifiedFirebaseUser; cachedUntil: number }
>();

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function getBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  return token.length > 20 ? token : null;
}

async function verifyFirebaseIdToken(idToken: string): Promise<VerifiedFirebaseUser | null> {
  const tokenHash = crypto.createHash('sha256').update(idToken).digest('hex');
  const now = Date.now();
  const cached = verifiedTokenCache.get(tokenHash);
  if (cached && cached.cachedUntil > now) {
    return cached.user;
  }

  try {
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(
        FIREBASE_API_KEY
      )}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      users?: Array<{
        localId?: string;
        email?: string;
        emailVerified?: boolean;
        displayName?: string;
      }>;
    };
    const u = data.users?.[0];
    if (!u?.localId || !u.email) return null;

    const verified: VerifiedFirebaseUser = {
      uid: u.localId,
      email: u.email,
      emailVerified: Boolean(u.emailVerified),
      displayName: u.displayName || u.email,
    };

    if (verifiedTokenCache.size > 500) {
      verifiedTokenCache.clear();
    }
    verifiedTokenCache.set(tokenHash, { user: verified, cachedUntil: now + 30_000 });
    return verified;
  } catch {
    return null;
  }
}

async function checkIsBoundEmployee(user: VerifiedFirebaseUser, idToken: string): Promise<boolean> {
  if (!SAFE_DOC_ID_RE.test(user.uid)) return false;
  try {
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      FIREBASE_PROJECT_ID
    )}/databases/${encodeURIComponent(
      FIRESTORE_DATABASE_ID
    )}/documents/authBindings/${encodeURIComponent(user.uid)}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (!res.ok) return false;
    const docData = (await res.json()) as {
      fields?: {
        active?: { booleanValue?: boolean };
        orgId?: { stringValue?: string };
      };
    };
    return (
      docData.fields?.active?.booleanValue === true &&
      docData.fields?.orgId?.stringValue === 'kejmin'
    );
  } catch {
    return false;
  }
}

async function checkIsVerifiedOrBound(user: VerifiedFirebaseUser, idToken: string): Promise<boolean> {
  if (user.emailVerified) return true;
  return checkIsBoundEmployee(user, idToken);
}

async function checkIsAdmin(user: VerifiedFirebaseUser, idToken: string): Promise<boolean> {
  if (
    user.emailVerified &&
    user.email.toLowerCase() === BOOTSTRAP_ADMIN_EMAIL.toLowerCase()
  ) {
    return true;
  }
  if (!(await checkIsVerifiedOrBound(user, idToken))) return false;
  if (!SAFE_DOC_ID_RE.test(user.uid)) return false;

  try {
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      FIREBASE_PROJECT_ID
    )}/databases/${encodeURIComponent(FIRESTORE_DATABASE_ID)}/documents/admins/${encodeURIComponent(
      user.uid
    )}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function checkIsDeveloper(user: VerifiedFirebaseUser, idToken: string): Promise<boolean> {
  if (
    user.emailVerified &&
    user.email.toLowerCase() === BOOTSTRAP_ADMIN_EMAIL.toLowerCase()
  ) {
    return true;
  }
  if (!(await checkIsVerifiedOrBound(user, idToken))) return false;
  if (!SAFE_DOC_ID_RE.test(user.uid)) return false;

  try {
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      FIREBASE_PROJECT_ID
    )}/databases/${encodeURIComponent(FIRESTORE_DATABASE_ID)}/documents/admins/${encodeURIComponent(
      user.uid
    )}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (!res.ok) return false;
    const docData = (await res.json()) as {
      fields?: { role?: { stringValue?: string } };
    };
    return docData.fields?.role?.stringValue === 'Developer';
  } catch {
    return false;
  }
}

async function verifyDriveItemPermission(params: {
  user: VerifiedFirebaseUser;
  idToken: string;
  itemKind: 'file' | 'folder';
  firestoreDocId: string;
  driveFileId: string;
}): Promise<boolean> {
  const { user, idToken, itemKind, firestoreDocId, driveFileId } = params;
  if (await checkIsAdmin(user, idToken)) {
    return true;
  }
  if (!SAFE_DOC_ID_RE.test(firestoreDocId)) return false;

  const col = itemKind === 'folder' ? 'sharedFolders' : 'sharedFiles';
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    FIREBASE_PROJECT_ID
  )}/databases/${encodeURIComponent(FIRESTORE_DATABASE_ID)}/documents/${col}/${encodeURIComponent(
    firestoreDocId
  )}`;

  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (!res.ok) return false;
    const docData = (await res.json()) as {
      fields?: Record<string, { stringValue?: string }>;
    };
    const fields = docData.fields || {};
    const ownerUid =
      itemKind === 'folder'
        ? fields.createdByUid?.stringValue
        : fields.uploadedByUid?.stringValue;
    const storedDriveId =
      itemKind === 'folder'
        ? fields.driveFolderId?.stringValue
        : fields.driveFileId?.stringValue;

    return ownerUid === user.uid && storedDriveId === driveFileId;
  } catch {
    return false;
  }
}

async function verifyDriveFileReadAccess(params: {
  user: VerifiedFirebaseUser;
  idToken: string;
  firestoreDocId: string;
  driveFileId: string;
  requireDownloadAllowed: boolean;
}): Promise<{ allowed: boolean; fileName?: string; mimeType?: string; reason?: string }> {
  const { user, idToken, firestoreDocId, driveFileId, requireDownloadAllowed } = params;
  if (!SAFE_DOC_ID_RE.test(firestoreDocId)) {
    return { allowed: false, reason: 'Invalid file record ID.' };
  }

  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    FIREBASE_PROJECT_ID
  )}/databases/${encodeURIComponent(FIRESTORE_DATABASE_ID)}/documents/sharedFiles/${encodeURIComponent(
    firestoreDocId
  )}`;

  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (!res.ok) {
      return { allowed: false, reason: 'File record not found or inaccessible.' };
    }
    const docData = (await res.json()) as {
      fields?: Record<string, { stringValue?: string; booleanValue?: boolean }>;
    };
    const fields = docData.fields || {};
    if (fields.orgId?.stringValue !== 'kejmin') {
      return { allowed: false, reason: 'File does not belong to this organization.' };
    }
    if (fields.driveFileId?.stringValue !== driveFileId) {
      return { allowed: false, reason: 'Drive file ID does not match the record.' };
    }

    const isAdmin = await checkIsAdmin(user, idToken);
    const isOwner = fields.uploadedByUid?.stringValue === user.uid;
    const allowDownload = fields.allowDownload?.booleanValue !== false;

    if (requireDownloadAllowed && !allowDownload && !isAdmin && !isOwner) {
      return { allowed: false, reason: 'Direct downloads are disabled for this file.' };
    }

    return {
      allowed: true,
      fileName: fields.name?.stringValue || 'download',
      mimeType: fields.mimeType?.stringValue || 'application/octet-stream',
    };
  } catch {
    return { allowed: false, reason: 'Could not verify file permissions.' };
  }
}

async function requireVerifiedUser(
  req: AuthedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const idToken = getBearerToken(req);
  if (!idToken) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  const user = await verifyFirebaseIdToken(idToken);
  if (!user) {
    res.status(401).json({ error: 'Invalid or expired authentication session.' });
    return;
  }
  const verified = await checkIsVerifiedOrBound(user, idToken);
  if (!verified) {
    res.status(403).json({ error: 'Authorized KEJMIN OPS account required.' });
    return;
  }
  req.fbUser = user;
  req.fbIdToken = idToken;
  next();
}

// ===== Google Drive Server Token Resolution (Permanent Env OR Shared Admin Session) =====

interface ParsedServiceAccount {
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
}

function extractDriveFolderId(rawValue?: string): string | null {
  const trimmed = (rawValue || '').trim();
  if (!trimmed) return null;
  // Support pasting either the bare folder ID OR the full Google Drive folder URL
  const urlMatch = trimmed.match(/\/folders\/([a-zA-Z0-9_-]{5,128})/);
  if (urlMatch?.[1] && SAFE_ID_RE.test(urlMatch[1])) {
    return urlMatch[1];
  }
  const idParamMatch = trimmed.match(/[?&]id=([a-zA-Z0-9_-]{5,128})/);
  if (idParamMatch?.[1] && SAFE_ID_RE.test(idParamMatch[1])) {
    return idParamMatch[1];
  }
  if (SAFE_ID_RE.test(trimmed)) {
    return trimmed;
  }
  return null;
}

function parseServiceAccountConfig(): {
  config: ParsedServiceAccount | null;
  warning: string | null;
} {
  const rawOriginal = (process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON || '').replace(/^\uFEFF/, '');
  const raw = rawOriginal.trim();
  if (!raw) return { config: null, warning: null };

  const tryParseJson = (input: string): unknown => {
    const first = JSON.parse(input) as unknown;
    if (typeof first === 'string') {
      return JSON.parse(first) as unknown;
    }
    return first;
  };

  // Repair JSON where literal line breaks were pasted inside quoted strings (e.g. private_key)
  const escapeLiteralNewlinesInJsonStrings = (input: string): string => {
    let out = '';
    let inString = false;
    let escaped = false;
    for (let i = 0; i < input.length; i++) {
      const ch = input[i];
      if (inString) {
        if (escaped) {
          out += ch;
          escaped = false;
        } else if (ch === '\\') {
          out += ch;
          escaped = true;
        } else if (ch === '"') {
          out += ch;
          inString = false;
        } else if (ch === '\n') {
          out += '\\n';
        } else if (ch === '\r') {
          // drop CR
        } else {
          out += ch;
        }
      } else {
        if (ch === '"') inString = true;
        out += ch;
      }
    }
    return out;
  };

  let parsed: unknown = null;
  const candidates: string[] = [raw, escapeLiteralNewlinesInJsonStrings(raw)];
  if (
    (raw.startsWith("'") && raw.endsWith("'")) ||
    (raw.startsWith('"') && raw.endsWith('"'))
  ) {
    const unwrapped = raw.slice(1, -1).trim();
    candidates.push(unwrapped, escapeLiteralNewlinesInJsonStrings(unwrapped));
  }

  for (const candidate of candidates) {
    try {
      parsed = tryParseJson(candidate);
      if (parsed && typeof parsed === 'object') break;
    } catch {
      // try next candidate
    }
  }

  // Also support base64-encoded Service Account JSON
  if (!parsed || typeof parsed !== 'object') {
    try {
      const decoded = Buffer.from(raw, 'base64').toString('utf8').replace(/^\uFEFF/, '').trim();
      if (decoded.startsWith('{')) {
        parsed = tryParseJson(escapeLiteralNewlinesInJsonStrings(decoded));
      }
    } catch {
      // ignore
    }
  }

  // Last-resort regex extraction if someone pasted a partially broken JSON snippet with client_email + PEM
  if (!parsed || typeof parsed !== 'object') {
    const emailMatch = raw.match(/"client_email"\s*:\s*"([^"]+)"/);
    const keyMatch = raw.match(/"private_key"\s*:\s*"([\s\S]*?-----END [A-Z ]*PRIVATE KEY-----[\\n\r\n]*)"/);
    if (emailMatch?.[1] && keyMatch?.[1]) {
      parsed = {
        client_email: emailMatch[1],
        private_key: keyMatch[1],
      };
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      config: null,
      warning: null,
    };
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.web || obj.installed) {
    return {
      config: null,
      warning:
        'GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON contains an OAuth Client JSON instead of a Service Account key JSON. Connect Company Drive below or paste a Service Account key JSON.',
    };
  }

  const clientEmail = typeof obj.client_email === 'string' ? obj.client_email.trim() : '';
  const rawKey = typeof obj.private_key === 'string' ? obj.private_key : '';
  const privateKey = rawKey.replace(/\\n/g, '\n').trim();
  const tokenUri =
    typeof obj.token_uri === 'string' && obj.token_uri.startsWith('https://')
      ? obj.token_uri.trim()
      : 'https://oauth2.googleapis.com/token';

  if (!clientEmail || !clientEmail.includes('@') || !privateKey.includes('PRIVATE KEY')) {
    return {
      config: null,
      warning:
        'GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON is missing a valid client_email or private_key. Connect Company Drive below or update the secret with the downloaded Service Account JSON key.',
    };
  }

  return {
    config: { clientEmail, privateKey, tokenUri },
    warning: null,
  };
}

let lastEnvDriveError: string | null = null;

function cleanEnvSecret(raw?: string): string {
  const trimmed = (raw || '').replace(/^\uFEFF/, '').trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

async function mintServiceAccountAccessToken(): Promise<{
  accessToken: string;
  expiresAt: number;
  accountEmail: string;
} | null> {
  const { config } = parseServiceAccountConfig();
  if (!config) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64UrlEncode(
    JSON.stringify({
      iss: config.clientEmail,
      scope: 'https://www.googleapis.com/auth/drive',
      aud: config.tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${claim}`);
  signer.end();
  const signature = base64UrlEncode(signer.sign(config.privateKey));
  const assertion = `${header}.${claim}.${signature}`;

  const tokenRes = await fetch(config.tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  if (!tokenRes.ok) {
    let detail = '';
    try {
      const errJson = (await tokenRes.json()) as { error?: string; error_description?: string };
      detail = [errJson.error, errJson.error_description].filter(Boolean).join(': ');
    } catch {
      // ignore non-JSON error
    }
    throw new Error(
      `Service account token request failed (${tokenRes.status})${detail ? ` — ${detail}` : ''}.`
    );
  }
  const tokenJson = (await tokenRes.json()) as { access_token?: string; expires_in?: number };
  if (!tokenJson.access_token) {
    throw new Error('Service account did not return an access token.');
  }
  return {
    accessToken: tokenJson.access_token,
    expiresAt: Date.now() + Math.max(300, (tokenJson.expires_in || 3600) - 120) * 1000,
    accountEmail: config.clientEmail,
  };
}

async function mintRefreshTokenAccessToken(): Promise<{
  accessToken: string;
  expiresAt: number;
  accountEmail: string;
} | null> {
  const refreshToken = cleanEnvSecret(process.env.GOOGLE_DRIVE_REFRESH_TOKEN);
  const clientId = cleanEnvSecret(process.env.GOOGLE_DRIVE_CLIENT_ID);
  const clientSecret = cleanEnvSecret(process.env.GOOGLE_DRIVE_CLIENT_SECRET);
  if (!refreshToken || !clientId || !clientSecret) return null;

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
  if (!tokenRes.ok) {
    let detail = '';
    try {
      const errJson = (await tokenRes.json()) as { error?: string; error_description?: string };
      if (errJson.error === 'invalid_client') {
        detail =
          'GOOGLE_DRIVE_CLIENT_ID or GOOGLE_DRIVE_CLIENT_SECRET in Settings -> Secrets was not found or mismatched in Google Cloud';
      } else {
        detail = [errJson.error, errJson.error_description].filter(Boolean).join(': ');
      }
    } catch {
      // ignore non-JSON error
    }
    throw new Error(
      `Permanent Drive secret error (${tokenRes.status})${detail ? ` — ${detail}` : ''}.`
    );
  }
  const tokenJson = (await tokenRes.json()) as { access_token?: string; expires_in?: number };
  if (!tokenJson.access_token) {
    throw new Error('Refresh token exchange did not return an access token.');
  }
  return {
    accessToken: tokenJson.access_token,
    expiresAt: Date.now() + Math.max(300, (tokenJson.expires_in || 3600) - 120) * 1000,
    accountEmail: cleanEnvSecret(process.env.GOOGLE_DRIVE_ACCOUNT_LABEL) || 'Company Google Drive',
  };
}

function getEnvDriveChecklist() {
  const hasRefreshToken = Boolean(cleanEnvSecret(process.env.GOOGLE_DRIVE_REFRESH_TOKEN));
  const hasClientId = Boolean(cleanEnvSecret(process.env.GOOGLE_DRIVE_CLIENT_ID));
  const hasClientSecret = Boolean(cleanEnvSecret(process.env.GOOGLE_DRIVE_CLIENT_SECRET));
  const hasServiceAccount = Boolean(parseServiceAccountConfig().config);
  const hasSharedFolderId = Boolean(extractDriveFolderId(process.env.GOOGLE_DRIVE_SHARED_FOLDER_ID));
  return {
    hasRefreshToken,
    hasClientId,
    hasClientSecret,
    hasServiceAccount,
    hasSharedFolderId,
  };
}

function hasPermanentEnvDriveConfig(): 'service_account' | 'refresh_token' | null {
  if (envSecretsFailed) return null;
  // Prefer OAuth Refresh Token when configured because it supports both personal Gmail Drive and Workspace Shared Drives
  if (
    !refreshTokenEnvFailed &&
    cleanEnvSecret(process.env.GOOGLE_DRIVE_REFRESH_TOKEN) &&
    cleanEnvSecret(process.env.GOOGLE_DRIVE_CLIENT_ID) &&
    cleanEnvSecret(process.env.GOOGLE_DRIVE_CLIENT_SECRET)
  ) {
    return 'refresh_token';
  }
  if (!serviceAccountEnvFailed && parseServiceAccountConfig().config) return 'service_account';
  return null;
}

async function grantLinkReaderPermission(
  accessToken: string,
  driveFileId: string
): Promise<boolean> {
  try {
    const res = await fetch(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(driveFileId)}/permissions?supportsAllDrives=true`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ role: 'reader', type: 'anyone' }),
      }
    );
    return res.ok;
  } catch {
    return false;
  }
}

async function createDriveFolderWithToken(
  accessToken: string,
  folderName: string,
  parentDriveFolderId?: string
): Promise<{ id: string; name: string; webViewLink: string }> {
  const cleanName = folderName.trim().slice(0, 100);
  const metadata: Record<string, unknown> = {
    name: cleanName,
    mimeType: 'application/vnd.google-apps.folder',
  };
  if (parentDriveFolderId && SAFE_ID_RE.test(parentDriveFolderId)) {
    metadata.parents = [parentDriveFolderId];
  }

  const res = await fetch(
    `${DRIVE_API_BASE}/files?supportsAllDrives=true&fields=id,name,webViewLink`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(metadata),
    }
  );
  if (!res.ok) {
    let msg = `Google Drive folder creation failed (${res.status})`;
    try {
      const errBody = (await res.json()) as { error?: { message?: string } };
      if (errBody?.error?.message) msg = errBody.error.message;
    } catch {
      // ignore
    }
    const err = new Error(msg) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  const created = (await res.json()) as { id: string; name: string; webViewLink?: string };
  await grantLinkReaderPermission(accessToken, created.id);
  return {
    id: created.id,
    name: created.name,
    webViewLink: created.webViewLink || `https://drive.google.com/drive/folders/${created.id}`,
  };
}

async function ensureRootDriveFolderWithToken(
  accessToken: string
): Promise<{ id: string; name: string; webViewLink: string }> {
  const configuredFolderId = extractDriveFolderId(process.env.GOOGLE_DRIVE_SHARED_FOLDER_ID);
  if (configuredFolderId) {
    return {
      id: configuredFolderId,
      name: ROOT_FOLDER_NAME,
      webViewLink: `https://drive.google.com/drive/folders/${configuredFolderId}`,
    };
  }

  const q = `name='${ROOT_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const searchRes = await fetch(
    `${DRIVE_API_BASE}/files?q=${encodeURIComponent(
      q
    )}&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name,webViewLink)&pageSize=5`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    }
  );
  if (!searchRes.ok) {
    let msg = `Google Drive lookup failed (${searchRes.status})`;
    try {
      const errBody = (await searchRes.json()) as { error?: { message?: string } };
      if (errBody?.error?.message) msg = errBody.error.message;
    } catch {
      // ignore
    }
    const err = new Error(msg) as Error & { status?: number };
    err.status = searchRes.status;
    throw err;
  }
  const data = (await searchRes.json()) as {
    files?: Array<{ id: string; name: string; webViewLink?: string }>;
  };
  const existing = data.files?.[0];
  if (existing?.id) {
    return {
      id: existing.id,
      name: existing.name,
      webViewLink:
        existing.webViewLink || `https://drive.google.com/drive/folders/${existing.id}`,
    };
  }
  return createDriveFolderWithToken(accessToken, ROOT_FOLDER_NAME);
}

interface ActiveDriveAuth {
  accessToken: string;
  rootFolderId: string;
  rootFolderUrl: string;
  mode: 'service_account' | 'refresh_token' | 'session';
}

let lastEnvWarmAttemptAt = 0;

async function getActiveCompanyDriveAuth(options?: {
  forceRefresh?: boolean;
}): Promise<ActiveDriveAuth | null> {
  if (driveManuallyDisconnected) {
    return null;
  }

  const now = Date.now();
  const envMode = hasPermanentEnvDriveConfig();

  if (envMode) {
    if (!options?.forceRefresh && envDriveTokenCache && envDriveTokenCache.expiresAt > now + 30_000) {
      return {
        accessToken: envDriveTokenCache.accessToken,
        rootFolderId: envDriveTokenCache.rootFolderId,
        rootFolderUrl: envDriveTokenCache.rootFolderUrl,
        mode: envMode,
      };
    }

    const modesToTry: Array<'refresh_token' | 'service_account'> =
      envMode === 'refresh_token' && !serviceAccountEnvFailed && parseServiceAccountConfig().config
        ? ['refresh_token', 'service_account']
        : [envMode];

    for (const candidateMode of modesToTry) {
      try {
        const minted =
          candidateMode === 'service_account'
            ? await mintServiceAccountAccessToken()
            : await mintRefreshTokenAccessToken();
        if (minted) {
          const root = await ensureRootDriveFolderWithToken(minted.accessToken);
          lastEnvDriveError = null;
          envDriveTokenCache = {
            accessToken: minted.accessToken,
            expiresAt: minted.expiresAt,
            rootFolderId: root.id,
            rootFolderUrl: root.webViewLink,
            accountEmail: minted.accountEmail,
          };
          return {
            accessToken: minted.accessToken,
            rootFolderId: root.id,
            rootFolderUrl: root.webViewLink,
            mode: candidateMode,
          };
        }
      } catch (err: unknown) {
        lastEnvDriveError =
          err instanceof Error ? err.message : 'Permanent Company Drive credentials failed.';
        if (candidateMode === 'refresh_token') {
          refreshTokenEnvFailed = true;
        } else {
          serviceAccountEnvFailed = true;
        }
        envDriveTokenCache = null;
      }
    }

    if (!hasPermanentEnvDriveConfig()) {
      envSecretsFailed = true;
    }
    // Gracefully fall through to connected Google Drive session / Cloud Vault without noisy stderr warnings
  }

  if (companyDriveSession) {
    if (companyDriveSession.expiresAt <= now) {
      companyDriveSession = null;
      savePersistedDriveState();
      return null;
    }
    return {
      accessToken: companyDriveSession.accessToken,
      rootFolderId: companyDriveSession.rootFolderId,
      rootFolderUrl: companyDriveSession.rootFolderUrl,
      mode: 'session',
    };
  }

  return null;
}

/**
 * Checks whether the Company Drive Vault is currently enabled (connected once and not manually disconnected).
 */
function isCompanyVaultEnabled(): boolean {
  if (driveManuallyDisconnected) return false;
  if (envDriveTokenCache && envDriveTokenCache.expiresAt > Date.now()) return true;
  if (companyDriveSession && companyDriveSession.expiresAt > Date.now()) return true;
  return hasConnectedDriveOnce;
}

/**
 * Pushes any locally queued folders & files created while the 1-hour Drive access token was asleep
 * directly into Google Drive as soon as a fresh token is connected or silently refreshed.
 */
async function flushPendingDriveSync(accessToken: string, rootFolderId: string): Promise<void> {
  if (isFlushingDriveQueue) return;
  if (vaultMeta.pendingFolders.length === 0 && vaultMeta.pendingQueue.length === 0) return;

  isFlushingDriveQueue = true;
  try {
    const remainingFolders: PendingDriveFolder[] = [];
    for (const pf of vaultMeta.pendingFolders) {
      try {
        const resolvedParent = pf.parentId ? resolveDriveId(pf.parentId) : rootFolderId;
        const created = await createDriveFolderWithToken(
          accessToken,
          pf.name,
          SAFE_ID_RE.test(resolvedParent) && !resolvedParent.startsWith('vdrv_')
            ? resolvedParent
            : rootFolderId
        );
        vaultMeta.idAliases[pf.virtualFolderId] = created.id;
      } catch {
        remainingFolders.push(pf);
      }
    }
    vaultMeta.pendingFolders = remainingFolders;
    saveVaultMeta();

    const remainingFiles: PendingDriveFileOp[] = [];
    for (const item of vaultMeta.pendingQueue) {
      const localPath = getSafeVaultFilePath(item.vaultId);
      if (!localPath || !fs.existsSync(localPath)) {
        continue;
      }
      try {
        const fileBuffer = await fs.promises.readFile(localPath);
        const resolvedParent = item.parentId ? resolveDriveId(item.parentId) : rootFolderId;
        const parentDriveId =
          resolvedParent && SAFE_ID_RE.test(resolvedParent) && !resolvedParent.startsWith('vdrv_')
            ? resolvedParent
            : rootFolderId;

        if (item.mode === 'replace' && item.targetDriveId) {
          const realTarget = resolveDriveId(item.targetDriveId);
          const patchRes = await fetch(
            `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(
              realTarget
            )}?uploadType=media&supportsAllDrives=true&fields=id`,
            {
              method: 'PATCH',
              headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': item.mimeType || 'application/octet-stream',
                'Content-Length': String(fileBuffer.length),
              },
              body: new Uint8Array(fileBuffer),
            }
          );
          if (!patchRes.ok) {
            remainingFiles.push(item);
          }
          continue;
        }

        const metadata: Record<string, unknown> = {
          name: item.fileName,
          mimeType: item.mimeType || 'application/octet-stream',
          parents: [parentDriveId],
        };
        if (item.description) metadata.description = item.description;

        const boundary = `kejmin_sync_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
        const headPart = Buffer.from(
          `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(
            metadata
          )}\r\n--${boundary}\r\nContent-Type: ${item.mimeType || 'application/octet-stream'}\r\n\r\n`,
          'utf8'
        );
        const tailPart = Buffer.from(`\r\n--${boundary}--`, 'utf8');
        const payload = Buffer.concat([headPart, fileBuffer, tailPart]);

        const uploadRes = await fetch(
          `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&supportsAllDrives=true&fields=id`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': `multipart/related; boundary=${boundary}`,
              'Content-Length': String(payload.length),
            },
            body: new Uint8Array(payload),
          }
        );

        if (!uploadRes.ok) {
          remainingFiles.push(item);
          continue;
        }
        const created = (await uploadRes.json()) as { id?: string };
        if (created?.id && SAFE_ID_RE.test(created.id)) {
          await grantLinkReaderPermission(accessToken, created.id);
          vaultMeta.idAliases[item.vaultId] = created.id;
          const realVaultPath = getSafeVaultFilePath(created.id);
          if (realVaultPath && !fs.existsSync(realVaultPath)) {
            await fs.promises.copyFile(localPath, realVaultPath).catch(() => {});
          }
        }
      } catch {
        remainingFiles.push(item);
      }
    }
    vaultMeta.pendingQueue = remainingFiles;
    saveVaultMeta();
  } finally {
    isFlushingDriveQueue = false;
  }
}

/**
 * Runs a Drive operation and, if Google returns 401 while permanent credentials are active,
 * automatically mints a fresh access token and retries once transparently so the user is never disconnected.
 */
async function refreshDriveAuthOn401(prevMode: ActiveDriveAuth['mode']): Promise<ActiveDriveAuth | null> {
  if (prevMode === 'refresh_token' || prevMode === 'service_account') {
    envDriveTokenCache = null;
    return getActiveCompanyDriveAuth({ forceRefresh: true });
  }
  companyDriveSession = null;
  savePersistedDriveState();
  return null;
}

// Proactively warm permanent Drive credentials on boot if configured and not manually disconnected
if (hasPermanentEnvDriveConfig() && !driveManuallyDisconnected) {
  lastEnvWarmAttemptAt = Date.now();
  void getActiveCompanyDriveAuth().catch(() => {
    // Logged as non-fatal warning
  });
}

function getSafeDriveStatus(includeDevDetails = false) {
  const now = Date.now();
  const saCheck = parseServiceAccountConfig();
  const envMode = envSecretsFailed ? null : hasPermanentEnvDriveConfig();
  const hasWorkingEnv = Boolean(envMode && !lastEnvDriveError && !envSecretsFailed);
  const pendingSyncCount = vaultMeta.pendingFolders.length + vaultMeta.pendingQueue.length;

  const liveSessionActive =
    !driveManuallyDisconnected &&
    Boolean(companyDriveSession && companyDriveSession.expiresAt > now);

  if (envMode && hasWorkingEnv && !driveManuallyDisconnected) {
    const validConfiguredFolder = extractDriveFolderId(process.env.GOOGLE_DRIVE_SHARED_FOLDER_ID);
    return {
      connected: true,
      mode: envMode,
      permanent: true,
      permanentConfigured: true,
      permanentMode: envMode,
      liveTokenActive: true,
      needsSilentRefresh: false,
      pendingSyncCount: 0,
      connectedBy: 'Organization Drive (Permanent)',
      accountLabel: includeDevDetails
        ? envDriveTokenCache?.accountEmail ||
          process.env.GOOGLE_DRIVE_ACCOUNT_LABEL?.trim() ||
          saCheck.config?.clientEmail ||
          'Company Google Drive'
        : null,
      connectedAt: null,
      expiresAt: null,
      rootFolderId: envDriveTokenCache?.rootFolderId || validConfiguredFolder,
      rootFolderUrl:
        envDriveTokenCache?.rootFolderUrl ||
        (validConfiguredFolder
          ? `https://drive.google.com/drive/folders/${validConfiguredFolder}`
          : null),
      configWarning: null,
      manuallyDisconnected: false,
      hintEmail: null,
      envChecklist: null,
    };
  }

  if (liveSessionActive && companyDriveSession) {
    const expiringSoon = companyDriveSession.expiresAt <= now + 15 * 60_000;
    return {
      connected: true,
      mode: 'session' as const,
      permanent: true,
      permanentConfigured: false,
      permanentMode: null,
      liveTokenActive: true,
      needsSilentRefresh: expiringSoon,
      pendingSyncCount,
      connectedBy: companyDriveSession.connectedByName,
      accountLabel: includeDevDetails ? companyDriveSession.connectedByEmail : null,
      connectedAt: companyDriveSession.connectedAt,
      expiresAt: companyDriveSession.expiresAt,
      rootFolderId: companyDriveSession.rootFolderId,
      rootFolderUrl: companyDriveSession.rootFolderUrl,
      configWarning: null,
      manuallyDisconnected: false,
      hintEmail: includeDevDetails
        ? companyDriveSession.connectedByEmail || lastConnectedDriveEmail
        : null,
      envChecklist: null,
    };
  }

  if (companyDriveSession && companyDriveSession.expiresAt <= now) {
    companyDriveSession = null;
    savePersistedDriveState();
  }

  // Persistent Hybrid Cloud Vault continuity: once Company Drive was connected, never flip to Drive Offline
  if (!driveManuallyDisconnected && hasConnectedDriveOnce) {
    return {
      connected: true,
      mode: 'session' as const,
      permanent: true,
      permanentConfigured: false,
      permanentMode: null,
      liveTokenActive: false,
      needsSilentRefresh: true,
      pendingSyncCount,
      connectedBy: lastConnectedDriveName || 'Company Google Drive',
      accountLabel: includeDevDetails ? lastConnectedDriveEmail : null,
      connectedAt: lastConnectedDriveAt,
      expiresAt: null,
      rootFolderId: lastRootFolderId,
      rootFolderUrl: lastRootFolderUrl,
      configWarning: null,
      manuallyDisconnected: false,
      hintEmail: includeDevDetails ? lastConnectedDriveEmail : null,
      envChecklist: null,
    };
  }

  return {
    connected: false,
    mode: 'none' as const,
    permanent: false,
    permanentConfigured: false,
    permanentMode: null,
    liveTokenActive: false,
    needsSilentRefresh: false,
    pendingSyncCount: 0,
    connectedBy: null,
    accountLabel: null,
    connectedAt: null,
    expiresAt: null,
    rootFolderId: null,
    rootFolderUrl: null,
    configWarning: null,
    manuallyDisconnected: driveManuallyDisconnected,
    hintEmail: includeDevDetails ? lastConnectedDriveEmail : null,
    envChecklist: null,
  };
}

// ===== Official Company Gmail Server Helpers (Permanent Env OR Shared Encrypted Session) =====

const DEFAULT_OFFICIAL_MAIL_EMAIL = 'kejmin@gmail.com';

function getConfiguredOfficialMailEmail(): string {
  return cleanEnvSecret(process.env.GOOGLE_MAIL_ACCOUNT_LABEL) || DEFAULT_OFFICIAL_MAIL_EMAIL;
}

function hasPermanentEnvMailConfig(): boolean {
  if (envMailFailed) return false;
  const refreshToken = cleanEnvSecret(process.env.GOOGLE_MAIL_REFRESH_TOKEN);
  const clientId =
    cleanEnvSecret(process.env.GOOGLE_MAIL_CLIENT_ID) ||
    cleanEnvSecret(process.env.GOOGLE_DRIVE_CLIENT_ID);
  const clientSecret =
    cleanEnvSecret(process.env.GOOGLE_MAIL_CLIENT_SECRET) ||
    cleanEnvSecret(process.env.GOOGLE_DRIVE_CLIENT_SECRET);
  return Boolean(refreshToken && clientId && clientSecret);
}

async function mintMailRefreshTokenAccessToken(): Promise<{
  accessToken: string;
  expiresAt: number;
  accountEmail: string;
} | null> {
  const refreshToken = cleanEnvSecret(process.env.GOOGLE_MAIL_REFRESH_TOKEN);
  const clientId =
    cleanEnvSecret(process.env.GOOGLE_MAIL_CLIENT_ID) ||
    cleanEnvSecret(process.env.GOOGLE_DRIVE_CLIENT_ID);
  const clientSecret =
    cleanEnvSecret(process.env.GOOGLE_MAIL_CLIENT_SECRET) ||
    cleanEnvSecret(process.env.GOOGLE_DRIVE_CLIENT_SECRET);
  if (!refreshToken || !clientId || !clientSecret) return null;

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
  if (!tokenRes.ok) {
    throw new Error(`Permanent Official Mail refresh token failed (${tokenRes.status}).`);
  }
  const tokenJson = (await tokenRes.json()) as { access_token?: string; expires_in?: number };
  if (!tokenJson.access_token) {
    throw new Error('Official Mail refresh token exchange did not return an access token.');
  }

  let accountEmail = '';
  try {
    const profileRes = await fetch(`${GMAIL_API_BASE}/profile`, {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    });
    if (profileRes.ok) {
      const prof = (await profileRes.json()) as { emailAddress?: string };
      if (prof.emailAddress) accountEmail = prof.emailAddress.trim();
    }
  } catch {
    // ignore
  }
  if (!accountEmail) {
    accountEmail = cleanEnvSecret(process.env.GOOGLE_MAIL_ACCOUNT_LABEL) || '';
  }

  return {
    accessToken: tokenJson.access_token,
    expiresAt: Date.now() + Math.max(300, (tokenJson.expires_in || 3600) - 120) * 1000,
    accountEmail: accountEmail || lastConnectedMailEmail || getConfiguredOfficialMailEmail(),
  };
}

function getEnvAppPasswordConfig(): { email: string; appPassword: string } | null {
  const pass = cleanEnvSecret(process.env.GOOGLE_MAIL_APP_PASSWORD).replace(/\s+/g, '');
  if (!pass || pass.length < 8) return null;
  return {
    email: getConfiguredOfficialMailEmail(),
    appPassword: pass,
  };
}

type ActiveMailAuth =
  | {
      accessToken: string;
      accountEmail: string;
      mode: 'refresh_token' | 'session';
    }
  | {
      appPassword: string;
      accountEmail: string;
      mode: 'app_password';
    };

async function getActiveCompanyMailAuth(options?: {
  forceRefresh?: boolean;
}): Promise<ActiveMailAuth | null> {
  if (mailManuallyDisconnected) return null;
  const now = Date.now();

  if (hasPermanentEnvMailConfig()) {
    if (!options?.forceRefresh && envMailTokenCache && envMailTokenCache.expiresAt > now + 30_000) {
      return {
        accessToken: envMailTokenCache.accessToken,
        accountEmail: envMailTokenCache.accountEmail,
        mode: 'refresh_token',
      };
    }
    try {
      const minted = await mintMailRefreshTokenAccessToken();
      if (minted) {
        lastEnvMailError = null;
        envMailTokenCache = minted;
        lastConnectedMailEmail = minted.accountEmail || lastConnectedMailEmail;
        hasConnectedMailOnce = true;
        savePersistedMailState();
        return {
          accessToken: minted.accessToken,
          accountEmail: minted.accountEmail,
          mode: 'refresh_token',
        };
      }
    } catch (err: unknown) {
      lastEnvMailError =
        err instanceof Error ? err.message : 'Permanent Official Mail credentials failed.';
      envMailFailed = true;
      envMailTokenCache = null;
    }
  }

  if (companyMailAppPassword?.email && companyMailAppPassword?.appPassword) {
    return {
      mode: 'app_password',
      accountEmail: companyMailAppPassword.email,
      appPassword: companyMailAppPassword.appPassword,
    };
  }

  const envAppPass = getEnvAppPasswordConfig();
  if (envAppPass) {
    return {
      mode: 'app_password',
      accountEmail: envAppPass.email,
      appPassword: envAppPass.appPassword,
    };
  }

  if (companyMailSession) {
    if (companyMailSession.expiresAt <= now) {
      companyMailSession = null;
      savePersistedMailState();
      return null;
    }
    return {
      accessToken: companyMailSession.accessToken,
      accountEmail: companyMailSession.accountEmail,
      mode: 'session',
    };
  }

  return null;
}

async function refreshMailAuthOn401(prevMode: ActiveMailAuth['mode']): Promise<ActiveMailAuth | null> {
  if (prevMode === 'refresh_token') {
    envMailTokenCache = null;
    return getActiveCompanyMailAuth({ forceRefresh: true });
  }
  if (prevMode === 'app_password') {
    return null;
  }
  companyMailSession = null;
  savePersistedMailState();
  return null;
}

function getSafeMailStatus(includeHintEmail = false) {
  const now = Date.now();
  const configuredEmail = getConfiguredOfficialMailEmail();
  const hasPermEnv = hasPermanentEnvMailConfig() && !lastEnvMailError && !envMailFailed;
  const envAppPass = !mailManuallyDisconnected ? getEnvAppPasswordConfig() : null;
  const activeAppPass =
    !mailManuallyDisconnected && companyMailAppPassword?.appPassword
      ? companyMailAppPassword
      : envAppPass
      ? {
          email: envAppPass.email,
          appPassword: envAppPass.appPassword,
          connectedByName: lastConnectedMailName || 'Official Mail (App Password)',
          connectedAt: lastConnectedMailAt,
        }
      : null;

  const liveSession =
    !mailManuallyDisconnected &&
    Boolean(companyMailSession && companyMailSession.expiresAt > now);

  const scopes =
    companyMailSession?.scopes?.length
      ? companyMailSession.scopes
      : lastMailGrantedScopes;
  const hasComposeScope =
    hasPermEnv ||
    Boolean(activeAppPass) ||
    scopes.some(
      (s) =>
        s.includes('gmail.compose') ||
        s.includes('gmail.send') ||
        s.includes('gmail.modify') ||
        s.includes('mail.google.com')
    );

  if (hasPermEnv && !mailManuallyDisconnected) {
    const email =
      envMailTokenCache?.accountEmail ||
      cleanEnvSecret(process.env.GOOGLE_MAIL_ACCOUNT_LABEL) ||
      lastConnectedMailEmail ||
      configuredEmail;
    return {
      connected: true,
      mode: 'refresh_token' as const,
      permanentConfigured: true,
      liveTokenActive: true,
      needsSilentRefresh: false,
      canComposeLive: true,
      hasComposeScope: true,
      accountEmail: email,
      configuredEmail,
      matchesConfiguredEmail: email.trim().toLowerCase() === configuredEmail.toLowerCase(),
      hintEmail: includeHintEmail ? email : null,
      connectedBy: lastConnectedMailName || 'Official Mail (Server Synced)',
      connectedAt: lastConnectedMailAt,
      lastSyncAt: lastMailSyncAt,
      cachedDraftCount: mailDraftsVault.length,
      manuallyDisconnected: false,
    };
  }

  if (activeAppPass) {
    return {
      connected: true,
      mode: 'app_password' as const,
      permanentConfigured: true,
      liveTokenActive: true,
      needsSilentRefresh: false,
      canComposeLive: true,
      hasComposeScope: true,
      accountEmail: activeAppPass.email,
      configuredEmail,
      matchesConfiguredEmail: activeAppPass.email.trim().toLowerCase() === configuredEmail.toLowerCase(),
      hintEmail: includeHintEmail ? activeAppPass.email : null,
      connectedBy: activeAppPass.connectedByName,
      connectedAt: activeAppPass.connectedAt,
      lastSyncAt: lastMailSyncAt,
      cachedDraftCount: mailDraftsVault.length,
      manuallyDisconnected: false,
    };
  }

  if (liveSession && companyMailSession) {
    const expiringSoon = companyMailSession.expiresAt <= now + 15 * 60_000;
    return {
      connected: true,
      mode: 'session' as const,
      permanentConfigured: false,
      liveTokenActive: true,
      needsSilentRefresh: expiringSoon,
      canComposeLive: hasComposeScope,
      hasComposeScope,
      accountEmail: companyMailSession.accountEmail,
      configuredEmail,
      matchesConfiguredEmail:
        companyMailSession.accountEmail.trim().toLowerCase() === configuredEmail.toLowerCase(),
      hintEmail: includeHintEmail ? companyMailSession.accountEmail : null,
      connectedBy: companyMailSession.connectedByName,
      connectedAt: companyMailSession.connectedAt,
      lastSyncAt: lastMailSyncAt,
      cachedDraftCount: mailDraftsVault.length,
      manuallyDisconnected: false,
    };
  }

  if (companyMailSession && companyMailSession.expiresAt <= now) {
    companyMailSession = null;
    savePersistedMailState();
  }

  if (!mailManuallyDisconnected && hasConnectedMailOnce) {
    const fallbackEmail = lastConnectedMailEmail || configuredEmail;
    return {
      connected: true,
      mode: 'session' as const,
      permanentConfigured: false,
      liveTokenActive: false,
      needsSilentRefresh: true,
      canComposeLive: false,
      hasComposeScope,
      accountEmail: fallbackEmail,
      configuredEmail,
      matchesConfiguredEmail: fallbackEmail.trim().toLowerCase() === configuredEmail.toLowerCase(),
      hintEmail: includeHintEmail ? fallbackEmail : null,
      connectedBy: lastConnectedMailName || 'Official Mail',
      connectedAt: lastConnectedMailAt,
      lastSyncAt: lastMailSyncAt,
      cachedDraftCount: mailDraftsVault.length,
      manuallyDisconnected: false,
    };
  }

  return {
    connected: false,
    mode: 'none' as const,
    permanentConfigured: false,
    liveTokenActive: false,
    needsSilentRefresh: false,
    canComposeLive: false,
    hasComposeScope: false,
    accountEmail: null,
    configuredEmail,
    matchesConfiguredEmail: false,
    hintEmail: includeHintEmail ? (lastConnectedMailEmail || configuredEmail) : null,
    connectedBy: null,
    connectedAt: null,
    lastSyncAt: lastMailSyncAt,
    cachedDraftCount: 0,
    manuallyDisconnected: mailManuallyDisconnected,
  };
}

// MIME & Gmail REST API helpers for server-side draft extraction, drafting, and sending
interface ServerGmailHeader {
  name?: string;
  value?: string;
}

interface ServerGmailPart {
  mimeType?: string;
  filename?: string;
  headers?: ServerGmailHeader[];
  body?: { attachmentId?: string; size?: number; data?: string };
  parts?: ServerGmailPart[];
}

interface ServerGmailDraftApiPayload {
  id?: string;
  message?: {
    id?: string;
    threadId?: string;
    labelIds?: string[];
    snippet?: string;
    internalDate?: string;
    payload?: ServerGmailPart;
  };
}

function decodeGmailHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    });
}

function decodeGmailBase64Url(data?: string): string {
  if (!data) return '';
  try {
    let b64 = data.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4;
    if (pad > 0) b64 += '='.repeat(4 - pad);
    return Buffer.from(b64, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

function stripGmailHtml(html: string): string {
  if (!html) return '';
  const withoutBlocks = html
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, ' ')
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|tr|li|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]*>/g, '');
  return decodeGmailHtmlEntities(withoutBlocks)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeGmailBase64UrlToStdBase64(data?: string): string {
  if (!data) return '';
  let b64 = data.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4;
  if (pad > 0) b64 += '='.repeat(4 - pad);
  return b64;
}

function decodeGmailBase64UrlBuffer(data?: string): Buffer {
  const b64 = decodeGmailBase64UrlToStdBase64(data);
  if (!b64) return Buffer.alloc(0);
  return Buffer.from(b64, 'base64');
}

function extractServerGmailPayload(
  root?: ServerGmailPart,
  gmailMessageId?: string
): {
  bodyText: string;
  bodyHtml: string;
  attachments: string[];
  attachmentDetails: ServerMailAttachmentDetail[];
} {
  const plainParts: string[] = [];
  const htmlRawParts: string[] = [];
  const htmlStrippedParts: string[] = [];
  const attachmentSet = new Set<string>();
  const attachmentDetails: ServerMailAttachmentDetail[] = [];

  const walk = (part?: ServerGmailPart) => {
    if (!part) return;
    const rawFilename = (part.filename || '').trim();
    const mime = (part.mimeType || '').split(';')[0].trim().toLowerCase();
    const rawCid = getHeaderFromPart(part.headers, 'Content-ID');
    const contentId = rawCid.replace(/^[<\s]+|[>\s]+$/g, '').trim();
    const disposition = getHeaderFromPart(part.headers, 'Content-Disposition').toLowerCase();
    const isInlineImage =
      mime.startsWith('image/') && (disposition.includes('inline') || Boolean(contentId));

    const hasAttachRef = Boolean(part.body?.attachmentId);
    const hasBinaryOrFile =
      Boolean(rawFilename) ||
      Boolean(contentId && mime.startsWith('image/')) ||
      (hasAttachRef && !mime.startsWith('text/'));

    if (hasBinaryOrFile) {
      const extFromMime = mime.includes('/') ? mime.split('/')[1].split('+')[0] : 'bin';
      const resolvedName =
        rawFilename ||
        (contentId
          ? `inline-${contentId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40)}.${extFromMime}`
          : `attachment.${extFromMime}`);

      if (!isInlineImage || rawFilename) {
        attachmentSet.add(resolvedName);
      }

      let dataUrl: string | undefined;
      if (
        part.body?.data &&
        SAFE_INLINE_IMAGE_MIMES.has(mime) &&
        part.body.data.length <= 2_500_000
      ) {
        dataUrl = `data:${mime};base64,${decodeGmailBase64UrlToStdBase64(part.body.data)}`;
      }

      attachmentDetails.push({
        id: part.body?.attachmentId || contentId || `${resolvedName}_${attachmentDetails.length}`,
        filename: resolvedName,
        mimeType: mime || 'application/octet-stream',
        sizeBytes: typeof part.body?.size === 'number' ? part.body.size : undefined,
        attachmentId: part.body?.attachmentId || undefined,
        messageId: gmailMessageId || undefined,
        contentId: contentId || undefined,
        inline: isInlineImage,
        ...(dataUrl ? { dataUrl } : {}),
      });
    }

    if (part.body?.data && !rawFilename) {
      if (mime === 'text/plain') {
        const txt = decodeGmailBase64Url(part.body.data).trim();
        if (txt) plainParts.push(txt);
      } else if (mime === 'text/html') {
        const rawHtml = decodeGmailBase64Url(part.body.data).trim();
        if (rawHtml) {
          htmlRawParts.push(rawHtml);
          const txt = stripGmailHtml(rawHtml);
          if (txt) htmlStrippedParts.push(txt);
        }
      } else if (!part.parts?.length && mime.startsWith('text/')) {
        const txt = decodeGmailBase64Url(part.body.data).trim();
        if (txt) plainParts.push(txt);
      }
    }

    if (Array.isArray(part.parts)) {
      for (const child of part.parts) walk(child);
    }
  };

  walk(root);
  return {
    bodyText: (plainParts.join('\n\n') || htmlStrippedParts.join('\n\n')).trim(),
    bodyHtml: htmlRawParts.join('\n').trim(),
    attachments: Array.from(attachmentSet),
    attachmentDetails,
  };
}

async function hydrateInlineImagesForMessage(
  accessToken: string,
  gmailMessageId: string,
  details: ServerMailAttachmentDetail[]
): Promise<ServerMailAttachmentDetail[]> {
  if (!gmailMessageId || !SAFE_GMAIL_ID_RE.test(gmailMessageId)) return details;
  const toResolve = details
    .filter(
      (d) =>
        !d.dataUrl &&
        d.attachmentId &&
        SAFE_GMAIL_ID_RE.test(d.attachmentId) &&
        SAFE_INLINE_IMAGE_MIMES.has((d.mimeType || '').toLowerCase()) &&
        (d.inline || (d.sizeBytes || 0) <= 2_000_000)
    )
    .slice(0, 10);

  if (toResolve.length === 0) return details;

  const resolvedMap = new Map<string, string>();
  await Promise.all(
    toResolve.map(async (item) => {
      try {
        const attRes = await fetch(
          `${GMAIL_API_BASE}/messages/${encodeURIComponent(gmailMessageId)}/attachments/${encodeURIComponent(
            item.attachmentId!
          )}`,
          { headers: { Authorization: `Bearer ${accessToken}` } }
        );
        if (!attRes.ok) return;
        const attJson = (await attRes.json()) as { data?: string };
        if (!attJson.data || attJson.data.length > 3_500_000) return;
        const mime = (item.mimeType || 'image/png').toLowerCase();
        if (!SAFE_INLINE_IMAGE_MIMES.has(mime)) return;
        resolvedMap.set(item.attachmentId!, `data:${mime};base64,${decodeGmailBase64UrlToStdBase64(attJson.data)}`);
      } catch {
        // Skip failed inline image cleanly
      }
    })
  );

  return details.map((d) =>
    d.attachmentId && resolvedMap.has(d.attachmentId)
      ? { ...d, dataUrl: resolvedMap.get(d.attachmentId) }
      : d
  );
}

function getHeaderFromPart(headers: ServerGmailHeader[] | undefined, target: string): string {
  if (!Array.isArray(headers)) return '';
  const low = target.toLowerCase();
  const hit = headers.find((h) => (h.name || '').toLowerCase() === low);
  return (hit?.value || '').trim();
}

function parseServerAddress(raw: string, fallbackEmail?: string): { name: string; email: string } {
  const clean = raw.trim();
  const makeName = (eml: string) => {
    const idx = eml.indexOf('@');
    return idx > 0
      ? eml
          .slice(0, idx)
          .replace(/[._-]+/g, ' ')
          .replace(/\b\w/g, (c) => c.toUpperCase())
      : eml;
  };
  if (!clean) {
    const email = (fallbackEmail || '').trim();
    return { name: email ? makeName(email) : 'Official Gmail', email };
  }
  const angle = /^"?([^"<]+)"?\s*<([^>]+)>$/.exec(clean);
  if (angle) {
    return {
      name: angle[1].trim() || makeName(angle[2].trim()),
      email: angle[2].trim(),
    };
  }
  const email = clean.replace(/[<>]/g, '').trim();
  return {
    name: makeName(email) || 'Official Gmail',
    email: email.includes('@') ? email : (fallbackEmail || '').trim(),
  };
}

function mapGmailDraftToRecord(
  data: ServerGmailDraftApiPayload,
  fallbackId: string,
  accountEmail?: string
): ServerGmailDraftRecord | null {
  const msg = data.message;
  if (!msg) return null;
  const headers = msg.payload?.headers;
  const subject = getHeaderFromPart(headers, 'Subject') || '(no subject)';
  const fromHeader = getHeaderFromPart(headers, 'From');
  const toHeader = getHeaderFromPart(headers, 'To');
  const ccHeader = getHeaderFromPart(headers, 'Cc');
  const dateHeader = getHeaderFromPart(headers, 'Date');
  const { name: senderName, email: senderEmail } = parseServerAddress(fromHeader, accountEmail);
  const { bodyText, bodyHtml, attachments, attachmentDetails } = extractServerGmailPayload(
    msg.payload,
    msg.id
  );
  const snippet = decodeGmailHtmlEntities(msg.snippet || '').trim();
  const fullBody = bodyText || snippet || '(No message content)';
  const receivedAt = msg.internalDate || dateHeader || String(Date.now());

  return {
    id: `gmail_draft_${data.id || fallbackId}`,
    sender: fromHeader || accountEmail || senderName,
    senderName: senderName || 'Official Gmail',
    ...(senderEmail ? { senderEmail } : {}),
    ...(toHeader ? { recipient: toHeader, to: toHeader } : {}),
    ...(ccHeader ? { cc: ccHeader } : {}),
    subject,
    receivedAt,
    bodySnippet: fullBody,
    rawBody: fullBody,
    ...(bodyHtml ? { bodyHtml } : {}),
    ...(msg.id ? { gmailMessageId: msg.id } : {}),
    ...(msg.threadId ? { threadId: msg.threadId } : {}),
    direction: 'draft',
    folder: 'drafts',
    status: 'draft',
    labels: Array.isArray(msg.labelIds) && msg.labelIds.length > 0 ? msg.labelIds : ['DRAFT'],
    isDraft: true,
    draft: true,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(attachmentDetails.length > 0 ? { attachmentDetails } : {}),
  };
}

async function fetchGmailDraftsFromApi(
  accessToken: string,
  accountEmail?: string
): Promise<ServerGmailDraftRecord[]> {
  const draftRefs: { id: string }[] = [];
  let pageToken: string | undefined;

  do {
    const params = new URLSearchParams({ maxResults: '50' });
    if (pageToken) params.set('pageToken', pageToken);

    const listRes = await fetch(`${GMAIL_API_BASE}/drafts?${params.toString()}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (listRes.status === 401 || listRes.status === 403) {
      const err = new Error('Official Gmail permission expired or insufficient.') as Error & {
        status?: number;
      };
      err.status = listRes.status;
      throw err;
    }
    if (!listRes.ok) {
      const errBody = (await listRes.json().catch(() => ({}))) as { error?: { message?: string } };
      const err = new Error(
        errBody?.error?.message || `Failed to list Gmail drafts (${listRes.status}).`
      ) as Error & { status?: number };
      err.status = listRes.status;
      throw err;
    }

    const listData = (await listRes.json()) as {
      drafts?: { id?: string }[];
      nextPageToken?: string;
    };
    for (const item of listData.drafts || []) {
      if (item.id) draftRefs.push({ id: item.id });
    }
    pageToken = listData.nextPageToken;
  } while (pageToken && draftRefs.length < 100);

  if (draftRefs.length === 0) {
    lastMailSyncAt = new Date().toISOString();
    saveMailDraftsVault([]);
    savePersistedMailState();
    return [];
  }

  const targetRefs = draftRefs.slice(0, 100);
  const collected: { rec: ServerGmailDraftRecord; sortMs: number }[] = [];
  const batchSize = 8;

  for (let i = 0; i < targetRefs.length; i += batchSize) {
    const batch = targetRefs.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map(async (refItem) => {
        const detailRes = await fetch(
          `${GMAIL_API_BASE}/drafts/${encodeURIComponent(refItem.id)}?format=full`,
          {
            headers: { Authorization: `Bearer ${accessToken}` },
          }
        );
        if (detailRes.status === 401 || detailRes.status === 403) {
          const err = new Error('Official Gmail permission expired or insufficient.') as Error & {
            status?: number;
          };
          err.status = detailRes.status;
          throw err;
        }
        if (!detailRes.ok) return null;
        const payload = (await detailRes.json()) as ServerGmailDraftApiPayload;
        const mapped = mapGmailDraftToRecord(payload, refItem.id, accountEmail);
        if (!mapped) return null;
        const sortMs =
          Number(payload.message?.internalDate) ||
          Date.parse(getHeaderFromPart(payload.message?.payload?.headers, 'Date')) ||
          0;
        return { rec: mapped, sortMs };
      })
    );
    for (const item of results) {
      if (item) collected.push(item);
    }
  }

  const sorted = collected.sort((a, b) => b.sortMs - a.sortMs).map((c) => c.rec);
  lastMailSyncAt = new Date().toISOString();
  saveMailDraftsVault(sorted);
  savePersistedMailState();
  return sorted;
}

function sanitizeHeaderField(val: string, maxLen = 500): string {
  return String(val || '')
    .replace(/[\r\n\u0000-\u001f]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function encodeRfc2047Subject(subject: string): string {
  const clean = sanitizeHeaderField(subject, 300);
  if (!clean) return '';
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

interface OutgoingMimeAttachment {
  filename: string;
  mimeType: string;
  dataBase64: string;
}

function sanitizeAttachmentList(rawList: unknown): {
  attachments: OutgoingMimeAttachment[];
  error?: string;
} {
  if (!Array.isArray(rawList) || rawList.length === 0) {
    return { attachments: [] };
  }
  if (rawList.length > 10) {
    return { attachments: [], error: 'Maximum 10 file attachments allowed per email.' };
  }

  let totalDecodedBytes = 0;
  const parsed: OutgoingMimeAttachment[] = [];

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const rawName = String(obj.filename || 'attachment').replace(/[\r\n\x00-\x1f"\\/;]+/g, '_').trim();
    const filename = rawName.slice(0, 180) || 'attachment';
    const rawMime = String(obj.mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const mimeType = SAFE_MIME_TYPE_RE.test(rawMime) ? rawMime : 'application/octet-stream';
    let b64 = typeof obj.dataBase64 === 'string' ? obj.dataBase64.trim() : '';
    const dataPrefixIdx = b64.indexOf(',');
    if (b64.startsWith('data:') && dataPrefixIdx !== -1) {
      b64 = b64.slice(dataPrefixIdx + 1).trim();
    }
    if (!b64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) {
      return { attachments: [], error: `Invalid file encoding for attachment "${filename}".` };
    }
    const approxBytes = Math.floor((b64.length * 3) / 4);
    totalDecodedBytes += approxBytes;
    if (totalDecodedBytes > 18 * 1024 * 1024) {
      return {
        attachments: [],
        error: 'Total attached files exceed 18 MB limit. Please reduce attachment sizes.',
      };
    }
    parsed.push({ filename, mimeType, dataBase64: b64 });
  }

  return { attachments: parsed };
}

function buildRawMimeMessage(params: {
  fromEmail?: string;
  to: string;
  cc?: string;
  subject: string;
  body: string;
  attachments?: OutgoingMimeAttachment[];
}): string {
  const cleanTo = sanitizeHeaderField(params.to, 500);
  const cleanCc = sanitizeHeaderField(params.cc || '', 500);
  const cleanFrom = sanitizeHeaderField(params.fromEmail || '', 200);
  const encodedSubj = encodeRfc2047Subject(params.subject);
  const bodyBase64 = Buffer.from(String(params.body || ''), 'utf8').toString('base64');
  const wrappedBody = bodyBase64.replace(/.{1,76}/g, '$&\r\n').trimEnd();
  const atts = params.attachments || [];

  const lines: string[] = [];
  if (cleanFrom && cleanFrom.includes('@')) lines.push(`From: ${cleanFrom}`);
  if (cleanTo) lines.push(`To: ${cleanTo}`);
  if (cleanCc) lines.push(`Cc: ${cleanCc}`);
  lines.push(`Subject: ${encodedSubj}`);
  lines.push('MIME-Version: 1.0');

  if (atts.length === 0) {
    lines.push('Content-Type: text/plain; charset="UTF-8"');
    lines.push('Content-Transfer-Encoding: base64');
    lines.push('');
    lines.push(wrappedBody);
  } else {
    const boundary = `kmpl_mix_${crypto.randomBytes(12).toString('hex')}`;
    lines.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
    lines.push('');
    lines.push(`--${boundary}`);
    lines.push('Content-Type: text/plain; charset="UTF-8"');
    lines.push('Content-Transfer-Encoding: base64');
    lines.push('');
    lines.push(wrappedBody);

    for (const att of atts) {
      const safeName = att.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
      const wrappedAtt = att.dataBase64.replace(/.{1,76}/g, '$&\r\n').trimEnd();
      lines.push(`--${boundary}`);
      lines.push(`Content-Type: ${att.mimeType}; name="${safeName}"`);
      lines.push(`Content-Disposition: attachment; filename="${safeName}"`);
      lines.push('Content-Transfer-Encoding: base64');
      lines.push('');
      lines.push(wrappedAtt);
    }
    lines.push(`--${boundary}--`);
  }

  return base64UrlEncode(lines.join('\r\n'));
}

function buildRawMimeBuffer(params: {
  fromEmail?: string;
  to: string;
  cc?: string;
  subject: string;
  body: string;
  attachments?: OutgoingMimeAttachment[];
}): Buffer {
  const b64Url = buildRawMimeMessage(params);
  return decodeGmailBase64UrlBuffer(b64Url);
}

// ===== Gmail App Password (SMTP via nodemailer + IMAP via imapflow/mailparser) Helpers =====

function formatMailparserAddress(
  addrObj: { text?: string } | { text?: string }[] | undefined
): string {
  if (!addrObj) return '';
  if (Array.isArray(addrObj)) {
    return addrObj
      .map((a) => (typeof a?.text === 'string' ? a.text.trim() : ''))
      .filter(Boolean)
      .join(', ');
  }
  return typeof addrObj.text === 'string' ? addrObj.text.trim() : '';
}

function createGmailImapClient(email: string, appPassword: string): ImapFlow {
  return new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: {
      user: email.trim(),
      pass: appPassword.replace(/\s+/g, ''),
    },
    logger: false,
    connectionTimeout: 15_000,
    greetingTimeout: 12_000,
    socketTimeout: 25_000,
  });
}

function createGmailSmtpTransporter(email: string, appPassword: string) {
  return nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: {
      user: email.trim(),
      pass: appPassword.replace(/\s+/g, ''),
    },
    connectionTimeout: 15_000,
    greetingTimeout: 12_000,
    socketTimeout: 25_000,
  });
}

function normalizeGmailAppPassError(err: unknown, email: string): string {
  const raw = err instanceof Error ? err.message : String(err || '');
  const low = raw.toLowerCase();
  if (
    low.includes('invalid credentials') ||
    low.includes('application-specific password') ||
    low.includes('535') ||
    low.includes('authenticationfailed') ||
    low.includes('username and password not accepted')
  ) {
    return `Gmail rejected login for ${email}. Turn ON 2-Step Verification on ${email}, create a 16-character App Password at myaccount.google.com/apppasswords, and paste that App Password here (not your regular Gmail password).`;
  }
  return raw || `Could not authenticate ${email} with Gmail SMTP/IMAP.`;
}

async function verifyGmailAppPasswordCredentials(email: string, appPassword: string): Promise<void> {
  try {
    const transporter = createGmailSmtpTransporter(email, appPassword);
    await transporter.verify();
    const client = createGmailImapClient(email, appPassword);
    try {
      await client.connect();
    } finally {
      await client.logout().catch(() => client.close());
    }
  } catch (err: unknown) {
    throw new Error(normalizeGmailAppPassError(err, email));
  }
}

async function findImapSpecialFolder(
  client: ImapFlow,
  specialUse: string,
  fallbacks: string[]
): Promise<string | null> {
  try {
    const boxes = await client.list();
    const bySpecial = boxes.find((b) => b.specialUse === specialUse);
    if (bySpecial?.path) return bySpecial.path;
    for (const fb of fallbacks) {
      const hit = boxes.find((b) => b.path.toLowerCase() === fb.toLowerCase());
      if (hit?.path) return hit.path;
    }
  } catch {
    // ignore
  }
  return fallbacks[0] || null;
}

function buildImapParsedPayload(
  parsed: Awaited<ReturnType<typeof simpleParser>>,
  imapMsgId: string
): {
  bodyText: string;
  bodyHtml: string;
  attachments: string[];
  attachmentDetails: ServerMailAttachmentDetail[];
} {
  const bodyHtml = typeof parsed.html === 'string' ? parsed.html.trim() : '';
  const bodyText = (
    (typeof parsed.text === 'string' ? parsed.text.trim() : '') || stripGmailHtml(bodyHtml)
  ).trim();
  const attachmentNames: string[] = [];
  const attachmentDetails: ServerMailAttachmentDetail[] = [];

  (parsed.attachments || []).forEach((att, idx) => {
    const mime = (att.contentType || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const contentId = (att.cid || att.contentId || '').replace(/^[<\s]+|[>\s]+$/g, '').trim();
    const isInlineImage =
      mime.startsWith('image/') && (att.contentDisposition === 'inline' || Boolean(contentId));
    const ext = mime.includes('/') ? mime.split('/')[1].split('+')[0] : 'bin';
    const filename =
      (att.filename || '').trim() ||
      (contentId ? `inline-${contentId.slice(0, 40)}.${ext}` : `attachment-${idx + 1}.${ext}`);

    if (!isInlineImage || Boolean(att.filename)) {
      attachmentNames.push(filename);
    }

    let dataUrl: string | undefined;
    if (
      SAFE_INLINE_IMAGE_MIMES.has(mime) &&
      Buffer.isBuffer(att.content) &&
      att.content.length <= 2_500_000
    ) {
      dataUrl = `data:${mime};base64,${att.content.toString('base64')}`;
    }

    attachmentDetails.push({
      id: `att_${idx}`,
      attachmentId: `att_${idx}`,
      messageId: imapMsgId,
      filename,
      mimeType: mime,
      sizeBytes: typeof att.size === 'number' ? att.size : Buffer.isBuffer(att.content) ? att.content.length : undefined,
      ...(contentId ? { contentId } : {}),
      inline: isInlineImage,
      ...(dataUrl ? { dataUrl } : {}),
    });
  });

  return {
    bodyText,
    bodyHtml,
    attachments: attachmentNames,
    attachmentDetails,
  };
}

async function fetchImapDrafts(
  email: string,
  appPassword: string
): Promise<ServerGmailDraftRecord[]> {
  const client = createGmailImapClient(email, appPassword);
  const collected: { rec: ServerGmailDraftRecord; sortMs: number }[] = [];

  try {
    await client.connect();
    const draftsPath = await findImapSpecialFolder(client, '\\Drafts', [
      '[Gmail]/Drafts',
      '[Google Mail]/Drafts',
      'Drafts',
    ]);
    if (!draftsPath) return [];

    const lock = await client.getMailboxLock(draftsPath);
    try {
      const total = typeof client.mailbox === 'object' && client.mailbox ? client.mailbox.exists || 0 : 0;
      if (total > 0) {
        const startSeq = Math.max(1, total - 39);
        for await (const msg of client.fetch(`${startSeq}:*`, {
          uid: true,
          source: true,
          internalDate: true,
        })) {
          if (!msg.source || !msg.uid) continue;
          const parsed = await simpleParser(msg.source);
          const imapMsgId = `imap_draft_${msg.uid}`;
          const fromText = formatMailparserAddress(parsed.from);
          const toText = formatMailparserAddress(parsed.to);
          const ccText = formatMailparserAddress(parsed.cc);
          const { name: senderName, email: senderEmail } = parseServerAddress(fromText, email);
          const { bodyText, bodyHtml, attachments, attachmentDetails } = buildImapParsedPayload(
            parsed,
            imapMsgId
          );
          const ms =
            parsed.date instanceof Date
              ? parsed.date.getTime()
              : msg.internalDate instanceof Date
              ? msg.internalDate.getTime()
              : Date.now();

          collected.push({
            sortMs: ms,
            rec: {
              id: `gmail_draft_${imapMsgId}`,
              sender: fromText || email,
              senderName: senderName || email,
              senderEmail: senderEmail || email,
              ...(toText ? { recipient: toText, to: toText } : {}),
              ...(ccText ? { cc: ccText } : {}),
              subject: (parsed.subject || '').trim() || '(no subject)',
              receivedAt: String(ms),
              bodySnippet: bodyText || '(No message content)',
              rawBody: bodyText || '(No message content)',
              ...(bodyHtml ? { bodyHtml } : {}),
              gmailMessageId: imapMsgId,
              direction: 'draft',
              folder: 'drafts',
              status: 'draft',
              labels: ['DRAFT'],
              isDraft: true,
              draft: true,
              ...(attachments.length > 0 ? { attachments } : {}),
              ...(attachmentDetails.length > 0 ? { attachmentDetails } : {}),
            },
          });
        }
      }
    } finally {
      lock.release();
    }
  } catch (err: unknown) {
    throw new Error(normalizeGmailAppPassError(err, email));
  } finally {
    await client.logout().catch(() => client.close());
  }

  const sorted = collected.sort((a, b) => b.sortMs - a.sortMs).map((c) => c.rec);
  lastMailSyncAt = new Date().toISOString();
  saveMailDraftsVault(sorted);
  savePersistedMailState();
  return sorted;
}

async function saveImapDraft(
  email: string,
  appPassword: string,
  params: {
    cleanDraftId?: string;
    to: string;
    cc?: string;
    subject: string;
    body: string;
    attachments: OutgoingMimeAttachment[];
  }
): Promise<{ savedId: string; drafts: ServerGmailDraftRecord[] }> {
  const client = createGmailImapClient(email, appPassword);
  let appendedUid = '';
  try {
    await client.connect();
    const draftsPath =
      (await findImapSpecialFolder(client, '\\Drafts', [
        '[Gmail]/Drafts',
        '[Google Mail]/Drafts',
        'Drafts',
      ])) || '[Gmail]/Drafts';

    if (params.cleanDraftId && params.cleanDraftId.startsWith('imap_draft_')) {
      const oldUid = Number.parseInt(params.cleanDraftId.replace('imap_draft_', ''), 10);
      if (Number.isFinite(oldUid) && oldUid > 0) {
        const lock = await client.getMailboxLock(draftsPath);
        try {
          await client.messageDelete({ uid: oldUid }, { uid: true }).catch(() => {});
        } finally {
          lock.release();
        }
      }
    }

    const rawMimeBuf = buildRawMimeBuffer({
      fromEmail: email,
      to: params.to,
      cc: params.cc,
      subject: params.subject,
      body: params.body,
      attachments: params.attachments,
    });
    const appendRes = await client.append(draftsPath, rawMimeBuf, ['\\Draft', '\\Seen']);
    if (appendRes && typeof appendRes === 'object' && 'uid' in appendRes && appendRes.uid) {
      appendedUid = `imap_draft_${appendRes.uid}`;
    }
  } catch (err: unknown) {
    throw new Error(normalizeGmailAppPassError(err, email));
  } finally {
    await client.logout().catch(() => client.close());
  }

  const freshDrafts = await fetchImapDrafts(email, appPassword).catch(() => mailDraftsVault);
  const resolvedId = appendedUid || freshDrafts[0]?.gmailMessageId || `imap_draft_${Date.now()}`;
  return { savedId: resolvedId, drafts: freshDrafts };
}

async function deleteImapDraft(
  email: string,
  appPassword: string,
  rawDraftId: string
): Promise<void> {
  if (!rawDraftId.startsWith('imap_draft_')) return;
  const uid = Number.parseInt(rawDraftId.replace('imap_draft_', ''), 10);
  if (!Number.isFinite(uid) || uid <= 0) return;

  const client = createGmailImapClient(email, appPassword);
  try {
    await client.connect();
    const draftsPath = await findImapSpecialFolder(client, '\\Drafts', [
      '[Gmail]/Drafts',
      '[Google Mail]/Drafts',
      'Drafts',
    ]);
    if (!draftsPath) return;
    const lock = await client.getMailboxLock(draftsPath);
    try {
      await client.messageDelete({ uid }, { uid: true });
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => client.close());
  }
}

async function resolveImapMailboxForTag(
  client: ImapFlow,
  tag: string
): Promise<string | null> {
  if (tag === 'draft') {
    return findImapSpecialFolder(client, '\\Drafts', ['[Gmail]/Drafts', '[Google Mail]/Drafts', 'Drafts']);
  }
  if (tag === 'sent') {
    return findImapSpecialFolder(client, '\\Sent', ['[Gmail]/Sent Mail', '[Google Mail]/Sent Mail', 'Sent']);
  }
  if (tag === 'inbox') {
    return 'INBOX';
  }
  return findImapSpecialFolder(client, '\\All', ['[Gmail]/All Mail', '[Google Mail]/All Mail', 'INBOX']);
}

async function fetchImapMessageDetail(
  email: string,
  appPassword: string,
  requestedMsgId: string,
  subjectQ: string,
  senderQ: string
): Promise<{
  gmailMessageId: string;
  bodyText: string;
  bodyHtml: string;
  attachments: string[];
  attachmentDetails: ServerMailAttachmentDetail[];
} | null> {
  const client = createGmailImapClient(email, appPassword);
  try {
    await client.connect();

    const imapMatch = /^imap_(draft|sent|all|inbox)_(\d+)$/.exec(requestedMsgId);
    let boxTag = imapMatch ? imapMatch[1] : 'all';
    let targetUid = imapMatch ? Number.parseInt(imapMatch[2], 10) : 0;
    let targetBoxPath = await resolveImapMailboxForTag(client, boxTag);

    if (!targetUid && subjectQ) {
      const cleanSubj = subjectQ.replace(/[\r\n]+/g, ' ').trim().slice(0, 140);
      const cleanSender = senderQ.replace(/[\r\n\s<>]+/g, '').trim().slice(0, 120);
      const boxesToSearch: { tag: string; path: string | null }[] = [
        { tag: 'all', path: await resolveImapMailboxForTag(client, 'all') },
        { tag: 'inbox', path: 'INBOX' },
        { tag: 'sent', path: await resolveImapMailboxForTag(client, 'sent') },
      ];

      for (const box of boxesToSearch) {
        if (!box.path) continue;
        const lock = await client.getMailboxLock(box.path);
        try {
          const queryObj: Record<string, string> = { subject: cleanSubj };
          if (cleanSender && cleanSender.includes('@')) queryObj.from = cleanSender;
          let uids = await client.search(queryObj, { uid: true }).catch(() => false as const);
          if ((!Array.isArray(uids) || uids.length === 0) && cleanSender) {
            uids = await client.search({ subject: cleanSubj }, { uid: true }).catch(() => false as const);
          }
          if (Array.isArray(uids) && uids.length > 0) {
            targetUid = uids[uids.length - 1];
            targetBoxPath = box.path;
            boxTag = box.tag;
            break;
          }
        } finally {
          lock.release();
        }
      }
    }

    if (!targetBoxPath || !Number.isFinite(targetUid) || targetUid <= 0) {
      return null;
    }

    const lock = await client.getMailboxLock(targetBoxPath);
    try {
      const msg = await client.fetchOne(String(targetUid), { uid: true, source: true }, { uid: true });
      if (!msg || !msg.source) return null;
      const parsed = await simpleParser(msg.source);
      const imapMsgId = `imap_${boxTag}_${targetUid}`;
      const extracted = buildImapParsedPayload(parsed, imapMsgId);
      return {
        gmailMessageId: imapMsgId,
        ...extracted,
      };
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => client.close());
  }
}

async function fetchImapAttachmentBuffer(
  email: string,
  appPassword: string,
  messageId: string,
  attachmentId: string
): Promise<Buffer | null> {
  const imapMatch = /^imap_(draft|sent|all|inbox)_(\d+)$/.exec(messageId);
  const attMatch = /^att_(\d+)$/.exec(attachmentId);
  if (!imapMatch || !attMatch) return null;

  const boxTag = imapMatch[1];
  const uid = Number.parseInt(imapMatch[2], 10);
  const attIdx = Number.parseInt(attMatch[1], 10);
  if (!Number.isFinite(uid) || !Number.isFinite(attIdx) || attIdx < 0) return null;

  const client = createGmailImapClient(email, appPassword);
  try {
    await client.connect();
    const boxPath = await resolveImapMailboxForTag(client, boxTag);
    if (!boxPath) return null;
    const lock = await client.getMailboxLock(boxPath);
    try {
      const msg = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
      if (!msg || !msg.source) return null;
      const parsed = await simpleParser(msg.source);
      const targetAtt = (parsed.attachments || [])[attIdx];
      if (!targetAtt || !Buffer.isBuffer(targetAtt.content)) return null;
      return targetAtt.content;
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => client.close());
  }
}

async function trashImapMessage(
  email: string,
  appPassword: string,
  gmailMessageId: string
): Promise<boolean> {
  const imapMatch = /^imap_(draft|sent|all|inbox)_(\d+)$/.exec(gmailMessageId);
  if (!imapMatch) return false;
  const boxTag = imapMatch[1];
  const uid = Number.parseInt(imapMatch[2], 10);
  if (!Number.isFinite(uid) || uid <= 0) return false;

  const client = createGmailImapClient(email, appPassword);
  try {
    await client.connect();
    const boxPath = await resolveImapMailboxForTag(client, boxTag);
    const trashPath = await findImapSpecialFolder(client, '\\Trash', [
      '[Gmail]/Trash',
      '[Google Mail]/Bin',
      'Trash',
    ]);
    if (!boxPath) return false;
    const lock = await client.getMailboxLock(boxPath);
    try {
      if (boxTag === 'draft') {
        await client.messageDelete({ uid }, { uid: true });
      } else if (trashPath) {
        await client.messageMove({ uid }, trashPath, { uid: true });
      } else {
        await client.messageDelete({ uid }, { uid: true });
      }
      return true;
    } finally {
      lock.release();
    }
  } catch {
    return false;
  } finally {
    await client.logout().catch(() => client.close());
  }
}

if (hasPermanentEnvMailConfig() && !mailManuallyDisconnected) {
  lastEnvMailWarmAttemptAt = Date.now();
  void getActiveCompanyMailAuth().catch(() => {});
}

// ===== Express App =====

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    const acceptEnc = String(req.headers['accept-encoding'] || '');
    const isBinaryOrStream = /\/(download|stream|content|attachment)\b/i.test(req.path);
    if (acceptEnc.includes('gzip') && !isBinaryOrStream) {
      const origJson = res.json.bind(res);
      res.json = ((body: unknown) => {
        try {
          const jsonStr = JSON.stringify(body);
          if (jsonStr && jsonStr.length >= 1024 && !res.headersSent) {
            const gz = zlib.gzipSync(Buffer.from(jsonStr, 'utf8'), { level: 5 });
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Content-Encoding', 'gzip');
            res.setHeader('Vary', 'Accept-Encoding');
            res.setHeader('Content-Length', String(gz.length));
            return res.end(gz);
          }
        } catch {
          // Fall back to standard JSON serializer
        }
        return origJson(body);
      }) as Response['json'];
    }
    next();
  });

  const jsonParser = express.json({ limit: '1mb' });
  const mailPayloadParser = express.json({ limit: '35mb' });

  // 0. Direct User ID + Password login slot lookup (returns integer version only; zero PII / zero user enumeration)
  app.post('/api/auth/login-slot', jsonParser, (req: Request, res: Response) => {
    const ip =
      (typeof req.headers['x-forwarded-for'] === 'string'
        ? req.headers['x-forwarded-for'].split(',')[0].trim()
        : req.socket.remoteAddress) || 'unknown';
    if (!checkLoginSlotRateLimit(ip)) {
      res.status(429).json({ error: 'Too many sign-in attempts. Please wait a minute and try again.' });
      return;
    }
    const rawEmpId = typeof req.body?.empId === 'string' ? req.body.empId.trim().toLowerCase() : '';
    if (!SAFE_EMP_ID_RE.test(rawEmpId)) {
      res.json({ version: 1 });
      return;
    }
    const docId = toSafeDocId(rawEmpId);
    res.json({ version: loginVersions.get(docId) || 1 });
  });

  // 0B. Sync active loginVersion map from Firestore authBindings (Admin/Developer only)
  app.post(
    '/api/auth/sync-slots',
    requireVerifiedUser,
    jsonParser,
    async (req: AuthedRequest, res: Response) => {
      const isAdm = await checkIsAdmin(req.fbUser!, req.fbIdToken!);
      if (!isAdm) {
        res.status(403).json({ error: 'Administrator access required.' });
        return;
      }
      const rawSlots = req.body?.slots;
      if (!rawSlots || typeof rawSlots !== 'object' || Array.isArray(rawSlots)) {
        res.status(400).json({ error: 'Valid slots map is required.' });
        return;
      }
      const entries = Object.entries(rawSlots as Record<string, unknown>);
      if (entries.length > 1000) {
        res.status(400).json({ error: 'Too many slot entries.' });
        return;
      }
      const replaceAll = req.body?.replaceAll === true;
      if (replaceAll) {
        loginVersions.clear();
      }
      for (const [docId, version] of entries) {
        if (
          SAFE_DOC_ID_RE.test(docId) &&
          typeof version === 'number' &&
          Number.isInteger(version) &&
          version >= 1 &&
          version <= 9999
        ) {
          loginVersions.set(docId, version);
        }
      }
      saveLoginVersions();
      res.json({ ok: true, count: loginVersions.size });
    }
  );

  // 1. Shared Company Drive Status (readable by any signed-in verified employee)
  app.get('/api/drive/status', requireVerifiedUser, async (req: AuthedRequest, res: Response) => {
    const isDev = await checkIsDeveloper(req.fbUser!, req.fbIdToken!);
    // Lazily warm permanent credentials once (with 30s cooldown) so status & rootFolderId stay accurate
    if (
      !envSecretsFailed &&
      hasPermanentEnvDriveConfig() &&
      !driveManuallyDisconnected &&
      (!envDriveTokenCache || envDriveTokenCache.expiresAt <= Date.now() + 30_000) &&
      Date.now() - lastEnvWarmAttemptAt > 30_000
    ) {
      lastEnvWarmAttemptAt = Date.now();
      await getActiveCompanyDriveAuth().catch(() => {});
    }
    const status = getSafeDriveStatus(isDev);
    res.json(
      isDev
        ? status
        : { ...status, accountLabel: null, configWarning: null, envChecklist: null, hintEmail: null }
    );
  });

  // 2. Connect Company Google Drive (Developer only)
  app.post(
    '/api/drive/connect',
    requireVerifiedUser,
    jsonParser,
    async (req: AuthedRequest, res: Response) => {
      try {
        const user = req.fbUser!;
        const idToken = req.fbIdToken!;
        const isDev = await checkIsDeveloper(user, idToken);
        if (!isDev) {
          res
            .status(403)
            .json({ error: 'Only Developers can connect or switch the Company Google Drive.' });
          return;
        }

        // Fast-path: Re-enable permanent server-configured Company Drive if configured and valid
        if (req.body?.usePermanent === true) {
          if (!hasPermanentEnvDriveConfig() || envSecretsFailed) {
            res.status(400).json({
              error: 'Click Connect with Google to link Company Google Drive.',
            });
            return;
          }
          driveManuallyDisconnected = false;
          envDriveTokenCache = null;
          lastEnvDriveError = null;
          savePersistedDriveState();

          const active = await getActiveCompanyDriveAuth({ forceRefresh: true });
          if (!active || active.mode === 'session') {
            res.status(502).json({
              error: 'Click Connect with Google to link Company Google Drive.',
            });
            return;
          }
          res.json(getSafeDriveStatus(true));
          return;
        }

        const driveToken = String(req.headers['x-drive-access-token'] || '').trim();
        if (!driveToken || driveToken.length < 20) {
          res.status(400).json({ error: 'Missing Google Drive access permission token.' });
          return;
        }

        // Verify token validity and expiry via Google tokeninfo
        let expiresInSec = 3300;
        let driveAccountEmail = user.email;
        try {
          const infoRes = await fetch('https://www.googleapis.com/oauth2/v3/tokeninfo', {
            headers: { Authorization: `Bearer ${driveToken}` },
          });
          if (!infoRes.ok) {
            res.status(401).json({ error: 'Google Drive token is invalid or expired.' });
            return;
          }
          const info = (await infoRes.json()) as {
            expires_in?: string;
            email?: string;
            scope?: string;
          };
          if (info.scope && !info.scope.includes('drive')) {
            res.status(403).json({
              error: 'Google Drive permission was not granted. Please approve Google Drive access.',
            });
            return;
          }
          if (info.expires_in) {
            const parsed = Number(info.expires_in);
            if (Number.isFinite(parsed) && parsed > 60) {
              expiresInSec = parsed - 60;
            }
          }
          if (info.email) {
            driveAccountEmail = info.email;
          }
        } catch {
          // fallback to Drive API call below to validate token
        }

        const root = await ensureRootDriveFolderWithToken(driveToken);
        const connectedByName =
          typeof req.body?.connectedByName === 'string' && req.body.connectedByName.trim()
            ? req.body.connectedByName.trim().slice(0, 100)
            : user.displayName;
        const connectedAtIso = new Date().toISOString();

        companyDriveSession = {
          accessToken: driveToken,
          expiresAt: Date.now() + expiresInSec * 1000,
          connectedByEmail: driveAccountEmail,
          connectedByName,
          connectedAt: connectedAtIso,
          rootFolderId: root.id,
          rootFolderUrl: root.webViewLink,
        };
        driveManuallyDisconnected = false;
        hasConnectedDriveOnce = true;
        lastConnectedDriveEmail = driveAccountEmail || lastConnectedDriveEmail;
        lastConnectedDriveName = connectedByName;
        lastConnectedDriveAt = connectedAtIso;
        lastRootFolderId = root.id;
        lastRootFolderUrl = root.webViewLink;
        savePersistedDriveState();

        // Flush any queued Vault uploads/folders into Google Drive asynchronously
        void flushPendingDriveSync(driveToken, root.id).catch(() => {});

        res.json(getSafeDriveStatus(true));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Failed to connect Company Google Drive.';
        const status = (err as { status?: number })?.status === 401 ? 401 : 500;
        res.status(status).json({ error: msg });
      }
    }
  );

  // 2B. Warm persistent local Vault cache with existing Drive files so previews/downloads never drop offline
  app.post(
    '/api/drive/warm-vault',
    requireVerifiedUser,
    jsonParser,
    async (req: AuthedRequest, res: Response) => {
      try {
        const isAdm = await checkIsAdmin(req.fbUser!, req.fbIdToken!);
        if (!isAdm) {
          res.status(403).json({ error: 'Administrator access required.' });
          return;
        }
        const driveAuth = await getActiveCompanyDriveAuth();
        if (!driveAuth) {
          res.json({ cached: 0, skipped: 0 });
          return;
        }

        const rawItems = Array.isArray(req.body?.items) ? req.body.items.slice(0, 30) : [];
        let cached = 0;
        let skipped = 0;

        for (const entry of rawItems) {
          const driveFileId =
            typeof entry?.driveFileId === 'string' ? entry.driveFileId.trim() : '';
          const firestoreDocId =
            typeof entry?.firestoreDocId === 'string' ? entry.firestoreDocId.trim() : '';
          if (!SAFE_ID_RE.test(driveFileId) || !SAFE_DOC_ID_RE.test(firestoreDocId)) {
            skipped++;
            continue;
          }
          const resolvedId = resolveDriveId(driveFileId);
          if (findExistingVaultFilePath(resolvedId)) {
            skipped++;
            continue;
          }
          const access = await verifyDriveFileReadAccess({
            user: req.fbUser!,
            idToken: req.fbIdToken!,
            firestoreDocId,
            driveFileId,
            requireDownloadAllowed: false,
          });
          if (!access.allowed) {
            skipped++;
            continue;
          }

          try {
            const targetPath = getSafeVaultFilePath(resolvedId);
            if (!targetPath) {
              skipped++;
              continue;
            }
            const driveRes = await fetch(
              `${DRIVE_API_BASE}/files/${encodeURIComponent(resolvedId)}?alt=media&supportsAllDrives=true`,
              { headers: { Authorization: `Bearer ${driveAuth.accessToken}` } }
            );
            if (!driveRes.ok) {
              skipped++;
              continue;
            }
            const lenHeader = Number(driveRes.headers.get('content-length') || '0');
            if (lenHeader > 25 * 1024 * 1024) {
              skipped++;
              continue;
            }
            const buf = Buffer.from(await driveRes.arrayBuffer());
            if (buf.length > 0 && buf.length <= 25 * 1024 * 1024) {
              const rawMime = (driveRes.headers.get('content-type') || '').split(';')[0].trim();
              if (rawMime !== 'text/html' || access.mimeType === 'text/html') {
                await fs.promises.mkdir(VAULT_FILES_DIR, { recursive: true, mode: 0o700 });
                await fs.promises.writeFile(targetPath, buf, { mode: 0o600 });
                cached++;
                continue;
              }
            }
            skipped++;
          } catch {
            skipped++;
          }
        }

        res.json({ cached, skipped });
      } catch {
        res.json({ cached: 0, skipped: 0 });
      }
    }
  );

  // 3. Disconnect Company Google Drive (Developer only)
  app.post(
    '/api/drive/disconnect',
    requireVerifiedUser,
    async (req: AuthedRequest, res: Response) => {
      const user = req.fbUser!;
      const idToken = req.fbIdToken!;
      const isDev = await checkIsDeveloper(user, idToken);
      if (!isDev) {
        res
          .status(403)
          .json({ error: 'Only Developers can disconnect Company Google Drive.' });
        return;
      }
      companyDriveSession = null;
      envDriveTokenCache = null;
      hasConnectedDriveOnce = false;
      driveManuallyDisconnected = true;
      savePersistedDriveState();
      res.json(getSafeDriveStatus(true));
    }
  );

  // 4. Create Folder inside the Shared Company Google Drive (any verified employee)
  app.post(
    '/api/drive/folders',
    requireVerifiedUser,
    jsonParser,
    async (req: AuthedRequest, res: Response) => {
      try {
        const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 100) : '';
        if (!name) {
          res.status(400).json({ error: 'Folder name is required.' });
          return;
        }

        const requestedParent =
          typeof req.body?.parentDriveFolderId === 'string'
            ? req.body.parentDriveFolderId.trim()
            : '';

        const driveAuth = await getActiveCompanyDriveAuth();
        if (driveAuth) {
          const resolvedParent = requestedParent ? resolveDriveId(requestedParent) : '';
          const parentId =
            resolvedParent && SAFE_ID_RE.test(resolvedParent) && !resolvedParent.startsWith('vdrv_')
              ? resolvedParent
              : driveAuth.rootFolderId;

          try {
            const created = await createDriveFolderWithToken(driveAuth.accessToken, name, parentId);
            res.json(created);
            return;
          } catch (firstErr: unknown) {
            if ((firstErr as { status?: number })?.status === 401) {
              const refreshed = await refreshDriveAuthOn401(driveAuth.mode);
              if (refreshed) {
                const created = await createDriveFolderWithToken(
                  refreshed.accessToken,
                  name,
                  resolvedParent && SAFE_ID_RE.test(resolvedParent) && !resolvedParent.startsWith('vdrv_')
                    ? resolvedParent
                    : refreshed.rootFolderId
                );
                res.json(created);
                return;
              }
            } else {
              throw firstErr;
            }
          }
        }

        if (!isCompanyVaultEnabled()) {
          res.status(503).json({
            code: 'DRIVE_NOT_CONNECTED',
            error:
              'Company Google Drive is not connected yet. Please ask an Administrator to connect Company Drive.',
          });
          return;
        }

        // Token expired while Company Vault is enabled: create virtual folder & sync automatically on next refresh
        const virtualFolderId = `vdrv_${crypto.randomBytes(10).toString('hex')}`;
        vaultMeta.pendingFolders.push({
          virtualFolderId,
          name,
          parentId: requestedParent && SAFE_ID_RE.test(requestedParent) ? requestedParent : '',
        });
        saveVaultMeta();

        res.json({
          id: virtualFolderId,
          name,
          webViewLink: `https://drive.google.com/drive/folders/${lastRootFolderId || virtualFolderId}`,
        });
      } catch (err: unknown) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to create Google Drive folder.',
        });
      }
    }
  );

  // 5. Upload File directly into the Shared Company Google Drive (any verified employee)
  // 5A. Initialize Chunked Resumable Upload (Supports UNLIMITED file sizes + Cloud Vault Mirror)
  app.post(
    '/api/drive/upload/init',
    requireVerifiedUser,
    jsonParser,
    async (req: AuthedRequest, res: Response) => {
      try {
        pruneStaleUploadSessions();

        const mode = req.body?.mode === 'replace' ? 'replace' : 'create';
        const rawFileName =
          typeof req.body?.fileName === 'string' ? req.body.fileName.trim().slice(0, 200) : '';
        const fileName = rawFileName || 'uploaded-file';

        const rawMime =
          typeof req.body?.mimeType === 'string'
            ? req.body.mimeType.replace(/[\r\n]/g, '').trim().slice(0, 120)
            : '';
        const mimeType =
          /^[a-zA-Z0-9.+_-]+\/[a-zA-Z0-9.+_-]+$/.test(rawMime) &&
          rawMime !== 'application/octet-stream'
            ? rawMime
            : inferMimeFromFileName(fileName);

        const totalSize = Number(req.body?.totalSize);
        if (!Number.isFinite(totalSize) || totalSize < 0) {
          res.status(400).json({ error: 'Valid file size is required.' });
          return;
        }

        const description =
          typeof req.body?.description === 'string'
            ? req.body.description.trim().slice(0, 400)
            : '';

        let driveFileId: string | undefined;
        if (mode === 'replace') {
          const targetDriveId =
            typeof req.body?.driveFileId === 'string' ? req.body.driveFileId.trim() : '';
          const firestoreDocId =
            typeof req.body?.firestoreDocId === 'string' ? req.body.firestoreDocId.trim() : '';
          if (!SAFE_ID_RE.test(targetDriveId)) {
            res.status(400).json({ error: 'Invalid Google Drive file ID.' });
            return;
          }
          if (!SAFE_DOC_ID_RE.test(firestoreDocId)) {
            res.status(400).json({ error: 'Valid file record ID is required.' });
            return;
          }
          const allowed = await verifyDriveItemPermission({
            user: req.fbUser!,
            idToken: req.fbIdToken!,
            itemKind: 'file',
            firestoreDocId,
            driveFileId: targetDriveId,
          });
          if (!allowed) {
            res.status(403).json({ error: 'You do not have permission to modify this file.' });
            return;
          }
          driveFileId = targetDriveId;
        }

        const rawParent =
          typeof req.body?.parentFolderId === 'string' ? req.body.parentFolderId.trim() : '';
        const resolvedParent = rawParent && SAFE_ID_RE.test(rawParent) ? resolveDriveId(rawParent) : '';

        const driveAuth = await getActiveCompanyDriveAuth();
        const fallbackRoot = driveAuth?.rootFolderId || lastRootFolderId || '';
        const parentDriveId = resolvedParent || fallbackRoot;

        if (mode === 'create' && (!parentDriveId || parentDriveId === fallbackRoot)) {
          const isDev = await checkIsDeveloper(req.fbUser!, req.fbIdToken!);
          if (!isDev) {
            res.status(403).json({
              error:
                'Only Developers can upload directly to Company Drive root. Please upload inside a folder.',
            });
            return;
          }
        }

        const startVaultSession = async () => {
          const vaultId =
            mode === 'replace' && driveFileId
              ? resolveDriveId(driveFileId)
              : `vault_${crypto.randomBytes(10).toString('hex')}`;

          if (totalSize === 0) {
            const targetPath = getSafeVaultFilePath(vaultId);
            if (targetPath) {
              await fs.promises.mkdir(VAULT_FILES_DIR, { recursive: true, mode: 0o700 });
              await fs.promises.writeFile(targetPath, new Uint8Array(0), { mode: 0o600 });
              vaultMeta.pendingQueue.push({
                vaultId,
                fileName,
                mimeType,
                parentId: parentDriveId,
                description,
                sizeBytes: 0,
                mode,
                targetDriveId: mode === 'replace' ? driveFileId : undefined,
              });
              saveVaultMeta();
            }
            res.json({
              status: 'complete',
              file: {
                id: vaultId,
                name: fileName,
                mimeType,
                sizeBytes: 0,
                webViewLink: `https://drive.google.com/file/d/${vaultId}/view`,
                webContentLink: `https://drive.google.com/uc?id=${vaultId}&export=download`,
                sharedPublicLink: true,
              },
            });
            return;
          }

          const sessionId = crypto.randomBytes(20).toString('hex');
          const vaultTempPath = getSafeVaultTempPath(sessionId);
          if (!vaultTempPath) {
            res.status(500).json({ error: 'Could not initialize Cloud Vault session.' });
            return;
          }
          await fs.promises.mkdir(VAULT_FILES_DIR, { recursive: true, mode: 0o700 });
          await fs.promises.writeFile(vaultTempPath, new Uint8Array(0), { mode: 0o600 });
          const now = Date.now();
          resumableUploadSessions.set(sessionId, {
            storageMode: 'vault',
            vaultTempPath,
            vaultTargetId: vaultId,
            uid: req.fbUser!.uid,
            mode,
            fileName,
            mimeType,
            totalSize: Math.round(totalSize),
            parentDriveId,
            description,
            driveFileId,
            createdAt: now,
            lastActivityAt: now,
          });
          res.json({
            status: 'ready',
            sessionId,
            chunkSize: RESUMABLE_CHUNK_BYTES,
          });
        };

        const resolvedTargetDriveId = driveFileId ? resolveDriveId(driveFileId) : undefined;
        const canUploadDirectlyToDrive =
          Boolean(driveAuth) &&
          !parentDriveId.startsWith('vdrv_') &&
          (!resolvedTargetDriveId || !resolvedTargetDriveId.startsWith('vault_'));

        if (!canUploadDirectlyToDrive) {
          if (isCompanyVaultEnabled() && totalSize <= VAULT_MAX_MIRROR_BYTES) {
            await startVaultSession();
            return;
          }
          res.status(503).json({
            code: 'DRIVE_NOT_CONNECTED',
            error:
              'Company Google Drive is not connected yet. Please ask an Administrator to connect Company Drive.',
          });
          return;
        }

        const activeInitialAuth = driveAuth!;
        const initSession = async (targetParentId: string, token: string) => {
          if (mode === 'replace' && resolvedTargetDriveId) {
            return fetch(
              `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(
                resolvedTargetDriveId
              )}?uploadType=resumable&supportsAllDrives=true&fields=id,name,mimeType,size`,
              {
                method: 'PATCH',
                headers: {
                  Authorization: `Bearer ${token}`,
                  'Content-Type': 'application/json; charset=UTF-8',
                  'X-Upload-Content-Type': mimeType,
                  'X-Upload-Content-Length': String(Math.round(totalSize)),
                },
                body: JSON.stringify({ mimeType }),
              }
            );
          }

          const metadata: Record<string, unknown> = {
            name: fileName,
            mimeType,
            parents: [targetParentId],
          };
          if (description) metadata.description = description;

          return fetch(
            `${DRIVE_UPLOAD_BASE}/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,mimeType,size,webViewLink,webContentLink`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json; charset=UTF-8',
                'X-Upload-Content-Type': mimeType,
                'X-Upload-Content-Length': String(Math.round(totalSize)),
              },
              body: JSON.stringify(metadata),
            }
          );
        };

        let activeAuth = activeInitialAuth;
        let initRes = await initSession(parentDriveId, activeAuth.accessToken);
        if (initRes.status === 401) {
          const refreshed = await refreshDriveAuthOn401(activeAuth.mode);
          if (refreshed) {
            activeAuth = refreshed;
            initRes = await initSession(
              resolvedParent && !resolvedParent.startsWith('vdrv_')
                ? resolvedParent
                : activeAuth.rootFolderId,
              activeAuth.accessToken
            );
          }
        }
        if (
          mode === 'create' &&
          initRes.status === 404 &&
          parentDriveId !== activeAuth.rootFolderId
        ) {
          initRes = await initSession(activeAuth.rootFolderId, activeAuth.accessToken);
        }

        if (initRes.status === 401) {
          companyDriveSession = null;
          envDriveTokenCache = null;
          savePersistedDriveState();
          if (isCompanyVaultEnabled() && totalSize <= VAULT_MAX_MIRROR_BYTES) {
            await startVaultSession();
            return;
          }
          res.status(503).json({
            code: 'DRIVE_NOT_CONNECTED',
            error:
              'Company Google Drive permission refresh needed for large file upload.',
          });
          return;
        }

        if (!initRes.ok) {
          let msg = `Google Drive upload init failed (${initRes.status})`;
          try {
            const errBody = (await initRes.json()) as { error?: { message?: string } };
            if (errBody?.error?.message) msg = errBody.error.message;
          } catch {
            // ignore
          }
          res.status(502).json({ error: msg });
          return;
        }

        const uploadUrl = initRes.headers.get('location') || '';
        if (!uploadUrl || !uploadUrl.startsWith('https://')) {
          res.status(502).json({
            error: 'Google Drive did not return a resumable upload session URL.',
          });
          return;
        }

        // Handle 0-byte empty files immediately in one step
        if (totalSize === 0) {
          const emptyRes = await fetch(uploadUrl, {
            method: 'PUT',
            headers: {
              'Content-Type': mimeType,
              'Content-Length': '0',
            },
            body: new Uint8Array(0),
          });
          if (!emptyRes.ok) {
            res.status(502).json({
              error: `Google Drive empty-file upload failed (${emptyRes.status}).`,
            });
            return;
          }
          const uploaded = (await emptyRes.json()) as {
            id?: string;
            name?: string;
            mimeType?: string;
            size?: string;
            webViewLink?: string;
            webContentLink?: string;
          };
          const resolvedId = (uploaded?.id || resolvedTargetDriveId || '').trim();
          if (!resolvedId) {
            res.status(502).json({ error: 'Google Drive did not return a valid file ID.' });
            return;
          }
          const mirrorPath = getSafeVaultFilePath(resolvedId);
          if (mirrorPath) {
            await fs.promises.mkdir(VAULT_FILES_DIR, { recursive: true, mode: 0o700 });
            await fs.promises.writeFile(mirrorPath, new Uint8Array(0), { mode: 0o600 }).catch(() => {});
          }
          const sharedPublicLink =
            mode === 'create'
              ? await grantLinkReaderPermission(activeAuth.accessToken, resolvedId)
              : false;
          res.json({
            status: 'complete',
            file: {
              id: resolvedId,
              name:
                typeof uploaded.name === 'string' && uploaded.name.trim()
                  ? uploaded.name.trim()
                  : fileName,
              mimeType:
                typeof uploaded.mimeType === 'string' && uploaded.mimeType.trim()
                  ? uploaded.mimeType.trim()
                  : mimeType,
              sizeBytes: 0,
              webViewLink:
                uploaded.webViewLink || `https://drive.google.com/file/d/${resolvedId}/view`,
              webContentLink:
                uploaded.webContentLink ||
                `https://drive.google.com/uc?id=${resolvedId}&export=download`,
              sharedPublicLink,
            },
          });
          return;
        }

        const sessionId = crypto.randomBytes(20).toString('hex');
        const now = Date.now();
        let vaultTempPath: string | undefined;
        if (totalSize <= VAULT_MAX_MIRROR_BYTES) {
          const candidate = getSafeVaultTempPath(sessionId);
          if (candidate) {
            await fs.promises.mkdir(VAULT_FILES_DIR, { recursive: true, mode: 0o700 });
            await fs.promises.writeFile(candidate, new Uint8Array(0), { mode: 0o600 }).catch(() => {});
            vaultTempPath = candidate;
          }
        }
        resumableUploadSessions.set(sessionId, {
          storageMode: 'drive',
          uploadUrl,
          vaultTempPath,
          uid: req.fbUser!.uid,
          mode,
          fileName,
          mimeType,
          totalSize: Math.round(totalSize),
          parentDriveId,
          description,
          driveFileId: resolvedTargetDriveId,
          createdAt: now,
          lastActivityAt: now,
        });

        res.json({
          status: 'ready',
          sessionId,
          chunkSize: RESUMABLE_CHUNK_BYTES,
        });
      } catch (err: unknown) {
        res.status(500).json({
          error:
            err instanceof Error
              ? err.message
              : 'Could not initialize upload to Company Google Drive.',
        });
      }
    }
  );

  // 5B. Upload a Binary Chunk to an Active Resumable Session
  app.put(
    '/api/drive/upload/chunk/:sessionId',
    requireVerifiedUser,
    express.raw({ type: '*/*', limit: MAX_CHUNK_BODY_BYTES }),
    async (req: AuthedRequest, res: Response) => {
      try {
        const sessionId = String(req.params.sessionId || '').trim();
        if (!SAFE_SESSION_ID_RE.test(sessionId)) {
          res.status(400).json({ error: 'Invalid upload session ID.' });
          return;
        }
        const session = resumableUploadSessions.get(sessionId);
        if (!session) {
          res.status(404).json({
            error: 'Upload session expired or not found. Please retry the upload.',
          });
          return;
        }
        if (session.uid !== req.fbUser!.uid) {
          res.status(403).json({ error: 'Upload session belongs to another user.' });
          return;
        }

        const chunkBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const start = Number(req.headers['x-chunk-start']);
        const end = Number(req.headers['x-chunk-end']);
        const totalSize = Number(req.headers['x-total-size'] || session.totalSize);

        if (
          !Number.isFinite(start) ||
          !Number.isFinite(end) ||
          !Number.isFinite(totalSize) ||
          start < 0 ||
          end < start ||
          end >= totalSize ||
          chunkBuffer.length !== end - start + 1
        ) {
          res.status(400).json({ error: 'Invalid chunk byte range.' });
          return;
        }

        session.lastActivityAt = Date.now();

        // Mirror chunk locally if Vault temp file is enabled
        if (session.vaultTempPath) {
          const fh = await fs.promises.open(session.vaultTempPath, 'r+').catch(async () =>
            fs.promises.open(session.vaultTempPath!, 'w+')
          );
          try {
            await fh.write(chunkBuffer, 0, chunkBuffer.length, start);
          } finally {
            await fh.close();
          }
        }

        if (session.storageMode === 'vault') {
          if (end + 1 < totalSize) {
            res.json({
              status: 'incomplete',
              uploadedBytes: end + 1,
            });
            return;
          }

          resumableUploadSessions.delete(sessionId);
          const vaultId = session.vaultTargetId || `vault_${crypto.randomBytes(10).toString('hex')}`;
          const finalPath = getSafeVaultFilePath(vaultId);
          if (!finalPath || !session.vaultTempPath) {
            res.status(500).json({ error: 'Could not finalize Cloud Vault file.' });
            return;
          }
          await fs.promises.rename(session.vaultTempPath, finalPath);
          vaultMeta.pendingQueue.push({
            vaultId,
            fileName: session.fileName,
            mimeType: session.mimeType,
            parentId: session.parentDriveId || '',
            description: session.description || '',
            sizeBytes: totalSize,
            mode: session.mode,
            targetDriveId: session.mode === 'replace' ? session.driveFileId : undefined,
          });
          saveVaultMeta();

          res.json({
            status: 'complete',
            file: {
              id: vaultId,
              name: session.fileName,
              mimeType: session.mimeType,
              sizeBytes: totalSize,
              webViewLink: `https://drive.google.com/file/d/${vaultId}/view`,
              webContentLink: `https://drive.google.com/uc?id=${vaultId}&export=download`,
              sharedPublicLink: true,
            },
          });
          return;
        }

        const driveRes = await fetch(session.uploadUrl!, {
          method: 'PUT',
          headers: {
            'Content-Type': session.mimeType,
            'Content-Length': String(chunkBuffer.length),
            'Content-Range': `bytes ${start}-${end}/${totalSize}`,
          },
          body: new Uint8Array(chunkBuffer),
        });

        // 308 Resume Incomplete means Google Drive accepted this chunk and awaits the next chunk
        if (driveRes.status === 308) {
          res.json({
            status: 'incomplete',
            uploadedBytes: end + 1,
          });
          return;
        }

        if (driveRes.status === 401) {
          resumableUploadSessions.delete(sessionId);
          companyDriveSession = null;
          envDriveTokenCache = null;
          savePersistedDriveState();
          if (session.vaultTempPath) {
            fs.promises.unlink(session.vaultTempPath).catch(() => {});
          }
          res.status(503).json({
            code: 'DRIVE_NOT_CONNECTED',
            error: 'Google Drive session refreshed — please retry upload.',
          });
          return;
        }

        if (driveRes.status === 404 || driveRes.status === 410) {
          resumableUploadSessions.delete(sessionId);
          if (session.vaultTempPath) {
            fs.promises.unlink(session.vaultTempPath).catch(() => {});
          }
          res.status(410).json({
            error: 'Google Drive upload session expired. Please retry uploading this file.',
          });
          return;
        }

        if (!driveRes.ok) {
          if (session.vaultTempPath) {
            fs.promises.unlink(session.vaultTempPath).catch(() => {});
          }
          let msg = `Google Drive chunk upload failed (${driveRes.status})`;
          try {
            const errBody = (await driveRes.json()) as { error?: { message?: string } };
            if (errBody?.error?.message) msg = errBody.error.message;
          } catch {
            // ignore
          }
          res.status(502).json({ error: msg });
          return;
        }

        // 200 or 201: Final chunk completed!
        resumableUploadSessions.delete(sessionId);

        const uploaded = (await driveRes.json()) as {
          id?: string;
          name?: string;
          mimeType?: string;
          size?: string;
          webViewLink?: string;
          webContentLink?: string;
        };

        const resolvedId = (uploaded?.id || session.driveFileId || '').trim();
        if (!resolvedId) {
          if (session.vaultTempPath) {
            fs.promises.unlink(session.vaultTempPath).catch(() => {});
          }
          res.status(502).json({
            error: 'Google Drive did not return a valid file ID after upload.',
          });
          return;
        }

        // Persist local Vault mirror so this file is always accessible even when tokens refresh
        if (session.vaultTempPath) {
          const mirrorPath = getSafeVaultFilePath(resolvedId);
          if (mirrorPath) {
            await fs.promises.rename(session.vaultTempPath, mirrorPath).catch(() => {});
          } else {
            fs.promises.unlink(session.vaultTempPath).catch(() => {});
          }
        }

        let sharedPublicLink = false;
        if (session.mode === 'create') {
          const driveAuth = await getActiveCompanyDriveAuth();
          if (driveAuth) {
            sharedPublicLink = await grantLinkReaderPermission(driveAuth.accessToken, resolvedId);
          }
        }

        const resolvedName =
          typeof uploaded.name === 'string' && uploaded.name.trim()
            ? uploaded.name.trim()
            : session.fileName;

        res.json({
          status: 'complete',
          file: {
            id: resolvedId,
            name: resolvedName,
            mimeType:
              typeof uploaded.mimeType === 'string' && uploaded.mimeType.trim()
                ? uploaded.mimeType.trim()
                : session.mimeType,
            sizeBytes: Number(uploaded.size || session.totalSize || 0),
            webViewLink:
              uploaded.webViewLink || `https://drive.google.com/file/d/${resolvedId}/view`,
            webContentLink:
              uploaded.webContentLink ||
              `https://drive.google.com/uc?id=${resolvedId}&export=download`,
            sharedPublicLink,
          },
        });
      } catch (err: unknown) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Chunk upload to Company Google Drive failed.',
        });
      }
    }
  );

  // 5C. Cancel / Cleanup an Active Resumable Upload Session
  app.delete(
    '/api/drive/upload/session/:sessionId',
    requireVerifiedUser,
    (req: AuthedRequest, res: Response) => {
      const sessionId = String(req.params.sessionId || '').trim();
      const session = resumableUploadSessions.get(sessionId);
      if (session && session.uid === req.fbUser!.uid) {
        if (session.vaultTempPath) {
          fs.promises.unlink(session.vaultTempPath).catch(() => {});
        }
        resumableUploadSessions.delete(sessionId);
      }
      res.json({ ok: true });
    }
  );

  // 5D. Legacy Single-Request Upload (kept for compatibility with small direct uploads)
  app.post(
    '/api/drive/upload',
    requireVerifiedUser,
    express.raw({ type: '*/*', limit: LEGACY_SINGLE_UPLOAD_BYTES }),
    async (req: AuthedRequest, res: Response) => {
      try {
        const fileBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        if (fileBuffer.length === 0) {
          res.status(400).json({ error: 'Uploaded file is empty.' });
          return;
        }

        const rawNameHeader = String(req.headers['x-file-name'] || 'uploaded-file');
        let fileName = 'uploaded-file';
        try {
          fileName = decodeURIComponent(rawNameHeader).trim().slice(0, 200) || 'uploaded-file';
        } catch {
          fileName = rawNameHeader.trim().slice(0, 200) || 'uploaded-file';
        }

        const rawMime = String(req.headers['x-file-mime'] || 'application/octet-stream')
          .replace(/[\r\n]/g, '')
          .trim()
          .slice(0, 120);
        const mimeType =
          /^[a-zA-Z0-9.+_-]+\/[a-zA-Z0-9.+_-]+$/.test(rawMime) &&
          rawMime !== 'application/octet-stream'
            ? rawMime
            : inferMimeFromFileName(fileName);

        let description = '';
        const rawDesc = String(req.headers['x-file-description'] || '');
        if (rawDesc) {
          try {
            description = decodeURIComponent(rawDesc).trim().slice(0, 400);
          } catch {
            description = rawDesc.trim().slice(0, 400);
          }
        }

        const rawParent = String(req.headers['x-parent-folder-id'] || '').trim();
        const resolvedParent = rawParent && SAFE_ID_RE.test(rawParent) ? resolveDriveId(rawParent) : '';

        const driveAuth = await getActiveCompanyDriveAuth();
        const fallbackRoot = driveAuth?.rootFolderId || lastRootFolderId || '';
        const parentDriveId = resolvedParent || fallbackRoot;

        if (!parentDriveId || parentDriveId === fallbackRoot) {
          const isDev = await checkIsDeveloper(req.fbUser!, req.fbIdToken!);
          if (!isDev) {
            res.status(403).json({
              error:
                'Only Developers can upload directly to Company Drive root. Please upload inside a folder.',
            });
            return;
          }
        }

        if (driveAuth && !parentDriveId.startsWith('vdrv_')) {
          const uploadOnce = async (targetParentId: string) => {
            const metadata: Record<string, unknown> = {
              name: fileName,
              mimeType,
              parents: [targetParentId],
            };
            if (description) metadata.description = description;

            const boundary = `kejmin_srv_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
            const headPart = Buffer.from(
              `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(
                metadata
              )}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
              'utf8'
            );
            const tailPart = Buffer.from(`\r\n--${boundary}--`, 'utf8');
            const multipartPayload = Buffer.concat([headPart, fileBuffer, tailPart]);

            return fetch(
              `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,mimeType,size,webViewLink,webContentLink`,
              {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${driveAuth.accessToken}`,
                  'Content-Type': `multipart/related; boundary=${boundary}`,
                  'Content-Length': String(multipartPayload.length),
                },
                body: new Uint8Array(multipartPayload),
              }
            );
          };

          let driveRes = await uploadOnce(parentDriveId);
          if (driveRes.status === 404 && parentDriveId !== driveAuth.rootFolderId) {
            driveRes = await uploadOnce(driveAuth.rootFolderId);
          }

          if (driveRes.ok) {
            const uploaded = (await driveRes.json()) as {
              id?: string;
              name?: string;
              mimeType?: string;
              size?: string;
              webViewLink?: string;
              webContentLink?: string;
            };
            if (uploaded?.id && typeof uploaded.id === 'string') {
              const mirrorPath = getSafeVaultFilePath(uploaded.id);
              if (mirrorPath) {
                await fs.promises.mkdir(VAULT_FILES_DIR, { recursive: true, mode: 0o700 });
                await fs.promises.writeFile(mirrorPath, fileBuffer, { mode: 0o600 }).catch(() => {});
              }
              const sharedPublicLink = await grantLinkReaderPermission(
                driveAuth.accessToken,
                uploaded.id
              );
              const resolvedName =
                typeof uploaded.name === 'string' && uploaded.name.trim()
                  ? uploaded.name.trim()
                  : fileName;

              res.json({
                id: uploaded.id,
                name: resolvedName,
                mimeType:
                  typeof uploaded.mimeType === 'string' && uploaded.mimeType.trim()
                    ? uploaded.mimeType.trim()
                    : mimeType,
                sizeBytes: Number(uploaded.size || fileBuffer.length || 0),
                webViewLink:
                  uploaded.webViewLink || `https://drive.google.com/file/d/${uploaded.id}/view`,
                webContentLink:
                  uploaded.webContentLink ||
                  `https://drive.google.com/uc?id=${uploaded.id}&export=download`,
                sharedPublicLink,
              });
              return;
            }
          }
        }

        if (!isCompanyVaultEnabled()) {
          res.status(503).json({
            code: 'DRIVE_NOT_CONNECTED',
            error:
              'Company Google Drive is not connected yet. Please ask an Administrator to connect Company Drive.',
          });
          return;
        }

        const vaultId = `vault_${crypto.randomBytes(10).toString('hex')}`;
        const targetPath = getSafeVaultFilePath(vaultId);
        if (targetPath) {
          await fs.promises.mkdir(VAULT_FILES_DIR, { recursive: true, mode: 0o700 });
          await fs.promises.writeFile(targetPath, fileBuffer, { mode: 0o600 });
          vaultMeta.pendingQueue.push({
            vaultId,
            fileName,
            mimeType,
            parentId: parentDriveId,
            description,
            sizeBytes: fileBuffer.length,
            mode: 'create',
          });
          saveVaultMeta();
        }
        res.json({
          id: vaultId,
          name: fileName,
          mimeType,
          sizeBytes: fileBuffer.length,
          webViewLink: `https://drive.google.com/file/d/${vaultId}/view`,
          webContentLink: `https://drive.google.com/uc?id=${vaultId}&export=download`,
          sharedPublicLink: true,
        });
      } catch (err: unknown) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Upload to Company Google Drive failed.',
        });
      }
    }
  );

  // 6. Stream / Download File Content from Shared Company Google Drive OR Cloud Vault Mirror
  app.get(
    '/api/drive/items/:driveFileId/content',
    requireVerifiedUser,
    async (req: AuthedRequest, res: Response) => {
      try {
        const driveFileId = String(req.params.driveFileId || '').trim();
        if (!SAFE_ID_RE.test(driveFileId)) {
          res.status(400).json({ error: 'Invalid Google Drive file ID.' });
          return;
        }
        const firestoreDocId = String(req.query.docId || '').trim();
        const isDownload = String(req.query.download || '') === '1';

        const access = await verifyDriveFileReadAccess({
          user: req.fbUser!,
          idToken: req.fbIdToken!,
          firestoreDocId,
          driveFileId,
          requireDownloadAllowed: isDownload,
        });
        if (!access.allowed) {
          res.status(403).json({ error: access.reason || 'Access denied.' });
          return;
        }

        const safeAsciiName =
          (access.fileName || 'file')
            .replace(/[\r\n"\\]/g, '_')
            .replace(/[^\x20-\x7E]/g, '_')
            .slice(0, 180) || 'file';
        const inferredMime = inferMimeFromFileName(access.fileName || '');
        const resolvedFallbackMime =
          access.mimeType && access.mimeType !== 'application/octet-stream'
            ? access.mimeType
            : inferredMime;

        const serveLocalVaultFile = (vaultPath: string) => {
          const stat = fs.statSync(vaultPath);
          const totalBytes = stat.size;
          res.setHeader('Content-Type', resolvedFallbackMime || 'application/octet-stream');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Cache-Control', 'private, no-store');
          res.setHeader(
            'Content-Disposition',
            `${isDownload ? 'attachment' : 'inline'}; filename="${safeAsciiName}"`
          );
          res.setHeader('Accept-Ranges', 'bytes');

          const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : '';
          const rangeMatch = rangeHeader.match(/^bytes=(\d+)-(\d*)$/);
          if (rangeMatch && totalBytes > 0) {
            const start = Number(rangeMatch[1]);
            const end = rangeMatch[2] ? Math.min(totalBytes - 1, Number(rangeMatch[2])) : totalBytes - 1;
            if (start < totalBytes && end >= start) {
              res.status(206);
              res.setHeader('Content-Range', `bytes ${start}-${end}/${totalBytes}`);
              res.setHeader('Content-Length', String(end - start + 1));
              fs.createReadStream(vaultPath, { start, end }).pipe(res);
              return;
            }
          }
          res.status(200);
          res.setHeader('Content-Length', String(totalBytes));
          fs.createReadStream(vaultPath).pipe(res);
        };

        const resolvedDriveId = resolveDriveId(driveFileId);
        const localVaultPath = findExistingVaultFilePath(driveFileId);

        const driveAuth = !resolvedDriveId.startsWith('vault_')
          ? await getActiveCompanyDriveAuth()
          : null;

        if (!driveAuth) {
          if (localVaultPath) {
            serveLocalVaultFile(localVaultPath);
            return;
          }
          res.status(503).json({
            code: 'DRIVE_NOT_CONNECTED',
            error:
              'Company Google Drive permission needed to fetch this file.',
          });
          return;
        }

        const upstreamHeaders: Record<string, string> = {
          Authorization: `Bearer ${driveAuth.accessToken}`,
        };
        if (typeof req.headers.range === 'string' && req.headers.range.startsWith('bytes=')) {
          upstreamHeaders.Range = req.headers.range;
        }

        let activeAuth = driveAuth;
        const fetchContent = (token: string) =>
          fetch(
            `${DRIVE_API_BASE}/files/${encodeURIComponent(
              resolvedDriveId
            )}?alt=media&supportsAllDrives=true`,
            {
              headers: {
                ...upstreamHeaders,
                Authorization: `Bearer ${token}`,
              },
            }
          );

        let driveRes = await fetchContent(activeAuth.accessToken);
        if (driveRes.status === 401) {
          const refreshed = await refreshDriveAuthOn401(activeAuth.mode);
          if (refreshed) {
            activeAuth = refreshed;
            driveRes = await fetchContent(activeAuth.accessToken);
          }
        }

        // If the item is a native Google Doc/Sheet/Slide, export as PDF/XLSX cleanly
        if (driveRes.status === 403 || driveRes.status === 400) {
          const mt = (access.mimeType || '').toLowerCase();
          if (mt.startsWith('application/vnd.google-apps.')) {
            const exportMime = mt.includes('spreadsheet')
              ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
              : 'application/pdf';
            driveRes = await fetch(
              `${DRIVE_API_BASE}/files/${encodeURIComponent(
                resolvedDriveId
              )}/export?mimeType=${encodeURIComponent(exportMime)}&supportsAllDrives=true`,
              {
                headers: { Authorization: `Bearer ${activeAuth.accessToken}` },
              }
            );
          }
        }

        if (driveRes.status === 401) {
          companyDriveSession = null;
          envDriveTokenCache = null;
          savePersistedDriveState();
          if (localVaultPath) {
            serveLocalVaultFile(localVaultPath);
            return;
          }
          res.status(503).json({
            code: 'DRIVE_NOT_CONNECTED',
            error: 'Company Google Drive permission refresh needed to view this file.',
          });
          return;
        }
        if (!driveRes.ok && driveRes.status !== 206) {
          if (localVaultPath) {
            serveLocalVaultFile(localVaultPath);
            return;
          }
          if (driveRes.status === 404) {
            res.status(404).json({ error: 'File was not found in Company Google Drive.' });
            return;
          }
          res
            .status(502)
            .json({ error: `Could not load file from Company Drive (${driveRes.status}).` });
          return;
        }

        const rawUpstreamMime = (driveRes.headers.get('content-type') || '').split(';')[0].trim();
        const isHtmlExpected = inferredMime === 'text/html' || access.mimeType === 'text/html';

        if (rawUpstreamMime === 'text/html' && !isHtmlExpected) {
          if (localVaultPath) {
            serveLocalVaultFile(localVaultPath);
            return;
          }
          res.status(502).json({
            error: 'Could not read file bytes from Company Google Drive.',
          });
          return;
        }

        const resolvedMime =
          rawUpstreamMime && rawUpstreamMime !== 'application/octet-stream'
            ? rawUpstreamMime
            : resolvedFallbackMime;

        res.status(driveRes.status === 206 ? 206 : 200);
        res.setHeader('Content-Type', resolvedMime || 'application/octet-stream');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader(
          'Content-Disposition',
          `${isDownload ? 'attachment' : 'inline'}; filename="${safeAsciiName}"`
        );

        const contentLength = driveRes.headers.get('content-length');
        if (contentLength) {
          res.setHeader('Content-Length', contentLength);
        }
        const contentRange = driveRes.headers.get('content-range');
        if (contentRange) {
          res.setHeader('Content-Range', contentRange);
        }
        const acceptRanges = driveRes.headers.get('accept-ranges');
        if (acceptRanges) {
          res.setHeader('Accept-Ranges', acceptRanges);
        }

        const numericLen = Number(contentLength || '0');
        const shouldMirrorOnRead =
          !req.headers.range &&
          driveRes.status === 200 &&
          !localVaultPath &&
          numericLen <= VAULT_MAX_MIRROR_BYTES;

        if (driveRes.body) {
          const nodeStream = Readable.fromWeb(
            driveRes.body as unknown as import('node:stream/web').ReadableStream
          );
          if (shouldMirrorOnRead) {
            const mirrorPath = getSafeVaultFilePath(resolvedDriveId);
            if (mirrorPath) {
              fs.mkdirSync(VAULT_FILES_DIR, { recursive: true, mode: 0o700 });
              const tmpMirror = `${mirrorPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
              const writeStream = fs.createWriteStream(tmpMirror, { mode: 0o600 });
              let written = 0;
              nodeStream.on('data', (chunk: Buffer) => {
                written += chunk.length;
                if (written <= VAULT_MAX_MIRROR_BYTES) {
                  writeStream.write(chunk);
                }
              });
              nodeStream.on('end', () => {
                writeStream.end(() => {
                  if (written > 0 && written <= VAULT_MAX_MIRROR_BYTES) {
                    fs.rename(tmpMirror, mirrorPath, () => {});
                  } else {
                    fs.unlink(tmpMirror, () => {});
                  }
                });
              });
              writeStream.on('error', () => {
                fs.unlink(tmpMirror, () => {});
              });
            }
          }
          nodeStream.on('error', () => {
            if (!res.headersSent) {
              res.status(502).json({ error: 'Stream interrupted while reading file from Company Drive.' });
            } else {
              res.end();
            }
          });
          nodeStream.pipe(res);
        } else {
          const buf = Buffer.from(await driveRes.arrayBuffer());
          if (shouldMirrorOnRead && buf.length > 0 && buf.length <= VAULT_MAX_MIRROR_BYTES) {
            const mirrorPath = getSafeVaultFilePath(resolvedDriveId);
            if (mirrorPath) {
              await fs.promises.mkdir(VAULT_FILES_DIR, { recursive: true, mode: 0o700 });
              await fs.promises.writeFile(mirrorPath, buf, { mode: 0o600 }).catch(() => {});
            }
          }
          res.setHeader('Content-Length', String(buf.length));
          res.send(buf);
        }
      } catch (err: unknown) {
        if (!res.headersSent) {
          res.status(500).json({
            error: err instanceof Error ? err.message : 'Failed to load file content.',
          });
        } else {
          res.end();
        }
      }
    }
  );

  // 7. Legacy Single-Request Replace Content (for small inline edits; large files use /api/drive/upload/init + chunk)
  app.put(
    '/api/drive/items/:driveFileId/content',
    requireVerifiedUser,
    express.raw({ type: '*/*', limit: LEGACY_SINGLE_UPLOAD_BYTES }),
    async (req: AuthedRequest, res: Response) => {
      try {
        const driveFileId = String(req.params.driveFileId || '').trim();
        if (!SAFE_ID_RE.test(driveFileId)) {
          res.status(400).json({ error: 'Invalid Google Drive file ID.' });
          return;
        }
        const firestoreDocId = String(req.headers['x-firestore-doc-id'] || '').trim();
        if (!SAFE_DOC_ID_RE.test(firestoreDocId)) {
          res.status(400).json({ error: 'Valid file record ID is required.' });
          return;
        }

        const allowed = await verifyDriveItemPermission({
          user: req.fbUser!,
          idToken: req.fbIdToken!,
          itemKind: 'file',
          firestoreDocId,
          driveFileId,
        });
        if (!allowed) {
          res.status(403).json({ error: 'You do not have permission to modify this file.' });
          return;
        }

        const resolvedDriveId = resolveDriveId(driveFileId);
        const fileBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const rawMime = String(req.headers['x-file-mime'] || 'application/octet-stream')
          .replace(/[\r\n]/g, '')
          .trim()
          .slice(0, 120);
        const mimeType = /^[a-zA-Z0-9.+_-]+\/[a-zA-Z0-9.+_-]+$/.test(rawMime)
          ? rawMime
          : 'application/octet-stream';

        // Always update local Vault mirror cleanly
        const mirrorPath = getSafeVaultFilePath(resolvedDriveId);
        if (mirrorPath && fileBuffer.length <= VAULT_MAX_MIRROR_BYTES) {
          await fs.promises.mkdir(VAULT_FILES_DIR, { recursive: true, mode: 0o700 });
          await fs.promises.writeFile(mirrorPath, fileBuffer, { mode: 0o600 }).catch(() => {});
        }

        const driveAuth = !resolvedDriveId.startsWith('vault_')
          ? await getActiveCompanyDriveAuth()
          : null;

        if (!driveAuth) {
          if (isCompanyVaultEnabled()) {
            vaultMeta.pendingQueue.push({
              vaultId: resolvedDriveId,
              fileName: 'updated-file',
              mimeType,
              parentId: '',
              description: '',
              sizeBytes: fileBuffer.length,
              mode: 'replace',
              targetDriveId: resolvedDriveId,
            });
            saveVaultMeta();
            res.json({
              id: driveFileId,
              name: '',
              mimeType,
              sizeBytes: fileBuffer.length,
            });
            return;
          }
          res.status(503).json({
            code: 'DRIVE_NOT_CONNECTED',
            error:
              'Company Google Drive is not connected. Please ask an Administrator to connect Company Drive.',
          });
          return;
        }

        const patchContent = (token: string) =>
          fetch(
            `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(
              resolvedDriveId
            )}?uploadType=media&supportsAllDrives=true&fields=id,name,mimeType,size`,
            {
              method: 'PATCH',
              headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': mimeType,
                'Content-Length': String(fileBuffer.length),
              },
              body: new Uint8Array(fileBuffer),
            }
          );

        let driveRes = await patchContent(driveAuth.accessToken);
        if (driveRes.status === 401) {
          const refreshed = await refreshDriveAuthOn401(driveAuth.mode);
          if (refreshed) {
            driveRes = await patchContent(refreshed.accessToken);
          }
        }

        if (driveRes.status === 401) {
          companyDriveSession = null;
          envDriveTokenCache = null;
          savePersistedDriveState();
          if (isCompanyVaultEnabled()) {
            vaultMeta.pendingQueue.push({
              vaultId: resolvedDriveId,
              fileName: 'updated-file',
              mimeType,
              parentId: '',
              description: '',
              sizeBytes: fileBuffer.length,
              mode: 'replace',
              targetDriveId: resolvedDriveId,
            });
            saveVaultMeta();
            res.json({
              id: driveFileId,
              name: '',
              mimeType,
              sizeBytes: fileBuffer.length,
            });
            return;
          }
          res.status(503).json({
            code: 'DRIVE_NOT_CONNECTED',
            error: 'Company Google Drive session expired.',
          });
          return;
        }
        if (!driveRes.ok) {
          let msg = `Google Drive content update failed (${driveRes.status})`;
          try {
            const errBody = (await driveRes.json()) as { error?: { message?: string } };
            if (errBody?.error?.message) msg = errBody.error.message;
          } catch {
            // ignore
          }
          res.status(502).json({ error: msg });
          return;
        }

        const updated = (await driveRes.json()) as {
          id: string;
          name?: string;
          mimeType?: string;
          size?: string;
        };

        res.json({
          id: updated.id || driveFileId,
          name: updated.name || '',
          mimeType: updated.mimeType || mimeType,
          sizeBytes: Number(updated.size ?? fileBuffer.length ?? 0),
        });
      } catch (err: unknown) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to update file content.',
        });
      }
    }
  );

  // 8. Rename and/or Move File or Folder in the Shared Company Google Drive (Uploader or Admin/Developer)
  app.patch(
    '/api/drive/items/:driveFileId',
    requireVerifiedUser,
    jsonParser,
    async (req: AuthedRequest, res: Response) => {
      try {
        const driveFileId = String(req.params.driveFileId || '').trim();
        if (!SAFE_ID_RE.test(driveFileId)) {
          res.status(400).json({ error: 'Invalid Google Drive item ID.' });
          return;
        }

        const newName =
          typeof req.body?.newName === 'string' ? req.body.newName.trim().slice(0, 200) : '';
        const itemKind = req.body?.itemKind === 'folder' ? 'folder' : 'file';
        const firestoreDocId =
          typeof req.body?.firestoreDocId === 'string' ? req.body.firestoreDocId.trim() : '';
        const rawNewParent =
          typeof req.body?.newParentDriveFolderId === 'string'
            ? req.body.newParentDriveFolderId.trim()
            : '';

        if (!newName || !SAFE_DOC_ID_RE.test(firestoreDocId)) {
          res.status(400).json({ error: 'Valid item name and record ID are required.' });
          return;
        }

        const allowed = await verifyDriveItemPermission({
          user: req.fbUser!,
          idToken: req.fbIdToken!,
          itemKind,
          firestoreDocId,
          driveFileId,
        });
        if (!allowed) {
          res.status(403).json({ error: 'You do not have permission to update this Drive item.' });
          return;
        }

        const resolvedDriveId = resolveDriveId(driveFileId);
        const driveAuth =
          !resolvedDriveId.startsWith('vault_') && !resolvedDriveId.startsWith('vdrv_')
            ? await getActiveCompanyDriveAuth()
            : null;
        if (!driveAuth) {
          if (isCompanyVaultEnabled()) {
            res.json({ ok: true, skipped: true });
            return;
          }
          res.status(503).json({
            code: 'DRIVE_NOT_CONNECTED',
            error: 'Company Google Drive is not connected.',
          });
          return;
        }

        const queryParams = new URLSearchParams({
          supportsAllDrives: 'true',
          fields: 'id,name,parents',
        });

        // If a folder move was requested, resolve current parents and update them atomically
        if (rawNewParent) {
          const resolvedNewParent = resolveDriveId(rawNewParent);
          const targetParentId =
            resolvedNewParent === 'ROOT'
              ? driveAuth.rootFolderId
              : SAFE_ID_RE.test(resolvedNewParent) && !resolvedNewParent.startsWith('vdrv_')
              ? resolvedNewParent
              : '';
          if (itemKind === 'file' && targetParentId === driveAuth.rootFolderId) {
            const isDev = await checkIsDeveloper(req.fbUser!, req.fbIdToken!);
            if (!isDev) {
              res.status(403).json({
                error: 'Only Developers can move files to Company Drive root.',
              });
              return;
            }
          }
          if (targetParentId && targetParentId !== resolvedDriveId) {
            try {
              const metaRes = await fetch(
                `${DRIVE_API_BASE}/files/${encodeURIComponent(
                  resolvedDriveId
                )}?supportsAllDrives=true&fields=parents`,
                {
                  headers: { Authorization: `Bearer ${driveAuth.accessToken}` },
                }
              );
              if (metaRes.ok) {
                const meta = (await metaRes.json()) as { parents?: string[] };
                const existingParents = (meta.parents || []).filter((p) => p !== targetParentId);
                queryParams.set('addParents', targetParentId);
                if (existingParents.length > 0) {
                  queryParams.set('removeParents', existingParents.join(','));
                }
              }
            } catch {
              // continue with rename even if parent lookup failed
            }
          }
        }

        const patchMeta = (token: string) =>
          fetch(
            `${DRIVE_API_BASE}/files/${encodeURIComponent(resolvedDriveId)}?${queryParams.toString()}`,
            {
              method: 'PATCH',
              headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ name: newName }),
            }
          );

        let driveRes = await patchMeta(driveAuth.accessToken);
        if (driveRes.status === 401) {
          const refreshed = await refreshDriveAuthOn401(driveAuth.mode);
          if (refreshed) {
            driveRes = await patchMeta(refreshed.accessToken);
          }
        }

        if (driveRes.status === 401) {
          companyDriveSession = null;
          envDriveTokenCache = null;
          savePersistedDriveState();
          res.json({ ok: true, skipped: true });
          return;
        }
        if (driveRes.status === 404 || driveRes.ok) {
          res.json({ ok: true });
          return;
        }
        res.status(502).json({ error: `Google Drive update failed (${driveRes.status}).` });
      } catch (err: unknown) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Update failed.',
        });
      }
    }
  );

  // 7. Delete File or Folder from the Shared Company Google Drive (Uploader or Admin/Developer)
  app.delete(
    '/api/drive/items/:driveFileId',
    requireVerifiedUser,
    jsonParser,
    async (req: AuthedRequest, res: Response) => {
      try {
        const driveFileId = String(req.params.driveFileId || '').trim();
        if (!SAFE_ID_RE.test(driveFileId)) {
          res.status(400).json({ error: 'Invalid Google Drive item ID.' });
          return;
        }

        const itemKind = req.body?.itemKind === 'folder' ? 'folder' : 'file';
        const firestoreDocId =
          typeof req.body?.firestoreDocId === 'string' ? req.body.firestoreDocId.trim() : '';
        if (!SAFE_DOC_ID_RE.test(firestoreDocId)) {
          res.status(400).json({ error: 'Valid record ID is required.' });
          return;
        }

        const allowed = await verifyDriveItemPermission({
          user: req.fbUser!,
          idToken: req.fbIdToken!,
          itemKind,
          firestoreDocId,
          driveFileId,
        });
        if (!allowed) {
          res.status(403).json({ error: 'You do not have permission to delete this Drive item.' });
          return;
        }

        const resolvedDriveId = resolveDriveId(driveFileId);
        // Remove local Vault mirror and any queued operations for this item
        for (const candidateId of [driveFileId, resolvedDriveId]) {
          const p = getSafeVaultFilePath(candidateId);
          if (p && fs.existsSync(p)) {
            await fs.promises.unlink(p).catch(() => {});
          }
        }
        vaultMeta.pendingQueue = vaultMeta.pendingQueue.filter(
          (item) => item.vaultId !== driveFileId && item.vaultId !== resolvedDriveId
        );
        vaultMeta.pendingFolders = vaultMeta.pendingFolders.filter(
          (f) => f.virtualFolderId !== driveFileId && f.virtualFolderId !== resolvedDriveId
        );
        saveVaultMeta();

        const driveAuth =
          !resolvedDriveId.startsWith('vault_') && !resolvedDriveId.startsWith('vdrv_')
            ? await getActiveCompanyDriveAuth()
            : null;

        if (!driveAuth) {
          if (isCompanyVaultEnabled()) {
            res.json({ ok: true });
            return;
          }
          res.status(503).json({
            code: 'DRIVE_NOT_CONNECTED',
            error: 'Company Google Drive is not connected.',
          });
          return;
        }

        const deleteItem = (token: string) =>
          fetch(
            `${DRIVE_API_BASE}/files/${encodeURIComponent(resolvedDriveId)}?supportsAllDrives=true`,
            {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${token}` },
            }
          );

        let driveRes = await deleteItem(driveAuth.accessToken);
        if (driveRes.status === 401) {
          const refreshed = await refreshDriveAuthOn401(driveAuth.mode);
          if (refreshed) {
            driveRes = await deleteItem(refreshed.accessToken);
          }
        }

        if (driveRes.status === 401) {
          companyDriveSession = null;
          envDriveTokenCache = null;
          savePersistedDriveState();
          res.json({ ok: true });
          return;
        }
        if (driveRes.status === 404 || driveRes.ok) {
          res.json({ ok: true });
          return;
        }
        res.status(502).json({ error: `Google Drive delete failed (${driveRes.status}).` });
      } catch (err: unknown) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Delete failed.',
        });
      }
    }
  );

  // ===== Persistent Official Company Gmail Integration Routes =====

  // M1. Official Company Gmail Connection Status (any verified KMPL user)
  app.get('/api/mail/connection/status', requireVerifiedUser, async (req: AuthedRequest, res: Response) => {
    const isAdm = await checkIsAdmin(req.fbUser!, req.fbIdToken!);
    if (
      !envMailFailed &&
      hasPermanentEnvMailConfig() &&
      !mailManuallyDisconnected &&
      (!envMailTokenCache || envMailTokenCache.expiresAt <= Date.now() + 30_000) &&
      Date.now() - lastEnvMailWarmAttemptAt > 30_000
    ) {
      lastEnvMailWarmAttemptAt = Date.now();
      await getActiveCompanyMailAuth().catch(() => {});
    }
    res.json(getSafeMailStatus(isAdm));
  });

  // M2. Connect or Silently Refresh Official Company Gmail (Admin or Developer)
  app.post(
    '/api/mail/connection/connect',
    requireVerifiedUser,
    jsonParser,
    async (req: AuthedRequest, res: Response) => {
      try {
        const user = req.fbUser!;
        const idToken = req.fbIdToken!;
        const isAdm = await checkIsAdmin(user, idToken);
        if (!isAdm) {
          res.status(403).json({
            error: 'Only Administrators or Developers can connect or switch the Official Company Mail.',
          });
          return;
        }

        if (req.body?.usePermanent === true) {
          if ((!hasPermanentEnvMailConfig() || envMailFailed) && !getEnvAppPasswordConfig()) {
            res.status(400).json({ error: 'Permanent server mail credentials are not configured.' });
            return;
          }
          mailManuallyDisconnected = false;
          envMailTokenCache = null;
          lastEnvMailError = null;
          savePersistedMailState();
          const active = await getActiveCompanyMailAuth({ forceRefresh: true });
          if (!active) {
            res.status(502).json({ error: 'Could not refresh permanent official mail credentials.' });
            return;
          }
          if (active.mode === 'app_password') {
            await fetchImapDrafts(active.accountEmail, active.appPassword).catch(() => {});
          } else {
            await fetchGmailDraftsFromApi(active.accessToken, active.accountEmail).catch(() => {});
          }
          res.json(getSafeMailStatus(true));
          return;
        }

        const mailToken = String(req.headers['x-mail-access-token'] || '').trim();
        if (!mailToken || mailToken.length < 20) {
          res.status(400).json({ error: 'Missing Google Mail access permission token.' });
          return;
        }

        let expiresInSec = 3300;
        let mailAccountEmail = '';
        let grantedScopes: string[] = [];

        const infoRes = await fetch('https://www.googleapis.com/oauth2/v3/tokeninfo', {
          headers: { Authorization: `Bearer ${mailToken}` },
        }).catch(() => null);

        if (infoRes) {
          if (!infoRes.ok) {
            res.status(401).json({ error: 'Google Mail token is invalid or expired.' });
            return;
          }
          const info = (await infoRes.json()) as {
            expires_in?: string;
            email?: string;
            scope?: string;
          };
          grantedScopes = typeof info.scope === 'string' ? info.scope.split(/\s+/).filter(Boolean) : [];
          const hasGmailRead = grantedScopes.some(
            (s) =>
              s.includes('gmail.readonly') ||
              s.includes('gmail.modify') ||
              s.includes('gmail.compose') ||
              s.includes('gmail.send') ||
              s.includes('mail.google.com')
          );
          if (grantedScopes.length > 0 && !hasGmailRead) {
            res.status(403).json({
              error: 'Gmail permission was not granted. Please allow Gmail read & compose access.',
            });
            return;
          }
          if (info.expires_in) {
            const parsed = Number(info.expires_in);
            if (Number.isFinite(parsed) && parsed > 60) {
              expiresInSec = parsed - 60;
            }
          }
          if (info.email) {
            mailAccountEmail = info.email.trim();
          }
        }

        // Verify token directly against Gmail profile and resolve canonical office email address
        const profileRes = await fetch(`${GMAIL_API_BASE}/profile`, {
          headers: { Authorization: `Bearer ${mailToken}` },
        });
        if (profileRes.ok) {
          const prof = (await profileRes.json()) as { emailAddress?: string };
          if (prof.emailAddress) {
            mailAccountEmail = prof.emailAddress.trim();
          }
        } else if (profileRes.status === 401 || profileRes.status === 403) {
          res.status(403).json({
            error: 'Gmail permission was not granted for this Google account. Please approve Gmail access.',
          });
          return;
        }

        if (!mailAccountEmail) {
          mailAccountEmail = user.email.endsWith('@kejmin.in')
            ? lastConnectedMailEmail || getConfiguredOfficialMailEmail()
            : user.email;
        }

        const connectedByName =
          typeof req.body?.connectedByName === 'string' && req.body.connectedByName.trim()
            ? req.body.connectedByName.trim().slice(0, 100)
            : user.displayName;
        const connectedAtIso = new Date().toISOString();

        companyMailSession = {
          accessToken: mailToken,
          expiresAt: Date.now() + expiresInSec * 1000,
          accountEmail: mailAccountEmail,
          connectedByName,
          connectedAt: connectedAtIso,
          scopes: grantedScopes,
        };
        mailManuallyDisconnected = false;
        hasConnectedMailOnce = true;
        lastConnectedMailEmail = mailAccountEmail;
        lastConnectedMailName = connectedByName;
        lastConnectedMailAt = connectedAtIso;
        lastMailGrantedScopes = grantedScopes;
        savePersistedMailState();

        // Populate encrypted Gmail Drafts Vault immediately
        await fetchGmailDraftsFromApi(mailToken, mailAccountEmail).catch(() => {});

        res.json(getSafeMailStatus(true));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Failed to connect Official Gmail.';
        res.status(500).json({ error: msg });
      }
    }
  );

  // M2B. Connect Official Company Gmail using a 16-character Gmail App Password (SMTP + IMAP)
  app.post(
    '/api/mail/connection/connect-app-password',
    requireVerifiedUser,
    jsonParser,
    async (req: AuthedRequest, res: Response) => {
      try {
        const user = req.fbUser!;
        const idToken = req.fbIdToken!;
        const isAdm = await checkIsAdmin(user, idToken);
        if (!isAdm) {
          res.status(403).json({
            error: 'Only Administrators or Developers can connect or switch Official Company Mail.',
          });
          return;
        }

        const rawEmail =
          typeof req.body?.email === 'string' && req.body.email.trim()
            ? req.body.email.trim().toLowerCase()
            : getConfiguredOfficialMailEmail();
        const rawPass =
          typeof req.body?.appPassword === 'string'
            ? req.body.appPassword.replace(/\s+/g, '').trim()
            : '';

        if (!rawEmail || !rawEmail.includes('@') || rawEmail.length > 200) {
          res.status(400).json({ error: 'Enter a valid Gmail address (e.g. kejmin@gmail.com).' });
          return;
        }
        if (!rawPass || rawPass.length < 8 || rawPass.length > 64) {
          res.status(400).json({
            error: 'Enter the 16-character Gmail App Password from myaccount.google.com/apppasswords.',
          });
          return;
        }

        await verifyGmailAppPasswordCredentials(rawEmail, rawPass);

        const connectedByName =
          typeof req.body?.connectedByName === 'string' && req.body.connectedByName.trim()
            ? req.body.connectedByName.trim().slice(0, 100)
            : user.displayName;
        const connectedAtIso = new Date().toISOString();

        companyMailAppPassword = {
          email: rawEmail,
          appPassword: rawPass,
          connectedByName,
          connectedAt: connectedAtIso,
        };
        companyMailSession = null;
        mailManuallyDisconnected = false;
        hasConnectedMailOnce = true;
        lastConnectedMailEmail = rawEmail;
        lastConnectedMailName = connectedByName;
        lastConnectedMailAt = connectedAtIso;
        savePersistedMailState();

        await fetchImapDrafts(rawEmail, rawPass).catch(() => {});
        res.json(getSafeMailStatus(true));
      } catch (err: unknown) {
        res.status(400).json({
          error:
            err instanceof Error
              ? err.message
              : 'Could not verify Gmail App Password credentials.',
        });
      }
    }
  );

  // M3. Disconnect Official Company Gmail (Admin or Developer)
  app.post(
    '/api/mail/connection/disconnect',
    requireVerifiedUser,
    async (req: AuthedRequest, res: Response) => {
      const isAdm = await checkIsAdmin(req.fbUser!, req.fbIdToken!);
      if (!isAdm) {
        res.status(403).json({ error: 'Only Administrators or Developers can disconnect Official Mail.' });
        return;
      }
      companyMailSession = null;
      companyMailAppPassword = null;
      envMailTokenCache = null;
      hasConnectedMailOnce = false;
      mailManuallyDisconnected = true;
      lastConnectedMailEmail = null;
      lastMailSyncAt = null;
      saveMailDraftsVault([]);
      mailSentVault = [];
      savePersistedMailState();
      res.json(getSafeMailStatus(true));
    }
  );

  // M4. Fetch Real Gmail Drafts via Persistent Server Official Mail Connection (falls back cleanly to Vault if 1h token is asleep)
  app.get('/api/mail/gmail/drafts', requireVerifiedUser, async (req: AuthedRequest, res: Response) => {
    try {
      const isAdm = await checkIsAdmin(req.fbUser!, req.fbIdToken!);
      let authCtx = await getActiveCompanyMailAuth();
      if (authCtx) {
        if (authCtx.mode === 'app_password') {
          const drafts = await fetchImapDrafts(authCtx.accountEmail, authCtx.appPassword);
          res.json({
            connected: true,
            live: true,
            needsSilentRefresh: false,
            cached: false,
            accountEmail: authCtx.accountEmail,
            lastSyncAt: lastMailSyncAt,
            drafts,
          });
          return;
        }
        try {
          const drafts = await fetchGmailDraftsFromApi(authCtx.accessToken, authCtx.accountEmail);
          res.json({
            connected: true,
            live: true,
            needsSilentRefresh: false,
            cached: false,
            accountEmail: authCtx.accountEmail,
            lastSyncAt: lastMailSyncAt,
            drafts,
          });
          return;
        } catch (err: unknown) {
          const status = (err as { status?: number })?.status;
          if (status === 401 || status === 403) {
            const refreshed = await refreshMailAuthOn401(authCtx.mode);
            if (refreshed && refreshed.mode !== 'app_password') {
              authCtx = refreshed;
              const drafts = await fetchGmailDraftsFromApi(refreshed.accessToken, refreshed.accountEmail);
              res.json({
                connected: true,
                live: true,
                needsSilentRefresh: false,
                cached: false,
                accountEmail: refreshed.accountEmail,
                lastSyncAt: lastMailSyncAt,
                drafts,
              });
              return;
            }
          } else {
            throw err;
          }
        }
      }

      if (!mailManuallyDisconnected && hasConnectedMailOnce) {
        const fallbackEmail = lastConnectedMailEmail || getConfiguredOfficialMailEmail();
        res.json({
          connected: true,
          live: false,
          needsSilentRefresh: true,
          cached: true,
          accountEmail: fallbackEmail,
          hintEmail: isAdm ? fallbackEmail : null,
          lastSyncAt: lastMailSyncAt,
          drafts: mailDraftsVault,
        });
        return;
      }

      res.json({
        connected: false,
        live: false,
        needsSilentRefresh: false,
        cached: false,
        accountEmail: null,
        lastSyncAt: null,
        drafts: [],
      });
    } catch (err: unknown) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to fetch Official Gmail drafts.',
      });
    }
  });

  // M5. Create or Update a Real Draft in Connected Official Gmail (gmail.compose)
  app.post(
    '/api/mail/gmail/drafts',
    requireVerifiedUser,
    mailPayloadParser,
    async (req: AuthedRequest, res: Response) => {
      try {
        const to = sanitizeHeaderField(req.body?.to || '', 500);
        const cc = sanitizeHeaderField(req.body?.cc || '', 500);
        const subject = sanitizeHeaderField(req.body?.subject || '', 300);
        const body = typeof req.body?.body === 'string' ? req.body.body.slice(0, 50_000) : '';
        const rawDraftId =
          typeof req.body?.gmailDraftId === 'string' ? req.body.gmailDraftId.trim() : '';
        const cleanDraftId = rawDraftId.replace(/^gmail_draft_/, '');

        const { attachments: parsedAttachments, error: attErr } = sanitizeAttachmentList(
          req.body?.attachments
        );
        if (attErr) {
          res.status(400).json({ error: attErr });
          return;
        }

        if (cleanDraftId && !SAFE_GMAIL_ID_RE.test(cleanDraftId)) {
          res.status(400).json({ error: 'Invalid Gmail draft ID.' });
          return;
        }
        if (!to && !subject && !body.trim() && parsedAttachments.length === 0) {
          res.status(400).json({ error: 'Enter a recipient, subject, or message body to save draft.' });
          return;
        }

        const authCtx = await getActiveCompanyMailAuth();
        if (!authCtx) {
          if (!mailManuallyDisconnected && hasConnectedMailOnce) {
            res.status(409).json({
              code: 'MAIL_TOKEN_EXPIRED',
              needsSilentRefresh: true,
              error: 'Official Gmail background session is waking up. Please retry in a moment.',
            });
            return;
          }
          res.status(503).json({
            code: 'MAIL_NOT_CONNECTED',
            error: 'Official Company Gmail is not connected yet. Connect it once in Drafts or Compose.',
          });
          return;
        }

        if (authCtx.mode === 'app_password') {
          const { savedId, drafts } = await saveImapDraft(authCtx.accountEmail, authCtx.appPassword, {
            cleanDraftId,
            to,
            cc,
            subject,
            body,
            attachments: parsedAttachments,
          });
          const matched =
            drafts.find((d) => d.id === `gmail_draft_${savedId}`) || {
              id: `gmail_draft_${savedId}`,
              sender: authCtx.accountEmail,
              senderName: parseServerAddress('', authCtx.accountEmail).name,
              senderEmail: authCtx.accountEmail,
              ...(to ? { recipient: to, to } : {}),
              ...(cc ? { cc } : {}),
              subject: subject || '(no subject)',
              receivedAt: String(Date.now()),
              bodySnippet: body.trim() || '(No message content)',
              rawBody: body.trim() || '(No message content)',
              gmailMessageId: savedId,
              direction: 'draft' as const,
              folder: 'drafts' as const,
              status: 'draft' as const,
              labels: ['DRAFT'],
              isDraft: true as const,
              draft: true as const,
            };
          res.json({
            ok: true,
            gmailDraftId: savedId,
            accountEmail: authCtx.accountEmail,
            draft: matched,
            drafts,
          });
          return;
        }

        const execSave = async (token: string, fromEmail: string) => {
          const rawMime = buildRawMimeMessage({
            fromEmail,
            to,
            cc,
            subject,
            body,
            attachments: parsedAttachments,
          });
          const endpoint = cleanDraftId
            ? `${GMAIL_API_BASE}/drafts/${encodeURIComponent(cleanDraftId)}`
            : `${GMAIL_API_BASE}/drafts`;
          const method = cleanDraftId ? 'PUT' : 'POST';
          return fetch(endpoint, {
            method,
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ message: { raw: rawMime } }),
          });
        };

        let gmailRes = await execSave(authCtx.accessToken, authCtx.accountEmail);
        let activeToken = authCtx.accessToken;
        let activeEmail = authCtx.accountEmail;

        if (gmailRes.status === 401) {
          const refreshed = await refreshMailAuthOn401(authCtx.mode);
          if (refreshed && refreshed.mode !== 'app_password') {
            activeToken = refreshed.accessToken;
            activeEmail = refreshed.accountEmail;
            gmailRes = await execSave(activeToken, activeEmail);
          }
        }

        if (gmailRes.status === 401) {
          res.status(409).json({
            code: 'MAIL_TOKEN_EXPIRED',
            needsSilentRefresh: true,
            error: 'Official Gmail session expired and needs a silent refresh.',
          });
          return;
        }

        if (gmailRes.status === 403) {
          res.status(403).json({
            code: 'GMAIL_SCOPE_UPGRADE_REQUIRED',
            error:
              'Official Gmail compose permission needs to be approved once. Click "Reconnect Official Mail" to enable drafting and sending.',
          });
          return;
        }

        if (!gmailRes.ok) {
          const errJson = (await gmailRes.json().catch(() => ({}))) as { error?: { message?: string } };
          res.status(502).json({
            error: errJson.error?.message || `Failed to save Official Gmail draft (${gmailRes.status}).`,
          });
          return;
        }

        const savedJson = (await gmailRes.json()) as { id?: string };
        const savedId = savedJson.id || cleanDraftId;
        const freshDrafts = await fetchGmailDraftsFromApi(activeToken, activeEmail).catch(() => null);
        const matched =
          freshDrafts?.find((d) => d.id === `gmail_draft_${savedId}`) || {
            id: `gmail_draft_${savedId}`,
            sender: activeEmail,
            senderName: parseServerAddress('', activeEmail).name,
            senderEmail: activeEmail,
            ...(to ? { recipient: to, to } : {}),
            ...(cc ? { cc } : {}),
            subject: subject || '(no subject)',
            receivedAt: String(Date.now()),
            bodySnippet: body.trim() || '(No message content)',
            rawBody: body.trim() || '(No message content)',
            direction: 'draft' as const,
            folder: 'drafts' as const,
            status: 'draft' as const,
            labels: ['DRAFT'],
            isDraft: true as const,
            draft: true as const,
            ...(parsedAttachments.length > 0
              ? {
                  attachments: parsedAttachments.map((a) => a.filename),
                  attachmentDetails: parsedAttachments.map((a, idx) => ({
                    id: `draft_att_${idx}`,
                    filename: a.filename,
                    mimeType: a.mimeType,
                    dataUrl: SAFE_INLINE_IMAGE_MIMES.has(a.mimeType)
                      ? `data:${a.mimeType};base64,${a.dataBase64}`
                      : undefined,
                  })),
                }
              : {}),
          };

        if (!freshDrafts) {
          saveMailDraftsVault([
            matched,
            ...mailDraftsVault.filter((d) => d.id !== matched.id),
          ]);
        }

        res.json({
          ok: true,
          gmailDraftId: savedId,
          accountEmail: activeEmail,
          draft: matched,
          drafts: freshDrafts || mailDraftsVault,
        });
      } catch (err: unknown) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Unable to save Official Gmail draft.',
        });
      }
    }
  );

  // M6. Send New Email or Draft Directly via Connected Official Gmail ID (gmail.compose / gmail.send)
  app.post(
    '/api/mail/gmail/send',
    requireVerifiedUser,
    mailPayloadParser,
    async (req: AuthedRequest, res: Response) => {
      try {
        const to = sanitizeHeaderField(req.body?.to || '', 500);
        const cc = sanitizeHeaderField(req.body?.cc || '', 500);
        const subject = sanitizeHeaderField(req.body?.subject || '', 300);
        const body = typeof req.body?.body === 'string' ? req.body.body.slice(0, 50_000) : '';
        const rawDraftId =
          typeof req.body?.gmailDraftId === 'string' ? req.body.gmailDraftId.trim() : '';
        const cleanDraftId = rawDraftId.replace(/^gmail_draft_/, '');

        const { attachments: parsedAttachments, error: attErr } = sanitizeAttachmentList(
          req.body?.attachments
        );
        if (attErr) {
          res.status(400).json({ error: attErr });
          return;
        }

        if (!to || !to.includes('@')) {
          res.status(400).json({ error: 'Enter a valid recipient email address before sending.' });
          return;
        }
        if (cleanDraftId && !SAFE_GMAIL_ID_RE.test(cleanDraftId)) {
          res.status(400).json({ error: 'Invalid Gmail draft ID.' });
          return;
        }

        const authCtx = await getActiveCompanyMailAuth();
        if (!authCtx) {
          if (!mailManuallyDisconnected && hasConnectedMailOnce) {
            res.status(409).json({
              code: 'MAIL_TOKEN_EXPIRED',
              needsSilentRefresh: true,
              error: 'Official Gmail background session needs refresh before sending.',
            });
            return;
          }
          res.status(503).json({
            code: 'MAIL_NOT_CONNECTED',
            error: 'Official Company Gmail is not connected yet. Connect Official Gmail to send.',
          });
          return;
        }

        if (authCtx.mode === 'app_password') {
          const transporter = createGmailSmtpTransporter(authCtx.accountEmail, authCtx.appPassword);
          const info = await transporter.sendMail({
            from: authCtx.accountEmail,
            to,
            ...(cc ? { cc } : {}),
            subject: subject || '(no subject)',
            text: body || '',
            attachments: parsedAttachments.map((a) => ({
              filename: a.filename,
              content: Buffer.from(a.dataBase64, 'base64'),
              contentType: a.mimeType,
            })),
          });
          if (cleanDraftId && cleanDraftId.startsWith('imap_draft_')) {
            await deleteImapDraft(authCtx.accountEmail, authCtx.appPassword, cleanDraftId).catch(() => {});
          }
          const sentAtIso = new Date().toISOString();
          const sentMessageId = (info.messageId || `smtp_${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
          const sentRecord: ServerGmailDraftRecord = {
            id: `gmail_sent_${sentMessageId}`,
            sender: authCtx.accountEmail,
            senderName: parseServerAddress('', authCtx.accountEmail).name,
            senderEmail: authCtx.accountEmail,
            recipient: to,
            to,
            ...(cc ? { cc } : {}),
            subject: subject || '(no subject)',
            receivedAt: String(Date.now()),
            bodySnippet: body.trim() || '(Sent message)',
            rawBody: body.trim() || '(Sent message)',
            direction: 'sent',
            folder: 'sent',
            status: 'sent',
            labels: ['SENT'],
            isDraft: false,
            draft: false,
            ...(parsedAttachments.length > 0
              ? {
                  attachments: parsedAttachments.map((a) => a.filename),
                  attachmentDetails: parsedAttachments.map((a, idx) => ({
                    id: `sent_att_${idx}`,
                    filename: a.filename,
                    mimeType: a.mimeType,
                    sizeBytes: Math.floor((a.dataBase64.length * 3) / 4),
                    dataUrl: SAFE_INLINE_IMAGE_MIMES.has(a.mimeType)
                      ? `data:${a.mimeType};base64,${a.dataBase64}`
                      : undefined,
                  })),
                }
              : {}),
          };
          mailSentVault = [
            sentRecord,
            ...mailSentVault.filter((m) => m.id !== sentRecord.id),
          ].slice(0, 50);
          const freshDrafts = await fetchImapDrafts(authCtx.accountEmail, authCtx.appPassword).catch(() => null);
          if (!freshDrafts && cleanDraftId) {
            saveMailDraftsVault(
              mailDraftsVault.filter((d) => d.id !== `gmail_draft_${cleanDraftId}`)
            );
          }
          res.json({
            ok: true,
            messageId: info.messageId || sentMessageId,
            sentAt: sentAtIso,
            accountEmail: authCtx.accountEmail,
            drafts: freshDrafts || mailDraftsVault,
            sentRecord,
            sentMails: mailSentVault,
          });
          return;
        }

        const execSend = async (token: string, fromEmail: string) => {
          const rawMime = buildRawMimeMessage({
            fromEmail,
            to,
            cc,
            subject,
            body,
            attachments: parsedAttachments,
          });
          if (cleanDraftId) {
            const updateRes = await fetch(
              `${GMAIL_API_BASE}/drafts/${encodeURIComponent(cleanDraftId)}`,
              {
                method: 'PUT',
                headers: {
                  Authorization: `Bearer ${token}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({ message: { raw: rawMime } }),
              }
            );
            if (updateRes.ok) {
              return fetch(`${GMAIL_API_BASE}/drafts/send`, {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${token}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({ id: cleanDraftId }),
              });
            }
          }
          return fetch(`${GMAIL_API_BASE}/messages/send`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ raw: rawMime }),
          });
        };

        let sendRes = await execSend(authCtx.accessToken, authCtx.accountEmail);
        let activeToken = authCtx.accessToken;
        let activeEmail = authCtx.accountEmail;

        if (sendRes.status === 401) {
          const refreshed = await refreshMailAuthOn401(authCtx.mode);
          if (refreshed && refreshed.mode !== 'app_password') {
            activeToken = refreshed.accessToken;
            activeEmail = refreshed.accountEmail;
            sendRes = await execSend(activeToken, activeEmail);
          }
        }

        if (sendRes.status === 401) {
          res.status(409).json({
            code: 'MAIL_TOKEN_EXPIRED',
            needsSilentRefresh: true,
            error: 'Official Gmail session expired and needs a silent refresh.',
          });
          return;
        }

        if (sendRes.status === 403) {
          res.status(403).json({
            code: 'GMAIL_SCOPE_UPGRADE_REQUIRED',
            error:
              'Official Gmail send/compose permission needs to be approved once. Click "Reconnect Official Mail" to enable sending.',
          });
          return;
        }

        if (!sendRes.ok) {
          const errJson = (await sendRes.json().catch(() => ({}))) as { error?: { message?: string } };
          res.status(502).json({
            error: errJson.error?.message || `Failed to send email via Official Gmail (${sendRes.status}).`,
          });
          return;
        }

        const sentData = (await sendRes.json()) as { id?: string; threadId?: string };
        const sentAtIso = new Date().toISOString();
        const sentMessageId = sentData.id || `sent_${Date.now()}`;
        const sentRecord: ServerGmailDraftRecord = {
          id: `gmail_sent_${sentMessageId}`,
          sender: activeEmail,
          senderName: parseServerAddress('', activeEmail).name,
          senderEmail: activeEmail,
          recipient: to,
          to,
          ...(cc ? { cc } : {}),
          subject: subject || '(no subject)',
          receivedAt: String(Date.now()),
          bodySnippet: body.trim() || '(Sent message)',
          rawBody: body.trim() || '(Sent message)',
          ...(sentData.id ? { gmailMessageId: sentData.id } : {}),
          ...(sentData.threadId ? { threadId: sentData.threadId } : {}),
          direction: 'sent',
          folder: 'sent',
          status: 'sent',
          labels: ['SENT'],
          isDraft: false,
          draft: false,
          ...(parsedAttachments.length > 0
            ? {
                attachments: parsedAttachments.map((a) => a.filename),
                attachmentDetails: parsedAttachments.map((a, idx) => ({
                  id: `sent_att_${idx}`,
                  filename: a.filename,
                  mimeType: a.mimeType,
                  sizeBytes: Math.floor((a.dataBase64.length * 3) / 4),
                  messageId: sentData.id || undefined,
                  dataUrl: SAFE_INLINE_IMAGE_MIMES.has(a.mimeType)
                    ? `data:${a.mimeType};base64,${a.dataBase64}`
                    : undefined,
                })),
              }
            : {}),
        };
        mailSentVault = [
          sentRecord,
          ...mailSentVault.filter((m) => m.id !== sentRecord.id),
        ].slice(0, 50);

        const freshDrafts = await fetchGmailDraftsFromApi(activeToken, activeEmail).catch(() => null);
        if (!freshDrafts && cleanDraftId) {
          saveMailDraftsVault(
            mailDraftsVault.filter((d) => d.id !== `gmail_draft_${cleanDraftId}`)
          );
        }

        res.json({
          ok: true,
          messageId: sentData.id || '',
          sentAt: sentAtIso,
          accountEmail: activeEmail,
          drafts: freshDrafts || mailDraftsVault,
          sentRecord,
          sentMails: mailSentVault,
        });
      } catch (err: unknown) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Unable to send email via Official Gmail.',
        });
      }
    }
  );

  // M6B. Hydrate full HTML body, inline CID images, and downloadable attachments for any Gmail / RTDB mail item
  app.get('/api/mail/gmail/message-detail', requireVerifiedUser, async (req: AuthedRequest, res: Response) => {
    try {
      const requestedMsgId =
        typeof req.query.messageId === 'string' ? req.query.messageId.trim() : '';
      const subjectQ = typeof req.query.subject === 'string' ? req.query.subject.trim() : '';
      const senderQ = typeof req.query.senderEmail === 'string' ? req.query.senderEmail.trim() : '';

      let authCtx = await getActiveCompanyMailAuth();
      if (!authCtx) {
        res.status(409).json({
          code: 'MAIL_TOKEN_EXPIRED',
          needsSilentRefresh: !mailManuallyDisconnected && hasConnectedMailOnce,
          error: 'Official Gmail is not actively synced.',
        });
        return;
      }

      if (authCtx.mode === 'app_password') {
        const detail = await fetchImapMessageDetail(
          authCtx.accountEmail,
          authCtx.appPassword,
          requestedMsgId,
          subjectQ,
          senderQ
        );
        if (!detail) {
          res.json({ found: false });
          return;
        }
        res.json({ found: true, ...detail });
        return;
      }

      const fetchDetailWithToken = async (token: string) => {
        let targetMessageId = requestedMsgId;
        if (!targetMessageId || !SAFE_GMAIL_ID_RE.test(targetMessageId)) {
          if (!subjectQ) return { status: 404 as const, payload: null };
          const cleanSubj = subjectQ.replace(/["\r\n]+/g, ' ').trim().slice(0, 140);
          const cleanSender = senderQ.replace(/["\r\n\s<>]+/g, '').trim().slice(0, 120);
          const qParts = [`subject:"${cleanSubj}"`];
          if (cleanSender && cleanSender.includes('@')) qParts.push(`from:${cleanSender}`);
          const listRes = await fetch(
            `${GMAIL_API_BASE}/messages?maxResults=3&q=${encodeURIComponent(qParts.join(' '))}`,
            { headers: { Authorization: `Bearer ${token}` } }
          );
          if (listRes.status === 401 || listRes.status === 403) {
            return { status: listRes.status, payload: null };
          }
          if (!listRes.ok) return { status: 404 as const, payload: null };
          const listJson = (await listRes.json()) as { messages?: { id?: string }[] };
          targetMessageId = listJson.messages?.[0]?.id || '';
          if (!targetMessageId || !SAFE_GMAIL_ID_RE.test(targetMessageId)) {
            return { status: 404 as const, payload: null };
          }
        }

        const msgRes = await fetch(
          `${GMAIL_API_BASE}/messages/${encodeURIComponent(targetMessageId)}?format=full`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        if (msgRes.status === 401 || msgRes.status === 403) {
          return { status: msgRes.status, payload: null };
        }
        if (!msgRes.ok) return { status: msgRes.status, payload: null };
        const msgJson = (await msgRes.json()) as {
          id?: string;
          threadId?: string;
          snippet?: string;
          payload?: ServerGmailPart;
        };
        const extracted = extractServerGmailPayload(msgJson.payload, msgJson.id || targetMessageId);
        const hydratedAtts = await hydrateInlineImagesForMessage(
          token,
          msgJson.id || targetMessageId,
          extracted.attachmentDetails
        );
        return {
          status: 200 as const,
          payload: {
            gmailMessageId: msgJson.id || targetMessageId,
            threadId: msgJson.threadId || undefined,
            bodyText: extracted.bodyText,
            bodyHtml: extracted.bodyHtml,
            attachments: extracted.attachments,
            attachmentDetails: hydratedAtts,
          },
        };
      };

      let result = await fetchDetailWithToken(authCtx.accessToken);
      if (result.status === 401) {
        const refreshed = await refreshMailAuthOn401(authCtx.mode);
        if (refreshed && refreshed.mode !== 'app_password') {
          authCtx = refreshed;
          result = await fetchDetailWithToken(refreshed.accessToken);
        }
      }

      if (result.status === 401 || result.status === 403) {
        res.status(result.status === 401 ? 409 : 403).json({
          code: result.status === 401 ? 'MAIL_TOKEN_EXPIRED' : 'GMAIL_SCOPE_UPGRADE_REQUIRED',
          needsSilentRefresh: result.status === 401,
          error: 'Official Gmail permission refresh needed.',
        });
        return;
      }

      if (!result.payload) {
        res.json({ found: false });
        return;
      }

      res.json({ found: true, ...result.payload });
    } catch (err: unknown) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to load message details from Official Gmail.',
      });
    }
  });

  // M6C. Secure proxy to view or download any Gmail attachment/file inside Mail Update
  app.get('/api/mail/gmail/attachment', requireVerifiedUser, async (req: AuthedRequest, res: Response) => {
    try {
      const messageId = typeof req.query.messageId === 'string' ? req.query.messageId.trim() : '';
      const attachmentId =
        typeof req.query.attachmentId === 'string' ? req.query.attachmentId.trim() : '';
      const rawFilename = typeof req.query.filename === 'string' ? req.query.filename : 'attachment';
      const rawMime = typeof req.query.mimeType === 'string' ? req.query.mimeType.split(';')[0].trim().toLowerCase() : '';
      const wantsInline = req.query.disposition === 'inline';

      if (!SAFE_GMAIL_ID_RE.test(messageId) || !SAFE_GMAIL_ID_RE.test(attachmentId)) {
        res.status(400).json({ error: 'Invalid Gmail attachment reference.' });
        return;
      }

      let authCtx = await getActiveCompanyMailAuth();
      if (!authCtx) {
        res.status(409).json({
          code: 'MAIL_TOKEN_EXPIRED',
          needsSilentRefresh: true,
          error: 'Official Gmail session needs refresh to download attachment.',
        });
        return;
      }

      let buf: Buffer;
      if (authCtx.mode === 'app_password') {
        const fetchedBuf = await fetchImapAttachmentBuffer(
          authCtx.accountEmail,
          authCtx.appPassword,
          messageId,
          attachmentId
        );
        if (!fetchedBuf) {
          res.status(404).json({ error: 'Attachment payload is empty or unavailable.' });
          return;
        }
        buf = fetchedBuf;
      } else {
        const fetchAtt = (token: string) =>
          fetch(
            `${GMAIL_API_BASE}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(
              attachmentId
            )}`,
            { headers: { Authorization: `Bearer ${token}` } }
          );

        let attRes = await fetchAtt(authCtx.accessToken);
        if (attRes.status === 401) {
          const refreshed = await refreshMailAuthOn401(authCtx.mode);
          if (refreshed && refreshed.mode !== 'app_password') {
            authCtx = refreshed;
            attRes = await fetchAtt(refreshed.accessToken);
          }
        }

        if (attRes.status === 401 || attRes.status === 403) {
          res.status(attRes.status === 401 ? 409 : 403).json({
            code: attRes.status === 401 ? 'MAIL_TOKEN_EXPIRED' : 'GMAIL_SCOPE_UPGRADE_REQUIRED',
            needsSilentRefresh: attRes.status === 401,
            error: 'Official Gmail session permission needed for attachments.',
          });
          return;
        }

        if (!attRes.ok) {
          res.status(attRes.status === 404 ? 404 : 502).json({
            error: `Could not download Gmail attachment (${attRes.status}).`,
          });
          return;
        }

        const attJson = (await attRes.json()) as { data?: string };
        if (!attJson.data) {
          res.status(404).json({ error: 'Attachment payload is empty.' });
          return;
        }

        buf = decodeGmailBase64UrlBuffer(attJson.data);
      }
      const isActiveScriptableMime =
        rawMime === 'image/svg+xml' ||
        rawMime === 'text/html' ||
        rawMime === 'application/xhtml+xml';
      const safeMime =
        SAFE_MIME_TYPE_RE.test(rawMime) && !isActiveScriptableMime
          ? rawMime
          : 'application/octet-stream';

      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Type', safeMime);
      res.setHeader('Content-Length', String(buf.length));
      if (wantsInline && !isActiveScriptableMime) {
        const safeName = rawFilename.replace(/[\x00-\x1f\x7f"\\/;]/g, '_').trim().slice(0, 180) || 'file';
        res.setHeader('Content-Disposition', `inline; filename="${safeName}"`);
      } else {
        res.setHeader('Content-Disposition', buildAttachmentContentDisposition(rawFilename));
      }
      res.send(buf);
    } catch (err: unknown) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Attachment download failed.',
      });
    }
  });

  // M6D. Recent Sent Mails vault/feed for immediate Sent Items visibility
  app.get('/api/mail/gmail/sent', requireVerifiedUser, async (_req: AuthedRequest, res: Response) => {
    res.json({ sentMails: mailSentVault });
  });

  // M7. Delete a Real Draft from Connected Official Gmail
  app.delete(
    '/api/mail/gmail/drafts/:draftId',
    requireVerifiedUser,
    async (req: AuthedRequest, res: Response) => {
      try {
        const rawDraftId = String(req.params.draftId || '').trim().replace(/^gmail_draft_/, '');
        if (!SAFE_GMAIL_ID_RE.test(rawDraftId)) {
          res.status(400).json({ error: 'Invalid Gmail draft ID.' });
          return;
        }

        const authCtx = await getActiveCompanyMailAuth();
        if (!authCtx) {
          res.status(409).json({
            code: 'MAIL_TOKEN_EXPIRED',
            needsSilentRefresh: true,
            error: 'Official Gmail session needs refresh before deleting draft.',
          });
          return;
        }

        if (authCtx.mode === 'app_password') {
          await deleteImapDraft(authCtx.accountEmail, authCtx.appPassword, rawDraftId);
        } else {
          const execDel = (token: string) =>
            fetch(`${GMAIL_API_BASE}/drafts/${encodeURIComponent(rawDraftId)}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${token}` },
            });

          let delRes = await execDel(authCtx.accessToken);
          if (delRes.status === 401) {
            const refreshed = await refreshMailAuthOn401(authCtx.mode);
            if (refreshed && refreshed.mode !== 'app_password') {
              delRes = await execDel(refreshed.accessToken);
            }
          }

          if (delRes.status === 401) {
            res.status(409).json({
              code: 'MAIL_TOKEN_EXPIRED',
              needsSilentRefresh: true,
              error: 'Official Gmail session expired and needs refresh.',
            });
            return;
          }
          if (delRes.status === 403) {
            res.status(403).json({
              code: 'GMAIL_SCOPE_UPGRADE_REQUIRED',
              error: 'Gmail compose permission needs to be approved once to delete Gmail drafts.',
            });
            return;
          }

          if (!delRes.ok && delRes.status !== 404) {
            res.status(502).json({ error: `Failed to delete Gmail draft (${delRes.status}).` });
            return;
          }
        }

        saveMailDraftsVault(
          mailDraftsVault.filter((d) => d.id !== `gmail_draft_${rawDraftId}`)
        );
        res.json({ ok: true, drafts: mailDraftsVault });
      } catch (err: unknown) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Unable to delete Gmail draft.',
        });
      }
    }
  );

  // M8. Server-backed metadata for deleted mails and portal-uploaded/removed mail attachments
  app.get('/api/mail/messages/meta', requireVerifiedUser, (_req: AuthedRequest, res: Response) => {
    res.json({
      deletedIds: mailDeletedIds,
      extraAttachments: mailExtraAttachments,
      removedAttachmentKeys: mailRemovedAttachmentKeys,
    });
  });

  // M9. Delete any mail record (removes from Sent/Drafts vaults, trashes in Gmail if authorized, persists server tombstone)
  app.delete(
    '/api/mail/messages/:recordId',
    requireVerifiedUser,
    jsonParser,
    async (req: AuthedRequest, res: Response) => {
      try {
        const recordId = String(req.params.recordId || '').trim();
        if (!SAFE_MAIL_RECORD_ID_RE.test(recordId)) {
          res.status(400).json({ error: 'Invalid mail record ID.' });
          return;
        }
        const rawGmailId =
          typeof req.body?.gmailMessageId === 'string' ? req.body.gmailMessageId.trim() : '';
        const gmailMessageId = rawGmailId && SAFE_GMAIL_ID_RE.test(rawGmailId) ? rawGmailId : '';

        mailSentVault = mailSentVault.filter(
          (m) => m.id !== recordId && (!gmailMessageId || m.gmailMessageId !== gmailMessageId)
        );
        saveMailDraftsVault(
          mailDraftsVault.filter(
            (d) =>
              d.id !== recordId &&
              d.id !== `gmail_draft_${recordId}` &&
              (!gmailMessageId || d.gmailMessageId !== gmailMessageId)
          )
        );

        const nextDeleted = new Set(mailDeletedIds);
        nextDeleted.add(recordId);
        if (gmailMessageId) nextDeleted.add(gmailMessageId);
        mailDeletedIds = Array.from(nextDeleted).slice(-2000);
        delete mailExtraAttachments[recordId];
        delete mailRemovedAttachmentKeys[recordId];
        savePersistedMailState();

        let gmailTrashed = false;
        if (gmailMessageId) {
          const authCtx = await getActiveCompanyMailAuth().catch(() => null);
          if (authCtx) {
            if (authCtx.mode === 'app_password') {
              gmailTrashed = await trashImapMessage(
                authCtx.accountEmail,
                authCtx.appPassword,
                gmailMessageId
              );
            } else {
              const tryTrash = (token: string) =>
                fetch(`${GMAIL_API_BASE}/messages/${encodeURIComponent(gmailMessageId)}/trash`, {
                  method: 'POST',
                  headers: { Authorization: `Bearer ${token}` },
                });
              let trashRes = await tryTrash(authCtx.accessToken).catch(() => null);
              if (trashRes && trashRes.status === 401) {
                const refreshed = await refreshMailAuthOn401(authCtx.mode).catch(() => null);
                if (refreshed && refreshed.mode !== 'app_password') {
                  trashRes = await tryTrash(refreshed.accessToken).catch(() => null);
                }
              }
              if (trashRes && trashRes.ok) {
                gmailTrashed = true;
              }
            }
          }
        }

        res.json({
          ok: true,
          gmailTrashed,
          sentMails: mailSentVault,
          deletedIds: mailDeletedIds,
        });
      } catch (err: unknown) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Unable to delete mail record.',
        });
      }
    }
  );

  // M10. Attach an uploaded Firebase Storage file/image onto an existing mail record
  app.post(
    '/api/mail/messages/:recordId/attachments',
    requireVerifiedUser,
    jsonParser,
    (req: AuthedRequest, res: Response) => {
      try {
        const recordId = String(req.params.recordId || '').trim();
        if (!SAFE_MAIL_RECORD_ID_RE.test(recordId)) {
          res.status(400).json({ error: 'Invalid mail record ID.' });
          return;
        }
        const rawAtt = req.body?.attachment;
        if (!rawAtt || typeof rawAtt !== 'object' || Array.isArray(rawAtt)) {
          res.status(400).json({ error: 'Valid attachment metadata is required.' });
          return;
        }
        const attObj = rawAtt as Record<string, unknown>;
        const filename = String(attObj.filename || 'attachment')
          .replace(/[\r\n\x00-\x1f"\\/;]+/g, '_')
          .trim()
          .slice(0, 180);
        if (!filename) {
          res.status(400).json({ error: 'Attachment filename is required.' });
          return;
        }

        const rawMime = String(attObj.mimeType || 'application/octet-stream')
          .split(';')[0]
          .trim()
          .toLowerCase();
        const isActiveScriptableMime =
          rawMime === 'image/svg+xml' ||
          rawMime === 'text/html' ||
          rawMime === 'application/xhtml+xml';
        const mimeType =
          SAFE_MIME_TYPE_RE.test(rawMime) && !isActiveScriptableMime
            ? rawMime
            : 'application/octet-stream';

        const safeUrl = attObj.url ? validateFirebaseStorageDownloadUrl(attObj.url) : null;
        if (attObj.url && !safeUrl) {
          res.status(400).json({ error: 'Invalid Firebase Storage attachment URL.' });
          return;
        }

        const rawStoragePath =
          typeof attObj.storagePath === 'string' ? attObj.storagePath.trim() : '';
        if (rawStoragePath && !SAFE_MAIL_STORAGE_PATH_RE.test(rawStoragePath)) {
          res.status(400).json({ error: 'Invalid storage path.' });
          return;
        }

        let safeDataUrl: string | undefined;
        if (typeof attObj.dataUrl === 'string' && attObj.dataUrl.trim()) {
          const rawDataUrl = attObj.dataUrl.trim();
          const mimeMatch = /^data:([a-z0-9.+_-]+\/[a-z0-9.+_-]+);base64,[A-Za-z0-9+/=]+$/i.exec(
            rawDataUrl
          );
          if (
            mimeMatch &&
            SAFE_INLINE_IMAGE_MIMES.has(mimeMatch[1].toLowerCase()) &&
            rawDataUrl.length <= 750_000
          ) {
            safeDataUrl = rawDataUrl;
          }
        }

        if (!safeUrl && !safeDataUrl) {
          res.status(400).json({ error: 'Attachment must provide a Firebase Storage URL or small inline preview.' });
          return;
        }

        const sizeNum = Number(attObj.sizeBytes);
        const sizeBytes =
          Number.isFinite(sizeNum) && sizeNum > 0 && sizeNum <= 250 * 1024 * 1024
            ? Math.round(sizeNum)
            : undefined;
        const attId =
          typeof attObj.id === 'string' && /^[a-zA-Z0-9_.:@-]{2,160}$/.test(attObj.id.trim())
            ? attObj.id.trim()
            : `up_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;

        const detail: ServerMailAttachmentDetail = {
          id: attId,
          filename,
          mimeType,
          ...(sizeBytes ? { sizeBytes } : {}),
          ...(safeUrl ? { url: safeUrl } : {}),
          ...(rawStoragePath ? { storagePath: rawStoragePath } : {}),
          ...(safeDataUrl ? { dataUrl: safeDataUrl } : {}),
          uploadedBy: sanitizeHeaderField(
            typeof attObj.uploadedBy === 'string' && attObj.uploadedBy.trim()
              ? attObj.uploadedBy
              : req.fbUser!.displayName,
            100
          ),
          uploadedAt: new Date().toISOString(),
        };

        const existing = mailExtraAttachments[recordId] || [];
        const updatedList = [...existing.filter((x) => x.id !== detail.id), detail].slice(-25);
        mailExtraAttachments = {
          ...mailExtraAttachments,
          [recordId]: updatedList,
        };

        const keys = Object.keys(mailExtraAttachments);
        if (keys.length > 500) {
          delete mailExtraAttachments[keys[0]];
        }

        // Also update matching entry in mailSentVault if present
        mailSentVault = mailSentVault.map((m) => {
          if (m.id !== recordId) return m;
          const prevDetails = Array.isArray(m.attachmentDetails) ? m.attachmentDetails : [];
          const nextDetails = [...prevDetails.filter((d) => d.id !== detail.id), detail];
          return {
            ...m,
            attachments: Array.from(new Set(nextDetails.map((d) => d.filename))),
            attachmentDetails: nextDetails,
          };
        });

        savePersistedMailState();
        res.json({ ok: true, attachment: detail, attachments: updatedList });
      } catch (err: unknown) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Unable to attach file metadata.',
        });
      }
    }
  );

  // M11. Remove a portal-uploaded or tracked attachment from a mail record
  app.delete(
    '/api/mail/messages/:recordId/attachments/:attId',
    requireVerifiedUser,
    (req: AuthedRequest, res: Response) => {
      try {
        const recordId = String(req.params.recordId || '').trim();
        const attId = String(req.params.attId || '').trim();
        if (!SAFE_MAIL_RECORD_ID_RE.test(recordId) || !attId || attId.length > 200) {
          res.status(400).json({ error: 'Invalid mail or attachment reference.' });
          return;
        }

        const curExtra = mailExtraAttachments[recordId] || [];
        const nextExtra = curExtra.filter((a) => a.id !== attId && a.filename !== attId);
        if (nextExtra.length > 0) {
          mailExtraAttachments[recordId] = nextExtra;
        } else {
          delete mailExtraAttachments[recordId];
        }

        const curRemoved = new Set(mailRemovedAttachmentKeys[recordId] || []);
        curRemoved.add(attId);
        mailRemovedAttachmentKeys[recordId] = Array.from(curRemoved).slice(-50);

        mailSentVault = mailSentVault.map((m) => {
          if (m.id !== recordId) return m;
          const nextDetails = (m.attachmentDetails || []).filter(
            (d) => d.id !== attId && d.filename !== attId
          );
          return {
            ...m,
            attachments: nextDetails.map((d) => d.filename),
            attachmentDetails: nextDetails,
          };
        });

        savePersistedMailState();
        res.json({
          ok: true,
          extraAttachments: nextExtra,
          removedKeys: mailRemovedAttachmentKeys[recordId],
        });
      } catch (err: unknown) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Unable to remove attachment.',
        });
      }
    }
  );

  // ===== KEJMIN AI Executive Mail Intelligence (Server-Side Gemini API) =====

  // Free-tier eligible models: prioritize lightweight Flash-Lite first for highest free quota, fallback to Hydrogen
  const MAIL_AI_MODELS = ['gemini-3.1-flash-lite', 'gemini-4-hydrogen'] as const;

  function getGeminiMailClient(): GoogleGenAI {
    const apiKey = (process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
      const err = new Error(
        'GEMINI_API_KEY is not configured in Settings > Secrets. Please add a valid Gemini API key to activate KEJMIN AI.'
      ) as Error & { status?: number };
      err.status = 503;
      throw err;
    }
    return new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }

  interface SanitizedMailContextItem {
    id: string;
    direction: 'inbound' | 'sent' | 'draft';
    isDraft: boolean;
    senderName: string;
    senderEmail: string;
    recipient: string;
    subject: string;
    receivedAt: string;
    department: string;
    urgent: boolean;
    spam: boolean;
    refMetric: string;
    summary: string;
    actionRequired: string;
    attachments: string[];
    rawBody: string;
  }

  function sanitizeMailContext(rawEmails: unknown): SanitizedMailContextItem[] {
    if (!Array.isArray(rawEmails)) return [];
    const parsed: SanitizedMailContextItem[] = [];
    for (const entry of rawEmails.slice(0, 80)) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      const dir =
        e.direction === 'draft' || e.isDraft === true
          ? 'draft'
          : e.direction === 'sent'
          ? 'sent'
          : 'inbound';
      parsed.push({
        id: String(e.id ?? '').slice(0, 120),
        direction: dir,
        isDraft: dir === 'draft',
        senderName: String(e.senderName ?? e.sender ?? 'Unknown').slice(0, 120),
        senderEmail: String(e.senderEmail ?? '').slice(0, 120),
        recipient: String(e.recipient ?? e.to ?? '').slice(0, 120),
        subject: String(e.subject ?? '(No Subject)').slice(0, 200),
        receivedAt: String(e.receivedAt ?? '').slice(0, 48),
        department: String(e.department ?? 'General').slice(0, 32),
        urgent: Boolean(e.urgent),
        spam: Boolean(e.spam),
        refMetric: String(e.refMetric ?? '').slice(0, 72),
        summary: String(e.summary ?? '').slice(0, 280),
        actionRequired: String(e.actionRequired ?? '').slice(0, 180),
        attachments: Array.isArray(e.attachments)
          ? e.attachments.slice(0, 5).map((a) => String(a).slice(0, 80))
          : [],
        rawBody: String(e.rawBody ?? e.bodySnippet ?? '').slice(0, 520),
      });
    }
    // Prioritize non-spam operational/draft mails first to keep token usage lean
    const nonSpam = parsed.filter((m) => !m.spam);
    const spamOnly = parsed.filter((m) => m.spam);
    return [...nonSpam, ...spamOnly].slice(0, 55);
  }

  function compactMailsForPrompt(emails: SanitizedMailContextItem[]): Record<string, unknown>[] {
    return emails.map((m) => {
      const row: Record<string, unknown> = {
        id: m.id,
        dir: m.direction,
        from: m.senderName,
        subj: m.subject,
        at: m.receivedAt,
        dept: m.department,
      };
      if (m.recipient) row.to = m.recipient;
      if (m.urgent) row.urgent = true;
      if (m.spam) row.spam = true;
      if (m.refMetric) row.metric = m.refMetric;
      if (m.summary) row.summary = m.summary;
      if (m.actionRequired) row.action = m.actionRequired;
      if (m.attachments.length > 0) row.files = m.attachments;
      if (m.rawBody && !m.spam) row.body = m.rawBody;
      return row;
    });
  }

  function extractUpstreamGeminiError(err: unknown): { status: number; message: string } {
    let status = 500;
    let rawMsg = 'KEJMIN AI service encountered an unexpected error.';

    if (err && typeof err === 'object') {
      const e = err as { status?: unknown; code?: unknown; message?: unknown };
      if (typeof e.status === 'number' && e.status >= 400 && e.status < 600) {
        status = e.status;
      } else if (typeof e.code === 'number' && e.code >= 400 && e.code < 600) {
        status = e.code;
      }
      if (typeof e.message === 'string' && e.message.trim()) {
        rawMsg = e.message.trim();
      }
    }

    // Parse nested JSON payload embedded in @google/genai ApiError messages
    let nestedCode: number | undefined;
    let nestedStatus = '';
    let nestedMessage = rawMsg;
    const jsonStart = rawMsg.indexOf('{');
    if (jsonStart !== -1) {
      try {
        const parsed = JSON.parse(rawMsg.slice(jsonStart)) as {
          error?: { code?: number; message?: string; status?: string };
        };
        if (parsed?.error) {
          if (typeof parsed.error.code === 'number') nestedCode = parsed.error.code;
          if (typeof parsed.error.status === 'string') nestedStatus = parsed.error.status;
          if (typeof parsed.error.message === 'string' && parsed.error.message.trim()) {
            nestedMessage = parsed.error.message.trim();
          }
        }
      } catch {
        // Keep rawMsg if not valid JSON
      }
    }

    const effectiveStatus =
      nestedCode && nestedCode >= 400 && nestedCode < 600 ? nestedCode : status;
    const lower = `${nestedStatus} ${nestedMessage}`.toLowerCase();

    if (effectiveStatus === 402 || lower.includes('prepayment credits are depleted')) {
      return {
        status: 402,
        message:
          'Gemini API prepayment credits are depleted on the current API key (HTTP 402). KEJMIN AI already uses free-tier Gemini models (gemini-3.1-flash-lite / gemini-4-hydrogen) — please switch GEMINI_API_KEY in Settings > Secrets to a free-tier API key or top up credits at https://ai.studio/projects.',
      };
    }

    if (effectiveStatus === 429 || lower.includes('resource_exhausted') || lower.includes('quota')) {
      return {
        status: 429,
        message:
          'Gemini API quota limit reached (HTTP 429). Please wait a moment and try again, or select a billing-enabled API key in Settings > Secrets.',
      };
    }

    if (
      effectiveStatus === 400 ||
      effectiveStatus === 403 ||
      lower.includes('api_key_invalid') ||
      lower.includes('permission_denied')
    ) {
      return {
        status: effectiveStatus === 400 ? 400 : 403,
        message:
          'Gemini API key is invalid or lacks permission. Please verify GEMINI_API_KEY in Settings > Secrets.',
      };
    }

    return { status: effectiveStatus, message: nestedMessage };
  }

  function safeParseGeminiJson(rawText: string): Record<string, unknown> {
    const trimmed = rawText.trim();
    const cleaned = trimmed
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    try {
      return JSON.parse(cleaned) as Record<string, unknown>;
    } catch {
      const start = cleaned.indexOf('{');
      const end = cleaned.lastIndexOf('}');
      if (start !== -1 && end > start) {
        return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
      }
      throw new Error('KEJMIN AI returned a malformed JSON response. Please try again.');
    }
  }

  async function generateMailAiWithFallback(params: {
    ai: GoogleGenAI;
    contents: string;
    systemInstruction: string;
    responseSchema: Record<string, unknown>;
  }): Promise<string> {
    let lastError: unknown = null;

    for (const model of MAIL_AI_MODELS) {
      const maxAttempts = 2;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
          const response = await params.ai.models.generateContent({
            model,
            contents: params.contents,
            config: {
              systemInstruction: params.systemInstruction,
              responseMimeType: 'application/json',
              responseSchema: params.responseSchema,
              ...(model === 'gemini-4-hydrogen'
                ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                : {}),
            },
          });
          const text = (response.text || '').trim();
          if (text) return text;
          throw Object.assign(new Error('KEJMIN AI returned an empty response.'), { status: 502 });
        } catch (err) {
          lastError = err;
          const { status } = extractUpstreamGeminiError(err);
          const isTransient = status === 429 || status >= 500;
          const shouldTryNextModel = status === 402 || status === 404 || status === 429 || status >= 500;

          if (isTransient && attempt < maxAttempts - 1) {
            await new Promise((r) => setTimeout(r, 450 * (attempt + 1)));
            continue;
          }
          if (shouldTryNextModel) {
            break;
          }
          throw err;
        }
      }
    }

    throw lastError ?? new Error('KEJMIN AI request failed across available models.');
  }

  const VALID_MAIL_DEPARTMENTS = new Set([
    'Operations',
    'Dispatch',
    'Lab/Quality',
    'Finance',
    'HR',
    'General',
  ]);

  app.post(
    '/api/mail-ai/ask',
    requireVerifiedUser,
    jsonParser,
    async (req: AuthedRequest, res: Response) => {
      try {
        const rawQuestion = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
        if (!rawQuestion || rawQuestion.length > 12000) {
          res.status(400).json({
            error: 'Please enter a question or paste email text (1 to 12,000 characters).',
          });
          return;
        }

        const mode: 'ask' | 'analyze' = req.body?.mode === 'analyze' ? 'analyze' : 'ask';
        const dateStr =
          typeof req.body?.dateStr === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.body.dateStr.trim())
            ? req.body.dateStr.trim()
            : '';
        const emails = sanitizeMailContext(req.body?.emails);
        const ai = getGeminiMailClient();

        const isAnalyze = mode === 'analyze';
        const compactEmails = compactMailsForPrompt(emails);

        const systemInstruction = [
          'You are KEJMIN AI, the executive operational intelligence assistant for KEJ Minerals Private Limited (KMPL).',
          'Group operational updates across Operations, Dispatch, Lab/Quality, Finance, HR, and General.',
          'Finance emails (tax invoices, Tally backups, HDFC/RTGS/UTR advices, PO ledgers) are critical and never treated as noise.',
          'Strictly ignore OTPs, automated login alerts, and unsolicited vendor promotions unless the user specifically asks about Junk/Spam.',
          'Ground every figure, MT tonnage, vehicle count, invoice number, lot number, and sender strictly in the provided email context or pasted text.',
          'Never invent or fabricate company emails, figures, or senders.',
          'If no emails are present for the selected IST date in Ask mode and the user is asking about logged updates, clearly state that no company emails have been logged for that date so far.',
        ].join(' ');

        const userPrompt = isAnalyze
          ? [
              `MODE: Analyze Pasted Email / Operational Text (IST Date context: ${dateStr || 'N/A'})`,
              'Analyze the pasted text below, classify its KMPL department (Operations | Dispatch | Lab/Quality | Finance | HR | General), extract key reference metric (MT tonnage, Invoice No, Lot No, etc.), determine urgency, state concrete actionRequired, summarize concisely, and cross-check if it relates to any indexed mails below.',
              '',
              '--- PASTED TEXT ---',
              rawQuestion,
              '',
              `--- INDEXED MAILS FOR ${dateStr || 'SELECTED DATE'} (${compactEmails.length}) ---`,
              JSON.stringify(
                compactEmails.map(({ body: _omitBody, ...meta }) => meta)
              ),
            ].join('\n')
          : [
              `MODE: Executive Question / Draft Request Across Indexed KMPL Mails (IST Date: ${dateStr || 'Today'})`,
              `USER REQUEST: ${rawQuestion}`,
              '',
              `INDEXED MAILS (${compactEmails.length} records):`,
              compactEmails.length > 0
                ? JSON.stringify(compactEmails)
                : '[] (No company emails have been logged in RTDB for this date so far.)',
            ].join('\n');

        const rawJsonText = await generateMailAiWithFallback({
          ai,
          contents: userPrompt,
          systemInstruction,
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              title: {
                type: Type.STRING,
                description: 'Short crisp title for the intelligence card',
              },
              answer: {
                type: Type.STRING,
                description: 'Clear, direct executive answer grounded in the emails or pasted text',
              },
              highlights: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Key facts, MT tonnages, invoice numbers, or department findings',
              },
              actionItems: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Concrete follow-up actions required by management or HODs',
              },
              matchedIds: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Exact id strings of emails from INDEXED MAILS referenced in this answer',
              },
              extracted: {
                type: Type.OBJECT,
                description: 'Structured extraction when analyzing pasted email/text',
                properties: {
                  department: {
                    type: Type.STRING,
                    description: 'One of: Operations, Dispatch, Lab/Quality, Finance, HR, General',
                  },
                  refMetric: {
                    type: Type.STRING,
                    description: 'Short metric or reference badge like 637.79 MT or Inv 26-27/0523',
                  },
                  urgent: {
                    type: Type.BOOLEAN,
                    description: 'True if immediate management/HOD decision or urgency applies',
                  },
                  actionRequired: {
                    type: Type.STRING,
                    description: 'Concise next action required',
                  },
                  summary: {
                    type: Type.STRING,
                    description: 'One-to-two sentence executive summary of the pasted text',
                  },
                },
              },
            },
            required: ['title', 'answer', 'highlights', 'actionItems', 'matchedIds'],
          },
        });

        const parsed = safeParseGeminiJson(rawJsonText);
        const validEmailIds = new Set(emails.map((e) => e.id));
        const matchedIds = Array.isArray(parsed.matchedIds)
          ? parsed.matchedIds.map((x) => String(x)).filter((id) => validEmailIds.has(id))
          : [];

        const rawExtracted =
          parsed.extracted && typeof parsed.extracted === 'object'
            ? (parsed.extracted as Record<string, unknown>)
            : null;
        const extractedDept = rawExtracted ? String(rawExtracted.department ?? 'General') : 'General';

        res.json({
          title: String(parsed.title || (isAnalyze ? 'KEJMIN AI Extraction' : 'KEJMIN AI Intelligence')),
          answer: String(parsed.answer || ''),
          highlights: Array.isArray(parsed.highlights)
            ? parsed.highlights.map((x) => String(x)).slice(0, 10)
            : [],
          actionItems: Array.isArray(parsed.actionItems)
            ? parsed.actionItems.map((x) => String(x)).slice(0, 10)
            : [],
          matchedIds,
          ...(isAnalyze && rawExtracted
            ? {
                extracted: {
                  department: VALID_MAIL_DEPARTMENTS.has(extractedDept) ? extractedDept : 'General',
                  refMetric: String(rawExtracted.refMetric || 'Update Analyzed').slice(0, 60),
                  urgent: Boolean(rawExtracted.urgent),
                  actionRequired: String(rawExtracted.actionRequired || 'Review update').slice(0, 180),
                  summary: String(rawExtracted.summary || parsed.answer || '').slice(0, 350),
                },
              }
            : {}),
        });
      } catch (err: unknown) {
        const { status, message } = extractUpstreamGeminiError(err);
        res.status(status).json({ error: message, code: status });
      }
    }
  );

  app.post(
    '/api/mail-ai/brief',
    requireVerifiedUser,
    jsonParser,
    async (req: AuthedRequest, res: Response) => {
      try {
        const dateStr =
          typeof req.body?.dateStr === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.body.dateStr.trim())
            ? req.body.dateStr.trim()
            : 'Today';
        const emails = sanitizeMailContext(req.body?.emails).filter((m) => !m.spam && !m.isDraft);
        if (emails.length === 0) {
          res.status(400).json({ error: `No non-spam company emails exist for ${dateStr} to synthesize.` });
          return;
        }

        const ai = getGeminiMailClient();
        const compactEmails = compactMailsForPrompt(emails);
        const prompt = [
          `Compile an MD & Senior Management Quick Peek Executive Briefing for KEJ Minerals Private Limited (KMPL) for IST Date: ${dateStr}.`,
          'Exclude login alerts/OTP/promo noise. Group insights accurately into Urgent Management Decisions, Dispatch/Mines/Deals, and Finance/Banking Updates.',
          'Also provide a crisp WhatsApp/Teams-ready executiveShareText summary.',
          '',
          'COMPANY EMAILS:',
          JSON.stringify(compactEmails),
        ].join('\n');

        const rawJsonText = await generateMailAiWithFallback({
          ai,
          contents: prompt,
          systemInstruction:
            'You are the Executive Briefing AI for KEJ Minerals Private Limited (KMPL). Produce crisp, strictly fact-grounded management summaries in IST.',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              headline: { type: Type.STRING },
              urgentDecisions: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    department: { type: Type.STRING },
                    action: { type: Type.STRING },
                    source: { type: Type.STRING },
                    metric: { type: Type.STRING },
                  },
                  required: ['department', 'action', 'source', 'metric'],
                },
              },
              dispatchAndDeals: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    sender: { type: Type.STRING },
                    metric: { type: Type.STRING },
                    summary: { type: Type.STRING },
                  },
                  required: ['sender', 'metric', 'summary'],
                },
              },
              financeUpdates: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    sender: { type: Type.STRING },
                    metric: { type: Type.STRING },
                    summary: { type: Type.STRING },
                  },
                  required: ['sender', 'metric', 'summary'],
                },
              },
              executiveShareText: { type: Type.STRING },
            },
            required: [
              'headline',
              'urgentDecisions',
              'dispatchAndDeals',
              'financeUpdates',
              'executiveShareText',
            ],
          },
        });

        const parsed = safeParseGeminiJson(rawJsonText);
        res.json(parsed);
      } catch (err: unknown) {
        const { status, message } = extractUpstreamGeminiError(err);
        res.status(status).json({ error: message, code: status });
      }
    }
  );

  const SHARE_TICKET_TTL_MS = 120_000;
  const MAX_SHARE_TICKETS = 500;
  const SAFE_TICKET_RE = /^[a-f0-9]{32}$/;
  const SAFE_MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
  const SAFE_RANGE_RE = /^bytes=\d*-\d*(?:,\s*\d*-\d*)*$/i;

  interface ShareDownloadTicketEntry {
    url: string;
    fileName: string;
    mimeType: string;
    uid: string;
    expiresAt: number;
  }

  const shareDownloadTickets = new Map<string, ShareDownloadTicketEntry>();

  function pruneExpiredShareTickets(now = Date.now()): void {
    for (const [key, item] of shareDownloadTickets.entries()) {
      if (item.expiresAt <= now) {
        shareDownloadTickets.delete(key);
      }
    }
    while (shareDownloadTickets.size >= MAX_SHARE_TICKETS) {
      const oldest = shareDownloadTickets.keys().next().value;
      if (!oldest) break;
      shareDownloadTickets.delete(oldest);
    }
  }

  function buildAttachmentContentDisposition(rawFileName: unknown): string {
    const cleaned = (typeof rawFileName === 'string' ? rawFileName : '')
      .replace(/[\x00-\x1f\x7f"\\/;]/g, '_')
      .trim()
      .slice(0, 200) || 'download';
    const asciiFallback = cleaned.replace(/[^\x20-\x7e]/g, '_') || 'download';
    const utf8Encoded = encodeURIComponent(cleaned).replace(
      /['()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
    );
    return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
  }

  app.post(
    '/api/share/download-ticket',
    requireVerifiedUser,
    jsonParser,
    (req: AuthedRequest, res: Response) => {
      const safeUrl = validateFirebaseStorageDownloadUrl(req.body?.url);
      if (!safeUrl) {
        res.status(400).json({ error: 'Invalid Firebase Storage download URL.' });
        return;
      }
      const rawMime =
        typeof req.body?.mimeType === 'string'
          ? req.body.mimeType.split(';')[0].trim()
          : '';
      const safeMime = SAFE_MIME_RE.test(rawMime) ? rawMime : 'application/octet-stream';
      const rawName = typeof req.body?.fileName === 'string' ? req.body.fileName : 'download';

      const now = Date.now();
      pruneExpiredShareTickets(now);

      const ticket = crypto.randomBytes(16).toString('hex');
      shareDownloadTickets.set(ticket, {
        url: safeUrl,
        fileName: rawName,
        mimeType: safeMime,
        uid: req.fbUser!.uid,
        expiresAt: now + SHARE_TICKET_TTL_MS,
      });

      res.json({
        downloadPath: `/api/share/download/${ticket}`,
        expiresInMs: SHARE_TICKET_TTL_MS,
      });
    }
  );

  app.get('/api/share/download/:ticket', async (req: Request, res: Response) => {
    const ticket = typeof req.params.ticket === 'string' ? req.params.ticket : '';
    if (!SAFE_TICKET_RE.test(ticket)) {
      res.status(400).json({ error: 'Invalid download ticket.' });
      return;
    }

    const entry = shareDownloadTickets.get(ticket);
    if (!entry) {
      res.status(404).json({ error: 'Download link not found or expired. Please click Download again.' });
      return;
    }
    if (entry.expiresAt <= Date.now()) {
      shareDownloadTickets.delete(ticket);
      res.status(410).json({ error: 'Download link expired. Please click Download again.' });
      return;
    }

    const isHead = req.method === 'HEAD';
    const upstreamHeaders: Record<string, string> = {};
    if (typeof req.headers.range === 'string' && SAFE_RANGE_RE.test(req.headers.range.trim())) {
      upstreamHeaders.Range = req.headers.range.trim();
    }

    const abortController = new AbortController();
    let nodeStream: Readable | null = null;

    res.setTimeout(0);
    const cleanupOnClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
        if (nodeStream && !nodeStream.destroyed) {
          nodeStream.destroy();
        }
      }
    };
    res.on('close', cleanupOnClose);

    try {
      const upstreamRes = await fetch(entry.url, {
        method: isHead ? 'HEAD' : 'GET',
        headers: upstreamHeaders,
        signal: abortController.signal,
      });

      if (!upstreamRes.ok) {
        if (!res.headersSent) {
          res.status(upstreamRes.status === 404 ? 404 : 502).json({
            error:
              upstreamRes.status === 404
                ? 'This file no longer exists in Firebase Storage.'
                : `Could not stream file from Firebase Storage (HTTP ${upstreamRes.status}).`,
          });
        }
        return;
      }

      const rawContentType = (upstreamRes.headers.get('content-type') || '').split(';')[0].trim();
      const resolvedMime =
        SAFE_MIME_RE.test(rawContentType) && rawContentType !== 'application/octet-stream'
          ? rawContentType
          : entry.mimeType;

      res.status(upstreamRes.status === 206 ? 206 : 200);
      res.setHeader('Content-Type', resolvedMime || 'application/octet-stream');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Disposition', buildAttachmentContentDisposition(entry.fileName));
      res.setHeader(
        'Accept-Ranges',
        upstreamRes.headers.get('accept-ranges') || 'bytes'
      );

      const contentLength = upstreamRes.headers.get('content-length');
      if (contentLength) {
        res.setHeader('Content-Length', contentLength);
      }
      const contentRange = upstreamRes.headers.get('content-range');
      if (contentRange) {
        res.setHeader('Content-Range', contentRange);
      }

      if (isHead) {
        res.end();
        return;
      }

      if (upstreamRes.body) {
        nodeStream = Readable.fromWeb(
          upstreamRes.body as unknown as import('node:stream/web').ReadableStream
        );
        nodeStream.on('error', () => {
          if (!res.headersSent) {
            res.status(502).json({ error: 'Download stream interrupted.' });
          } else {
            res.end();
          }
        });
        nodeStream.pipe(res);
      } else {
        const buf = Buffer.from(await upstreamRes.arrayBuffer());
        res.setHeader('Content-Length', String(buf.length));
        res.send(buf);
      }
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === 'AbortError') {
        return;
      }
      if (!res.headersSent) {
        res.status(502).json({
          error: err instanceof Error ? err.message : 'Failed to stream file from Firebase Storage.',
        });
      } else {
        res.end();
      }
    }
  });

  // ===== Built-in Native WebSocket WhatsApp Bridge (Instant QR + Persistent Session) =====
  initWhatsAppBridge();

  app.get(
    '/api/whatsapp/status',
    requireVerifiedUser,
    (_req: AuthedRequest, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json(getServerWhatsAppState());
    }
  );

  app.post(
    '/api/whatsapp/connect',
    jsonParser,
    requireVerifiedUser,
    async (req: AuthedRequest, res: Response) => {
      try {
        const body = (req.body || {}) as { forceRefresh?: boolean; prewarm?: boolean };
        const forceRefresh = Boolean(body.forceRefresh);
        const prewarm = Boolean(body.prewarm);
        const state = await ensureWhatsAppConnect({
          forceRefresh,
          waitMs: prewarm ? 0 : 4500,
        });
        res.setHeader('Cache-Control', 'no-store');
        res.json(state);
      } catch (err: unknown) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Unable to start WhatsApp QR session.',
        });
      }
    }
  );

  app.post(
    '/api/whatsapp/disconnect',
    jsonParser,
    requireVerifiedUser,
    async (_req: AuthedRequest, res: Response) => {
      try {
        const state = await disconnectWhatsAppSession();
        res.setHeader('Cache-Control', 'no-store');
        res.json(state);
      } catch (err: unknown) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Unable to disconnect WhatsApp session.',
        });
      }
    }
  );

  app.post(
    '/api/whatsapp/send',
    jsonParser,
    requireVerifiedUser,
    async (req: AuthedRequest, res: Response) => {
      try {
        const body = (req.body || {}) as { phone?: string; message?: string };
        const phone = typeof body.phone === 'string' ? body.phone : '';
        const message = typeof body.message === 'string' ? body.message : '';
        const result = await sendServerWhatsAppMessage(phone, message);
        res.json({ ok: true, ...result });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Failed to send WhatsApp message.';
        res.status(400).json({ ok: false, error: msg });
      }
    }
  );

  // Ensure /api/* never falls through to Vite or index.html (always returns JSON)
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });
  app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status =
      typeof (err as { status?: number })?.status === 'number'
        ? (err as { status: number }).status
        : 500;
    const message = err instanceof Error ? err.message : 'Server API error.';
    res.status(status).json({ error: message });
  });

  // Serve Google Search Console verification HTML file directly at site root
  app.get('/google075d439599ccb9bc.html', (_req: Request, res: Response) => {
    res.type('text/html; charset=utf-8').send('google-site-verification: google075d439599ccb9bc.html');
  });

  // Mount Vite middleware in development or static dist/ in production
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(
      express.static(distDir, {
        maxAge: '1y',
        immutable: true,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      })
    );
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const PORT = 3000;
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`KEJMIN OPS server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
