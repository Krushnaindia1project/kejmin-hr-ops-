import {
  limitToLast,
  onValue,
  orderByChild,
  push,
  query,
  ref,
  remove,
  serverTimestamp,
  update,
} from 'firebase/database';
import { auth, rtdb } from '../firebase';
import {
  DirectoryEntry,
  ResolvedUserPhoneInfo,
  RtdbUserPhoneProfile,
  TaskDoc,
  UserPrivate,
  WhatsAppQueueItem,
  WhatsAppSystemState,
} from '../types';
import { safeDocId } from '../utils/crypto';

/**
 * Normalizes any Indian mobile input by stripping spaces, dashes, '+',
 * non-digits, and leading '0's, automatically prepending '91' for 10-digit
 * Indian mobile numbers (e.g., "98765 43210" or "+91-9876543210" -> "919876543210").
 */
export function normalizeIndianPhone(rawInput: string | null | undefined): string {
  if (!rawInput) return '';
  let digits = String(rawInput).replace(/\D/g, '');
  if (!digits) return '';
  // Strip international prefix 00 if present (e.g. 00919876543210)
  if (digits.startsWith('00')) {
    digits = digits.replace(/^0+/, '');
  }
  // Strip single or multiple leading zeros (e.g. 09876543210 -> 9876543210)
  while (digits.startsWith('0')) {
    digits = digits.slice(1);
  }
  if (digits.length === 10) {
    digits = `91${digits}`;
  }
  return digits.slice(0, 15);
}

/**
 * Returns true when the normalized value is a valid 12-digit Indian WhatsApp number (91XXXXXXXXXX).
 */
export function isValidIndianWhatsAppPhone(rawInput: string | null | undefined): boolean {
  const normalized = normalizeIndianPhone(rawInput);
  return /^91\d{10}$/.test(normalized);
}

/**
 * Helper matching the WhatsApp worker bot: normalizes to 91XXXXXXXXXX@c.us or null.
 */
export function formatWhatsAppChatId(rawPhone: string | null | undefined): string | null {
  if (!rawPhone) return null;
  let digits = String(rawPhone).replace(/\D/g, '');
  if (digits.length === 10) digits = `91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) digits = `91${digits.slice(1)}`;
  return digits.length >= 12 ? `${digits}@c.us` : null;
}

/**
 * Formats a normalized 91XXXXXXXXXX number into "+91 XXXXX XXXXX" for display.
 */
export function formatWhatsAppPhoneDisplay(rawInput: string | null | undefined): string {
  const digits = normalizeIndianPhone(rawInput);
  if (!digits) return '';
  if (/^91\d{10}$/.test(digits)) {
    return `+91 ${digits.slice(2, 7)} ${digits.slice(7)}`;
  }
  if (digits.length > 10) {
    return `+${digits.slice(0, digits.length - 10)} ${digits.slice(-10, -5)} ${digits.slice(-5)}`;
  }
  return digits;
}

export function extractRawPhoneFromProfile(
  profile?: Partial<Pick<RtdbUserPhoneProfile, 'whatsappPhone' | 'phone' | 'mobile' | 'contactNumber'>> | null
): string {
  if (!profile) return '';
  return (
    profile.whatsappPhone ||
    profile.phone ||
    profile.mobile ||
    profile.contactNumber ||
    ''
  );
}

export function getConnectedPhoneFromState(state: WhatsAppSystemState | null): string {
  if (!state) return '';
  const raw = state.phone || state.connectedNumber || state.number || '';
  return formatWhatsAppPhoneDisplay(raw) || raw;
}

const WA_CACHE_KEY = 'kejmin_wa_session_v1';

export function getCachedWhatsAppStatus(): WhatsAppSystemState {
  try {
    const raw = localStorage.getItem(WA_CACHE_KEY);
    if (!raw) return { status: 'disconnected', qr: null, phone: null };
    const parsed = JSON.parse(raw) as Partial<WhatsAppSystemState>;
    if (parsed.status === 'connected') {
      return {
        status: 'connected',
        qr: null,
        phone: parsed.phone ?? parsed.connectedNumber ?? parsed.number ?? null,
        connectedNumber: parsed.connectedNumber ?? parsed.phone ?? parsed.number ?? null,
        number: parsed.number ?? null,
        name: parsed.name ?? null,
        command: null,
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : null,
        error: null,
      };
    }
  } catch {
    // ignore cache errors
  }
  return { status: 'disconnected', qr: null, phone: null };
}

function saveCachedWhatsAppStatus(state: WhatsAppSystemState): void {
  try {
    if (state.status === 'connected') {
      localStorage.setItem(
        WA_CACHE_KEY,
        JSON.stringify({
          status: 'connected',
          phone: state.phone ?? state.connectedNumber ?? state.number ?? null,
          connectedNumber: state.connectedNumber ?? state.phone ?? state.number ?? null,
          number: state.number ?? null,
          name: state.name ?? null,
          updatedAt: state.updatedAt ?? Date.now(),
        })
      );
    } else if (state.status === 'disconnected') {
      localStorage.removeItem(WA_CACHE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

async function fetchWhatsAppApi<T>(
  endpoint: string,
  init?: { method?: 'GET' | 'POST'; body?: Record<string, unknown> }
): Promise<T> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Please sign in first.');
  }
  const token = await user.getIdToken();
  const res = await fetch(endpoint, {
    method: init?.method || 'GET',
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(init?.body ? { body: JSON.stringify(init.body) } : {}),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `WhatsApp bridge error (HTTP ${res.status})`);
  }
  return data;
}

function normalizeSystemPayload(val: Partial<WhatsAppSystemState>): WhatsAppSystemState {
  return {
    status: val.status || 'disconnected',
    qr: val.qr ?? null,
    phone: val.phone ?? val.connectedNumber ?? val.number ?? null,
    connectedNumber: val.connectedNumber ?? val.phone ?? val.number ?? null,
    number: val.number ?? val.phone ?? null,
    name: val.name ?? null,
    command: val.command ?? null,
    updatedAt: typeof val.updatedAt === 'number' ? val.updatedAt : Date.now(),
    error: val.error ?? null,
  };
}

let lastMirroredStatusSig = '';

function mirrorStatusToRtdb(state: WhatsAppSystemState): void {
  const sig = `${state.status}|${state.phone || ''}|${state.name || ''}`;
  if (sig === lastMirroredStatusSig) return;
  lastMirroredStatusSig = sig;
  const sysRef = ref(rtdb, 'system/whatsapp');
  update(sysRef, {
    status: state.status,
    phone: state.phone ?? null,
    connectedNumber: state.connectedNumber ?? state.phone ?? null,
    name: state.name ?? null,
    ...(state.status === 'connected' ? { qr: null } : {}),
    updatedAt: state.updatedAt ?? Date.now(),
  }).catch(() => {});
}

export async function fetchServerWhatsAppStatus(): Promise<WhatsAppSystemState> {
  const raw = await fetchWhatsAppApi<Partial<WhatsAppSystemState>>('/api/whatsapp/status');
  const next = normalizeSystemPayload(raw);
  saveCachedWhatsAppStatus(next);
  if (next.status === 'connected' || next.status === 'disconnected') {
    mirrorStatusToRtdb(next);
  }
  return next;
}

export async function requestWhatsAppConnect(options?: {
  forceRefresh?: boolean;
  prewarm?: boolean;
}): Promise<WhatsAppSystemState> {
  const raw = await fetchWhatsAppApi<Partial<WhatsAppSystemState>>('/api/whatsapp/connect', {
    method: 'POST',
    body: {
      forceRefresh: Boolean(options?.forceRefresh),
      prewarm: Boolean(options?.prewarm),
    },
  });
  const next = normalizeSystemPayload(raw);
  saveCachedWhatsAppStatus(next);
  if (next.status === 'connected') {
    mirrorStatusToRtdb(next);
  }
  return next;
}

export async function disconnectServerWhatsApp(): Promise<WhatsAppSystemState> {
  try {
    localStorage.removeItem(WA_CACHE_KEY);
  } catch {
    // ignore
  }
  const raw = await fetchWhatsAppApi<Partial<WhatsAppSystemState>>('/api/whatsapp/disconnect', {
    method: 'POST',
  });
  const next = normalizeSystemPayload(raw);
  lastMirroredStatusSig = '';
  const sysRef = ref(rtdb, 'system/whatsapp');
  update(sysRef, {
    status: 'disconnected',
    qr: null,
    phone: null,
    connectedNumber: null,
    name: null,
    command: 'logout',
    commandAt: serverTimestamp(),
    updatedAt: Date.now(),
  }).catch(() => {});
  return next;
}

export function subscribeWhatsAppSystem(
  onChange: (state: WhatsAppSystemState) => void
): () => void {
  const sysRef = ref(rtdb, 'system/whatsapp');
  return onValue(
    sysRef,
    (snap) => {
      const val = (snap.val() || {}) as Partial<WhatsAppSystemState>;
      const nextState = normalizeSystemPayload(val);
      saveCachedWhatsAppStatus(nextState);
      onChange(nextState);
    },
    (err) => {
      console.error('WhatsApp system status listener error:', err);
    }
  );
}

export async function sendWhatsAppCommand(command: 'start_qr' | 'logout'): Promise<WhatsAppSystemState> {
  if (command === 'logout') {
    return disconnectServerWhatsApp();
  }
  return requestWhatsAppConnect({ forceRefresh: true });
}

export async function syncUserPhoneToRtdb(params: {
  userId: string;
  empId: string;
  name: string;
  email?: string;
  department?: string;
  role?: string;
  rawPhone: string;
}): Promise<string> {
  const normalized = normalizeIndianPhone(params.rawPhone);
  const key = safeDocId(params.userId || params.empId);
  const userRef = ref(rtdb, `users/${key}`);
  await update(userRef, {
    userId: key,
    docId: key,
    empId: params.empId.trim().toLowerCase(),
    employeeId: params.empId.trim().toLowerCase(),
    name: params.name.trim(),
    fullName: params.name.trim(),
    ...(params.email ? { email: params.email.trim().toLowerCase() } : {}),
    ...(params.department ? { department: params.department, branch: params.department } : {}),
    ...(params.role ? { role: params.role } : {}),
    phone: normalized,
    whatsappPhone: normalized,
    updatedAt: Date.now(),
  });
  return normalized;
}

export async function removeUserFromRtdb(userId: string): Promise<void> {
  const key = safeDocId(userId);
  await remove(ref(rtdb, `users/${key}`)).catch(() => {});
}

export function subscribeRtdbUsers(
  onChange: (users: Record<string, RtdbUserPhoneProfile>) => void
): () => void {
  const usersRef = ref(rtdb, 'users');
  return onValue(
    usersRef,
    (snap) => {
      const val = (snap.val() || {}) as Record<string, RtdbUserPhoneProfile>;
      onChange(val);
    },
    (err) => {
      console.error('RTDB users listener error:', err);
      onChange({});
    }
  );
}

export interface UserPhoneLookupIndex {
  byKey: Map<string, ResolvedUserPhoneInfo>;
}

/**
 * Builds a live lookup dictionary keyed by docId, empId, authUid, email, and fullName
 * so any task assignee dynamically resolves their latest mobile number without storing
 * stale phone copies inside the task document.
 */
export function buildUserPhoneLookup(
  directory: DirectoryEntry[],
  rtdbUsers: Record<string, RtdbUserPhoneProfile>,
  myPrivate?: UserPrivate | null
): UserPhoneLookupIndex {
  const byKey = new Map<string, ResolvedUserPhoneInfo>();

  const register = (rawKey: string | undefined | null, info: ResolvedUserPhoneInfo) => {
    if (!rawKey) return;
    const trimmed = rawKey.trim();
    if (!trimmed) return;
    byKey.set(trimmed, info);
    byKey.set(trimmed.toLowerCase(), info);
  };

  // First index all RTDB user records directly
  Object.entries(rtdbUsers || {}).forEach(([rtdbKey, profile]) => {
    if (!profile || typeof profile !== 'object') return;
    const raw = extractRawPhoneFromProfile(profile);
    const normalized = normalizeIndianPhone(raw);
    const info: ResolvedUserPhoneInfo = {
      userId: profile.docId || profile.userId || rtdbKey,
      empId: profile.empId || profile.employeeId || rtdbKey,
      employeeName: profile.name || profile.fullName || rtdbKey,
      phone: normalized,
      isReady: isValidIndianWhatsAppPhone(normalized),
    };
    register(rtdbKey, info);
    register(profile.userId, info);
    register(profile.docId, info);
    register(profile.empId, info);
    register(profile.employeeId, info);
    register(profile.authUid, info);
    register(profile.email, info);
    register(profile.name, info);
    register(profile.fullName, info);
  });

  // Merge Firestore directory entries with RTDB profiles (and myPrivate fallback for current user)
  directory.forEach((dir) => {
    const rtdbMatch =
      rtdbUsers[dir.docId] ||
      rtdbUsers[dir.empId] ||
      Object.values(rtdbUsers).find(
        (u) =>
          u &&
          (u.docId === dir.docId ||
            u.empId?.toLowerCase() === dir.empId.toLowerCase() ||
            u.employeeId?.toLowerCase() === dir.empId.toLowerCase() ||
            (u.authUid && dir.authUid && u.authUid === dir.authUid) ||
            (u.name && u.name.trim().toLowerCase() === dir.name.trim().toLowerCase()) ||
            (u.fullName && u.fullName.trim().toLowerCase() === dir.name.trim().toLowerCase()))
      );

    const isMePrivate =
      myPrivate &&
      (myPrivate.docId === dir.docId || myPrivate.empId === dir.empId)
        ? myPrivate
        : null;

    const rawPhone =
      extractRawPhoneFromProfile(rtdbMatch) || extractRawPhoneFromProfile(isMePrivate);
    const normalized = normalizeIndianPhone(rawPhone);

    const info: ResolvedUserPhoneInfo = {
      userId: dir.docId,
      empId: dir.empId,
      employeeName: dir.name,
      phone: normalized,
      isReady: isValidIndianWhatsAppPhone(normalized),
      directoryEntry: dir,
    };

    register(dir.docId, info);
    register(dir.empId, info);
    register(dir.authUid, info);
    register(dir.name, info);
    if (rtdbMatch?.email) register(rtdbMatch.email, info);
    if (isMePrivate?.email) register(isMePrivate.email, info);
  });

  return { byKey };
}

export function resolveUserPhone(
  identifier: string | null | undefined,
  lookup: UserPhoneLookupIndex
): ResolvedUserPhoneInfo {
  const clean = (identifier || '').trim();
  if (clean) {
    const exact = lookup.byKey.get(clean) || lookup.byKey.get(clean.toLowerCase());
    if (exact) return exact;
  }
  return {
    userId: clean ? safeDocId(clean) : '',
    empId: clean ? clean.toLowerCase() : '',
    employeeName: clean || 'Unassigned',
    phone: '',
    isReady: false,
  };
}

export function buildWhatsAppReminderMessage(params: {
  employeeName: string;
  taskTitle: string;
  department: string;
  dueDate: string;
}): string {
  return (
    `*KEJMIN OPS REMINDER*\n` +
    `Hello ${params.employeeName},\n` +
    `Pending Task: *${params.taskTitle}*\n` +
    `Department: ${params.department}\n` +
    `Due: ${params.dueDate}\n` +
    `Please update your progress on KEJMIN OPS.`
  );
}

export function formatTaskDueDate(task: TaskDoc): string {
  return task.dueTime ? `${task.dueAt} ${task.dueTime}` : task.dueAt;
}

export async function enqueueWhatsAppReminder(params: {
  task: TaskDoc;
  resolved: ResolvedUserPhoneInfo;
}): Promise<{ key: string; phone: string; employeeName: string }> {
  const normalizedPhone = normalizeIndianPhone(params.resolved.phone);
  if (!isValidIndianWhatsAppPhone(normalizedPhone)) {
    throw new Error('Missing or invalid mobile number in user profile');
  }

  const dueDate = formatTaskDueDate(params.task);
  const employeeName = params.resolved.employeeName || params.task.path[params.task.stage] || 'Team Member';
  const department = params.task.branch || 'Operations';
  const message = buildWhatsAppReminderMessage({
    employeeName,
    taskTitle: params.task.title,
    department,
    dueDate,
  });

  const queueRef = ref(rtdb, 'whatsapp_queue');
  const pushed = await push(queueRef, {
    taskId: params.task.taskId,
    userId: params.resolved.userId || safeDocId(employeeName),
    employeeName,
    phone: normalizedPhone,
    department,
    taskTitle: params.task.title,
    dueDate,
    message,
    status: 'pending',
    createdAt: serverTimestamp(),
  });

  const queueKey = pushed.key || '';

  // Deliver immediately via the built-in server WhatsApp bridge and update the queue log
  try {
    const sent = await fetchWhatsAppApi<{ ok: boolean; resolvedPhone: string; sentAt: number }>(
      '/api/whatsapp/send',
      {
        method: 'POST',
        body: { phone: normalizedPhone, message },
      }
    );
    if (queueKey && sent.ok) {
      await update(ref(rtdb, `whatsapp_queue/${queueKey}`), {
        status: 'sent',
        resolvedPhone: sent.resolvedPhone || normalizedPhone,
        sentAt: sent.sentAt || Date.now(),
      }).catch(() => {});
    }
  } catch (err: unknown) {
    const errText = err instanceof Error ? err.message : 'Failed to deliver WhatsApp message';
    if (queueKey && !errText.includes('not connected')) {
      await update(ref(rtdb, `whatsapp_queue/${queueKey}`), {
        status: 'failed',
        error: errText,
      }).catch(() => {});
      throw new Error(errText);
    }
  }

  return {
    key: queueKey,
    phone: normalizedPhone,
    employeeName,
  };
}

/**
 * Records a skipped missing-phone user directly as status: "failed" in whatsapp_queue
 * so it appears flagged in the Dispatch Log without triggering the bot's equalTo("pending") listener.
 */
export async function enqueueMissingPhoneLog(params: {
  task: TaskDoc;
  resolved: ResolvedUserPhoneInfo;
}): Promise<void> {
  const dueDate = formatTaskDueDate(params.task);
  const employeeName =
    params.resolved.employeeName || params.task.path[params.task.stage] || 'Unassigned';
  const department = params.task.branch || 'Operations';

  const queueRef = ref(rtdb, 'whatsapp_queue');
  await push(queueRef, {
    taskId: params.task.taskId,
    userId: params.resolved.userId || safeDocId(employeeName),
    employeeName,
    phone: '',
    department,
    taskTitle: params.task.title,
    dueDate,
    message: buildWhatsAppReminderMessage({
      employeeName,
      taskTitle: params.task.title,
      department,
      dueDate,
    }),
    status: 'failed',
    error: 'Missing or invalid mobile number in user profile',
    createdAt: serverTimestamp(),
  });
}

export function subscribeWhatsAppQueue(
  onChange: (items: WhatsAppQueueItem[]) => void
): () => void {
  const q = query(ref(rtdb, 'whatsapp_queue'), orderByChild('createdAt'), limitToLast(200));
  return onValue(
    q,
    (snap) => {
      const val = (snap.val() || {}) as Record<string, Omit<WhatsAppQueueItem, 'id'>>;
      const list: WhatsAppQueueItem[] = Object.entries(val).map(([id, item]) => ({
        id,
        taskId: item.taskId || '',
        userId: item.userId || '',
        employeeName: item.employeeName || 'Unknown',
        phone: item.resolvedPhone || item.phone || '',
        resolvedPhone: item.resolvedPhone,
        department: item.department || '',
        taskTitle: item.taskTitle || '',
        dueDate: item.dueDate || '',
        message: item.message || '',
        status: item.status === 'sent' || item.status === 'failed' ? item.status : 'pending',
        error: item.error,
        createdAt: typeof item.createdAt === 'number' ? item.createdAt : undefined,
        sentAt: typeof item.sentAt === 'number' ? item.sentAt : undefined,
      }));
      list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      onChange(list);
    },
    (err) => {
      console.error('WhatsApp queue listener error:', err);
      onChange([]);
    }
  );
}

// ===== WhatsApp Message Templates & Employee Access Credential Dispatch =====

export interface WhatsAppMessageTemplate {
  id: string;
  name: string;
  category: 'Access & Onboarding' | 'Task Reminder' | 'Attendance' | 'Announcement';
  description: string;
  body: string;
  builtIn?: boolean;
  updatedAt?: number;
}

export const DEFAULT_APP_ACCESS_URL = 'https://kejminerals.ai.studio/';
export const DEFAULT_EMPLOYEE_PASSWORD = ['kejmin', '@', '2026'].join('');

export const DEFAULT_WHATSAPP_TEMPLATES: WhatsAppMessageTemplate[] = [
  {
    id: 'employee_access',
    name: 'Employee Login & Portal Access',
    category: 'Access & Onboarding',
    description:
      'Polite welcome invitation with KEJMIN OPS purpose, personal User ID, default password, and portal access link.',
    builtIn: true,
    body:
      `Dear *{employeeName}*,\n\n` +
      `Warm greetings from *KEJ Minerals Private Limited*!\n\n` +
      `We are delighted to welcome you to *KEJMIN OPS* — our official digital operations workspace built to simplify daily task workflows, multi-stage handovers, attendance tracking, shared company documents, and performance insights in one unified platform.\n\n` +
      `Please use your official credentials below to sign in:\n\n` +
      `• *Portal Link:* {appUrl}\n` +
      `• *User ID:* \`{userId}\`\n` +
      `• *Password:* \`{password}\`\n` +
      `• *Department:* {department} ({location})\n\n` +
      `*Quick Note:* After your first sign-in, we kindly encourage you to update your password under *My Profile* to keep your account secure.\n\n` +
      `Thank you for your continued commitment and support. Please feel free to reach out to the administration team if you need any assistance getting started.\n\n` +
      `Warm regards,\n` +
      `*KEJMIN OPS Administration*\n` +
      `KEJ Minerals Private Limited`,
  },
  {
    id: 'task_reminder',
    name: 'Pending Task Reminder',
    category: 'Task Reminder',
    description: 'Polite operational follow-up reminding an employee of an active pending workflow task.',
    builtIn: true,
    body:
      `Dear *{employeeName}*,\n\n` +
      `This is a gentle reminder from *KEJMIN OPS* regarding your pending task:\n\n` +
      `• *Task:* {taskTitle}\n` +
      `• *Department:* {department}\n` +
      `• *Target Due:* {dueDate}\n` +
      `• *Portal:* {appUrl}\n\n` +
      `Kindly review and update your stage progress on KEJMIN OPS at your earliest convenience.\n\n` +
      `Thank you for your cooperation.\n` +
      `*KEJMIN OPS Operations Team*`,
  },
  {
    id: 'overdue_followup',
    name: 'Priority / Overdue Follow-Up',
    category: 'Task Reminder',
    description: 'Courteous priority check-in for overdue workflow stages needing timely attention.',
    builtIn: true,
    body:
      `Dear *{employeeName}*,\n\n` +
      `We noticed that an assigned workflow stage under *{department}* has passed its scheduled target date:\n\n` +
      `• *Task:* {taskTitle}\n` +
      `• *Due Date:* {dueDate}\n` +
      `• *Portal:* {appUrl}\n\n` +
      `Could you please update the current status or complete the handover on KEJMIN OPS today? Let us know if any support is required from the team.\n\n` +
      `Best regards,\n` +
      `*KEJMIN OPS Coordination Desk*`,
  },
  {
    id: 'attendance_checkin',
    name: 'Daily Attendance Check-In Reminder',
    category: 'Attendance',
    description: 'Friendly morning reminder for employees to record their shift clock-in on KEJMIN OPS.',
    builtIn: true,
    body:
      `Good morning *{employeeName}*,\n\n` +
      `Hope you are having a productive day at *{location}*.\n\n` +
      `This is a friendly reminder to record your daily attendance clock-in and check your active assignments on *KEJMIN OPS*:\n` +
      `• *Portal Link:* {appUrl}\n` +
      `• *Your User ID:* \`{userId}\`\n\n` +
      `Wishing you a smooth and successful workday ahead!\n\n` +
      `Warm regards,\n` +
      `*KEJ Minerals Private Limited*`,
  },
  {
    id: 'general_notice',
    name: 'Operational Announcement',
    category: 'Announcement',
    description: 'Flexible corporate communication template for sharing updates across departments.',
    builtIn: true,
    body:
      `Dear *{employeeName}*,\n\n` +
      `Greetings from *KEJ Minerals Private Limited*.\n\n` +
      `Please log in to *KEJMIN OPS* ({appUrl}) to review the latest operational updates, tasks, and shared documents for *{department}*.\n\n` +
      `Thank you for your ongoing collaboration.\n\n` +
      `Best regards,\n` +
      `*KEJMIN OPS Administration*`,
  },
];

const WA_TEMPLATES_CACHE_KEY = 'kejmin_wa_templates_v1';

export function getCachedWhatsAppTemplates(): WhatsAppMessageTemplate[] {
  try {
    const raw = localStorage.getItem(WA_TEMPLATES_CACHE_KEY);
    if (!raw) return DEFAULT_WHATSAPP_TEMPLATES;
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed) && parsed.length > 0) {
      return mergeTemplatesWithDefaults(parsed as WhatsAppMessageTemplate[]);
    }
  } catch {
    // ignore storage errors
  }
  return DEFAULT_WHATSAPP_TEMPLATES;
}

function mergeTemplatesWithDefaults(
  saved: WhatsAppMessageTemplate[]
): WhatsAppMessageTemplate[] {
  const byId = new Map<string, WhatsAppMessageTemplate>();
  for (const def of DEFAULT_WHATSAPP_TEMPLATES) {
    byId.set(def.id, { ...def });
  }
  for (const item of saved) {
    if (!item || typeof item.id !== 'string' || typeof item.body !== 'string') continue;
    const existing = byId.get(item.id);
    byId.set(item.id, {
      id: item.id,
      name: item.name?.trim() || existing?.name || 'Untitled Template',
      category: item.category || existing?.category || 'Announcement',
      description: item.description ?? existing?.description ?? '',
      body: item.body,
      builtIn: existing ? true : Boolean(item.builtIn),
      updatedAt: item.updatedAt,
    });
  }
  return Array.from(byId.values());
}

export function subscribeWhatsAppTemplates(
  onChange: (templates: WhatsAppMessageTemplate[]) => void
): () => void {
  const tplRef = ref(rtdb, 'system/whatsapp_templates');
  return onValue(
    tplRef,
    (snap) => {
      const val = snap.val();
      if (!val || typeof val !== 'object') {
        onChange(getCachedWhatsAppTemplates());
        return;
      }
      const list = Array.isArray(val)
        ? (val as WhatsAppMessageTemplate[])
        : (Object.values(val) as WhatsAppMessageTemplate[]);
      const merged = mergeTemplatesWithDefaults(list);
      try {
        localStorage.setItem(WA_TEMPLATES_CACHE_KEY, JSON.stringify(merged));
      } catch {
        // ignore
      }
      onChange(merged);
    },
    () => {
      onChange(getCachedWhatsAppTemplates());
    }
  );
}

export async function saveWhatsAppTemplates(
  templates: WhatsAppMessageTemplate[]
): Promise<void> {
  const cleaned = templates.map((t) => ({
    id: t.id,
    name: t.name.trim(),
    category: t.category,
    description: t.description.trim(),
    body: t.body,
    builtIn: Boolean(t.builtIn),
    updatedAt: t.updatedAt || Date.now(),
  }));
  try {
    localStorage.setItem(WA_TEMPLATES_CACHE_KEY, JSON.stringify(cleaned));
  } catch {
    // ignore
  }
  const mapObj: Record<string, WhatsAppMessageTemplate> = {};
  cleaned.forEach((t) => {
    mapObj[t.id] = t;
  });
  await update(ref(rtdb, 'system'), {
    whatsapp_templates: mapObj,
  });
}

export function renderWhatsAppTemplate(
  body: string,
  vars: {
    employeeName?: string;
    userId?: string;
    password?: string;
    appUrl?: string;
    department?: string;
    role?: string;
    location?: string;
    taskTitle?: string;
    dueDate?: string;
  }
): string {
  const replacements: Record<string, string> = {
    '{employeeName}': vars.employeeName || 'Team Member',
    '{userId}': vars.userId || '',
    '{password}': vars.password || DEFAULT_EMPLOYEE_PASSWORD,
    '{appUrl}': vars.appUrl || DEFAULT_APP_ACCESS_URL,
    '{department}': vars.department || 'Operations',
    '{role}': vars.role || 'Employee',
    '{location}': vars.location || 'KEJ Minerals',
    '{taskTitle}': vars.taskTitle || 'Assigned Operational Task',
    '{dueDate}': vars.dueDate || 'Scheduled Date',
  };
  let out = body;
  for (const [token, value] of Object.entries(replacements)) {
    out = out.split(token).join(value);
  }
  return out;
}

export async function sendDirectWhatsAppTemplateMessage(params: {
  employee: DirectoryEntry;
  resolved: ResolvedUserPhoneInfo;
  message: string;
  templateTitle: string;
}): Promise<{ key: string; phone: string; employeeName: string }> {
  const normalizedPhone = normalizeIndianPhone(params.resolved.phone);
  if (!isValidIndianWhatsAppPhone(normalizedPhone)) {
    throw new Error('Missing or invalid mobile number in user profile');
  }

  const queueRef = ref(rtdb, 'whatsapp_queue');
  const pushed = await push(queueRef, {
    taskId: 'template_dispatch',
    userId: params.resolved.userId || params.employee.docId || safeDocId(params.employee.empId),
    employeeName: params.employee.name,
    phone: normalizedPhone,
    department: params.employee.branch || 'Operations',
    taskTitle: params.templateTitle,
    dueDate: '',
    message: params.message,
    status: 'pending',
    createdAt: serverTimestamp(),
  });

  const queueKey = pushed.key || '';

  try {
    const sent = await fetchWhatsAppApi<{ ok: boolean; resolvedPhone: string; sentAt: number }>(
      '/api/whatsapp/send',
      {
        method: 'POST',
        body: { phone: normalizedPhone, message: params.message },
      }
    );
    if (queueKey && sent.ok) {
      await update(ref(rtdb, `whatsapp_queue/${queueKey}`), {
        status: 'sent',
        resolvedPhone: sent.resolvedPhone || normalizedPhone,
        sentAt: sent.sentAt || Date.now(),
      }).catch(() => {});
    }
  } catch (err: unknown) {
    const errText = err instanceof Error ? err.message : 'Failed to deliver WhatsApp message';
    if (queueKey && !errText.includes('not connected')) {
      await update(ref(rtdb, `whatsapp_queue/${queueKey}`), {
        status: 'failed',
        error: errText,
      }).catch(() => {});
      throw new Error(errText);
    }
    throw new Error(errText);
  }

  return {
    key: queueKey,
    phone: normalizedPhone,
    employeeName: params.employee.name,
  };
}

export async function enqueueMissingPhoneTemplateLog(params: {
  employee: DirectoryEntry;
  templateTitle: string;
  message: string;
}): Promise<void> {
  const queueRef = ref(rtdb, 'whatsapp_queue');
  await push(queueRef, {
    taskId: 'template_dispatch',
    userId: params.employee.docId || safeDocId(params.employee.empId),
    employeeName: params.employee.name,
    phone: '',
    department: params.employee.branch || 'Operations',
    taskTitle: params.templateTitle,
    dueDate: '',
    message: params.message,
    status: 'failed',
    error: 'Missing or invalid mobile number in user profile',
    createdAt: serverTimestamp(),
  });
}

