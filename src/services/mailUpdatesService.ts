import { get, onValue, push, ref, remove, set, update } from 'firebase/database';
import {
  deleteObject,
  getDownloadURL,
  ref as storageRef,
  uploadBytes,
} from 'firebase/storage';
import { auth, rtdb, RTDB_URL, storage } from '../firebase';
import {
  ClassifiedMailItem,
  MailAiChatResponse,
  MailAiQuickPeekResponse,
  MailAttachmentItem,
  MailBriefingSummary,
  MailDepartment,
  MailDepartmentGroup,
  MailFolderId,
  MailTonnageStats,
  MailUpdateRecord,
} from '../types';

export const MAIL_DEPARTMENTS: MailDepartment[] = [
  'Operations',
  'Dispatch',
  'Lab/Quality',
  'Finance',
  'HR',
  'General',
];

const RECENT_SEARCH_STORAGE_KEY = 'kmpl_recent_searches';
const DRAFT_STORAGE_PREFIX = 'kmpl_mail_drafts_';
const DELETED_STORAGE_PREFIX = 'kmpl_deleted_mails_';

/**
 * Computes today's calendar date in IST (Asia/Kolkata) formatted strictly as YYYY-MM-DD.
 */
export function getTodayIstDateStr(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);

  const year = parts.find((p) => p.type === 'year')?.value || '1970';
  const month = parts.find((p) => p.type === 'month')?.value || '01';
  const day = parts.find((p) => p.type === 'day')?.value || '01';
  return `${year}-${month}-${day}`;
}

/**
 * Formats an IST date header label like "Monday, 30 November 2026 (IST)".
 */
export function formatIstDateHeading(dateStr: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!m) return dateStr;
  const utcMidday = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 6, 30, 0));
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(utcMidday);
}

/**
 * Returns the live IST clock time string (e.g. "10:42 AM IST").
 */
export function getCurrentIstClock(): string {
  return `${new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(new Date())} IST`;
}

function inferMimeFromFilename(name: string): string {
  const low = name.trim().toLowerCase();
  if (/\.png(?:\?|$)/.test(low)) return 'image/png';
  if (/\.(?:jpe?g|jfif)(?:\?|$)/.test(low)) return 'image/jpeg';
  if (/\.gif(?:\?|$)/.test(low)) return 'image/gif';
  if (/\.webp(?:\?|$)/.test(low)) return 'image/webp';
  if (/\.bmp(?:\?|$)/.test(low)) return 'image/bmp';
  if (/\.pdf(?:\?|$)/.test(low)) return 'application/pdf';
  if (/\.xlsx(?:\?|$)/.test(low)) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (/\.xls(?:\?|$)/.test(low)) return 'application/vnd.ms-excel';
  if (/\.csv(?:\?|$)/.test(low)) return 'text/csv';
  if (/\.docx(?:\?|$)/.test(low)) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (/\.doc(?:\?|$)/.test(low)) return 'application/msword';
  if (/\.txt(?:\?|$)/.test(low)) return 'text/plain';
  if (/\.zip(?:\?|$)/.test(low)) return 'application/zip';
  if (/\.mp4(?:\?|$)/.test(low)) return 'video/mp4';
  if (/\.mp3(?:\?|$)/.test(low)) return 'audio/mpeg';
  return 'application/octet-stream';
}

function isSafeMediaUrl(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|x-icon);base64,[a-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed;
  }
  if (/^data:(?:application\/pdf|text\/plain|text\/csv);base64,[a-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

function parseRawAttachmentList(obj: Record<string, unknown>): {
  filenames: string[];
  details: MailAttachmentItem[];
} {
  const rawSources: unknown[] = [];
  if (Array.isArray(obj.attachmentDetails)) rawSources.push(...obj.attachmentDetails);
  if (Array.isArray(obj.attachments)) rawSources.push(...obj.attachments);
  if (Array.isArray(obj.files)) rawSources.push(...obj.files);
  if (Array.isArray(obj.images)) rawSources.push(...obj.images);
  if (Array.isArray(obj.inlineImages)) rawSources.push(...obj.inlineImages);

  const details: MailAttachmentItem[] = [];
  const seenKeys = new Set<string>();

  rawSources.forEach((entry, idx) => {
    if (typeof entry === 'string') {
      const clean = entry.trim();
      if (!clean || clean === '[object Object]') return;
      const url = isSafeMediaUrl(clean);
      const isDataImg = /^data:image\//i.test(clean);
      let filename = clean;
      if (url && !isDataImg) {
        try {
          const pathPart = new URL(url).pathname.split('/').filter(Boolean).pop();
          if (pathPart) filename = decodeURIComponent(pathPart);
        } catch {
          // keep clean
        }
      } else if (isDataImg) {
        filename = `image_${idx + 1}.png`;
      }
      const key = `${filename}::${url || ''}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      details.push({
        id: `att_${idx}_${filename}`,
        filename,
        mimeType: inferMimeFromFilename(filename),
        ...(url ? (isDataImg ? { dataUrl: url } : { url }) : {}),
      });
      return;
    }

    if (entry && typeof entry === 'object') {
      const a = entry as Record<string, unknown>;
      const filename = String(
        a.filename ?? a.name ?? a.fileName ?? a.title ?? `attachment_${idx + 1}`
      ).trim();
      if (!filename) return;
      const mimeType =
        String(a.mimeType ?? a.contentType ?? a.type ?? '').split(';')[0].trim().toLowerCase() ||
        inferMimeFromFilename(filename);
      const sizeRaw = Number(a.sizeBytes ?? a.size);
      const sizeBytes = Number.isFinite(sizeRaw) && sizeRaw >= 0 ? sizeRaw : undefined;
      const rawUrl = typeof a.url === 'string'
        ? a.url
        : typeof a.downloadUrl === 'string'
        ? a.downloadUrl
        : typeof a.src === 'string'
        ? a.src
        : typeof a.webUrl === 'string'
        ? a.webUrl
        : undefined;
      let rawDataUrl = typeof a.dataUrl === 'string' ? a.dataUrl : undefined;
      if (!rawDataUrl && typeof a.base64 === 'string' && a.base64.trim()) {
        const cleanB64 = a.base64.trim();
        rawDataUrl = cleanB64.startsWith('data:')
          ? cleanB64
          : `data:${mimeType};base64,${cleanB64}`;
      }
      const url = isSafeMediaUrl(rawUrl);
      const dataUrl = isSafeMediaUrl(rawDataUrl);
      const attachmentId = typeof a.attachmentId === 'string' ? a.attachmentId.trim() : undefined;
      const messageId = typeof a.messageId === 'string' ? a.messageId.trim() : undefined;
      const contentId =
        typeof a.contentId === 'string'
          ? a.contentId.replace(/^[<\s]+|[>\s]+$/g, '').trim()
          : typeof a.cid === 'string'
          ? a.cid.replace(/^[<\s]+|[>\s]+$/g, '').trim()
          : undefined;
      const inline = typeof a.inline === 'boolean' ? a.inline : Boolean(contentId);

      const key = `${filename}::${attachmentId || contentId || url || ''}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);

      const storagePath =
        typeof a.storagePath === 'string' && a.storagePath.trim() ? a.storagePath.trim() : undefined;
      const uploadedBy =
        typeof a.uploadedBy === 'string' && a.uploadedBy.trim() ? a.uploadedBy.trim() : undefined;
      const uploadedAt =
        typeof a.uploadedAt === 'string' && a.uploadedAt.trim() ? a.uploadedAt.trim() : undefined;

      details.push({
        id: typeof a.id === 'string' ? a.id : attachmentId || contentId || `att_${idx}_${filename}`,
        filename,
        mimeType,
        sizeBytes,
        attachmentId,
        messageId,
        contentId,
        inline,
        ...(url ? { url } : {}),
        ...(storagePath ? { storagePath } : {}),
        ...(uploadedBy ? { uploadedBy } : {}),
        ...(uploadedAt ? { uploadedAt } : {}),
        ...(dataUrl ? { dataUrl } : {}),
      });
    }
  });

  const filenames = Array.from(
    new Set(
      details
        .filter((d) => !d.inline || Boolean(d.filename))
        .map((d) => d.filename)
        .filter(Boolean)
    )
  );

  return { filenames, details };
}

function normalizeRawMailNode(raw: unknown, forceDraft = false): MailUpdateRecord[] {
  if (!raw) return [];
  const entries: [string, unknown][] = Array.isArray(raw)
    ? raw.map((item, idx) => [String(idx), item])
    : typeof raw === 'object'
    ? Object.entries(raw as Record<string, unknown>)
    : [];

  const records: MailUpdateRecord[] = [];
  for (const [id, val] of entries) {
    if (!val || typeof val !== 'object') continue;
    const obj = val as Record<string, unknown>;
    const sender = String(obj.sender ?? obj.from ?? obj.senderName ?? '').trim();
    const subject = String(obj.subject ?? '(No Subject)').trim() || '(No Subject)';
    const receivedAt = String(obj.receivedAt ?? obj.timestamp ?? obj.updatedAt ?? obj.time ?? '').trim();
    const bodySnippet = String(obj.bodySnippet ?? obj.rawBody ?? obj.snippet ?? obj.body ?? obj.summary ?? '').trim();
    const recipient = String(obj.recipient ?? obj.to ?? '').trim();
    if (!sender && !subject && !bodySnippet && !recipient) continue;

    const rawDir = typeof obj.direction === 'string' ? obj.direction.trim().toLowerCase() : '';
    const direction: MailUpdateRecord['direction'] = forceDraft || rawDir === 'draft' || rawDir === 'drafts'
      ? 'draft'
      : rawDir === 'sent'
      ? 'sent'
      : rawDir === 'inbound'
      ? 'inbound'
      : undefined;

    const labels = Array.isArray(obj.labels)
      ? obj.labels.map((l) => String(l)).filter(Boolean)
      : undefined;

    const rawId = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : id;
    const normalizedId = forceDraft
      ? rawId.startsWith('draft_')
        ? rawId
        : `draft_${rawId}`
      : rawId;

    const rawHtmlCandidate =
      typeof obj.bodyHtml === 'string'
        ? obj.bodyHtml
        : typeof obj.htmlBody === 'string'
        ? obj.htmlBody
        : typeof obj.html === 'string'
        ? obj.html
        : typeof obj.rawHtml === 'string'
        ? obj.rawHtml
        : undefined;

    const { filenames, details } = parseRawAttachmentList(obj);
    const gmailMessageId =
      typeof obj.gmailMessageId === 'string' && obj.gmailMessageId.trim()
        ? obj.gmailMessageId.trim()
        : typeof obj.messageId === 'string' && obj.messageId.trim()
        ? obj.messageId.trim()
        : typeof obj.gmailId === 'string' && obj.gmailId.trim()
        ? obj.gmailId.trim()
        : undefined;

    records.push({
      id: normalizedId,
      sender: sender || (forceDraft ? 'KMPL Draft' : 'Unknown Sender'),
      subject,
      receivedAt,
      bodySnippet,
      senderName: typeof obj.senderName === 'string' ? obj.senderName : undefined,
      senderEmail: typeof obj.senderEmail === 'string' ? obj.senderEmail : undefined,
      recipient: recipient || undefined,
      to: typeof obj.to === 'string' ? obj.to : undefined,
      cc: typeof obj.cc === 'string' ? obj.cc : undefined,
      direction,
      folder: typeof obj.folder === 'string' ? obj.folder : forceDraft ? 'drafts' : undefined,
      category: typeof obj.category === 'string' ? obj.category : undefined,
      department: typeof obj.department === 'string' ? obj.department : undefined,
      status: typeof obj.status === 'string' ? obj.status : forceDraft ? 'draft' : undefined,
      labels,
      isDraft: forceDraft || obj.isDraft === true || obj.draft === true,
      draft: forceDraft || obj.draft === true,
      priority: typeof obj.priority === 'string' ? obj.priority : undefined,
      urgent: typeof obj.urgent === 'boolean' ? obj.urgent : undefined,
      spam: typeof obj.spam === 'boolean' ? obj.spam : undefined,
      refMetric: typeof obj.refMetric === 'string' ? obj.refMetric : undefined,
      summary: typeof obj.summary === 'string' ? obj.summary : undefined,
      actionRequired: typeof obj.actionRequired === 'string' ? obj.actionRequired : undefined,
      action_required: typeof obj.action_required === 'string' ? obj.action_required : undefined,
      attachments: filenames.length > 0 ? filenames : undefined,
      attachmentDetails: details.length > 0 ? details : undefined,
      rawBody: typeof obj.rawBody === 'string' ? obj.rawBody : undefined,
      bodyHtml: rawHtmlCandidate?.trim() ? rawHtmlCandidate.trim() : undefined,
      gmailMessageId,
      threadId: typeof obj.threadId === 'string' ? obj.threadId.trim() : undefined,
    });
  }
  return records;
}

export function loadLocalMailDrafts(dateStr: string): MailUpdateRecord[] {
  try {
    const raw = localStorage.getItem(`${DRAFT_STORAGE_PREFIX}${dateStr.trim()}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? normalizeRawMailNode(parsed, true) : [];
  } catch {
    return [];
  }
}

function saveLocalMailDrafts(dateStr: string, drafts: MailUpdateRecord[]): void {
  try {
    localStorage.setItem(`${DRAFT_STORAGE_PREFIX}${dateStr.trim()}`, JSON.stringify(drafts));
  } catch {
    // ignore storage errors
  }
}

async function readOptionalDraftsFromRtdb(dateStr: string): Promise<MailUpdateRecord[]> {
  const cleanDate = dateStr.trim();
  const draftPaths = [
    `daily_mail_drafts/${cleanDate}`,
    `mail_drafts/${cleanDate}`,
    `draft_mails/${cleanDate}`,
    `draft_mails`,
  ];
  const merged: MailUpdateRecord[] = [];
  await Promise.all(
    draftPaths.map(async (p) => {
      try {
        const snap = await get(ref(rtdb, p));
        if (snap.exists()) {
          merged.push(...normalizeRawMailNode(snap.val(), true));
        }
      } catch {
        // Optional draft node may not exist or be restricted; ignore cleanly
      }
    })
  );
  return merged;
}

function mergeMailSources(primary: MailUpdateRecord[], extraDrafts: MailUpdateRecord[], localDrafts: MailUpdateRecord[]): MailUpdateRecord[] {
  const map = new Map<string, MailUpdateRecord>();
  for (const r of primary) map.set(r.id, r);
  for (const r of extraDrafts) {
    if (!map.has(r.id)) map.set(r.id, r);
  }
  for (const r of localDrafts) {
    if (!map.has(r.id)) map.set(r.id, r);
  }
  return Array.from(map.values());
}

export function loadLocalDeletedMailIds(dateStr: string): string[] {
  try {
    const raw = localStorage.getItem(`${DELETED_STORAGE_PREFIX}${dateStr.trim()}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((x) => String(x)).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export function saveLocalDeletedMailIds(dateStr: string, ids: string[]): void {
  try {
    const unique = Array.from(new Set(ids.filter(Boolean))).slice(-1000);
    localStorage.setItem(`${DELETED_STORAGE_PREFIX}${dateStr.trim()}`, JSON.stringify(unique));
  } catch {
    // ignore storage errors
  }
}

function buildMailStoragePath(dateStr: string, mailKey: string, filename: string): string {
  const cleanDate = dateStr.replace(/[^0-9-]/g, '').slice(0, 12) || getTodayIstDateStr();
  const safeKey = mailKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'mail';
  const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'attachment';
  const suffix = Math.random().toString(36).slice(2, 7);
  return `sf/mail_attachments/${cleanDate}/${safeKey}/${Date.now()}_${suffix}_${safeName}`;
}

function base64ToUint8Array(base64: string): Uint8Array {
  const clean = base64.includes(',') ? base64.slice(base64.indexOf(',') + 1) : base64;
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export async function uploadMailFileToStorage(params: {
  dateStr: string;
  mailKey: string;
  file: File;
  uploadedBy?: string;
}): Promise<MailAttachmentItem> {
  if (!auth.currentUser) {
    throw new Error('Please sign in first to upload mail attachments.');
  }
  const path = buildMailStoragePath(params.dateStr, params.mailKey, params.file.name);
  const mime = (params.file.type || inferMimeFromFilename(params.file.name)).split(';')[0].trim().toLowerCase();
  const sRef = storageRef(storage, path);
  await uploadBytes(sRef, params.file, {
    contentType: mime || 'application/octet-stream',
    customMetadata: {
      originalName: params.file.name.slice(0, 180),
      uploadedBy: (params.uploadedBy || auth.currentUser.displayName || 'KMPL User').slice(0, 100),
    },
  });
  const url = await getDownloadURL(sRef);
  return {
    id: `up_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    filename: params.file.name,
    mimeType: mime || 'application/octet-stream',
    sizeBytes: params.file.size,
    url,
    storagePath: path,
    uploadedBy: params.uploadedBy || auth.currentUser.displayName || 'KMPL User',
    uploadedAt: new Date().toISOString(),
  };
}

export async function saveMailDraft(params: {
  dateStr: string;
  draftId?: string;
  senderName: string;
  recipient: string;
  subject: string;
  body: string;
  department?: MailDepartment;
  attachments?: OutgoingMailAttachmentPayload[];
  existingAttachments?: MailAttachmentItem[];
}): Promise<MailUpdateRecord> {
  const cleanDate = params.dateStr.trim();
  const nowIso = new Date().toISOString();
  const recordId = params.draftId?.replace(/^draft_/, '') || `d_${Date.now().toString(36)}`;

  const resolvedDetails: MailAttachmentItem[] = [...(params.existingAttachments || [])];
  for (const att of params.attachments || []) {
    const cleanMime = (att.mimeType || inferMimeFromFilename(att.filename)).split(';')[0].trim().toLowerCase();
    try {
      if (auth.currentUser && att.dataBase64) {
        const bytes = base64ToUint8Array(att.dataBase64);
        const path = buildMailStoragePath(cleanDate, recordId, att.filename);
        const sRef = storageRef(storage, path);
        await uploadBytes(sRef, bytes, { contentType: cleanMime || 'application/octet-stream' });
        const url = await getDownloadURL(sRef);
        resolvedDetails.push({
          id: `up_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          filename: att.filename,
          mimeType: cleanMime,
          sizeBytes: att.sizeBytes || bytes.byteLength,
          url,
          storagePath: path,
          uploadedBy: params.senderName || 'KMPL Executive',
          uploadedAt: nowIso,
        });
        continue;
      }
    } catch {
      // Fallback cleanly to inline dataUrl if small enough
    }

    const canInline = att.dataBase64 && att.dataBase64.length <= 350_000;
    resolvedDetails.push({
      id: `draft_att_${Date.now().toString(36)}_${resolvedDetails.length}`,
      filename: att.filename,
      mimeType: cleanMime,
      sizeBytes: att.sizeBytes,
      ...(canInline ? { dataUrl: `data:${cleanMime};base64,${att.dataBase64}` } : {}),
      uploadedBy: params.senderName || 'KMPL Executive',
      uploadedAt: nowIso,
    });
  }

  const attachmentNames = Array.from(new Set(resolvedDetails.map((d) => d.filename).filter(Boolean)));
  const payload = {
    sender: params.senderName || 'KMPL Executive',
    senderName: params.senderName || 'KMPL Executive',
    recipient: params.recipient.trim(),
    to: params.recipient.trim(),
    subject: params.subject.trim() || '(No Subject)',
    receivedAt: nowIso,
    bodySnippet: params.body.trim(),
    rawBody: params.body.trim(),
    department: params.department || 'General',
    direction: 'draft',
    folder: 'drafts',
    status: 'draft',
    isDraft: true,
    draft: true,
    ...(attachmentNames.length > 0 ? { attachments: attachmentNames } : {}),
    ...(resolvedDetails.length > 0 ? { attachmentDetails: resolvedDetails } : {}),
  };

  // Try saving to RTDB `/daily_mail_drafts/{YYYY-MM-DD}`; always mirror locally for instant reliability
  let savedKey = recordId;
  try {
    if (params.draftId) {
      await set(ref(rtdb, `daily_mail_drafts/${cleanDate}/${recordId}`), payload);
    } else {
      const pushed = await push(ref(rtdb, `daily_mail_drafts/${cleanDate}`), payload);
      if (pushed.key) savedKey = pushed.key;
    }
  } catch {
    // Fallback to localStorage draft if RTDB write is read-only
  }

  const localDraft: MailUpdateRecord = {
    ...payload,
    id: `draft_${savedKey}`,
    direction: 'draft',
  };
  const existingLocal = loadLocalMailDrafts(cleanDate).filter(
    (d) => d.id !== localDraft.id && d.id !== params.draftId
  );
  saveLocalMailDrafts(cleanDate, [localDraft, ...existingLocal]);
  return localDraft;
}

export async function deleteMailDraft(dateStr: string, draftId: string): Promise<void> {
  const cleanDate = dateStr.trim();
  const rawKey = draftId.replace(/^draft_/, '');
  const remaining = loadLocalMailDrafts(cleanDate).filter(
    (d) => d.id !== draftId && d.id !== rawKey && d.id !== `draft_${rawKey}`
  );
  saveLocalMailDrafts(cleanDate, remaining);

  const token = await auth.currentUser?.getIdToken().catch(() => null);
  await Promise.all([
    remove(ref(rtdb, `daily_mail_drafts/${cleanDate}/${rawKey}`)).catch(() => {}),
    remove(ref(rtdb, `mail_drafts/${cleanDate}/${rawKey}`)).catch(() => {}),
    token
      ? fetch(
          `${RTDB_URL}/daily_mail_drafts/${encodeURIComponent(cleanDate)}/${encodeURIComponent(rawKey)}.json?auth=${encodeURIComponent(token)}`,
          { method: 'DELETE' }
        ).catch(() => {})
      : Promise.resolve(),
  ]);
}

/**
 * Reads `/daily_mail_updates/{YYYY-MM-DD}` via Firebase RTDB SDK, falling back cleanly
 * to RTDB REST API with Firebase Auth ID token if needed, and merges optional draft nodes.
 */
export async function fetchDailyMailUpdates(dateStr: string): Promise<MailUpdateRecord[]> {
  const cleanDate = dateStr.trim();
  const path = `daily_mail_updates/${cleanDate}`;
  let primary: MailUpdateRecord[] = [];

  try {
    const snap = await get(ref(rtdb, path));
    if (snap.exists()) {
      primary = normalizeRawMailNode(snap.val());
    }
  } catch (sdkErr) {
    const token = await auth.currentUser?.getIdToken().catch(() => null);
    const url = token
      ? `${RTDB_URL}/${path}.json?auth=${encodeURIComponent(token)}`
      : `${RTDB_URL}/${path}.json`;

    const resp = await fetch(url);
    if (!resp.ok) {
      const msg = sdkErr instanceof Error ? sdkErr.message : `HTTP ${resp.status}`;
      throw new Error(`Unable to read daily mail updates (${msg})`);
    }
    const json = await resp.json();
    primary = normalizeRawMailNode(json);
  }

  const [rtdbDrafts, localDrafts] = await Promise.all([
    readOptionalDraftsFromRtdb(cleanDate),
    Promise.resolve(loadLocalMailDrafts(cleanDate)),
  ]);
  return mergeMailSources(primary, rtdbDrafts, localDrafts);
}

/**
 * Live listener for `/daily_mail_updates/{YYYY-MM-DD}` and optional `/daily_mail_drafts/{YYYY-MM-DD}` in Firebase RTDB.
 */
export function subscribeDailyMailUpdates(
  dateStr: string,
  onData: (records: MailUpdateRecord[]) => void,
  onError?: (err: Error) => void
): () => void {
  const cleanDate = dateStr.trim();
  let primaryRows: MailUpdateRecord[] = [];
  let extraDraftRows: MailUpdateRecord[] = [];
  let hasPrimary = false;

  const emitMerged = () => {
    if (!hasPrimary) return;
    onData(mergeMailSources(primaryRows, extraDraftRows, loadLocalMailDrafts(cleanDate)));
  };

  const unsubPrimary = onValue(
    ref(rtdb, `daily_mail_updates/${cleanDate}`),
    (snap) => {
      hasPrimary = true;
      primaryRows = snap.exists() ? normalizeRawMailNode(snap.val()) : [];
      emitMerged();
    },
    (err) => {
      onError?.(err);
    }
  );

  // Also check optional RTDB draft nodes cleanly
  const unsubDailyDrafts = onValue(
    ref(rtdb, `daily_mail_drafts/${cleanDate}`),
    (snap) => {
      extraDraftRows = snap.exists() ? normalizeRawMailNode(snap.val(), true) : [];
      emitMerged();
    },
    () => {
      // Ignore if secondary draft node doesn't exist or isn't readable
    }
  );

  void readOptionalDraftsFromRtdb(cleanDate).then((rows) => {
    if (rows.length > 0) {
      extraDraftRows = mergeMailSources(extraDraftRows, rows, []);
      emitMerged();
    }
  });

  return () => {
    unsubPrimary();
    unsubDailyDrafts();
  };
}

/**
 * Parses `receivedAt` into milliseconds & human-friendly IST timestamp.
 */
export function parseReceivedAt(raw: string): { sortMillis: number; formattedTimeIst: string } {
  if (!raw) return { sortMillis: 0, formattedTimeIst: 'Time N/A' };

  const numeric = Number(raw);
  let parsedDate: Date | null = null;
  if (!Number.isNaN(numeric) && numeric > 1_000_000_000) {
    parsedDate = new Date(numeric < 10_000_000_000 ? numeric * 1000 : numeric);
  } else {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) {
      parsedDate = d;
    }
  }

  if (!parsedDate) {
    return { sortMillis: 0, formattedTimeIst: raw };
  }

  const timeIst = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(parsedDate);

  const itemIstDate = getTodayIstDateStr(parsedDate);
  const todayIstDate = getTodayIstDateStr();
  const formattedTimeIst =
    itemIstDate !== todayIstDate
      ? `${new Intl.DateTimeFormat('en-IN', {
          timeZone: 'Asia/Kolkata',
          day: '2-digit',
          month: 'short',
        }).format(parsedDate)} · ${timeIst} IST`
      : `${timeIst} IST`;

  return { sortMillis: parsedDate.getTime(), formattedTimeIst };
}

const LOGIN_SECURITY_PATTERNS: RegExp[] = [
  /\b(otp|one[- ]time[- ]pass(?:word|code)|verification code|security code|2fa|two[- ]factor|mfa)\b/i,
  /\b(new sign[- ]?in|new login|login alert|sign[- ]in alert|unrecognized device|new device signed in|suspicious sign[- ]?in|security alert|critical security)\b/i,
  /\b(password reset|reset your password|confirm your email|verify your email|account recovery)\b/i,
  /\b(session expired|login notification|signed in to your)\b/i,
];

const PROMOTIONAL_PATTERNS: RegExp[] = [
  /\b(unsubscribe|manage preferences|view in browser|opt[- ]?out)\b/i,
  /\b(\d+%\s*off|flat\s*\d+%|flash sale|limited[- ]time offer|special offer|exclusive deal|promo code|coupon code|discount code|mega sale)\b/i,
  /\b(black friday|cyber monday|festive sale|shop now|buy now|upgrade your plan|free trial ending|webinar invitation|register now for free)\b/i,
  /\b(newsletter|weekly digest|marketing team|sponsored content|vanel tech|cii connect|doubtbuddy)\b/i,
];

const AUTOMATED_NOISE_SENDERS: RegExp[] = [
  /no-?reply@accounts\.google\.com/i,
  /security-noreply@/i,
  /promotions?@/i,
  /marketing@/i,
  /newsletter@/i,
  /offers?@/i,
  /deals?@/i,
];

function detectNoiseReason(
  rec: MailUpdateRecord,
  isFinance: boolean,
  isSent: boolean,
  isDraft: boolean
): string | undefined {
  if (isFinance || isSent || isDraft) return undefined;
  const combined = `${rec.sender}\n${rec.subject}\n${rec.bodySnippet}\n${rec.rawBody || ''}`;

  if (rec.spam === true) return 'Marked as Spam / Promotional';
  for (const rx of LOGIN_SECURITY_PATTERNS) {
    if (rx.test(combined)) return 'Automated login / security alert';
  }
  for (const rx of PROMOTIONAL_PATTERNS) {
    if (rx.test(combined)) return 'Promotional / vendor newsletter';
  }
  for (const rx of AUTOMATED_NOISE_SENDERS) {
    if (rx.test(rec.sender) && /\b(sign|login|offer|sale|newsletter|alert|code)\b/i.test(combined)) {
      return 'Automated sender noise';
    }
  }
  return undefined;
}

const DEPARTMENT_KEYWORDS: Record<Exclude<MailDepartment, 'General'>, { rx: RegExp; weight: number }[]> = {
  Dispatch: [
    { rx: /\b(dispatch|dispatched|despatch|shipment|shipped|consignment|delivery|freight|cargo|outward)\b/i, weight: 4 },
    { rx: /\b(lorry|truck|tipper|trailer|transporter|vehicle|veh|lr no|bilti|docket|eway|e-way bill)\b/i, weight: 4 },
    { rx: /\b(challan|gate pass|loading|unloading|weighbridge|dharam kanta|rake|kirloskar|jai raj)\b/i, weight: 3 },
  ],
  'Lab/Quality': [
    { rx: /\b(lab|laboratory|qc|qa|quality|testing|assay|analysis|coa|certificate of analysis)\b/i, weight: 4 },
    { rx: /\b(moisture|silica|alumina|fe2o3|iron oxide|grade|sieve|mesh|purity|calibration|sample|fines|scr|prodn|recovery)\b/i, weight: 4 },
    { rx: /\b(inspection|spec|specification|rejection|lot quality|batch test|mineral test|chemical)\b/i, weight: 3 },
  ],
  Finance: [
    { rx: /\b(invoice|payment|gst|tds|neft|rtgs|imps|utr|bank|ledger|reconciliation|tally|audit|netbanking)\b/i, weight: 4 },
    { rx: /\b(payable|receivable|credit note|debit note|voucher|billing|quotation|proforma|outstanding|po-wise|po recon|advice)\b/i, weight: 3 },
    { rx: /\b(purchase order|po\b|accounts|finance|budget|remittance|cheque|tax|balance sheet|rs\.?|inr|rfid)\b/i, weight: 2 },
  ],
  HR: [
    { rx: /\b(hr|human resource|payroll|salary|attendance|leave|timesheet|shift roster|appraisal)\b/i, weight: 4 },
    { rx: /\b(interview|hiring|recruitment|onboarding|joining|relieving|resignation|employee|staff)\b/i, weight: 3 },
    { rx: /\b(pf|epf|esic|gratuity|training|policy update|holiday|welfare|tariff|bescom|geoa|tod)\b/i, weight: 3 },
  ],
  Operations: [
    { rx: /\b(operations|ops|plant|kiln|crusher|furnace|mill|production|output|shift report|inward)\b/i, weight: 4 },
    { rx: /\b(breakdown|maintenance|shutdown|repair|spares|power outage|diesel|fuel|generator)\b/i, weight: 3 },
    { rx: /\b(stock|inventory|raw material|mines?|quarry|excavation|capacity|nmdc|tender|bengaluru office)\b/i, weight: 3 },
  ],
};

function normalizeDepartment(rawDept: string | undefined): MailDepartment | null {
  if (!rawDept) return null;
  const low = rawDept.trim().toLowerCase();
  if (low === 'operations' || low === 'ops') return 'Operations';
  if (low === 'dispatch') return 'Dispatch';
  if (low === 'lab/quality' || low === 'lab / quality' || low === 'lab' || low === 'quality') return 'Lab/Quality';
  if (low === 'finance' || low === 'accounts') return 'Finance';
  if (low === 'hr' || low === 'hr & admin') return 'HR';
  if (low === 'general') return 'General';
  return null;
}

function classifyDepartment(rec: MailUpdateRecord, isFinance: boolean): MailDepartment {
  if (isFinance) return 'Finance';
  const explicit = normalizeDepartment(rec.category || rec.department);
  if (explicit && explicit !== 'General') return explicit;

  const subjectText = rec.subject || '';
  const bodyText = `${rec.sender} ${rec.bodySnippet} ${rec.rawBody || ''}`;

  let bestDept: MailDepartment = 'General';
  let bestScore = 0;

  for (const dept of ['Dispatch', 'Lab/Quality', 'Finance', 'HR', 'Operations'] as const) {
    let score = 0;
    for (const rule of DEPARTMENT_KEYWORDS[dept]) {
      if (rule.rx.test(subjectText)) score += rule.weight * 2;
      if (rule.rx.test(bodyText)) score += rule.weight;
    }
    if (score > bestScore) {
      bestScore = score;
      bestDept = dept;
    }
  }

  return bestScore > 0 ? bestDept : explicit || 'General';
}

function cleanWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function stripEmailSignatureNoise(snippet: string): string {
  return snippet
    .replace(/\b(thanks\s*&?\s*regards|warm regards|best regards|regards|sent from my iphone|sent from outlook)[\s\S]*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function summarizeMailBody(subject: string, bodySnippet: string): string {
  const cleaned = stripEmailSignatureNoise(bodySnippet).replace(/https?:\/\/\S+/g, '').trim();
  if (!cleaned) return subject;

  const sentences = cleaned
    .split(/(?<=[.!?])\s+|\n+/)
    .map(cleanWhitespace)
    .filter((s) => s.length >= 8);

  if (sentences.length === 0) return cleaned.slice(0, 180);
  const picked = sentences.slice(0, 2).join(' ');
  return picked.length > 200 ? `${picked.slice(0, 197).trimEnd()}...` : picked;
}

const ACTION_TRIGGER_RX =
  /\b(please|kindly|urgent|asap|action required|need to|required to|must|approve|approval|confirm|confirmation|submit|pending|follow[- ]?up|schedule|arrange|review|finalize|send|share|update|verify|release|clear|expedite|complete by|deadline|eod|deploy|reconcile)\b/i;

function extractActionItems(subject: string, bodySnippet: string): string[] {
  const cleaned = stripEmailSignatureNoise(bodySnippet);
  const candidates = cleaned
    .split(/(?<=[.!?])\s+|\n+|\s*[•\-]\s+/)
    .map(cleanWhitespace)
    .filter((s) => s.length >= 10 && s.length <= 180);

  const actions: string[] = [];
  const seen = new Set<string>();

  for (const sentence of candidates) {
    if (ACTION_TRIGGER_RX.test(sentence)) {
      const normalized = sentence.toLowerCase();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        actions.push(sentence.replace(/[.]+$/, ''));
      }
    }
    if (actions.length >= 3) break;
  }

  if (actions.length === 0 && /\b(action required|urgent|approval needed|pending|reminder|demurrage)\b/i.test(subject)) {
    actions.push(cleanWhitespace(subject));
  }

  return actions;
}

export function extractSenderDisplayName(sender: string): string {
  const match = /^"?([^"<]+)"?\s*<[^>]+>$/.exec(sender.trim());
  if (match && match[1].trim()) return match[1].trim();
  const atIdx = sender.indexOf('@');
  if (atIdx > 0 && !sender.includes('<')) {
    return sender.slice(0, atIdx).replace(/[._-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }
  return sender;
}

export function getSenderInitials(senderName: string): string {
  return (
    senderName
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0] || '')
      .join('')
      .toUpperCase() || 'KM'
  );
}

/**
 * Classifies an RTDB mail record into rich KMPL Mail Intelligence format.
 */
export function classifyMailRecord(rec: MailUpdateRecord): ClassifiedMailItem {
  const senderRaw = rec.sender || rec.senderName || 'Unknown Sender';
  const emailMatch = senderRaw.match(/<([^>]+)>/);
  const senderEmail = rec.senderEmail || (emailMatch ? emailMatch[1].trim() : senderRaw.trim());
  const senderName =
    rec.senderName?.trim() ||
    senderRaw.replace(/<[^>]+>/g, '').replace(/"/g, '').trim() ||
    extractSenderDisplayName(senderEmail);
  const subject = rec.subject || '(No Subject)';
  const rawBody = rec.rawBody || rec.bodySnippet || rec.summary || '';
  const combined = `${senderName} ${senderEmail} ${subject} ${rawBody}`.toLowerCase();

  const folderLower = (rec.folder || '').toLowerCase();
  const statusLower = (rec.status || '').toLowerCase();
  const categoryLower = (rec.category || '').toLowerCase();
  const hasDraftLabel = Array.isArray(rec.labels) && rec.labels.some((l) => /draft/i.test(l));
  const isDraft =
    rec.isDraft === true ||
    rec.draft === true ||
    rec.direction === 'draft' ||
    statusLower === 'draft' ||
    folderLower.includes('draft') ||
    categoryLower === 'draft' ||
    categoryLower === 'drafts' ||
    hasDraftLabel ||
    /^(?:\[draft\]|draft:)/i.test(subject);

  const isSent =
    !isDraft &&
    (rec.direction === 'sent' ||
      folderLower === 'sent' ||
      /^sent:/i.test(subject) ||
      (senderEmail.toLowerCase().includes('kejminfactory@gmail.com') &&
        /sent:|pfa|thanks & regards/i.test(`${subject} ${rawBody.slice(0, 140)}`)));

  const isFinance =
    rec.category === 'Finance' ||
    rec.department === 'Finance' ||
    /invoice|tally|payment|hdfc|netbanking|rtgs|neft|utr|ledger|po-wise|po recon|gst|billing|bank|advice|rfid/.test(
      combined
    );

  const noiseReason = detectNoiseReason(rec, isFinance, isSent, isDraft);
  const isSpam = Boolean(noiseReason);
  const department = classifyDepartment(rec, isFinance);
  const { sortMillis, formattedTimeIst } = parseReceivedAt(rec.receivedAt);

  const urgent =
    !isSpam &&
    !isDraft &&
    (rec.priority === 'High' ||
      rec.urgent === true ||
      /urgent|immediately|demurrage|confirm at the earliest|shortfall|pending|po-wise/.test(combined));

  const mtMatch = `${subject} ${rawBody}`.match(/(\d+(?:\.\d+)?)\s*mt\b/i);
  const vehMatch = `${subject} ${rawBody}`.match(/(\d+)\s*veh/i);
  const invMatch = `${subject} ${rawBody}`.match(/(?:invoice|inv|doc|lot|ref)[\s:#-]*([a-z0-9\/-]{4,18})/i);
  const refMetric =
    rec.refMetric ||
    (isDraft
      ? 'Draft'
      : mtMatch
      ? `${mtMatch[1]} MT${vehMatch ? ` · ${vehMatch[1]} Veh` : ''}`
      : invMatch
      ? invMatch[1]
      : isSpam
      ? 'Promo / Noise'
      : 'Update Logged');

  const summary = rec.summary || summarizeMailBody(subject, rawBody);
  const actionItems = isSpam ? [] : extractActionItems(subject, rawBody);
  const actionRequired =
    rec.actionRequired ||
    rec.action_required ||
    actionItems[0] ||
    (isDraft
      ? 'Draft saved — review & send when ready'
      : urgent
      ? 'Review & confirm with HOD'
      : isSent
      ? 'Sent to recipient'
      : 'Logged for review');

  return {
    ...rec,
    direction: isDraft ? 'draft' : isSent ? 'sent' : 'inbound',
    isDraft,
    senderName,
    senderEmail,
    recipient: rec.recipient || rec.to || undefined,
    cc: rec.cc || undefined,
    subject,
    department,
    formattedTimeIst,
    sortMillis,
    urgent,
    spam: isSpam,
    refMetric,
    summary,
    actionRequired,
    actionItems,
    attachments: Array.isArray(rec.attachments) ? rec.attachments : [],
    attachmentDetails: Array.isArray(rec.attachmentDetails)
      ? rec.attachmentDetails
      : Array.isArray(rec.attachments)
      ? rec.attachments.map((name, idx) => ({
          id: `legacy_${idx}_${name}`,
          filename: name,
          mimeType: inferMimeFromFilename(name),
          ...(isSafeMediaUrl(name)
            ? /^data:image\//i.test(name)
              ? { dataUrl: name }
              : { url: name }
            : {}),
        }))
      : [],
    rawBody: rawBody || summary,
    bodyHtml: rec.bodyHtml,
    gmailMessageId: rec.gmailMessageId,
    threadId: rec.threadId,
    isNoise: isSpam,
    noiseReason,
  };
}

/**
 * Computes outward / inward MT tonnage totals across non-spam company emails.
 */
export function computeTonnageStats(items: ClassifiedMailItem[]): MailTonnageStats {
  let outwardMt = 0;
  let inwardMt = 0;
  let vehicleCount = 0;
  const highlights: string[] = [];

  for (const item of items) {
    if (item.spam) continue;
    const text = `${item.subject} ${item.rawBody}`;
    const isInward = /\b(inward|nmdc|lot no|allotment)\b/i.test(text);
    const isOutward = !isInward && (item.department === 'Dispatch' || /\b(outward|dispatch|dispatched|lumps|fines)\b/i.test(text));

    if (!isInward && !isOutward) continue;

    // Prefer explicit TOTAL line if present so Lumps + Fines aren't double-counted with subtotal
    const totalMatch = text.match(/total\s+(?:\d+\s+vehicles?\s+)?(\d+(?:,\d{3})*(?:\.\d+)?)\s*mt\b/i);
    const mtMatches = totalMatch
      ? [totalMatch[1]]
      : Array.from(text.matchAll(/(\d+(?:,\d{3})*(?:\.\d+)?)\s*mt\b/gi)).map((m) => m[1]);

    let emailMt = 0;
    for (const numStr of mtMatches) {
      const val = Number.parseFloat(numStr.replace(/,/g, ''));
      if (Number.isFinite(val) && val > 0 && val < 1_000_000) {
        emailMt += val;
      }
    }

    const totalVehMatch = text.match(/total\s+(\d+)\s*veh/i);
    const firstVehMatch = text.match(/(\d+)\s*veh/i);
    const vehVal = totalVehMatch
      ? Number.parseInt(totalVehMatch[1], 10)
      : firstVehMatch
      ? Number.parseInt(firstVehMatch[1], 10)
      : 0;
    if (Number.isFinite(vehVal) && vehVal > 0) {
      vehicleCount += vehVal;
    }

    if (isInward) {
      inwardMt += emailMt;
      if (emailMt > 0) highlights.push(`Inward ${emailMt.toLocaleString('en-IN')} MT`);
    } else if (isOutward) {
      outwardMt += emailMt;
      if (emailMt > 0) highlights.push(`Outward ${emailMt.toLocaleString('en-IN')} MT`);
    }
  }

  const totalMt = outwardMt + inwardMt;
  const detailLine =
    highlights.length > 0
      ? `${vehicleCount > 0 ? `${vehicleCount} Veh · ` : ''}${highlights.slice(0, 2).join(' · ')}`
      : 'No outward/inward tonnage logged on this date';

  return {
    outwardMt: Math.round(outwardMt * 1000) / 1000,
    inwardMt: Math.round(inwardMt * 1000) / 1000,
    totalMt: Math.round(totalMt * 1000) / 1000,
    vehicleCount,
    detailLine,
  };
}

/**
 * Classifies, filters noise, extracts action items, and compiles the daily operational briefing.
 */
export function buildMailBriefing(
  records: MailUpdateRecord[],
  dateStr: string,
  spamOverrides?: Record<string, boolean>
): MailBriefingSummary {
  const classified: ClassifiedMailItem[] = records.map((rec) => {
    const item = classifyMailRecord(rec);
    if (spamOverrides && Object.prototype.hasOwnProperty.call(spamOverrides, item.id) && item.department !== 'Finance') {
      const overriddenSpam = Boolean(spamOverrides[item.id]);
      return {
        ...item,
        spam: overriddenSpam,
        isNoise: overriddenSpam,
        noiseReason: overriddenSpam ? item.noiseReason || 'Marked as Junk by user' : undefined,
      };
    }
    return item;
  });

  classified.sort((a, b) => b.sortMillis - a.sortMillis);

  const companyItems = classified.filter((i) => !i.spam && !i.isDraft);
  const draftItems = classified.filter((i) => !i.spam && i.isDraft);
  const ignoredItems = classified.filter((i) => i.spam);

  const groupMap = new Map<MailDepartment, MailDepartmentGroup>();
  for (const dept of MAIL_DEPARTMENTS) {
    groupMap.set(dept, { department: dept, items: [], actionItems: [] });
  }

  const allActionItems: MailBriefingSummary['allActionItems'] = [];

  for (const item of companyItems) {
    const grp = groupMap.get(item.department)!;
    grp.items.push(item);
    for (const act of item.actionItems) {
      grp.actionItems.push({
        text: act,
        from: item.senderName,
        time: item.formattedTimeIst,
        subject: item.subject,
      });
      allActionItems.push({
        department: item.department,
        text: act,
        from: item.senderName,
        time: item.formattedTimeIst,
        subject: item.subject,
      });
    }
  }

  const groups = MAIL_DEPARTMENTS.map((dept) => groupMap.get(dept)!).filter((g) => g.items.length > 0);
  const tonnage = computeTonnageStats(companyItems);

  return {
    dateStr,
    totalRaw: records.length,
    companyItems,
    draftItems,
    ignoredItems,
    groups,
    allActionItems,
    tonnage,
    hasCompanyUpdates: companyItems.length > 0,
    emptyMessage: 'No company emails have been logged for today so far.',
  };
}

// ===== Intelligent Search Engine & Synonym Expansion =====

const SYNONYM_GROUPS: string[][] = [
  ['kirloskar', 'kfil', 'koppal', 'b000117', 'b000115'],
  ['payment', 'bank', 'hdfc', 'rtgs', 'utr', 'advice', 'tally', 'ledger', 'invoice'],
  ['railway', 'rnjp', 'irbd', 'demurrage', 'rake'],
  ['dispatch', 'outward', 'truck', 'vehicle', 'veh', 'jai raj'],
  ['nmdc', 'inward', 'mines', 'lot', 'ln 19/1546'],
  ['vedanta', 'sesa', 'ariba', 'rfp', 'tender'],
];

type ExpandedToken =
  | { type: 'op'; raw: string }
  | { type: 'term'; terms: string[] };

function expandQueryTokens(rawQuery: string): ExpandedToken[] {
  const tokens = rawQuery.toLowerCase().split(/\s+/).filter(Boolean);
  const expanded: ExpandedToken[] = [];
  for (const tok of tokens) {
    if (tok.includes(':')) {
      expanded.push({ type: 'op', raw: tok });
      continue;
    }
    const group = SYNONYM_GROUPS.find((g) => g.some((w) => w.includes(tok) || tok.includes(w)));
    expanded.push({ type: 'term', terms: group ? Array.from(new Set([tok, ...group])) : [tok] });
  }
  return expanded;
}

export function runIntelligentSearch(
  items: ClassifiedMailItem[],
  query: string,
  urgentOnly = false
): ClassifiedMailItem[] {
  const parsed = expandQueryTokens(query);
  const results: { item: ClassifiedMailItem; score: number }[] = [];

  for (const item of items) {
    if (urgentOnly && !item.urgent) continue;
    const hay = `${item.senderName} ${item.senderEmail} ${item.subject} ${item.summary} ${item.rawBody} ${item.department} ${item.refMetric} ${(item.attachments || []).join(' ')}`.toLowerCase();
    let score = 0;
    let matchesAll = true;

    for (const p of parsed) {
      if (p.type === 'op') {
        const [op, val = ''] = p.raw.split(':');
        if (op === 'is' && val === 'urgent') {
          if (!item.urgent) {
            matchesAll = false;
            break;
          }
          score += 5;
        } else if (op === 'is' && val === 'sent') {
          if (item.direction !== 'sent') {
            matchesAll = false;
            break;
          }
          score += 5;
        } else if (op === 'is' && (val === 'draft' || val === 'drafts')) {
          if (!item.isDraft) {
            matchesAll = false;
            break;
          }
          score += 5;
        } else if (op === 'has' && val.startsWith('attach')) {
          if (!item.attachments || item.attachments.length === 0) {
            matchesAll = false;
            break;
          }
          score += 5;
        } else if (op === 'from' && val) {
          if (!`${item.senderName} ${item.senderEmail}`.toLowerCase().includes(val)) {
            matchesAll = false;
            break;
          }
          score += 6;
        } else if (op === 'dept' && val) {
          if (!item.department.toLowerCase().includes(val)) {
            matchesAll = false;
            break;
          }
          score += 5;
        } else if (!hay.includes(p.raw)) {
          matchesAll = false;
          break;
        }
      } else {
        const hit = p.terms.some((t) => hay.includes(t));
        if (!hit) {
          matchesAll = false;
          break;
        }
        if (item.subject.toLowerCase().includes(p.terms[0])) score += 6;
        if (item.senderName.toLowerCase().includes(p.terms[0])) score += 5;
        score += 3;
      }
    }

    if (matchesAll) {
      if (!item.spam) score += 2;
      if (item.urgent) score += 1;
      results.push({ item, score });
    }
  }

  return results.sort((a, b) => b.score - a.score).map((r) => r.item);
}

export function getVisibleMailItems(
  items: ClassifiedMailItem[],
  activeFolder: MailFolderId,
  searchQuery: string,
  onlyUrgent: boolean
): ClassifiedMailItem[] {
  const q = searchQuery.trim();
  if (q) {
    return runIntelligentSearch(items, q, onlyUrgent);
  }

  return items.filter((item) => {
    if (onlyUrgent && !item.urgent) return false;
    if (activeFolder === 'all') return true;
    if (activeFolder === 'spam') return item.spam === true;
    if (item.spam) return false;
    if (activeFolder === 'drafts') return item.isDraft === true;
    if (item.isDraft) return false;
    if (activeFolder === 'important') return true;
    if (activeFolder === 'finance') return item.department === 'Finance';
    if (activeFolder === 'sent') return item.direction === 'sent';
    return item.department === activeFolder;
  });
}

/**
 * Splits text safely into highlight segments for React JSX rendering (no innerHTML).
 */
export function splitHighlightSegments(
  text: string,
  query: string
): { text: string; highlight: boolean }[] {
  const source = text || '';
  const q = (query || '').trim();
  if (!q) return [{ text: source, highlight: false }];
  const words = q.split(/\s+/).filter((w) => w.length >= 2 && !w.includes(':'));
  if (words.length === 0) return [{ text: source, highlight: false }];

  const escaped = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(`(${escaped.join('|')})`, 'gi');
  const parts = source.split(pattern);
  const wordSet = new Set(words.map((w) => w.toLowerCase()));

  return parts
    .filter((p) => p.length > 0)
    .map((p) => ({
      text: p,
      highlight: wordSet.has(p.toLowerCase()),
    }));
}

// ===== Recent Searches LocalStorage =====

export function loadRecentMailSearches(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_SEARCH_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((x) => String(x)).slice(0, 6) : [];
  } catch {
    return [];
  }
}

export function persistRecentMailSearches(items: string[]): void {
  try {
    localStorage.setItem(RECENT_SEARCH_STORAGE_KEY, JSON.stringify(items.slice(0, 6)));
  } catch {
    // ignore storage errors
  }
}

/**
 * Generates clean, copy/share-ready executive text for Quick Peek & Share Today's Update.
 */
export function buildShareableBriefingText(briefing: MailBriefingSummary): string {
  const heading = formatIstDateHeading(briefing.dateStr);
  if (!briefing.hasCompanyUpdates) {
    return `KEJ MINERALS PRIVATE LIMITED — Daily Mail Intelligence (${briefing.dateStr} IST)\n${heading}\n\nNo company emails have been logged for today so far.`;
  }

  const urgentItems = briefing.companyItems.filter((i) => i.urgent);
  const financeItems = briefing.companyItems.filter((i) => i.department === 'Finance');
  const dealItems = briefing.companyItems.filter(
    (i) => i.department === 'Dispatch' || i.department === 'Operations' || i.department === 'General'
  );

  const lines: string[] = [
    `KEJ MINERALS PRIVATE LIMITED — MD & Senior Management Daily Brief`,
    `Date: ${heading} (${briefing.dateStr} IST)`,
    `Actionable Mails: ${briefing.companyItems.length} | Urgent Decisions: ${urgentItems.length} | Finance Vault: ${financeItems.length}`,
    ...(briefing.tonnage.totalMt > 0
      ? [
          `Tonnage: ${briefing.tonnage.outwardMt.toLocaleString('en-IN')} MT Outward / ${briefing.tonnage.inwardMt.toLocaleString('en-IN')} MT Inward`,
        ]
      : []),
    '',
  ];

  if (urgentItems.length > 0) {
    lines.push('1. URGENT MANAGEMENT DECISIONS:');
    for (const u of urgentItems) {
      lines.push(`• [${u.department}] ${u.actionRequired} — ${u.senderName} (${u.refMetric})`);
    }
    lines.push('');
  }

  if (dealItems.length > 0) {
    lines.push('2. DISPATCH, MINES & DEALS:');
    for (const d of dealItems) {
      lines.push(`• ${d.senderName} (${d.refMetric}): ${d.summary}`);
    }
    lines.push('');
  }

  if (financeItems.length > 0) {
    lines.push('3. FINANCE & BANKING UPDATES (100% RETAINED):');
    for (const f of financeItems) {
      lines.push(`• ${f.senderName} (${f.refMetric}): ${f.summary}`);
    }
    lines.push('');
  }

  const otherDepts = briefing.companyItems.filter(
    (i) => i.department === 'Lab/Quality' || i.department === 'HR'
  );
  if (otherDepts.length > 0) {
    lines.push('4. LAB/QUALITY & HR UPDATES:');
    for (const o of otherDepts) {
      lines.push(`• [${o.department}] ${o.subject} — ${o.summary}`);
    }
  }

  return lines.join('\n').trim();
}

export type MailPromptIntent = 'todays_update' | 'share_update' | 'mail_updates' | 'custom';

export function parseMailPromptIntent(rawQuery: string): MailPromptIntent {
  const q = rawQuery.trim().toLowerCase().replace(/['’`]/g, '');
  if (!q) return 'todays_update';
  if (q.includes('share') && (q.includes('update') || q.includes('briefing') || q.includes('mail'))) {
    return 'share_update';
  }
  if (q.includes('today') && q.includes('update')) {
    return 'todays_update';
  }
  if (q.includes('mail update')) {
    return 'mail_updates';
  }
  return 'custom';
}

// ===== Server-Side Gemini AI Client Helpers =====

async function getVerifiedBearerHeader(): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Please sign in with an authorized KEJMIN OPS account to use KEJMIN AI.');
  }
  const idToken = await user.getIdToken();
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${idToken}`,
  };
}

function serializeEmailsForAi(items: ClassifiedMailItem[]) {
  return items.slice(0, 80).map((item) => ({
    id: item.id,
    direction: item.direction,
    isDraft: item.isDraft,
    senderName: item.senderName,
    senderEmail: item.senderEmail,
    recipient: item.recipient || '',
    subject: item.subject,
    receivedAt: item.receivedAt,
    department: item.department,
    urgent: item.urgent,
    spam: item.spam,
    refMetric: item.refMetric,
    summary: item.summary,
    actionRequired: item.actionRequired,
    attachments: item.attachments,
    rawBody: item.rawBody,
  }));
}

export async function askKejminMailAi(params: {
  question: string;
  mode: 'ask' | 'analyze';
  dateStr: string;
  items: ClassifiedMailItem[];
}): Promise<MailAiChatResponse> {
  const headers = await getVerifiedBearerHeader();
  const res = await fetch('/api/mail-ai/ask', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      question: params.question,
      mode: params.mode,
      dateStr: params.dateStr,
      emails: serializeEmailsForAi(params.items),
    }),
  });

  const payload = (await res.json().catch(() => ({}))) as { error?: string } & Partial<MailAiChatResponse>;
  if (!res.ok) {
    throw new Error(payload.error || `KEJMIN AI request failed (${res.status}).`);
  }
  return {
    title: payload.title || 'KEJMIN AI Intelligence',
    answer: payload.answer || '',
    highlights: Array.isArray(payload.highlights) ? payload.highlights : [],
    actionItems: Array.isArray(payload.actionItems) ? payload.actionItems : [],
    matchedIds: Array.isArray(payload.matchedIds) ? payload.matchedIds : [],
    extracted: payload.extracted,
  };
}

export async function generateQuickPeekAiBrief(params: {
  dateStr: string;
  items: ClassifiedMailItem[];
}): Promise<MailAiQuickPeekResponse> {
  const headers = await getVerifiedBearerHeader();
  const res = await fetch('/api/mail-ai/brief', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      dateStr: params.dateStr,
      emails: serializeEmailsForAi(params.items.filter((i) => !i.spam)),
    }),
  });

  const payload = (await res.json().catch(() => ({}))) as { error?: string } & Partial<MailAiQuickPeekResponse>;
  if (!res.ok) {
    throw new Error(payload.error || `KEJMIN AI executive brief failed (${res.status}).`);
  }
  return {
    headline: payload.headline || `Executive Brief for ${params.dateStr} (IST)`,
    urgentDecisions: Array.isArray(payload.urgentDecisions) ? payload.urgentDecisions : [],
    dispatchAndDeals: Array.isArray(payload.dispatchAndDeals) ? payload.dispatchAndDeals : [],
    financeUpdates: Array.isArray(payload.financeUpdates) ? payload.financeUpdates : [],
    executiveShareText: payload.executiveShareText || '',
  };
}

// ===== Live Gmail Drafts Extraction (gmail.readonly) =====

export class GmailAuthRequiredError extends Error {
  constructor(message = 'Gmail access permission is needed to fetch your real Gmail drafts.') {
    super(message);
    this.name = 'GmailAuthRequiredError';
  }
}

interface GmailHeader {
  name?: string;
  value?: string;
}

interface GmailMessagePart {
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: {
    attachmentId?: string;
    size?: number;
    data?: string;
  };
  parts?: GmailMessagePart[];
}

interface GmailDraftApiResponse {
  id?: string;
  message?: {
    id?: string;
    threadId?: string;
    labelIds?: string[];
    snippet?: string;
    internalDate?: string;
    payload?: GmailMessagePart;
  };
}

function decodeHtmlEntities(input: string): string {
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

function decodeBase64UrlUtf8(data?: string): string {
  if (!data) return '';
  try {
    let b64 = data.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4;
    if (pad > 0) b64 += '='.repeat(4 - pad);
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return '';
  }
}

function stripHtmlToPlainText(html: string): string {
  if (!html) return '';
  const withoutBlocks = html
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, ' ')
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|tr|li|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]*>/g, '');
  return decodeHtmlEntities(withoutBlocks)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractGmailPayloadContent(root?: GmailMessagePart): {
  bodyText: string;
  attachments: string[];
} {
  const plainParts: string[] = [];
  const htmlParts: string[] = [];
  const attachmentSet = new Set<string>();

  const walk = (part?: GmailMessagePart) => {
    if (!part) return;
    const filename = (part.filename || '').trim();
    if (filename) {
      attachmentSet.add(filename);
    }
    const mime = (part.mimeType || '').toLowerCase();
    if (part.body?.data) {
      if (mime === 'text/plain') {
        const txt = decodeBase64UrlUtf8(part.body.data).trim();
        if (txt) plainParts.push(txt);
      } else if (mime === 'text/html') {
        const txt = stripHtmlToPlainText(decodeBase64UrlUtf8(part.body.data));
        if (txt) htmlParts.push(txt);
      } else if (!part.parts?.length && !filename && mime.startsWith('text/')) {
        const txt = decodeBase64UrlUtf8(part.body.data).trim();
        if (txt) plainParts.push(txt);
      }
    }
    if (Array.isArray(part.parts)) {
      for (const child of part.parts) {
        walk(child);
      }
    }
  };

  walk(root);

  const bodyText = (plainParts.join('\n\n') || htmlParts.join('\n\n')).trim();
  return {
    bodyText,
    attachments: Array.from(attachmentSet),
  };
}

function getGmailHeaderValue(headers: GmailHeader[] | undefined, target: string): string {
  if (!Array.isArray(headers)) return '';
  const lower = target.toLowerCase();
  const hit = headers.find((h) => (h.name || '').toLowerCase() === lower);
  return (hit?.value || '').trim();
}

function parseAddressHeader(raw: string, fallbackEmail?: string | null): { name: string; email: string } {
  const clean = raw.trim();
  if (!clean) {
    const email = (fallbackEmail || '').trim();
    return { name: email ? extractSenderDisplayName(email) : 'Gmail Draft', email };
  }
  const angle = /^"?([^"<]+)"?\s*<([^>]+)>$/.exec(clean);
  if (angle) {
    return {
      name: angle[1].trim() || extractSenderDisplayName(angle[2].trim()),
      email: angle[2].trim(),
    };
  }
  const email = clean.replace(/[<>]/g, '').trim();
  return {
    name: extractSenderDisplayName(email) || 'Gmail Draft',
    email: email.includes('@') ? email : (fallbackEmail || '').trim(),
  };
}

/**
 * Fetches real Gmail drafts directly from Gmail REST API (`users.drafts.list` + `users.drafts.get?format=full`)
 * using the in-memory Google Workspace OAuth access token.
 */
export async function fetchGmailDrafts(
  accessToken: string,
  accountEmail?: string | null
): Promise<MailUpdateRecord[]> {
  const token = accessToken.trim();
  if (!token) {
    throw new GmailAuthRequiredError();
  }

  const draftRefs: { id: string }[] = [];
  let pageToken: string | undefined;

  do {
    const params = new URLSearchParams({ maxResults: '50' });
    if (pageToken) params.set('pageToken', pageToken);

    const listResp = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/drafts?${params.toString()}`,
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    );

    if (listResp.status === 401 || listResp.status === 403) {
      throw new GmailAuthRequiredError(
        'Gmail read permission is expired or missing. Please sign in with Google to load your drafts.'
      );
    }

    if (!listResp.ok) {
      const errJson = (await listResp.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new Error(errJson.error?.message || `Failed to list Gmail drafts (${listResp.status}).`);
    }

    const listData = (await listResp.json()) as {
      drafts?: { id?: string }[];
      nextPageToken?: string;
    };

    for (const item of listData.drafts || []) {
      if (item.id) draftRefs.push({ id: item.id });
    }
    pageToken = listData.nextPageToken;
  } while (pageToken && draftRefs.length < 100);

  if (draftRefs.length === 0) return [];

  const targetRefs = draftRefs.slice(0, 100);
  const fetched: (MailUpdateRecord & { _sortMs: number })[] = [];
  const batchSize = 8;

  for (let i = 0; i < targetRefs.length; i += batchSize) {
    const batch = targetRefs.slice(i, i + batchSize);
    const batchResults = await Promise.all(
      batch.map(async (draftRef) => {
        const detailResp = await fetch(
          `https://gmail.googleapis.com/gmail/v1/users/me/drafts/${encodeURIComponent(draftRef.id)}?format=full`,
          {
            headers: { Authorization: `Bearer ${token}` },
          }
        );

        if (detailResp.status === 401 || detailResp.status === 403) {
          throw new GmailAuthRequiredError(
            'Gmail read permission is expired or missing. Please sign in with Google to load your drafts.'
          );
        }

        if (!detailResp.ok) return null;
        const data = (await detailResp.json()) as GmailDraftApiResponse;
        const msg = data.message;
        if (!msg) return null;

        const headers = msg.payload?.headers;
        const subject = getGmailHeaderValue(headers, 'Subject') || '(no subject)';
        const fromHeader = getGmailHeaderValue(headers, 'From');
        const toHeader = getGmailHeaderValue(headers, 'To');
        const dateHeader = getGmailHeaderValue(headers, 'Date');

        const { name: senderName, email: senderEmail } = parseAddressHeader(
          fromHeader,
          accountEmail
        );

        const { bodyText, attachments } = extractGmailPayloadContent(msg.payload);
        const snippet = decodeHtmlEntities(msg.snippet || '').trim();
        const fullBody = bodyText || snippet || '(No message content)';
        const receivedAt = msg.internalDate || dateHeader || '';
        const sortMs = Number(msg.internalDate) || Date.parse(dateHeader) || 0;

        const rec: MailUpdateRecord & { _sortMs: number } = {
          id: `gmail_draft_${data.id || draftRef.id}`,
          sender: fromHeader || accountEmail || senderName,
          senderName: senderName || 'Gmail Draft',
          senderEmail: senderEmail || undefined,
          recipient: toHeader || undefined,
          to: toHeader || undefined,
          subject,
          receivedAt,
          bodySnippet: fullBody,
          rawBody: fullBody,
          direction: 'draft',
          folder: 'drafts',
          status: 'draft',
          labels: Array.isArray(msg.labelIds) && msg.labelIds.length > 0 ? msg.labelIds : ['DRAFT'],
          isDraft: true,
          draft: true,
          attachments: attachments.length > 0 ? attachments : undefined,
          _sortMs: sortMs,
        };
        return rec;
      })
    );

    for (const r of batchResults) {
      if (r) fetched.push(r);
    }
  }

  return fetched
    .sort((a, b) => b._sortMs - a._sortMs)
    .map(({ _sortMs: _ignored, ...rest }) => rest);
}

// ===== Persistent Server-Side Official Company Gmail Integration =====

export const OFFICIAL_COMPANY_GMAIL = 'kejmin@gmail.com';

export interface CompanyMailStatus {
  connected: boolean;
  mode: 'refresh_token' | 'session' | 'app_password' | 'none';
  permanentConfigured: boolean;
  liveTokenActive: boolean;
  needsSilentRefresh: boolean;
  canComposeLive: boolean;
  hasComposeScope: boolean;
  accountEmail: string | null;
  configuredEmail?: string | null;
  matchesConfiguredEmail?: boolean;
  hintEmail: string | null;
  connectedBy: string | null;
  connectedAt: string | null;
  lastSyncAt: string | null;
  cachedDraftCount: number;
  manuallyDisconnected: boolean;
}

export interface ServerGmailDraftSyncResponse {
  connected: boolean;
  live: boolean;
  needsSilentRefresh: boolean;
  cached: boolean;
  accountEmail: string | null;
  hintEmail?: string | null;
  lastSyncAt: string | null;
  drafts: MailUpdateRecord[];
}

export class MailTokenExpiredError extends Error {
  hintEmail?: string | null;
  constructor(message = 'Official Gmail session needs silent refresh.', hintEmail?: string | null) {
    super(message);
    this.name = 'MailTokenExpiredError';
    this.hintEmail = hintEmail;
  }
}

export class GmailScopeUpgradeError extends Error {
  constructor(
    message = 'Please reconnect Official Mail once to approve composing and sending drafts.'
  ) {
    super(message);
    this.name = 'GmailScopeUpgradeError';
  }
}

export class MailConnectionRequiredError extends Error {
  constructor(message = 'Official Company Gmail is not connected yet.') {
    super(message);
    this.name = 'MailConnectionRequiredError';
  }
}

async function fetchMailApiJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const user = auth.currentUser;
    if (!user) {
      throw new Error('Please sign in first.');
    }
    const idToken = await user.getIdToken();
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${idToken}`);
    headers.set('Accept', 'application/json');

    const res = await fetch(url, {
      ...init,
      credentials: 'include',
      cache: 'no-store',
      headers,
    });

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (res.ok && !contentType.includes('application/json') && attempt === 0) {
      await new Promise((r) => window.setTimeout(r, 700));
      continue;
    }

    const rawText = await res.text();
    let body: Record<string, unknown> | null = null;
    if (rawText.trim()) {
      try {
        const parsed: unknown = JSON.parse(rawText);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        body = null;
      }
    }

    if (!res.ok) {
      const msg =
        typeof body?.error === 'string' ? body.error : `Server request failed (${res.status})`;
      const code = typeof body?.code === 'string' ? body.code : '';
      if (code === 'MAIL_TOKEN_EXPIRED' || res.status === 409) {
        throw new MailTokenExpiredError(
          msg,
          typeof body?.hintEmail === 'string' ? body.hintEmail : null
        );
      }
      if (code === 'GMAIL_SCOPE_UPGRADE_REQUIRED') {
        throw new GmailScopeUpgradeError(msg);
      }
      if (code === 'MAIL_NOT_CONNECTED' || res.status === 503) {
        throw new MailConnectionRequiredError(msg);
      }
      throw new Error(msg);
    }

    if (!body) {
      lastErr = new Error(
        `The app server returned a non-JSON response (${res.status}). Wait a moment and try again.`
      );
      if (attempt === 0) {
        await new Promise((r) => window.setTimeout(r, 700));
        continue;
      }
      throw lastErr;
    }

    return body as T;
  }

  throw lastErr instanceof Error ? lastErr : new Error('Server request failed.');
}

export async function fetchCompanyMailStatus(): Promise<CompanyMailStatus> {
  return fetchMailApiJson<CompanyMailStatus>('/api/mail/connection/status', {
    method: 'GET',
  });
}

export async function connectCompanyMailOnServer(
  mailAccessToken: string,
  connectedByName?: string
): Promise<CompanyMailStatus> {
  return fetchMailApiJson<CompanyMailStatus>('/api/mail/connection/connect', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Mail-Access-Token': mailAccessToken,
    },
    body: JSON.stringify({ connectedByName: connectedByName || '' }),
  });
}

export async function connectCompanyMailAppPasswordOnServer(
  email: string,
  appPassword: string,
  connectedByName?: string
): Promise<CompanyMailStatus> {
  return fetchMailApiJson<CompanyMailStatus>('/api/mail/connection/connect-app-password', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      email,
      appPassword,
      connectedByName: connectedByName || '',
    }),
  });
}

export async function disconnectCompanyMailOnServer(): Promise<CompanyMailStatus> {
  return fetchMailApiJson<CompanyMailStatus>('/api/mail/connection/disconnect', {
    method: 'POST',
  });
}

export async function fetchServerGmailDrafts(): Promise<ServerGmailDraftSyncResponse> {
  return fetchMailApiJson<ServerGmailDraftSyncResponse>('/api/mail/gmail/drafts', {
    method: 'GET',
  });
}

export interface OutgoingMailAttachmentPayload {
  filename: string;
  mimeType: string;
  dataBase64: string;
  sizeBytes?: number;
}

export async function saveOfficialGmailDraftOnServer(params: {
  gmailDraftId?: string;
  to: string;
  cc?: string;
  subject: string;
  body: string;
  attachments?: OutgoingMailAttachmentPayload[];
}): Promise<{
  ok: boolean;
  gmailDraftId: string;
  accountEmail: string;
  draft: MailUpdateRecord;
  drafts: MailUpdateRecord[];
}> {
  return fetchMailApiJson('/api/mail/gmail/drafts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
}

export async function sendOfficialGmailMailOnServer(params: {
  gmailDraftId?: string;
  to: string;
  cc?: string;
  subject: string;
  body: string;
  attachments?: OutgoingMailAttachmentPayload[];
}): Promise<{
  ok: boolean;
  messageId: string;
  sentAt: string;
  accountEmail: string;
  drafts: MailUpdateRecord[];
  sentRecord?: MailUpdateRecord;
  sentMails?: MailUpdateRecord[];
}> {
  return fetchMailApiJson('/api/mail/gmail/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
}

export async function deleteOfficialGmailDraftOnServer(draftId: string): Promise<{
  ok: boolean;
  drafts: MailUpdateRecord[];
}> {
  return fetchMailApiJson(`/api/mail/gmail/drafts/${encodeURIComponent(draftId)}`, {
    method: 'DELETE',
  });
}

export async function fetchServerSentMails(): Promise<{ sentMails: MailUpdateRecord[] }> {
  return fetchMailApiJson('/api/mail/gmail/sent', { method: 'GET' });
}

export interface HydratedGmailMessageDetail {
  found: boolean;
  gmailMessageId?: string;
  threadId?: string;
  bodyText?: string;
  bodyHtml?: string;
  attachments?: string[];
  attachmentDetails?: MailAttachmentItem[];
}

export async function fetchGmailMessageDetail(params: {
  messageId?: string;
  subject?: string;
  senderEmail?: string;
}): Promise<HydratedGmailMessageDetail> {
  const qs = new URLSearchParams();
  if (params.messageId) qs.set('messageId', params.messageId);
  if (params.subject) qs.set('subject', params.subject);
  if (params.senderEmail) qs.set('senderEmail', params.senderEmail);
  return fetchMailApiJson<HydratedGmailMessageDetail>(
    `/api/mail/gmail/message-detail?${qs.toString()}`,
    { method: 'GET' }
  );
}

export async function fetchGmailAttachmentBlob(params: {
  messageId: string;
  attachmentId: string;
  filename: string;
  mimeType?: string;
  disposition?: 'inline' | 'attachment';
}): Promise<Blob> {
  const user = auth.currentUser;
  if (!user) throw new Error('Please sign in first.');
  const idToken = await user.getIdToken();
  const qs = new URLSearchParams({
    messageId: params.messageId,
    attachmentId: params.attachmentId,
    filename: params.filename,
    mimeType: params.mimeType || 'application/octet-stream',
    disposition: params.disposition || 'attachment',
  });

  const res = await fetch(`/api/mail/gmail/attachment?${qs.toString()}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${idToken}` },
    credentials: 'include',
    cache: 'no-store',
  });

  if (!res.ok) {
    const errJson = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
    if (errJson.code === 'MAIL_TOKEN_EXPIRED' || res.status === 409) {
      throw new MailTokenExpiredError(errJson.error || 'Official Gmail session needs refresh.');
    }
    throw new Error(errJson.error || `Unable to download attachment (${res.status}).`);
  }

  return res.blob();
}

export interface ServerMailMetaResponse {
  deletedIds: string[];
  extraAttachments: Record<string, MailAttachmentItem[]>;
  removedAttachmentKeys: Record<string, string[]>;
}

export async function fetchServerMailMeta(): Promise<ServerMailMetaResponse> {
  return fetchMailApiJson<ServerMailMetaResponse>('/api/mail/messages/meta', {
    method: 'GET',
  });
}

export async function deleteMailRecord(params: {
  dateStr: string;
  item: ClassifiedMailItem;
}): Promise<{
  ok: boolean;
  gmailTrashed: boolean;
  deletedIds: string[];
  sentMails?: MailUpdateRecord[];
}> {
  const cleanDate = params.dateStr.trim();
  const targetId = params.item.id;
  const rawRtdbKey = targetId.replace(/^draft_/, '');

  const curLocalDeleted = loadLocalDeletedMailIds(cleanDate);
  const nextLocalDeleted = [targetId, rawRtdbKey];
  if (params.item.gmailMessageId) nextLocalDeleted.push(params.item.gmailMessageId);
  saveLocalDeletedMailIds(cleanDate, [...curLocalDeleted, ...nextLocalDeleted]);

  const token = await auth.currentUser?.getIdToken().catch(() => null);
  await Promise.all([
    params.item.isDraft ? deleteMailDraft(cleanDate, targetId) : Promise.resolve(),
    remove(ref(rtdb, `daily_mail_updates/${cleanDate}/${rawRtdbKey}`)).catch(() => {}),
    remove(ref(rtdb, `daily_mail_updates/${cleanDate}/${targetId}`)).catch(() => {}),
    token
      ? fetch(
          `${RTDB_URL}/daily_mail_updates/${encodeURIComponent(cleanDate)}/${encodeURIComponent(rawRtdbKey)}.json?auth=${encodeURIComponent(token)}`,
          { method: 'DELETE' }
        ).catch(() => {})
      : Promise.resolve(),
  ]);

  return fetchMailApiJson(`/api/mail/messages/${encodeURIComponent(targetId)}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      gmailMessageId: params.item.gmailMessageId || undefined,
    }),
  });
}

export async function uploadAttachmentToMailRecord(params: {
  dateStr: string;
  item: ClassifiedMailItem;
  file: File;
  uploadedBy?: string;
}): Promise<{
  attachment: MailAttachmentItem;
  attachments: MailAttachmentItem[];
}> {
  const cleanDate = params.dateStr.trim();
  const uploaded = await uploadMailFileToStorage({
    dateStr: cleanDate,
    mailKey: params.item.id,
    file: params.file,
    uploadedBy: params.uploadedBy,
  });

  // Also mirror into RTDB node if writable (optional / non-fatal if RTDB rules are read-only)
  const rawKey = params.item.id.replace(/^draft_/, '');
  const rtdbNode = params.item.isDraft
    ? `daily_mail_drafts/${cleanDate}/${rawKey}`
    : `daily_mail_updates/${cleanDate}/${rawKey}`;
  const updatedList = [...(params.item.attachmentDetails || []), uploaded];
  const updatedNames = Array.from(new Set(updatedList.map((d) => d.filename).filter(Boolean)));
  await update(ref(rtdb, rtdbNode), {
    attachments: updatedNames,
    attachmentDetails: updatedList,
  }).catch(() => {});

  // Also update localStorage draft if this is a local portal draft
  if (params.item.isDraft && !params.item.id.startsWith('gmail_draft_')) {
    const localDrafts = loadLocalMailDrafts(cleanDate);
    const updatedDrafts = localDrafts.map((d) =>
      d.id === params.item.id
        ? { ...d, attachments: updatedNames, attachmentDetails: updatedList }
        : d
    );
    saveLocalMailDrafts(cleanDate, updatedDrafts);
  }

  const serverRes = await fetchMailApiJson<{
    ok: boolean;
    attachment: MailAttachmentItem;
    attachments: MailAttachmentItem[];
  }>(`/api/mail/messages/${encodeURIComponent(params.item.id)}/attachments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ attachment: uploaded }),
  });

  return {
    attachment: serverRes.attachment || uploaded,
    attachments: serverRes.attachments || [uploaded],
  };
}

export async function removeAttachmentFromMailRecord(params: {
  dateStr: string;
  item: ClassifiedMailItem;
  att: MailAttachmentItem;
}): Promise<{
  extraAttachments: MailAttachmentItem[];
  removedKeys: string[];
}> {
  const cleanDate = params.dateStr.trim();
  if (params.att.storagePath && params.att.storagePath.startsWith('sf/mail_attachments/')) {
    await deleteObject(storageRef(storage, params.att.storagePath)).catch(() => {});
  }

  const attKey = params.att.id || params.att.filename;
  const remainingDetails = (params.item.attachmentDetails || []).filter(
    (d) => d.id !== attKey && d.filename !== attKey
  );
  const remainingNames = Array.from(new Set(remainingDetails.map((d) => d.filename).filter(Boolean)));

  const rawKey = params.item.id.replace(/^draft_/, '');
  const rtdbNode = params.item.isDraft
    ? `daily_mail_drafts/${cleanDate}/${rawKey}`
    : `daily_mail_updates/${cleanDate}/${rawKey}`;
  await update(ref(rtdb, rtdbNode), {
    attachments: remainingNames.length > 0 ? remainingNames : null,
    attachmentDetails: remainingDetails.length > 0 ? remainingDetails : null,
  }).catch(() => {});

  if (params.item.isDraft && !params.item.id.startsWith('gmail_draft_')) {
    const localDrafts = loadLocalMailDrafts(cleanDate).map((d) =>
      d.id === params.item.id
        ? {
            ...d,
            attachments: remainingNames.length > 0 ? remainingNames : undefined,
            attachmentDetails: remainingDetails.length > 0 ? remainingDetails : undefined,
          }
        : d
    );
    saveLocalMailDrafts(cleanDate, localDrafts);
  }

  return fetchMailApiJson<{
    ok: boolean;
    extraAttachments: MailAttachmentItem[];
    removedKeys: string[];
  }>(
    `/api/mail/messages/${encodeURIComponent(params.item.id)}/attachments/${encodeURIComponent(attKey)}`,
    { method: 'DELETE' }
  );
}

export async function downloadUrlAttachmentViaTicket(params: {
  url: string;
  filename: string;
  mimeType?: string;
}): Promise<void> {
  const safeName = params.filename || 'attachment';
  const isFirebaseUrl =
    /^https:\/\/(?:firebasestorage\.googleapis\.com|storage\.googleapis\.com|[a-z0-9-]+\.firebasestorage\.app)\//i.test(
      params.url
    );

  if (isFirebaseUrl && auth.currentUser) {
    try {
      const idToken = await auth.currentUser.getIdToken();
      const ticketRes = await fetch('/api/share/download-ticket', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          url: params.url,
          fileName: safeName,
          mimeType: params.mimeType || 'application/octet-stream',
        }),
      });
      if (ticketRes.ok) {
        const data = (await ticketRes.json()) as { downloadPath?: string };
        if (typeof data.downloadPath === 'string' && data.downloadPath.startsWith('/api/share/download/')) {
          const a = document.createElement('a');
          a.href = data.downloadPath;
          a.download = safeName;
          a.style.display = 'none';
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          return;
        }
      }
    } catch {
      // Fallback below
    }
  }

  // Fallback for direct URLs or data URLs
  try {
    const resp = await fetch(params.url);
    if (resp.ok) {
      const blob = await resp.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = safeName;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.setTimeout(() => URL.revokeObjectURL(objUrl), 15_000);
      return;
    }
  } catch {
    // Fallback below
  }

  const a = document.createElement('a');
  a.href = params.url;
  a.download = safeName;
  a.rel = 'noopener noreferrer';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  const chunkSize = 0x8000;
  let bin = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(bin);
}

export async function resolveAttachmentToOutgoingPayload(
  att: MailAttachmentItem,
  fallbackMsgId?: string
): Promise<OutgoingMailAttachmentPayload | null> {
  const mime = (att.mimeType || inferMimeFromFilename(att.filename)).split(';')[0].trim().toLowerCase();
  if (att.dataUrl) {
    const commaIdx = att.dataUrl.indexOf(',');
    const b64 = commaIdx !== -1 ? att.dataUrl.slice(commaIdx + 1) : '';
    if (b64) {
      return {
        filename: att.filename,
        mimeType: mime,
        dataBase64: b64,
        sizeBytes: att.sizeBytes || Math.floor((b64.length * 3) / 4),
      };
    }
  }

  const msgId = att.messageId || fallbackMsgId;
  if (msgId && att.attachmentId) {
    try {
      const blob = await fetchGmailAttachmentBlob({
        messageId: msgId,
        attachmentId: att.attachmentId,
        filename: att.filename,
        mimeType: mime,
        disposition: 'attachment',
      });
      const b64 = arrayBufferToBase64(await blob.arrayBuffer());
      return {
        filename: att.filename,
        mimeType: blob.type || mime,
        dataBase64: b64,
        sizeBytes: blob.size,
      };
    } catch {
      return null;
    }
  }

  if (att.url) {
    try {
      const resp = await fetch(att.url);
      if (resp.ok) {
        const blob = await resp.blob();
        const b64 = arrayBufferToBase64(await blob.arrayBuffer());
        return {
          filename: att.filename,
          mimeType: blob.type || mime,
          dataBase64: b64,
          sizeBytes: blob.size,
        };
      }
    } catch {
      // Fallback via server download ticket if CORS fails
      if (auth.currentUser) {
        try {
          const idToken = await auth.currentUser.getIdToken();
          const tRes = await fetch('/api/share/download-ticket', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({
              url: att.url,
              fileName: att.filename,
              mimeType: mime,
            }),
          });
          if (tRes.ok) {
            const tData = (await tRes.json()) as { downloadPath?: string };
            if (tData.downloadPath) {
              const fileRes = await fetch(tData.downloadPath);
              if (fileRes.ok) {
                const blob = await fileRes.blob();
                const b64 = arrayBufferToBase64(await blob.arrayBuffer());
                return {
                  filename: att.filename,
                  mimeType: blob.type || mime,
                  dataBase64: b64,
                  sizeBytes: blob.size,
                };
              }
            }
          }
        } catch {
          return null;
        }
      }
    }
  }

  return null;
}

const DISALLOWED_HTML_TAGS = new Set([
  'script',
  'noscript',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'base',
  'meta',
  'link',
  'style',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'option',
  'svg',
  'math',
]);

const SAFE_SAN_IMAGE_SRC_RE =
  /^(?:https?:\/\/|blob:|data:image\/(?:png|jpeg|jpg|gif|webp|bmp|x-icon|vnd\.microsoft\.icon);base64,)/i;
const SAFE_SAN_HREF_RE = /^(?:https?:\/\/|mailto:|tel:)/i;

/**
 * Strictly sanitizes untrusted email HTML via DOMParser, resolves cid: inline images,
 * blocks scripts/event handlers/SVG/data-HTML, and normalizes safe external links & images.
 */
export function sanitizeEmailHtml(
  rawHtml: string,
  attachmentDetails: MailAttachmentItem[] = [],
  cidUrlMap: Record<string, string> = {}
): string {
  if (!rawHtml || typeof DOMParser === 'undefined') return '';
  try {
    const doc = new DOMParser().parseFromString(rawHtml, 'text/html');
    const cidLookup = new Map<string, string>();
    for (const att of attachmentDetails) {
      const resolved = att.dataUrl || att.url || (att.id ? cidUrlMap[att.id] : undefined);
      if (att.contentId && resolved) {
        cidLookup.set(att.contentId.replace(/^[<\s]+|[>\s]+$/g, '').toLowerCase(), resolved);
      }
      if (att.filename && resolved) {
        cidLookup.set(att.filename.trim().toLowerCase(), resolved);
      }
    }
    for (const [k, v] of Object.entries(cidUrlMap)) {
      if (k.startsWith('cid:')) {
        cidLookup.set(k.slice(4).toLowerCase(), v);
      }
    }

    const cleanNode = (node: Element) => {
      const children = Array.from(node.children);
      for (const child of children) {
        const tag = child.tagName.toLowerCase();
        if (DISALLOWED_HTML_TAGS.has(tag)) {
          child.remove();
          continue;
        }

        // Remove all event handlers & unsafe attributes
        for (const attr of Array.from(child.attributes)) {
          const attrName = attr.name.toLowerCase();
          const attrVal = attr.value || '';
          if (
            attrName.startsWith('on') ||
            attrName === 'srcdoc' ||
            attrName === 'formaction' ||
            attrName === 'xmlns'
          ) {
            child.removeAttribute(attr.name);
            continue;
          }
          if (attrName === 'style') {
            if (/expression\s*\(|javascript:|vbscript:|behavior\s*:|-moz-binding|@import/i.test(attrVal)) {
              child.removeAttribute('style');
            }
          }
        }

        if (tag === 'img') {
          let src = (child.getAttribute('src') || '').trim();
          if (/^cid:/i.test(src)) {
            const cidKey = src.slice(4).replace(/^[<\s]+|[>\s]+$/g, '').trim().toLowerCase();
            src = cidLookup.get(cidKey) || '';
          }
          if (!src || !SAFE_SAN_IMAGE_SRC_RE.test(src)) {
            child.remove();
            continue;
          }
          child.setAttribute('src', src);
          child.setAttribute('loading', 'lazy');
          child.setAttribute('referrerpolicy', 'no-referrer');
          child.removeAttribute('srcset');
        }

        if (tag === 'a') {
          const href = (child.getAttribute('href') || '').trim();
          if (!SAFE_SAN_HREF_RE.test(href)) {
            child.removeAttribute('href');
          } else {
            child.setAttribute('target', '_blank');
            child.setAttribute('rel', 'noopener noreferrer');
          }
        }

        cleanNode(child);
      }
    };

    cleanNode(doc.body);
    return doc.body.innerHTML.trim();
  } catch {
    return '';
  }
}

