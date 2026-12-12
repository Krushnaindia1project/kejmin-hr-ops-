import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import { onAuthStateChanged } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
} from 'firebase/firestore';
import { auth, db } from '../firebase';
import {
  AttendanceRecord,
  AttendanceSettings,
  AuditLogEntry,
  CalendarTodo,
  DAY_NAMES,
  DirectoryEntry,
  Holiday,
  MailUpdateRecord,
  NotificationDoc,
  PERMISSIONS,
  RoleDefinition,
  ScoreEvent,
  SharedFileDoc,
  SharedFolderDoc,
  SupportTicketDoc,
  TaskDoc,
  WhatsAppQueueItem,
  WhatsAppSystemState,
  WorkflowPath,
} from '../types';
import { calcLiveWorkedHours, fmtHours, nowTimeStr, todayStr } from '../utils/crypto';
import {
  clockInToday,
  clockOutToday,
  createTask,
  toggleBreakToday,
} from '../services/firestoreService';
import {
  getTodayIstDateStr,
  subscribeDailyMailUpdates,
} from '../services/mailUpdatesService';

export type AgentCreationMode =
  | 'auto'
  | 'document'
  | 'chart'
  | 'table'
  | 'checklist'
  | 'image'
  | 'web_image'
  | 'stitch';

interface AgentChartPoint {
  label: string;
  value: number;
  secondaryValue?: number;
}

interface AgentChartSpec {
  chartType: 'bar' | 'line' | 'donut';
  title: string;
  unit?: string;
  xAxisLabel?: string;
  yAxisLabel?: string;
  primaryLabel?: string;
  secondaryLabel?: string;
  items: AgentChartPoint[];
}

interface AgentTableSpec {
  title?: string;
  columns: string[];
  rows: string[][];
}

interface AgentChecklistItem {
  step: string;
  owner?: string;
  priority?: 'Low' | 'Medium' | 'High';
}

interface AgentGroundingSource {
  title: string;
  uri: string;
}

interface FetchedWebImage {
  imageUrl: string;
  title: string;
  sourceUrl: string;
}

interface AgentStitchScreen {
  name: string;
  role: string;
  html: string;
  reactCode?: string;
}

interface AgentStitchDesignSpec {
  appName: string;
  platform: 'web' | 'mobile';
  styleSummary: string;
  palette: string[];
  fonts: string[];
  designMd: string;
  screens: AgentStitchScreen[];
}

interface AgentTodoReminderItem {
  id: string;
  kind: 'reminder' | 'todo';
  text: string;
  date: string;
  time?: string;
  color: 'yellow' | 'blue' | 'green' | 'pink';
  priority?: 'Low' | 'Medium' | 'High';
  assignee?: string;
  firestoreTodoId?: string;
  done?: boolean;
}

interface AgentGeneratedFile {
  fileName: string;
  language: string;
  mimeType: string;
  content: string;
  description?: string;
}

export type AgentActionType =
  | 'start_break'
  | 'end_break'
  | 'clock_in'
  | 'clock_out'
  | 'create_task'
  | 'create_todo'
  | 'create_ticket';

export interface AgentExecutedAction {
  type: AgentActionType;
  status: 'performed' | 'pending' | 'failed';
  summary: string;
  time?: string;
  details?: Record<string, unknown>;
}

interface AgentRunResult {
  title: string;
  reply: string;
  artifactType: 'text' | 'document' | 'chart' | 'table' | 'checklist' | 'image' | 'stitch';
  imageUrl?: string;
  fetchedImages?: FetchedWebImage[];
  stitch?: AgentStitchDesignSpec;
  chart?: AgentChartSpec;
  table?: AgentTableSpec;
  checklist?: AgentChecklistItem[];
  todoReminders?: AgentTodoReminderItem[];
  generatedFiles?: AgentGeneratedFile[];
  executedActions?: AgentExecutedAction[];
  sources?: AgentGroundingSource[];
}

interface AgentAttachmentPayload {
  name: string;
  mimeType: string;
  sizeBytes: number;
  textContent?: string;
  base64Data?: string;
  previewDataUrl?: string;
}

interface AgentThreadItem {
  id: string;
  role: 'user' | 'assistant';
  promptText?: string;
  attachmentNames?: string[];
  attachmentPreviews?: { name: string; dataUrl: string }[];
  result?: AgentRunResult;
  error?: string;
  createdAt: string;
}

interface SavedChatSession {
  id: string;
  title: string;
  updatedAt: string;
  updatedMillis: number;
  thread: AgentThreadItem[];
  ownerEmpId?: string;
  ownerUid?: string;
}

interface SyncFeedEntry {
  id: string;
  name: string;
  status: string;
  detail: string;
}

interface AgentViewProps {
  me: DirectoryEntry;
  canSeeAll: boolean;
  canAccessMailUpdate: boolean;
  directory: DirectoryEntry[];
  roles: RoleDefinition[];
  branches: string[];
  locations: string[];
  paths: WorkflowPath[];
  tasks: TaskDoc[];
  myTasks: TaskDoc[];
  scoreEvents: ScoreEvent[];
  attendance: AttendanceRecord[];
  holidays: Holiday[];
  settings: AttendanceSettings;
  supportTickets: SupportTicketDoc[];
  sharedFolders: SharedFolderDoc[];
  sharedFiles: SharedFileDoc[];
  calendarTodos: CalendarTodo[];
  notifications: NotificationDoc[];
  whatsappStatus: WhatsAppSystemState;
  waQueue: WhatsAppQueueItem[];
  auditLogs: AuditLogEntry[];
  onBack: () => void;
  onOpenShareFolder?: () => void;
  onToast: (msg: string) => void;
  initialPrompt?: string;
  onClearInitialPrompt?: () => void;
}

type VoiceProfile = 'Female • Soft' | 'Female • Hard' | 'Male • Soft' | 'Male • Hard';

interface BrowserSpeechRecognition {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

const VOICE_OPTIONS: VoiceProfile[] = [
  'Female • Soft',
  'Female • Hard',
  'Male • Soft',
  'Male • Hard',
];

const AGENT_MODE_OPTIONS: Array<{
  value: AgentCreationMode;
  label: string;
  menuLabel: string;
  hint: string;
  placeholder: string;
}> = [
  {
    value: 'auto',
    label: 'Auto (Smart)',
    menuLabel: 'Auto Intelligence (Smart Shift)',
    hint: '',
    placeholder: 'Ask Krishna 2.0 or paste screenshot (Ctrl+V)',
  },
  {
    value: 'document',
    label: 'Report / Doc',
    menuLabel: 'Detailed Report / Document',
    hint: 'Report & document mode — Krishna 2.0 will produce an executive summary and detailed breakdown.',
    placeholder: 'Ask for a detailed report, audit, or document analysis...',
  },
  {
    value: 'table',
    label: 'Excel / Table',
    menuLabel: 'Excel / Structured Table',
    hint: 'Excel & table mode — structured rows ready to download as Excel or CSV.',
    placeholder: 'Describe data or attach a file/slip to extract into Excel...',
  },
  {
    value: 'chart',
    label: 'Chart',
    menuLabel: 'Chart / Visual',
    hint: 'Chart mode — interactive bar, line, or donut visualization with CSV/SVG export.',
    placeholder: 'Ask to plot metrics, trends, or uploaded sheet data as a chart...',
  },
  {
    value: 'checklist',
    label: 'Checklist',
    menuLabel: 'Action Checklist',
    hint: 'Checklist mode — step-by-step action items with owners and priorities.',
    placeholder: 'Describe the workflow, SOP, or file to turn into a checklist...',
  },
  {
    value: 'image',
    label: 'Nano Banana Image',
    menuLabel: 'Generate image (Nano Banana)',
    hint: 'Nano Banana image studio active — describe the image you want to create.',
    placeholder: 'Describe the image to generate (Nano Banana)...',
  },
  {
    value: 'web_image',
    label: 'Internet Image',
    menuLabel: 'Fetch image from internet',
    hint: 'Internet image search active — enter a person, brand, or subject to fetch and share.',
    placeholder: 'Enter name or subject to fetch photo from internet...',
  },
  {
    value: 'stitch',
    label: 'Stitch UI Design',
    menuLabel: 'Stitch UI Design',
    hint: 'Stitch UI studio active — describe an app, UI screen, or paste a wireframe screenshot.',
    placeholder: 'Describe the app screen, UI, or wireframe to design with Stitch...',
  },
];

function inferDefaultPromptForFiles(
  files: AgentAttachmentPayload[],
  mode: AgentCreationMode
): string {
  const names = files.map((f) => f.name).join(', ');
  if (mode === 'stitch') {
    return `Convert the attached ${names} into an interactive Stitch UI design.`;
  }
  if (mode === 'image') {
    return `Enhance and restyle the attached ${names} cleanly.`;
  }
  if (mode === 'table') {
    return `Extract all structured records from ${names} into an Excel-ready table.`;
  }
  if (mode === 'chart') {
    return `Visualize the key figures from ${names} as a clear chart.`;
  }
  if (mode === 'checklist') {
    return `Extract a clear, prioritized action checklist from ${names}.`;
  }
  if (mode === 'document') {
    return `Produce a structured executive report and detailed summary from ${names}.`;
  }

  const exts = files.map((f) =>
    f.name.includes('.') ? f.name.split('.').pop()?.toLowerCase() || '' : ''
  );
  if (exts.some((e) => ['xlsx', 'xls', 'xlsm', 'xlsb', 'csv', 'tsv'].includes(e))) {
    return `Analyze the attached spreadsheet (${names}), summarize key numbers, and organize a structured table.`;
  }
  if (exts.includes('pdf') || files.some((f) => f.mimeType === 'application/pdf')) {
    return `Read the attached PDF (${names}) carefully and share key findings, metrics, and important details.`;
  }
  if (exts.some((e) => ['ts', 'tsx', 'js', 'jsx', 'py', 'sql', 'json', 'html', 'css'].includes(e))) {
    return `Review the attached code (${names}), explain its behavior, and highlight any issues or improvements.`;
  }
  if (files.some((f) => /^image\//i.test(f.mimeType) || typeof f.previewDataUrl === 'string')) {
    return 'Examine the attached screenshot thoroughly and summarize or answer what is shown.';
  }
  return `Analyze the attached ${names} and extract key details.`;
}

const CHART_PALETTE = ['#2563EB', '#10B981', '#06B6D4', '#7C3AED', '#F59E0B', '#EF4444'];

function normalizeUserEmpKey(empId?: string, docId?: string): string {
  const raw = (empId || docId || '').trim().toLowerCase();
  return raw.replace(/[^a-z0-9._-]/g, '') || 'user';
}

function getUserScopeKey(empId: string, uid?: string | null): string {
  const cleanEmp = normalizeUserEmpKey(empId);
  const cleanUid = (uid || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  return cleanUid ? `${cleanEmp}__${cleanUid}` : cleanEmp;
}

function getHistoryStorageKey(empId: string, uid?: string | null): string {
  return `kj_k2_history_v2_${getUserScopeKey(empId, uid)}`;
}

function getLegacyHistoryStorageKey(empId: string): string {
  return `kj_k2_history_v1_${normalizeUserEmpKey(empId)}`;
}

function getActiveChatStorageKey(empId: string, uid?: string | null): string {
  return `kj_k2_active_chat_v2_${getUserScopeKey(empId, uid)}`;
}

function getDraftPromptStorageKey(empId: string, uid?: string | null): string {
  return `kj_k2_draft_v2_${getUserScopeKey(empId, uid)}`;
}

function belongsToUser(
  session: SavedChatSession,
  empId: string,
  uid?: string | null
): boolean {
  const cleanEmp = normalizeUserEmpKey(empId);
  const cleanUid = (uid || '').trim();
  if (session.ownerEmpId && normalizeUserEmpKey(session.ownerEmpId) !== cleanEmp) {
    return false;
  }
  if (cleanUid && session.ownerUid && session.ownerUid !== cleanUid) {
    return false;
  }
  return true;
}

function loadSavedHistory(empId: string, uid?: string | null): SavedChatSession[] {
  const cleanEmp = normalizeUserEmpKey(empId);
  const cleanUid = (uid || '').trim();
  try {
    const primaryKey = getHistoryStorageKey(cleanEmp, cleanUid);
    let raw = localStorage.getItem(primaryKey);
    if (!raw && cleanUid) {
      // Check empId-only v2 key or legacy v1 key for the same employee and migrate
      raw =
        localStorage.getItem(getHistoryStorageKey(cleanEmp, '')) ||
        localStorage.getItem(getLegacyHistoryStorageKey(cleanEmp));
    } else if (!raw) {
      raw = localStorage.getItem(getLegacyHistoryStorageKey(cleanEmp));
    }
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (s): s is SavedChatSession =>
          !!s &&
          typeof s.id === 'string' &&
          typeof s.title === 'string' &&
          Array.isArray(s.thread) &&
          belongsToUser(s as SavedChatSession, cleanEmp, cleanUid)
      )
      .map((s) => ({
        ...s,
        ownerEmpId: cleanEmp,
        ownerUid: cleanUid || s.ownerUid || '',
      }))
      .sort((a, b) => (b.updatedMillis || 0) - (a.updatedMillis || 0))
      .slice(0, 30);
  } catch {
    return [];
  }
}

function persistSavedHistory(
  empId: string,
  uid: string | null | undefined,
  sessions: SavedChatSession[]
): void {
  const cleanEmp = normalizeUserEmpKey(empId);
  const cleanUid = (uid || '').trim();
  const key = getHistoryStorageKey(cleanEmp, cleanUid);
  const stamped = sessions
    .filter((s) => belongsToUser(s, cleanEmp, cleanUid))
    .slice(0, 30)
    .map((s) => ({
      ...s,
      ownerEmpId: cleanEmp,
      ownerUid: cleanUid || s.ownerUid || '',
    }));
  try {
    localStorage.setItem(key, JSON.stringify(stamped));
  } catch {
    // Strip large inline image strings if storage quota is tight
    try {
      const compact = stamped.slice(0, 15).map((s) => ({
        ...s,
        thread: s.thread.map((t) => ({
          ...t,
          attachmentPreviews: undefined,
          result: t.result
            ? { ...t.result, imageUrl: undefined, fetchedImages: undefined, stitch: undefined }
            : undefined,
        })),
      }));
      localStorage.setItem(key, JSON.stringify(compact));
    } catch {
      // ignore storage quota errors
    }
  }
}

function loadActiveChatId(empId: string, uid?: string | null): string {
  try {
    return localStorage.getItem(getActiveChatStorageKey(empId, uid)) || '';
  } catch {
    return '';
  }
}

function persistActiveChatId(empId: string, uid: string | null | undefined, chatId: string): void {
  try {
    const key = getActiveChatStorageKey(empId, uid);
    if (chatId) {
      localStorage.setItem(key, chatId);
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    // ignore
  }
}

function loadUserDraftPrompt(empId: string, uid?: string | null): string {
  try {
    return localStorage.getItem(getDraftPromptStorageKey(empId, uid)) || '';
  } catch {
    return '';
  }
}

function persistUserDraftPrompt(
  empId: string,
  uid: string | null | undefined,
  draft: string
): void {
  try {
    const key = getDraftPromptStorageKey(empId, uid);
    if (draft) {
      localStorage.setItem(key, draft);
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    // ignore
  }
}

function toFirestoreConvDocId(uid: string, chatId: string): string {
  const cleanUid = uid.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20) || 'u';
  const cleanChat = chatId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 38) || 'chat';
  return `c_${cleanUid}_${cleanChat}`.slice(0, 64);
}

function serializeThreadForFirestore(thread: AgentThreadItem[]): Record<string, unknown>[] {
  return thread.slice(-60).map((t) => {
    const lightTurn: AgentThreadItem = {
      id: String(t.id || `m_${Date.now()}`).slice(0, 64),
      role: t.role === 'user' ? 'user' : 'assistant',
      createdAt: String(t.createdAt || '').slice(0, 40),
      ...(typeof t.promptText === 'string' ? { promptText: t.promptText.slice(0, 6000) } : {}),
      ...(Array.isArray(t.attachmentNames) && t.attachmentNames.length > 0
        ? {
            attachmentNames: t.attachmentNames
              .slice(0, 10)
              .map((n) => String(n).slice(0, 160)),
          }
        : {}),
      ...(typeof t.error === 'string' && t.error ? { error: t.error.slice(0, 1000) } : {}),
    };

    if (t.result) {
      const r = t.result;
      lightTurn.result = {
        title: String(r.title || '').slice(0, 200),
        reply: String(r.reply || '').slice(0, 10000),
        artifactType: r.artifactType || 'text',
        ...(typeof r.imageUrl === 'string' && /^https?:\/\//i.test(r.imageUrl)
          ? { imageUrl: r.imageUrl.slice(0, 1500) }
          : {}),
        ...(Array.isArray(r.fetchedImages) && r.fetchedImages.length > 0
          ? {
              fetchedImages: r.fetchedImages
                .filter((img) => /^https?:\/\//i.test(img.imageUrl || ''))
                .slice(0, 6)
                .map((img) => ({
                  imageUrl: String(img.imageUrl || '').slice(0, 1500),
                  title: String(img.title || '').slice(0, 200),
                  sourceUrl: String(img.sourceUrl || '').slice(0, 1500),
                })),
            }
          : {}),
        ...(r.chart ? { chart: r.chart } : {}),
        ...(r.table
          ? {
              table: {
                title: String(r.table.title || '').slice(0, 200),
                columns: (r.table.columns || []).slice(0, 20).map((c) => String(c).slice(0, 120)),
                rows: (r.table.rows || []).slice(0, 80).map((row) =>
                  (Array.isArray(row) ? row : [])
                    .slice(0, 20)
                    .map((cell) => String(cell ?? '').slice(0, 250))
                ),
              },
            }
          : {}),
        ...(Array.isArray(r.checklist) && r.checklist.length > 0
          ? { checklist: r.checklist.slice(0, 30) }
          : {}),
        ...(Array.isArray(r.todoReminders) && r.todoReminders.length > 0
          ? { todoReminders: r.todoReminders.slice(0, 25) }
          : {}),
        ...(Array.isArray(r.generatedFiles) && r.generatedFiles.length > 0
          ? {
              generatedFiles: r.generatedFiles.slice(0, 6).map((f) => ({
                fileName: String(f.fileName || 'file.txt').slice(0, 120),
                language: String(f.language || 'txt').slice(0, 32),
                mimeType: String(f.mimeType || 'text/plain').slice(0, 80),
                content: String(f.content || '').slice(0, 32000),
                ...(f.description ? { description: String(f.description).slice(0, 160) } : {}),
              })),
            }
          : {}),
        ...(Array.isArray(r.sources) && r.sources.length > 0
          ? { sources: r.sources.slice(0, 12) }
          : {}),
        ...(r.stitch ? { stitch: r.stitch } : {}),
      };
    }

    return {
      id: lightTurn.id,
      role: lightTurn.role,
      createdAt: lightTurn.createdAt,
      promptText: (lightTurn.promptText || '').slice(0, 300),
      payloadJson: JSON.stringify(lightTurn),
    };
  });
}

function deserializeThreadFromFirestore(rawMessages: unknown): AgentThreadItem[] {
  if (!Array.isArray(rawMessages)) return [];
  const items: AgentThreadItem[] = [];
  for (const m of rawMessages) {
    if (!m || typeof m !== 'object') continue;
    const rec = m as Record<string, unknown>;
    if (typeof rec.payloadJson === 'string') {
      try {
        const parsed = JSON.parse(rec.payloadJson) as AgentThreadItem;
        if (parsed && typeof parsed.id === 'string' && (parsed.role === 'user' || parsed.role === 'assistant')) {
          items.push(parsed);
          continue;
        }
      } catch {
        // fallback below
      }
    }
    if (typeof rec.id === 'string' && (rec.role === 'user' || rec.role === 'assistant')) {
      items.push({
        id: rec.id,
        role: rec.role,
        promptText: typeof rec.promptText === 'string' ? rec.promptText : undefined,
        createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : '',
      });
    }
  }
  return items;
}

async function syncSessionToFirestore(
  empId: string,
  uid: string | null | undefined,
  session: SavedChatSession
): Promise<void> {
  const cleanUid = (uid || auth.currentUser?.uid || '').trim();
  if (!cleanUid || session.thread.length === 0) return;
  const cleanEmp = normalizeUserEmpKey(empId).slice(0, 32);
  const convId = toFirestoreConvDocId(cleanUid, session.id);
  const safeTitle = (session.title || 'Chat session').trim().slice(0, 160) || 'Chat session';
  const safeMessages = serializeThreadForFirestore(session.thread);
  const ref = doc(db, 'aiConversations', convId);

  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      await updateDoc(ref, {
        title: safeTitle,
        messages: safeMessages,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        convId,
        ownerUid: cleanUid,
        empId: cleanEmp,
        title: safeTitle,
        messages: safeMessages,
        orgId: 'kejmin',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch {
    // Local per-user storage remains authoritative if offline
  }
}

async function deleteSessionFromFirestore(
  uid: string | null | undefined,
  chatId: string
): Promise<void> {
  const cleanUid = (uid || auth.currentUser?.uid || '').trim();
  if (!cleanUid || !chatId) return;
  const convId = toFirestoreConvDocId(cleanUid, chatId);
  try {
    await deleteDoc(doc(db, 'aiConversations', convId));
  } catch {
    // ignore
  }
}

async function fetchUserSessionsFromFirestore(
  empId: string,
  uid: string | null | undefined
): Promise<SavedChatSession[]> {
  const cleanUid = (uid || auth.currentUser?.uid || '').trim();
  if (!cleanUid) return [];
  const cleanEmp = normalizeUserEmpKey(empId);
  const prefix = `c_${cleanUid.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20) || 'u'}_`;

  try {
    const q = query(
      collection(db, 'aiConversations'),
      where('ownerUid', '==', cleanUid),
      where('orgId', '==', 'kejmin'),
      limit(30)
    );
    const snap = await getDocs(q);
    const sessions: SavedChatSession[] = [];
    snap.forEach((docSnap) => {
      const data = docSnap.data();
      if (!data || data.ownerUid !== cleanUid) return;
      const docEmp = normalizeUserEmpKey(typeof data.empId === 'string' ? data.empId : '');
      if (docEmp && docEmp !== cleanEmp) return;
      const convId = String(data.convId || docSnap.id);
      const originalChatId = convId.startsWith(prefix) ? convId.slice(prefix.length) : convId;
      const thread = deserializeThreadFromFirestore(data.messages);
      if (thread.length === 0) return;
      const updatedTs = data.updatedAt as Timestamp | undefined;
      const updatedMillis =
        updatedTs && typeof updatedTs.toMillis === 'function'
          ? updatedTs.toMillis()
          : Date.now();
      const updatedAt = new Date(updatedMillis).toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
      sessions.push({
        id: originalChatId,
        title: String(data.title || 'Chat session'),
        updatedAt,
        updatedMillis,
        thread,
        ownerEmpId: cleanEmp,
        ownerUid: cleanUid,
      });
    });
    return sessions.sort((a, b) => b.updatedMillis - a.updatedMillis);
  } catch {
    return [];
  }
}

function mergeUserSessions(
  localSessions: SavedChatSession[],
  cloudSessions: SavedChatSession[],
  empId: string,
  uid?: string | null
): SavedChatSession[] {
  const cleanEmp = normalizeUserEmpKey(empId);
  const cleanUid = (uid || '').trim();
  const byId = new Map<string, SavedChatSession>();

  for (const s of cloudSessions) {
    if (!belongsToUser(s, cleanEmp, cleanUid)) continue;
    byId.set(s.id, s);
  }

  for (const local of localSessions) {
    if (!belongsToUser(local, cleanEmp, cleanUid)) continue;
    const existingCloud = byId.get(local.id);
    if (!existingCloud) {
      byId.set(local.id, local);
    } else if (
      local.thread.length >= existingCloud.thread.length ||
      (local.updatedMillis || 0) >= (existingCloud.updatedMillis || 0)
    ) {
      // Local has full inline image previews and latest turns
      byId.set(local.id, local);
    } else {
      byId.set(local.id, existingCloud);
    }
  }

  return Array.from(byId.values())
    .sort((a, b) => (b.updatedMillis || 0) - (a.updatedMillis || 0))
    .slice(0, 30);
}

async function persistTodoRemindersToFirestore(
  items: AgentTodoReminderItem[],
  me: DirectoryEntry
): Promise<AgentTodoReminderItem[]> {
  const uid = auth.currentUser?.uid;
  const empId = (me.empId || me.docId || 'user').trim().slice(0, 32) || 'user';
  const employeeName = (me.name || me.empId || 'Employee').trim().slice(0, 100) || 'Employee';
  const validColors = new Set(['yellow', 'blue', 'green', 'pink']);
  const updated: AgentTodoReminderItem[] = [];

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(item.date) ? item.date : todayStr();
    const safeColor = (
      validColors.has(item.color) ? item.color : item.kind === 'reminder' ? 'pink' : 'blue'
    ) as 'yellow' | 'blue' | 'green' | 'pink';
    const rawTodoId =
      item.firestoreTodoId ||
      `td_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`.slice(0, 60);
    const fullText = `${item.time ? `[${item.time}] ` : ''}${item.text}`.trim().slice(0, 240);

    if (uid && fullText) {
      try {
        await setDoc(doc(db, 'calendarTodos', rawTodoId), {
          todoId: rawTodoId,
          empId,
          employeeName,
          date: safeDate,
          text: fullText,
          done: Boolean(item.done),
          color: safeColor,
          actorUid: uid,
          orgId: 'kejmin',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });

        if (item.kind === 'reminder') {
          const notifId = `rem_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`.slice(
            0,
            60
          );
          await setDoc(doc(db, 'notifications', notifId), {
            notifId,
            recipientName: employeeName,
            title: `Reminder (${safeDate}${item.time ? ` · ${item.time}` : ''})`.slice(0, 160),
            message: item.text.trim().slice(0, 400),
            type: 'reminder',
            taskId: '',
            read: false,
            actorUid: uid,
            orgId: 'kejmin',
            createdAt: serverTimestamp(),
          });
        }
      } catch {
        // Ignore Firestore rule/network edge errors so chat still renders smoothly
      }
    }

    updated.push({
      ...item,
      date: safeDate,
      color: safeColor,
      firestoreTodoId: rawTodoId,
      done: Boolean(item.done),
    });
  }

  return updated;
}

function generateIcsCalendarContent(
  items: AgentTodoReminderItem[],
  title: string,
  ownerName: string
): string {
  const nowStamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const events = items.map((item, idx) => {
    const cleanDate = (item.date || todayStr()).replace(/-/g, '');
    let dtStart = `${cleanDate}T090000`;
    let dtEnd = `${cleanDate}T093000`;
    if (item.time) {
      const m = item.time.match(/(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?/i);
      if (m) {
        let hr = Number(m[1]);
        const min = Number(m[2] || '0');
        const ampm = (m[3] || '').toUpperCase();
        if (ampm === 'PM' && hr < 12) hr += 12;
        if (ampm === 'AM' && hr === 12) hr = 0;
        const hh = String(Math.min(23, Math.max(0, hr))).padStart(2, '0');
        const mm = String(Math.min(59, Math.max(0, min))).padStart(2, '0');
        const endMinTotal = hr * 60 + min + 30;
        const endHr = String(Math.min(23, Math.floor(endMinTotal / 60))).padStart(2, '0');
        const endMm = String(endMinTotal % 60).padStart(2, '0');
        dtStart = `${cleanDate}T${hh}${mm}00`;
        dtEnd = `${cleanDate}T${endHr}${endMm}00`;
      }
    }
    const summary = `${item.kind === 'reminder' ? 'Reminder: ' : 'To-Do: '}${item.text}`
      .replace(/[\r\n,;]/g, ' ')
      .slice(0, 180);
    return [
      'BEGIN:VEVENT',
      `UID:k2-${Date.now()}-${idx}@kejmin.ops`,
      `DTSTAMP:${nowStamp}`,
      `DTSTART:${dtStart}`,
      `DTEND:${dtEnd}`,
      `SUMMARY:${summary}`,
      `DESCRIPTION:Assigned to ${ownerName} (${item.priority || 'Medium'} priority) via Krishna 2.0`,
      'BEGIN:VALARM',
      'TRIGGER:-PT15M',
      'ACTION:DISPLAY',
      `DESCRIPTION:${summary}`,
      'END:VALARM',
      'END:VEVENT',
    ].join('\r\n');
  });

  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//KEJMIN OPS//Krishna 2.0 Reminders//EN',
    'CALSCALE:GREGORIAN',
    `X-WR-CALNAME:${(title || 'Krishna 2.0 Reminders').replace(/[\r\n]/g, ' ')}`,
    ...events,
    'END:VCALENDAR',
  ].join('\r\n');
}

function sanitizeFileSlug(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'krishna-output'
  );
}

function escapeCsvCell(val: string | number | undefined): string {
  const s = String(val ?? '');
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function downloadBlob(content: string, filename: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function downloadDataUrl(dataUrl: string, filename: string): void {
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function dataUrlToBlob(dataUrl: string): Blob | null {
  try {
    const comma = dataUrl.indexOf(',');
    if (comma < 0) return null;
    const header = dataUrl.slice(0, comma);
    const base64 = dataUrl.slice(comma + 1);
    const mimeMatch = header.match(/data:([^;]+)/i);
    const mime = mimeMatch ? mimeMatch[1] : 'image/png';
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mime });
  } catch {
    return null;
  }
}

async function convertDataUrlToPngBlob(dataUrl: string): Promise<Blob | null> {
  const rawBlob = dataUrlToBlob(dataUrl);
  if (rawBlob && rawBlob.type === 'image/png') return rawBlob;
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth || 512;
        canvas.height = img.naturalHeight || 512;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(rawBlob);
          return;
        }
        ctx.drawImage(img, 0, 0);
        canvas.toBlob((pngBlob) => resolve(pngBlob || rawBlob), 'image/png');
      } catch {
        resolve(rawBlob);
      }
    };
    img.onerror = () => resolve(rawBlob);
    img.src = dataUrl;
  });
}

async function copyImageToClipboard(dataUrl: string, onToast: (msg: string) => void): Promise<void> {
  try {
    const pngBlob = await convertDataUrlToPngBlob(dataUrl);
    if (pngBlob && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
      onToast('Image copied to clipboard');
      return;
    }
    onToast('Image copy is not supported in this browser — use Download');
  } catch {
    onToast('Could not copy image to clipboard');
  }
}

async function shareImageItem(
  dataUrl: string,
  title: string,
  sourceUrl: string | undefined,
  onToast: (msg: string) => void
): Promise<void> {
  const safeSource = sourceUrl && /^https?:\/\/[^\s]+$/i.test(sourceUrl) ? sourceUrl : '';
  const blob = dataUrlToBlob(dataUrl);
  if (blob && typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    const ext = blob.type.includes('png')
      ? 'png'
      : blob.type.includes('webp')
      ? 'webp'
      : 'jpg';
    const file = new File([blob], `${sanitizeFileSlug(title || 'image')}.${ext}`, {
      type: blob.type || 'image/jpeg',
    });
    try {
      if (!navigator.canShare || navigator.canShare({ files: [file] })) {
        await navigator.share({
          files: [file],
          title: title || 'Shared Image',
          text: safeSource ? `${title} (${safeSource})` : title,
        });
        onToast('Image shared');
        return;
      }
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
    }
    try {
      await navigator.share({
        title: title || 'Shared Image',
        text: title || 'Shared from Krishna 2.0',
        ...(safeSource ? { url: safeSource } : {}),
      });
      onToast('Shared');
      return;
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
    }
  }

  if (safeSource && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(safeSource);
      onToast('Image source link copied to clipboard');
      return;
    } catch {
      // fall through to image clipboard copy
    }
  }
  await copyImageToClipboard(dataUrl, onToast);
}

function formatChartNumber(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (Math.abs(n) >= 1000) return n.toLocaleString(undefined, { maximumFractionDigits: 1 });
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, '');
}

async function readFileAsBase64(file: File | Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = typeof reader.result === 'string' ? reader.result : '';
      const idx = res.indexOf(',');
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(new Error('Could not read file'));
    reader.readAsDataURL(file);
  });
}

async function prepareAttachment(file: File): Promise<AgentAttachmentPayload> {
  const name = file.name || 'file';
  const ext = name.includes('.') ? name.split('.').pop()?.toLowerCase() || '' : '';
  const mimeType = file.type || 'application/octet-stream';

  if (
    /^(image\/(png|jpeg|jpg|webp|gif)|application\/pdf)$/i.test(mimeType) ||
    ['png', 'jpg', 'jpeg', 'webp', 'gif', 'pdf'].includes(ext)
  ) {
    const inferredMime =
      mimeType && mimeType !== 'application/octet-stream'
        ? mimeType
        : ext === 'pdf'
        ? 'application/pdf'
        : ext === 'png'
        ? 'image/png'
        : ext === 'webp'
        ? 'image/webp'
        : 'image/jpeg';
    const base64Data = await readFileAsBase64(file);
    const isImg = /^image\//i.test(inferredMime);
    return {
      name,
      mimeType: inferredMime,
      sizeBytes: file.size,
      base64Data,
      ...(isImg ? { previewDataUrl: `data:${inferredMime};base64,${base64Data}` } : {}),
    };
  }

  if (['xlsx', 'xls', 'xlsm', 'xlsb'].includes(ext)) {
    const buf = await file.arrayBuffer();
    const wb = XLSX.read(buf, { type: 'array' });
    const sheetsText = wb.SheetNames.slice(0, 4)
      .map((sheetName) => {
        const ws = wb.Sheets[sheetName];
        const csv = XLSX.utils.sheet_to_csv(ws);
        return `Sheet: ${sheetName}\n${csv}`;
      })
      .join('\n\n')
      .slice(0, 28000);
    return {
      name,
      mimeType: 'text/csv',
      sizeBytes: file.size,
      textContent: sheetsText,
    };
  }

  const textContent = (await file.text()).slice(0, 28000);
  return {
    name,
    mimeType: mimeType || 'text/plain',
    sizeBytes: file.size,
    textContent,
  };
}

function speakWithVoice(text: string, profile: VoiceProfile, muted: boolean): void {
  if (muted || typeof window === 'undefined' || !('speechSynthesis' in window)) return;
  const clean = text.replace(/\s+/g, ' ').trim().slice(0, 600);
  if (!clean) return;
  try {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(clean);
    const voices = window.speechSynthesis.getVoices();
    const wantsMale = profile.startsWith('Male');
    const wantsHard = profile.endsWith('Hard');

    if (voices.length > 0) {
      const english = voices.filter((v) => /^en/i.test(v.lang));
      const pool = english.length > 0 ? english : voices;
      const matched = pool.find((v) =>
        wantsMale
          ? /\b(male|david|mark|daniel|alex|google uk english male|rishi)\b/i.test(v.name)
          : /\b(female|samantha|victoria|karen|zira|susan|google uk english female|veena)\b/i.test(
              v.name
            )
      );
      if (matched) utter.voice = matched;
    }

    utter.pitch = wantsMale ? (wantsHard ? 0.85 : 0.95) : wantsHard ? 1.05 : 1.18;
    utter.rate = wantsHard ? 1.08 : 0.96;
    window.speechSynthesis.speak(utter);
  } catch {
    // Ignore speech synthesis browser restrictions
  }
}

const ChartOutputCard: React.FC<{
  chart: AgentChartSpec;
  onToast: (msg: string) => void;
}> = ({ chart, onToast }) => {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const items = chart.items.slice(0, 14);
  const hasSecondary = items.some((pt) => typeof pt.secondaryValue === 'number');
  const maxVal = useMemo(() => {
    let m = 0;
    for (const it of items) {
      if (it.value > m) m = it.value;
      if (typeof it.secondaryValue === 'number' && it.secondaryValue > m) m = it.secondaryValue;
    }
    return m > 0 ? m : 1;
  }, [items]);

  const totalPrimary = useMemo(
    () => items.reduce((acc, it) => acc + Math.max(0, it.value), 0) || 1,
    [items]
  );

  const handleCsv = () => {
    const header = [
      chart.xAxisLabel || 'Category',
      chart.primaryLabel || 'Value',
      ...(hasSecondary ? [chart.secondaryLabel || 'Comparison'] : []),
    ];
    const lines = [
      header.map(escapeCsvCell).join(','),
      ...items.map((it) =>
        [it.label, it.value, ...(hasSecondary ? [it.secondaryValue ?? ''] : [])]
          .map(escapeCsvCell)
          .join(',')
      ),
    ];
    downloadBlob(lines.join('\n'), `${sanitizeFileSlug(chart.title)}.csv`, 'text/csv;charset=utf-8');
    onToast('Chart CSV downloaded');
  };

  const handleSvg = () => {
    if (!svgRef.current) return;
    const raw = new XMLSerializer().serializeToString(svgRef.current);
    downloadBlob(raw, `${sanitizeFileSlug(chart.title)}.svg`, 'image/svg+xml;charset=utf-8');
    onToast('Chart SVG downloaded');
  };

  return (
    <div className="rounded-2xl border border-slate-200 bg-[#F8FAFC] p-3 dark:border-slate-700 dark:bg-slate-800/60">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
          {chart.title}
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleCsv}
            className="k2-btn rounded-full border border-slate-200 bg-white px-2.5 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200"
          >
            CSV
          </button>
          <button
            type="button"
            onClick={handleSvg}
            className="k2-btn rounded-full border border-slate-200 bg-white px-2.5 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200"
          >
            SVG
          </button>
        </div>
      </div>

      {chart.chartType === 'donut' ? (
        <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[150px_1fr]">
          <svg ref={svgRef} viewBox="0 0 160 160" className="kmpl-svg mx-auto h-36 w-36">
            {(() => {
              const r = 52;
              const circ = 2 * Math.PI * r;
              let offset = 0;
              return items.map((it, idx) => {
                const dash = (Math.max(0, it.value) / totalPrimary) * circ;
                const off = offset;
                offset += dash;
                return (
                  <circle
                    key={`${it.label}-${idx}`}
                    cx="80"
                    cy="80"
                    r={r}
                    fill="none"
                    stroke={CHART_PALETTE[idx % CHART_PALETTE.length]}
                    strokeWidth="18"
                    strokeDasharray={`${dash} ${circ - dash}`}
                    strokeDashoffset={-off}
                    transform="rotate(-90 80 80)"
                  />
                );
              });
            })()}
            <text
              x="80"
              y="84"
              textAnchor="middle"
              className="fill-slate-900 text-sm font-bold tabular-nums dark:fill-white"
            >
              {formatChartNumber(totalPrimary)}
            </text>
          </svg>
          <div className="grid grid-cols-1 gap-1 text-[11px] sm:grid-cols-2">
            {items.map((it, idx) => (
              <div key={`${it.label}-${idx}`} className="flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span
                    className="h-2.5 w-2.5 shrink-0 rounded-full"
                    style={{ backgroundColor: CHART_PALETTE[idx % CHART_PALETTE.length] }}
                  />
                  <span className="truncate text-slate-700 dark:text-slate-300">{it.label}</span>
                </span>
                <span className="shrink-0 font-semibold tabular-nums text-slate-900 dark:text-white">
                  {formatChartNumber(it.value)}
                  {chart.unit ? ` ${chart.unit}` : ''}
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : chart.chartType === 'line' ? (
        <svg ref={svgRef} viewBox="0 0 440 155" className="kmpl-svg h-36 w-full">
          <line x1="24" y1="120" x2="420" y2="120" stroke="#CBD5E1" />
          {(() => {
            const span = items.length > 1 ? 372 / (items.length - 1) : 0;
            const pts = items
              .map((it, i) => {
                const x = items.length === 1 ? 220 : 36 + i * span;
                const y = 120 - (Math.max(0, it.value) / maxVal) * 95;
                return `${x},${y}`;
              })
              .join(' ');
            return (
              <>
                {items.length > 1 && (
                  <polyline
                    fill="none"
                    stroke="#2563EB"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    points={pts}
                  />
                )}
                {items.map((it, i) => {
                  const x = items.length === 1 ? 220 : 36 + i * span;
                  const y = 120 - (Math.max(0, it.value) / maxVal) * 95;
                  const lbl = it.label.length > 8 ? `${it.label.slice(0, 7)}…` : it.label;
                  return (
                    <g key={`${it.label}-${i}`}>
                      <circle cx={x} cy={y} r="4" fill="#2563EB" stroke="#fff" strokeWidth="1.5" />
                      <text
                        x={x}
                        y={Math.max(12, y - 7)}
                        textAnchor="middle"
                        fontSize="10"
                        fill="#1E293B"
                      >
                        {formatChartNumber(it.value)}
                      </text>
                      <text x={x} y="138" textAnchor="middle" fontSize="10" fill="#475569">
                        {lbl}
                      </text>
                    </g>
                  );
                })}
              </>
            );
          })()}
        </svg>
      ) : (
        <svg ref={svgRef} viewBox="0 0 440 155" className="kmpl-svg h-36 w-full">
          <line x1="20" y1="120" x2="420" y2="120" stroke="#CBD5E1" />
          {items.map((it, i) => {
            const slot = 392 / Math.max(items.length, 1);
            const center = 24 + slot * i + slot / 2;
            const w = hasSecondary ? Math.min(20, slot * 0.34) : Math.min(28, slot * 0.56);
            const h1 = (Math.max(0, it.value) / maxVal) * 96;
            const y1 = 120 - h1;
            const x1 = hasSecondary ? center - w - 2 : center - w / 2;
            const h2 =
              typeof it.secondaryValue === 'number'
                ? (Math.max(0, it.secondaryValue) / maxVal) * 96
                : 0;
            const y2 = 120 - h2;
            const x2 = center + 2;
            const lbl = it.label.length > 9 ? `${it.label.slice(0, 8)}…` : it.label;
            return (
              <g key={`${it.label}-${i}`}>
                <rect x={x1} y={y1} width={w} height={Math.max(2, h1)} rx="4" fill="#2563EB" />
                <text
                  x={x1 + w / 2}
                  y={Math.max(12, y1 - 4)}
                  textAnchor="middle"
                  fontSize="9.5"
                  fill="#1E293B"
                >
                  {formatChartNumber(it.value)}
                </text>
                {hasSecondary && typeof it.secondaryValue === 'number' && (
                  <rect x={x2} y={y2} width={w} height={Math.max(2, h2)} rx="4" fill="#10B981" />
                )}
                <text x={center} y="138" textAnchor="middle" fontSize="10" fill="#475569">
                  {lbl}
                </text>
              </g>
            );
          })}
        </svg>
      )}
    </div>
  );
};

const TableOutputCard: React.FC<{
  table: AgentTableSpec;
  fallbackTitle: string;
  onToast: (msg: string) => void;
}> = ({ table, fallbackTitle, onToast }) => {
  const handleExcel = () => {
    const aoa = [table.columns, ...table.rows];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
    XLSX.writeFile(wb, `${sanitizeFileSlug(table.title || fallbackTitle)}.xlsx`);
    onToast('Excel file downloaded');
  };

  const handleCsv = () => {
    const lines = [
      table.columns.map(escapeCsvCell).join(','),
      ...table.rows.map((r) => r.map(escapeCsvCell).join(',')),
    ];
    downloadBlob(
      lines.join('\n'),
      `${sanitizeFileSlug(table.title || fallbackTitle)}.csv`,
      'text/csv;charset=utf-8'
    );
    onToast('CSV downloaded');
  };

  return (
    <div className="rounded-2xl border border-slate-200 bg-[#F8FAFC] p-3 dark:border-slate-700 dark:bg-slate-800/60">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
          {table.title || fallbackTitle}
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleExcel}
            className="k2-btn rounded-full bg-blue-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-blue-700"
          >
            Download Excel
          </button>
          <button
            type="button"
            onClick={handleCsv}
            className="k2-btn rounded-full border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200"
          >
            CSV
          </button>
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[360px] border-collapse text-left text-[11px]">
          <thead>
            <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-700 dark:text-slate-400">
              {table.columns.map((c, idx) => (
                <th key={`${c}-${idx}`} className="px-2 py-1.5 font-semibold">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((r, rIdx) => (
              <tr
                key={rIdx}
                className="border-b border-slate-200/60 last:border-b-0 dark:border-slate-700/60"
              >
                {table.columns.map((_, cIdx) => (
                  <td
                    key={cIdx}
                    className="px-2 py-1.5 text-slate-800 tabular-nums dark:text-slate-200"
                  >
                    {r[cIdx] ?? ''}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

const StitchOutputCard: React.FC<{
  stitch: AgentStitchDesignSpec;
  onToast: (msg: string) => void;
}> = ({ stitch, onToast }) => {
  const [screenIdx, setScreenIdx] = useState(0);
  const [viewport, setViewport] = useState<'web' | 'mobile'>(stitch.platform || 'web');
  const [activeTab, setActiveTab] = useState<'preview' | 'html' | 'react' | 'design'>('preview');

  const safeIdx = screenIdx < stitch.screens.length ? screenIdx : 0;
  const activeScreen = stitch.screens[safeIdx] || stitch.screens[0];
  if (!activeScreen) return null;

  const activeCodeText =
    activeTab === 'html'
      ? activeScreen.html
      : activeTab === 'react'
      ? activeScreen.reactCode || '// React TSX code was not returned for this screen.'
      : activeTab === 'design'
      ? stitch.designMd
      : activeScreen.html;

  const handleCopyActive = async () => {
    try {
      await navigator.clipboard.writeText(activeCodeText);
      onToast(
        activeTab === 'react'
          ? 'React TSX copied'
          : activeTab === 'design'
          ? 'DESIGN.md copied'
          : 'HTML code copied'
      );
    } catch {
      onToast('Copy failed');
    }
  };

  const handleDownloadHtml = () => {
    downloadBlob(
      activeScreen.html,
      `${sanitizeFileSlug(`${stitch.appName}-${activeScreen.name}`)}.html`,
      'text/html;charset=utf-8'
    );
    onToast('HTML file downloaded');
  };

  const handleDownloadDesignMd = () => {
    downloadBlob(
      stitch.designMd,
      `${sanitizeFileSlug(stitch.appName)}-DESIGN.md`,
      'text/markdown;charset=utf-8'
    );
    onToast('DESIGN.md downloaded');
  };

  return (
    <div className="space-y-3 rounded-2xl border border-slate-200 bg-[#F8FAFC] p-3.5 dark:border-slate-700 dark:bg-slate-800/60">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-bold text-slate-900 dark:text-white">
              {stitch.appName}
            </span>
            <span className="rounded bg-blue-50 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-blue-700 dark:bg-blue-950/60 dark:text-blue-300">
              Stitch {stitch.platform}
            </span>
            {stitch.fonts.length > 0 && (
              <span className="text-[10px] text-slate-500 dark:text-slate-400">
                {stitch.fonts.join(' · ')}
              </span>
            )}
          </div>
          <p className="m-0 text-[11px] text-slate-600 dark:text-slate-300">
            {stitch.styleSummary}
          </p>
        </div>

        <div className="flex items-center gap-1">
          {stitch.palette.map((hex) => (
            <span
              key={hex}
              title={hex}
              className="h-4 w-4 rounded border border-slate-300 dark:border-slate-600"
              style={{ backgroundColor: hex }}
            />
          ))}
        </div>
      </div>

      {/* Screen & View Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-y border-slate-200 py-2 dark:border-slate-700">
        <div className="flex flex-wrap items-center gap-1.5">
          {stitch.screens.map((sc, idx) => (
            <button
              key={`${sc.name}-${idx}`}
              type="button"
              onClick={() => setScreenIdx(idx)}
              className={`k2-btn rounded-full px-3 py-1 text-[11px] font-semibold transition ${
                safeIdx === idx
                  ? 'bg-blue-600 text-white'
                  : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-200'
              }`}
            >
              {sc.name}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {activeTab === 'preview' && (
            <div className="inline-flex rounded-full border border-slate-200 bg-white p-0.5 dark:border-slate-600 dark:bg-slate-900">
              <button
                type="button"
                onClick={() => setViewport('web')}
                className={`k2-btn rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${
                  viewport === 'web'
                    ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                    : 'text-slate-600 dark:text-slate-300'
                }`}
              >
                Desktop
              </button>
              <button
                type="button"
                onClick={() => setViewport('mobile')}
                className={`k2-btn rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${
                  viewport === 'mobile'
                    ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                    : 'text-slate-600 dark:text-slate-300'
                }`}
              >
                Mobile
              </button>
            </div>
          )}

          {(['preview', 'html', 'react', 'design'] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => setActiveTab(tab)}
              className={`k2-btn rounded-full px-2.5 py-1 text-[10px] font-semibold uppercase ${
                activeTab === tab
                  ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900'
                  : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-200'
              }`}
            >
              {tab === 'design' ? 'DESIGN.md' : tab}
            </button>
          ))}
        </div>
      </div>

      {/* Live Preview or Source Code / Design Spec */}
      {activeTab === 'preview' ? (
        <div className="rounded-xl border border-slate-200 bg-slate-100 p-2 dark:border-slate-700 dark:bg-slate-950">
          <iframe
            title={`${stitch.appName} - ${activeScreen.name}`}
            srcDoc={activeScreen.html}
            sandbox="allow-scripts"
            className={`block bg-white transition-all ${
              viewport === 'mobile'
                ? 'mx-auto h-[540px] w-[375px] max-w-full rounded-[24px] border-4 border-slate-800 shadow-sm'
                : 'h-[460px] w-full rounded-lg border border-slate-200'
            }`}
          />
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-slate-900 text-slate-100 dark:border-slate-700">
          <pre className="max-h-[420px] overflow-auto p-3 font-mono text-[11px] leading-relaxed">
            <code>{activeCodeText}</code>
          </pre>
        </div>
      )}

      {/* Export / Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <span className="text-slate-500 dark:text-slate-400">
          {activeScreen.role} · Reply in chat to refine layout, colors, or screens
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => void handleCopyActive()}
            className="k2-btn rounded-full border border-slate-200 bg-white px-3 py-1 font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-200"
          >
            {activeTab === 'react'
              ? 'Copy React'
              : activeTab === 'design'
              ? 'Copy DESIGN.md'
              : 'Copy HTML'}
          </button>
          <button
            type="button"
            onClick={handleDownloadDesignMd}
            className="k2-btn rounded-full border border-slate-200 bg-white px-3 py-1 font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-200"
          >
            DESIGN.md
          </button>
          <button
            type="button"
            onClick={handleDownloadHtml}
            className="k2-btn rounded-full bg-blue-600 px-3 py-1 font-semibold text-white hover:bg-blue-700"
          >
            Download HTML
          </button>
        </div>
      </div>
    </div>
  );
};

function isSafeHttpUrl(url: string): boolean {
  return /^https?:\/\/[^\s]+$/i.test(url.trim());
}

function renderInlineMarkdown(text: string, keyPrefix: string): React.ReactNode[] {
  const tokenRegex =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>"')\]]+)/g;
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-${idx++}`;

    if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(
        <code
          key={key}
          className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-900 dark:bg-slate-800 dark:text-slate-100"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(
        <strong key={key} className="font-semibold text-slate-900 dark:text-white">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      parts.push(
        <em key={key} className="italic">
          {token.slice(1, -1)}
        </em>
      );
    } else if (token.startsWith('[')) {
      const linkMatch = token.match(/^\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)$/);
      if (linkMatch && isSafeHttpUrl(linkMatch[2])) {
        parts.push(
          <a
            key={key}
            href={linkMatch[2]}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-blue-600 underline decoration-blue-300 underline-offset-2 hover:text-blue-700 dark:text-blue-400"
          >
            {linkMatch[1]}
          </a>
        );
      } else {
        parts.push(token);
      }
    } else if (isSafeHttpUrl(token)) {
      parts.push(
        <a
          key={key}
          href={token}
          target="_blank"
          rel="noopener noreferrer"
          className="break-all font-medium text-blue-600 underline decoration-blue-300 underline-offset-2 hover:text-blue-700 dark:text-blue-400"
        >
          {token}
        </a>
      );
    } else {
      parts.push(token);
    }

    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }

  return parts.length ? parts : [text];
}

function parsePipeRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function isPipeSeparator(line: string): boolean {
  const trimmed = line.trim();
  return /^\|?[\s:-]+\|[\s|:-]*$/.test(trimmed) && trimmed.includes('-');
}

const MarkdownBlockSection: React.FC<{ content: string; baseKey: string }> = ({
  content,
  baseKey,
}) => {
  const lines = content.split(/\r?\n/);
  const nodes: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      nodes.push(
        <hr key={`${baseKey}-hr-${i}`} className="my-2 border-slate-200 dark:border-slate-700" />
      );
      i++;
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const cls =
        level === 1
          ? 'text-sm font-bold text-slate-900 dark:text-white mt-2'
          : level === 2
          ? 'text-[13px] font-semibold text-slate-900 dark:text-white mt-2'
          : 'text-xs font-semibold text-slate-900 dark:text-slate-100 mt-1.5';
      nodes.push(
        <div key={`${baseKey}-h-${i}`} className={cls}>
          {renderInlineMarkdown(headingMatch[2], `${baseKey}-h-${i}`)}
        </div>
      );
      i++;
      continue;
    }

    // Markdown pipe table
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      isPipeSeparator(lines[i + 1])
    ) {
      const headers = parsePipeRow(lines[i]);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|') && !isPipeSeparator(lines[i])) {
        rows.push(parsePipeRow(lines[i]));
        i++;
      }
      nodes.push(
        <div
          key={`${baseKey}-tbl-${i}`}
          className="my-1.5 overflow-x-auto rounded-xl border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900"
        >
          <table className="w-full min-w-[280px] border-collapse text-left text-[11px]">
            <thead>
              <tr className="border-b border-slate-200 bg-[#F8FAFC] text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                {headers.map((h, hIdx) => (
                  <th key={hIdx} className="px-2.5 py-1.5 font-semibold">
                    {renderInlineMarkdown(h, `${baseKey}-th-${i}-${hIdx}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, rIdx) => (
                <tr
                  key={rIdx}
                  className="border-b border-slate-100 last:border-b-0 dark:border-slate-800"
                >
                  {headers.map((_, cIdx) => (
                    <td key={cIdx} className="px-2.5 py-1.5 text-slate-800 dark:text-slate-200">
                      {renderInlineMarkdown(r[cIdx] ?? '', `${baseKey}-td-${i}-${rIdx}-${cIdx}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // Bullet list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*+]\s+/, ''));
        i++;
      }
      nodes.push(
        <ul key={`${baseKey}-ul-${i}`} className="list-disc space-y-1 pl-5">
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineMarkdown(item, `${baseKey}-li-${i}-${idx}`)}</li>
          ))}
        </ul>
      );
      continue;
    }

    // Ordered list
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+[.)]\s+/, ''));
        i++;
      }
      nodes.push(
        <ol key={`${baseKey}-ol-${i}`} className="list-decimal space-y-1 pl-5">
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineMarkdown(item, `${baseKey}-oli-${i}-${idx}`)}</li>
          ))}
        </ol>
      );
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      nodes.push(
        <blockquote
          key={`${baseKey}-bq-${i}`}
          className="border-l-2 border-blue-400 pl-3 text-slate-600 italic dark:border-blue-500 dark:text-slate-300"
        >
          {renderInlineMarkdown(quoteLines.join(' '), `${baseKey}-bqt-${i}`)}
        </blockquote>
      );
      continue;
    }

    // Paragraph (collect contiguous non-empty, non-block lines)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const nextTrim = lines[i].trim();
      if (
        !nextTrim ||
        /^(#{1,4}\s+|[-*+]\s+|\d+[.)]\s+|>\s?|-{3,}|\*{3,}|_{3,})/.test(nextTrim) ||
        (nextTrim.includes('|') && i + 1 < lines.length && isPipeSeparator(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(lines[i]);
      i++;
    }
    nodes.push(
      <p key={`${baseKey}-p-${i}`} className="whitespace-pre-wrap">
        {renderInlineMarkdown(paraLines.join('\n'), `${baseKey}-pt-${i}`)}
      </p>
    );
  }

  return <div className="space-y-1.5">{nodes}</div>;
};

function inferClientFileMeta(
  rawLang: string | undefined,
  code: string,
  explicitFileName?: string,
  fallbackTitle?: string
): {
  language: string;
  ext: string;
  mimeType: string;
  fileName: string;
  isHtmlLike: boolean;
  isSvgLike: boolean;
  isCsvLike: boolean;
  isJsonLike: boolean;
  isMarkdownLike: boolean;
} {
  const cleanCode = (code || '').trim();
  const lang = (rawLang || '').trim().toLowerCase();
  const extFromName =
    explicitFileName && explicitFileName.includes('.')
      ? explicitFileName.split('.').pop()?.toLowerCase() || ''
      : '';

  const effectiveLang = lang && lang !== 'code' ? lang : extFromName;

  let language = effectiveLang || 'txt';
  let ext = 'txt';
  let mimeType = 'text/plain;charset=utf-8';

  if (
    effectiveLang === 'html' ||
    effectiveLang === 'htm' ||
    /<!doctype html>|<html[\s>]|<(div|section|main|header|table|form|button|style|script)[\s>]/i.test(
      cleanCode
    )
  ) {
    language = 'html';
    ext = 'html';
    mimeType = 'text/html;charset=utf-8';
  } else if (effectiveLang === 'svg' || /^<svg[\s>]/i.test(cleanCode)) {
    language = 'svg';
    ext = 'svg';
    mimeType = 'image/svg+xml;charset=utf-8';
  } else if (effectiveLang === 'css' || effectiveLang === 'scss') {
    language = 'css';
    ext = 'css';
    mimeType = 'text/css;charset=utf-8';
  } else if (effectiveLang === 'tsx' || effectiveLang === 'react') {
    language = 'tsx';
    ext = 'tsx';
    mimeType = 'text/typescript;charset=utf-8';
  } else if (effectiveLang === 'ts' || effectiveLang === 'typescript') {
    language = 'typescript';
    ext = 'ts';
    mimeType = 'text/typescript;charset=utf-8';
  } else if (effectiveLang === 'jsx') {
    language = 'jsx';
    ext = 'jsx';
    mimeType = 'text/javascript;charset=utf-8';
  } else if (effectiveLang === 'js' || effectiveLang === 'javascript') {
    language = 'javascript';
    ext = 'js';
    mimeType = 'text/javascript;charset=utf-8';
  } else if (effectiveLang === 'json') {
    language = 'json';
    ext = 'json';
    mimeType = 'application/json;charset=utf-8';
  } else if (effectiveLang === 'csv' || effectiveLang === 'tsv') {
    language = 'csv';
    ext = 'csv';
    mimeType = 'text/csv;charset=utf-8';
  } else if (effectiveLang === 'sql') {
    language = 'sql';
    ext = 'sql';
    mimeType = 'application/sql;charset=utf-8';
  } else if (effectiveLang === 'py' || effectiveLang === 'python') {
    language = 'python';
    ext = 'py';
    mimeType = 'text/x-python;charset=utf-8';
  } else if (effectiveLang === 'xml') {
    language = 'xml';
    ext = 'xml';
    mimeType = 'application/xml;charset=utf-8';
  } else if (effectiveLang === 'yaml' || effectiveLang === 'yml') {
    language = 'yaml';
    ext = 'yaml';
    mimeType = 'text/yaml;charset=utf-8';
  } else if (effectiveLang === 'sh' || effectiveLang === 'bash' || effectiveLang === 'shell') {
    language = 'bash';
    ext = 'sh';
    mimeType = 'text/x-shellscript;charset=utf-8';
  } else if (effectiveLang === 'md' || effectiveLang === 'markdown') {
    language = 'markdown';
    ext = 'md';
    mimeType = 'text/markdown;charset=utf-8';
  }

  const baseSlug = sanitizeFileSlug(fallbackTitle || (language === 'html' ? 'index' : 'compiled-file'));
  const fileName =
    explicitFileName && explicitFileName.trim()
      ? explicitFileName.trim()
      : `${baseSlug}.${ext}`;

  return {
    language,
    ext,
    mimeType,
    fileName,
    isHtmlLike: language === 'html',
    isSvgLike: language === 'svg',
    isCsvLike: language === 'csv',
    isJsonLike: language === 'json',
    isMarkdownLike: language === 'markdown',
  };
}

function buildCompiledHtmlPreviewDoc(rawCode: string, language: string, title: string): string {
  const trimmed = (rawCode || '').trim();
  const safeTitle = (title || 'Compiled File Preview')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  if (language === 'svg' || /^<svg[\s>]/i.test(trimmed)) {
    return [
      '<!DOCTYPE html>',
      '<html lang="en">',
      '<head><meta charset="UTF-8" /><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f8fafc;padding:16px;font-family:system-ui,sans-serif}svg{max-width:100%;max-height:85vh;height:auto}</style></head>',
      `<body>${trimmed}</body>`,
      '</html>',
    ].join('\n');
  }

  if (/<html[\s>]/i.test(trimmed) && /<body[\s>]/i.test(trimmed)) {
    return trimmed;
  }

  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="UTF-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    `  <title>${safeTitle}</title>`,
    '  <script src="https://cdn.tailwindcss.com"></script>',
    '  <style>body{font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;margin:0;padding:16px;background:#ffffff;color:#0f172a}</style>',
    '</head>',
    '<body>',
    trimmed,
    '</body>',
    '</html>',
  ].join('\n');
}

function parseCsvPreviewRows(csvText: string): { columns: string[]; rows: string[][] } | null {
  const lines = (csvText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return null;
  const splitCsvLine = (line: string): string[] => {
    const out: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };
  const columns = splitCsvLine(lines[0]).filter(Boolean);
  if (columns.length === 0) return null;
  const rows = lines.slice(1, 60).map((l) => {
    const cells = splitCsvLine(l);
    return columns.map((_, idx) => cells[idx] ?? '');
  });
  return { columns, rows };
}

const CompiledCodeArtifactCard: React.FC<{
  code: string;
  lang?: string;
  fileName?: string;
  description?: string;
  fallbackTitle?: string;
  onToast: (msg: string) => void;
}> = ({ code, lang, fileName, description, fallbackTitle, onToast }) => {
  const meta = useMemo(
    () => inferClientFileMeta(lang, code, fileName, fallbackTitle),
    [lang, code, fileName, fallbackTitle]
  );

  const canLivePreview =
    meta.isHtmlLike ||
    meta.isSvgLike ||
    meta.isCsvLike ||
    meta.isJsonLike ||
    meta.isMarkdownLike;

  const [activeTab, setActiveTab] = useState<'preview' | 'code' | 'split'>(
    meta.isHtmlLike || meta.isSvgLike ? 'preview' : 'code'
  );
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const compiledContentForDownload = useMemo(() => {
    if (meta.isHtmlLike) {
      return buildCompiledHtmlPreviewDoc(code, meta.language, meta.fileName);
    }
    return code;
  }, [code, meta]);

  const csvTable = useMemo(() => {
    if (meta.isCsvLike) {
      return parseCsvPreviewRows(code);
    }
    if (meta.isJsonLike) {
      try {
        const parsed = JSON.parse(code);
        if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === 'object' && parsed[0] !== null) {
          const cols = Array.from(
            new Set(parsed.slice(0, 20).flatMap((row) => Object.keys(row as Record<string, unknown>)))
          ).slice(0, 14);
          if (cols.length > 0) {
            const rows = parsed.slice(0, 50).map((row) => {
              const r = row as Record<string, unknown>;
              return cols.map((c) => String(r[c] ?? ''));
            });
            return { columns: cols, rows };
          }
        }
      } catch {
        return null;
      }
    }
    return null;
  }, [code, meta.isCsvLike, meta.isJsonLike]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      onToast(`${meta.fileName} code copied`);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      onToast('Copy failed');
    }
  };

  const handleDownload = () => {
    downloadBlob(compiledContentForDownload, meta.fileName, meta.mimeType);
    onToast(`Downloaded ${meta.fileName}`);
  };

  const handleDownloadExcel = () => {
    if (!csvTable) return;
    const aoa = [csvTable.columns, ...csvTable.rows];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Data');
    const xlsxName = meta.fileName.replace(/\.[^.]+$/, '') + '.xlsx';
    XLSX.writeFile(wb, xlsxName);
    onToast(`Downloaded ${xlsxName}`);
  };

  return (
    <div className="overflow-hidden rounded-2xl border border-slate-200/90 bg-white/95 shadow-xs dark:border-slate-700 dark:bg-slate-900/95">
      {/* Gemini-Style Canvas Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/80 bg-slate-100/90 px-3.5 py-2 dark:border-slate-800 dark:bg-slate-950/80">
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-[#2E5A60] text-[10px] font-bold uppercase text-white">
            {meta.ext.slice(0, 4)}
          </span>
          <div className="min-w-0">
            <div className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
              {meta.fileName}
            </div>
            {description && (
              <div className="truncate text-[10px] text-slate-500 dark:text-slate-400">
                {description}
              </div>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {canLivePreview && (
            <div className="inline-flex items-center rounded-full border border-slate-200 bg-white p-0.5 dark:border-slate-700 dark:bg-slate-800">
              <button
                type="button"
                onClick={() => setActiveTab('preview')}
                className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold transition ${
                  activeTab === 'preview'
                    ? 'bg-[#2E5A60] text-white'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-300'
                }`}
              >
                Preview
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('code')}
                className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold transition ${
                  activeTab === 'code'
                    ? 'bg-[#2E5A60] text-white'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-300'
                }`}
              >
                Code
              </button>
              {(meta.isHtmlLike || meta.isSvgLike) && (
                <button
                  type="button"
                  onClick={() => setActiveTab('split')}
                  className={`hidden rounded-full px-2.5 py-0.5 text-[11px] font-semibold transition sm:inline-block ${
                    activeTab === 'split'
                      ? 'bg-[#2E5A60] text-white'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-300'
                  }`}
                >
                  Split
                </button>
              )}
            </div>
          )}

          {(meta.isHtmlLike || meta.isSvgLike) && activeTab !== 'code' && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="k2-btn rounded-full border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              title={expanded ? 'Compact preview' : 'Expand preview'}
            >
              {expanded ? 'Compact' : 'Expand'}
            </button>
          )}

          <button
            type="button"
            onClick={() => void handleCopy()}
            className="k2-btn inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white px-3 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
          >
            <span>{copied ? 'Copied' : 'Copy code'}</span>
          </button>

          {csvTable && (
            <button
              type="button"
              onClick={handleDownloadExcel}
              className="k2-btn inline-flex items-center gap-1 rounded-full border border-emerald-600/30 bg-emerald-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700"
            >
              <span>Excel (.xlsx)</span>
            </button>
          )}

          <button
            type="button"
            onClick={handleDownload}
            className="k2-btn inline-flex items-center gap-1 rounded-full bg-[#2E5A60] px-3 py-1 text-[11px] font-semibold text-white hover:opacity-95"
          >
            <span>Download .{meta.ext}</span>
          </button>
        </div>
      </div>

      {/* Body: Preview, Code, or Split */}
      <div
        className={
          activeTab === 'split'
            ? 'grid grid-cols-1 divide-y divide-slate-200 sm:grid-cols-2 sm:divide-x sm:divide-y-0 dark:divide-slate-800'
            : ''
        }
      >
        {(activeTab === 'preview' || activeTab === 'split') && canLivePreview && (
          <div className="bg-white dark:bg-slate-900">
            {(meta.isHtmlLike || meta.isSvgLike) && (
              <iframe
                title={`Preview ${meta.fileName}`}
                sandbox="allow-scripts"
                srcDoc={compiledContentForDownload}
                className={`w-full border-0 bg-white transition-all ${
                  expanded ? 'h-[540px]' : 'h-[320px]'
                }`}
              />
            )}

            {csvTable && !meta.isHtmlLike && !meta.isSvgLike && (
              <div className="max-h-80 overflow-auto p-3">
                <table className="w-full min-w-[340px] border-collapse text-left text-[11px]">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-600 dark:border-slate-700 dark:text-slate-300">
                      {csvTable.columns.map((c, idx) => (
                        <th key={`${c}-${idx}`} className="px-2.5 py-1.5 font-semibold">
                          {c}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {csvTable.rows.map((r, rIdx) => (
                      <tr
                        key={rIdx}
                        className="border-b border-slate-100 last:border-b-0 dark:border-slate-800"
                      >
                        {csvTable.columns.map((_, cIdx) => (
                          <td
                            key={cIdx}
                            className="px-2.5 py-1.5 text-slate-800 dark:text-slate-200"
                          >
                            {r[cIdx] ?? ''}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {meta.isJsonLike && !csvTable && (
              <pre className="max-h-80 overflow-auto bg-slate-950 p-3 font-mono text-[11px] leading-relaxed text-emerald-300">
                <code>{code}</code>
              </pre>
            )}

            {meta.isMarkdownLike && (
              <div className="max-h-96 overflow-auto p-4 text-xs text-slate-800 dark:text-slate-100">
                <MarkdownBlockSection content={code} baseKey={`md-prev-${meta.fileName}`} />
              </div>
            )}
          </div>
        )}

        {(activeTab === 'code' || activeTab === 'split' || !canLivePreview) && (
          <pre className="max-h-[420px] overflow-auto bg-slate-950 p-3.5 font-mono text-[11px] leading-relaxed text-slate-100">
            <code>{code}</code>
          </pre>
        )}
      </div>
    </div>
  );
};

const TodoReminderOutputCard: React.FC<{
  items: AgentTodoReminderItem[];
  title: string;
  me: DirectoryEntry;
  onToast: (msg: string) => void;
}> = ({ items: initialItems, title, me, onToast }) => {
  const [items, setItems] = useState<AgentTodoReminderItem[]>(initialItems);
  const [newText, setNewText] = useState('');
  const [newDate, setNewDate] = useState(() => todayStr());
  const [newTime, setNewTime] = useState('');
  const [newKind, setNewKind] = useState<'reminder' | 'todo'>('reminder');
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    setItems(initialItems);
  }, [initialItems]);

  const handleToggleDone = async (idx: number) => {
    const target = items[idx];
    if (!target) return;
    const nextDone = !target.done;
    setItems((prev) =>
      prev.map((it, i) => (i === idx ? { ...it, done: nextDone } : it))
    );
    if (target.firestoreTodoId && auth.currentUser?.uid) {
      try {
        await updateDoc(doc(db, 'calendarTodos', target.firestoreTodoId), {
          done: nextDone,
          updatedAt: serverTimestamp(),
        });
      } catch {
        // ignore offline update error
      }
    }
    onToast(nextDone ? 'Marked as completed' : 'Marked as pending');
  };

  const handleQuickAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanText = newText.trim();
    if (!cleanText || adding) return;
    setAdding(true);
    try {
      const freshItem: AgentTodoReminderItem = {
        id: `tr_${Date.now()}`,
        kind: newKind,
        text: cleanText.slice(0, 220),
        date: /^\d{4}-\d{2}-\d{2}$/.test(newDate) ? newDate : todayStr(),
        ...(newTime.trim() ? { time: newTime.trim().slice(0, 24) } : {}),
        color: newKind === 'reminder' ? 'pink' : 'blue',
        priority: 'Medium',
        assignee: me.name || me.empId || 'Employee',
        done: false,
      };
      const [saved] = await persistTodoRemindersToFirestore([freshItem], me);
      setItems((prev) => [...prev, saved || freshItem]);
      setNewText('');
      setNewTime('');
      onToast(
        newKind === 'reminder'
          ? 'Reminder saved to Calendar & Notifications'
          : 'To-Do item saved to Calendar'
      );
    } finally {
      setAdding(false);
    }
  };

  const handleDownloadIcs = () => {
    const ics = generateIcsCalendarContent(
      items,
      title || 'Krishna 2.0 Reminders',
      me.name || me.empId || 'Employee'
    );
    downloadBlob(
      ics,
      `${sanitizeFileSlug(title || 'reminders')}.ics`,
      'text/calendar;charset=utf-8'
    );
    onToast('Calendar invite (.ics) downloaded');
  };

  const handleDownloadCsv = () => {
    const header = ['Type', 'Task / Reminder', 'Date', 'Time', 'Priority', 'Status', 'Owner'];
    const lines = [
      header.map(escapeCsvCell).join(','),
      ...items.map((it) =>
        [
          it.kind === 'reminder' ? 'Reminder' : 'To-Do',
          it.text,
          it.date,
          it.time || '',
          it.priority || 'Medium',
          it.done ? 'Completed' : 'Pending',
          it.assignee || me.name || me.empId || '',
        ]
          .map(escapeCsvCell)
          .join(',')
      ),
    ];
    downloadBlob(
      lines.join('\r\n'),
      `${sanitizeFileSlug(title || 'todo-reminders')}.csv`,
      'text/csv;charset=utf-8'
    );
    onToast('To-Do & Reminders CSV downloaded');
  };

  return (
    <div className="k2-glass space-y-2.5 rounded-2xl p-3.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="inline-flex h-6 w-6 items-center justify-center rounded-lg bg-[#2E5A60] text-white">
            ✓
          </span>
          <div>
            <div className="font-semibold text-slate-900 dark:text-slate-100">
              {title || 'Reminders & To-Do List'}
            </div>
            <div className="text-[10px] text-emerald-700 dark:text-emerald-300">
              Synced directly to your Calendar To-Do List & Reminders
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={handleDownloadIcs}
            className="k2-btn rounded-full bg-[#2E5A60] px-3 py-1 text-[11px] font-semibold text-white hover:opacity-95"
          >
            Calendar (.ics)
          </button>
          <button
            type="button"
            onClick={handleDownloadCsv}
            className="k2-btn rounded-full border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
          >
            Download CSV
          </button>
        </div>
      </div>

      <div className="space-y-1.5">
        {items.map((item, idx) => (
          <div
            key={item.id || `${item.text}-${idx}`}
            onClick={() => void handleToggleDone(idx)}
            className={`flex cursor-pointer items-start justify-between gap-2.5 rounded-xl border px-3 py-2 transition ${
              item.done
                ? 'border-emerald-200/80 bg-emerald-50/60 opacity-75 dark:border-emerald-800/40 dark:bg-emerald-950/30'
                : 'border-white/60 bg-white/75 hover:bg-white dark:border-white/10 dark:bg-slate-900/60'
            }`}
          >
            <div className="flex min-w-0 items-start gap-2.5">
              <input
                type="checkbox"
                checked={Boolean(item.done)}
                onChange={() => {}}
                className="mt-0.5 h-4 w-4 rounded accent-[#2E5A60]"
              />
              <div className="min-w-0 space-y-0.5">
                <div
                  className={`font-medium text-slate-900 dark:text-slate-100 ${
                    item.done ? 'line-through opacity-75' : ''
                  }`}
                >
                  {item.text}
                </div>
                <div className="flex flex-wrap items-center gap-2 text-[10px] text-slate-500 dark:text-slate-400">
                  <span
                    className={`rounded-full px-2 py-0.2 font-semibold uppercase ${
                      item.kind === 'reminder'
                        ? 'bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300'
                        : 'bg-sky-100 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300'
                    }`}
                  >
                    {item.kind === 'reminder' ? 'Reminder' : 'To-Do'}
                  </span>
                  <span>Date: {item.date}</span>
                  {item.time && <span>Time: {item.time}</span>}
                  {item.priority && <span>Priority: {item.priority}</span>}
                </div>
              </div>
            </div>
            <span className="shrink-0 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
              {item.done ? 'Done' : 'Saved'}
            </span>
          </div>
        ))}
      </div>

      {/* Inline Quick Add Form */}
      <form
        onSubmit={(e) => void handleQuickAdd(e)}
        className="flex flex-wrap items-center gap-1.5 pt-1"
      >
        <select
          value={newKind}
          onChange={(e) => setNewKind(e.target.value as 'reminder' | 'todo')}
          className="rounded-xl border border-slate-200 bg-white/90 px-2 py-1.5 text-[11px] font-medium text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
        >
          <option value="reminder">Reminder</option>
          <option value="todo">To-Do</option>
        </select>
        <input
          type="text"
          value={newText}
          onChange={(e) => setNewText(e.target.value)}
          placeholder="Add another reminder or to-do..."
          className="min-w-[160px] flex-1 rounded-xl border border-slate-200 bg-white/90 px-2.5 py-1.5 text-[11px] text-slate-800 placeholder:text-slate-400 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
        />
        <input
          type="date"
          value={newDate}
          onChange={(e) => setNewDate(e.target.value)}
          className="rounded-xl border border-slate-200 bg-white/90 px-2 py-1.5 text-[11px] text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
        />
        <input
          type="text"
          value={newTime}
          onChange={(e) => setNewTime(e.target.value)}
          placeholder="Time (e.g. 4:00 PM)"
          className="w-28 rounded-xl border border-slate-200 bg-white/90 px-2 py-1.5 text-[11px] text-slate-700 placeholder:text-slate-400 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
        />
        <button
          type="submit"
          disabled={adding || !newText.trim()}
          className="k2-btn rounded-xl bg-[#2E5A60] px-3 py-1.5 text-[11px] font-semibold text-white disabled:opacity-40"
        >
          + Save
        </button>
      </form>
    </div>
  );
};

const ReportDownloadShareBar: React.FC<{
  res: AgentRunResult;
  onToast: (msg: string) => void;
}> = ({ res, onToast }) => {
  const baseSlug = sanitizeFileSlug(res.title || 'kejmin-report');
  const htmlFile = (res.generatedFiles || []).find((f) => f.language === 'html');

  const buildReportHtml = (): string => {
    if (htmlFile?.content) return htmlFile.content;
    return buildCompiledHtmlPreviewDoc(
      `<div class="max-w-4xl mx-auto p-6 space-y-4">
        <h1 class="text-2xl font-bold">${(res.title || 'Report').replace(/[<>]/g, '')}</h1>
        <pre class="whitespace-pre-wrap font-sans text-sm leading-relaxed">${(res.reply || '').replace(/[<>]/g, '')}</pre>
      </div>`,
      'html',
      res.title || 'KEJMIN OPS Report'
    );
  };

  const handleDownloadHtml = () => {
    downloadBlob(buildReportHtml(), `${baseSlug}-report.html`, 'text/html;charset=utf-8');
    onToast('Compiled HTML report downloaded');
  };

  const handleDownloadExcel = () => {
    const wb = XLSX.utils.book_new();
    if (res.table && res.table.columns.length > 0) {
      const ws = XLSX.utils.aoa_to_sheet([res.table.columns, ...res.table.rows]);
      XLSX.utils.book_append_sheet(wb, ws, 'Report Data');
    } else {
      const rows = (res.reply || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((line, i) => [i + 1, line.replace(/^#+\s*/, '').replace(/\*\*/g, '')]);
      const ws = XLSX.utils.aoa_to_sheet([['Line', 'Report Content'], ...rows]);
      XLSX.utils.book_append_sheet(wb, ws, 'Report Summary');
    }
    XLSX.writeFile(wb, `${baseSlug}-report.xlsx`);
    onToast('Excel report (.xlsx) downloaded');
  };

  const handleDownloadMarkdown = () => {
    const md = `# ${res.title || 'KEJMIN OPS Report'}\n\n${res.reply || ''}`;
    downloadBlob(md, `${baseSlug}-report.md`, 'text/markdown;charset=utf-8');
    onToast('Markdown report (.md) downloaded');
  };

  const handleShareReport = async () => {
    const shareText = `${res.title || 'KEJMIN OPS Report'}\n\n${res.reply || ''}`;
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        const htmlBlob = new Blob([buildReportHtml()], { type: 'text/html' });
        const file = new File([htmlBlob], `${baseSlug}-report.html`, { type: 'text/html' });
        if (!navigator.canShare || navigator.canShare({ files: [file] })) {
          await navigator.share({
            title: res.title || 'KEJMIN OPS Report',
            text: shareText.slice(0, 600),
            files: [file],
          });
          onToast('Report shared');
          return;
        }
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
      }
      try {
        await navigator.share({
          title: res.title || 'KEJMIN OPS Report',
          text: shareText.slice(0, 2000),
        });
        onToast('Report shared');
        return;
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
      }
    }
    try {
      await navigator.clipboard.writeText(shareText);
      onToast('Report copied to clipboard for sharing');
    } catch {
      onToast('Use Download buttons to share this report');
    }
  };

  return (
    <div className="k2-glass flex flex-wrap items-center justify-between gap-2 rounded-2xl px-3.5 py-2.5 text-xs">
      <div className="flex items-center gap-2">
        <span className="inline-flex h-5 w-5 items-center justify-center rounded-md bg-[#2E5A60] text-[10px] font-bold text-white">
          ⬇
        </span>
        <span className="font-semibold text-slate-900 dark:text-slate-100">
          Report Ready for Download & Share
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={handleDownloadExcel}
          className="k2-btn rounded-full bg-emerald-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700"
        >
          Excel (.xlsx)
        </button>
        <button
          type="button"
          onClick={handleDownloadHtml}
          className="k2-btn rounded-full bg-[#2E5A60] px-3 py-1 text-[11px] font-semibold text-white hover:opacity-95"
        >
          HTML Report (.html)
        </button>
        <button
          type="button"
          onClick={handleDownloadMarkdown}
          className="k2-btn rounded-full border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
        >
          Markdown (.md)
        </button>
        <button
          type="button"
          onClick={() => void handleShareReport()}
          className="k2-btn rounded-full border border-slate-200 bg-white px-3 py-1 text-[11px] font-semibold text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
        >
          Share Report
        </button>
      </div>
    </div>
  );
};

const ActionExecutionCard: React.FC<{
  action: AgentExecutedAction;
  me: DirectoryEntry;
  attendance: AttendanceRecord[];
  onToast: (msg: string) => void;
}> = ({ action, me, attendance, onToast }) => {
  const [busy, setBusy] = useState(false);
  const td = todayStr();
  const myTodayRec = attendance.find(
    (r) => (r.uid === me.empId || r.employeeName === me.name) && r.date === td
  );
  const onBreakNow = myTodayRec?.breaks?.length
    ? myTodayRec.breaks[myTodayRec.breaks.length - 1].endsWith('-')
    : false;

  const isClockedIn = !!(myTodayRec?.in && !myTodayRec.out);

  const handleAction = async (nextType: 'start_break' | 'end_break' | 'clock_in' | 'clock_out') => {
    if (busy) return;
    setBusy(true);
    try {
      if (nextType === 'start_break' || nextType === 'end_break') {
        if (myTodayRec) {
          const res = await toggleBreakToday(myTodayRec, me);
          onToast(res.started ? `Break started at ${res.time}` : `Break ended at ${res.time}`);
        } else {
          const inRes = await clockInToday(me);
          const brkRes = await toggleBreakToday(inRes.record, me);
          onToast(`Clocked in at ${inRes.time} & break started at ${brkRes.time}`);
        }
      } else if (nextType === 'clock_in') {
        const res = await clockInToday(me);
        onToast(`Clocked in at ${res.time}`);
      } else if (nextType === 'clock_out') {
        if (myTodayRec) {
          const liveHours = calcLiveWorkedHours(myTodayRec);
          const res = await clockOutToday(myTodayRec, me, fmtHours(liveHours));
          onToast(`Clocked out at ${res.time}`);
        }
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setBusy(false);
    }
  };

  const getActionTheme = () => {
    switch (action.type) {
      case 'start_break':
        return {
          icon: '☕',
          badge: 'BREAK ACTIVE',
          badgeCls: 'bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300 border-amber-300 dark:border-amber-800',
          title: 'Break Started',
          subtitle: `Recorded in your attendance · Shift timer paused`,
        };
      case 'end_break':
        return {
          icon: '💼',
          badge: 'BREAK ENDED',
          badgeCls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800',
          title: 'Break Ended · Resumed Work',
          subtitle: `Recorded in your attendance · Shift timer active`,
        };
      case 'clock_in':
        return {
          icon: '🟢',
          badge: 'CLOCKED IN',
          badgeCls: 'bg-teal-100 text-teal-800 dark:bg-teal-950/70 dark:text-teal-300 border-teal-300 dark:border-teal-800',
          title: 'Shift Started',
          subtitle: `Clocked in for today · Progress active`,
        };
      case 'clock_out':
        return {
          icon: '🔴',
          badge: 'CLOCKED OUT',
          badgeCls: 'bg-rose-100 text-rose-800 dark:bg-rose-950/70 dark:text-rose-300 border-rose-300 dark:border-rose-800',
          title: 'Shift Completed',
          subtitle: `Finalized for today`,
        };
      case 'create_task':
        return {
          icon: '📋',
          badge: 'TASK CREATED',
          badgeCls: 'bg-blue-100 text-blue-800 dark:bg-blue-950/70 dark:text-blue-300 border-blue-300 dark:border-blue-800',
          title: 'Task Created in Workflow',
          subtitle: (action.details?.title as string) || action.summary,
        };
      default:
        return {
          icon: '⚡',
          badge: 'ACTION PERFORMED',
          badgeCls: 'bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-300 border-slate-300',
          title: action.summary,
          subtitle: 'Operation completed successfully',
        };
    }
  };

  const theme = getActionTheme();

  return (
    <div className="overflow-hidden rounded-2xl border border-slate-200/90 bg-white/95 p-3.5 shadow-xs dark:border-slate-700/80 dark:bg-slate-900/95">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-slate-100 text-base shadow-xs dark:bg-slate-800">
            {theme.icon}
          </span>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-xs font-bold text-slate-900 dark:text-slate-100">
                {theme.title}
              </span>
              <span
                className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold ${theme.badgeCls}`}
              >
                {theme.badge}
              </span>
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              {theme.subtitle} {action.time ? `· ${action.time}` : ''}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {(action.type === 'start_break' || onBreakNow) && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleAction('end_break')}
              className="k2-btn inline-flex items-center gap-1 rounded-full bg-emerald-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700"
            >
              <span>End break now</span>
            </button>
          )}

          {action.type === 'end_break' && isClockedIn && (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleAction('start_break')}
                className="k2-btn inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                <span>Take break</span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleAction('clock_out')}
                className="k2-btn inline-flex items-center gap-1 rounded-full bg-rose-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-rose-700"
              >
                <span>Clock out</span>
              </button>
            </>
          )}

          {action.type === 'clock_in' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleAction('start_break')}
              className="k2-btn inline-flex items-center gap-1 rounded-full bg-amber-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-amber-700"
            >
              <span>Start break</span>
            </button>
          )}

          {action.type === 'clock_out' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleAction('clock_in')}
              className="k2-btn inline-flex items-center gap-1 rounded-full bg-[#2E5A60] px-3 py-1 text-[11px] font-semibold text-white hover:opacity-95"
            >
              <span>Clock in again</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

const MarkdownMessage: React.FC<{
  text: string;
  fallbackTitle?: string;
  onToast: (msg: string) => void;
}> = ({ text, fallbackTitle, onToast }) => {
  const segments = useMemo(() => {
    const rawTrimmed = (text || '').trim();
    // If the reply itself is a standalone raw HTML document without code fences
    if (/<!doctype html>|<html[\s>]/i.test(rawTrimmed) && !rawTrimmed.startsWith('```')) {
      return [{ type: 'code' as const, lang: 'html', content: rawTrimmed }];
    }

    const out: Array<{ type: 'text' | 'code'; content: string; lang?: string }> = [];
    const fenceRegex = /```([a-zA-Z0-9_+-]*)[^\n\r]*\r?\n([\s\S]*?)(?:```|$)/g;
    let last = 0;
    let match: RegExpExecArray | null;

    while ((match = fenceRegex.exec(text)) !== null) {
      if (match.index > last) {
        out.push({ type: 'text', content: text.slice(last, match.index) });
      }
      out.push({
        type: 'code',
        lang: (match[1] || 'code').trim().toLowerCase(),
        content: match[2].replace(/\r?\n$/, ''),
      });
      last = fenceRegex.lastIndex;
    }

    if (last < text.length) {
      out.push({ type: 'text', content: text.slice(last) });
    }
    return out;
  }, [text]);

  return (
    <div className="space-y-2.5">
      {segments.map((seg, idx) =>
        seg.type === 'code' ? (
          <CompiledCodeArtifactCard
            key={`code-${idx}`}
            code={seg.content}
            lang={seg.lang}
            fallbackTitle={fallbackTitle}
            onToast={onToast}
          />
        ) : (
          <MarkdownBlockSection key={`txt-${idx}`} content={seg.content} baseKey={`seg-${idx}`} />
        )
      )}
    </div>
  );
};

export const AgentView: React.FC<AgentViewProps> = ({
  me,
  canSeeAll,
  canAccessMailUpdate,
  directory,
  roles,
  branches,
  locations,
  paths,
  tasks,
  myTasks,
  scoreEvents,
  attendance,
  holidays,
  settings,
  supportTickets,
  sharedFolders,
  sharedFiles,
  calendarTodos,
  notifications,
  whatsappStatus,
  waQueue,
  auditLogs,
  onBack,
  onOpenShareFolder,
  onToast,
  initialPrompt,
  onClearInitialPrompt,
}) => {
  const [subView, setSubView] = useState<'chat' | 'share_folder' | 'history'>('chat');
  const [voiceProfile, setVoiceProfile] = useState<VoiceProfile>('Female • Soft');
  const [isLive, setIsLive] = useState(false);
  const [micMuted, setMicMuted] = useState(false);
  const [listening, setListening] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false);
  const [selectedMode, setSelectedMode] = useState<AgentCreationMode>('auto');
  const userEmpKey = useMemo(
    () => normalizeUserEmpKey(me?.empId, me?.docId),
    [me?.empId, me?.docId]
  );
  const [liveAuthUid, setLiveAuthUid] = useState<string>(() => auth.currentUser?.uid || '');
  useEffect(() => {
    return onAuthStateChanged(auth, (u) => {
      setLiveAuthUid(u?.uid || '');
    });
  }, []);
  const userAuthUid = liveAuthUid || me?.authUid || '';

  const [prompt, setPrompt] = useState<string>(() =>
    loadUserDraftPrompt(normalizeUserEmpKey(me?.empId, me?.docId), auth.currentUser?.uid || me?.authUid)
  );

  useEffect(() => {
    if (initialPrompt && initialPrompt.trim()) {
      setPrompt(initialPrompt.trim());
      onClearInitialPrompt?.();
      window.setTimeout(() => {
        promptInputRef.current?.focus();
      }, 100);
    }
  }, [initialPrompt, onClearInitialPrompt]);
  const [busy, setBusy] = useState(false);
  const [activeChatId, setActiveChatId] = useState<string>(() => {
    const empK = normalizeUserEmpKey(me?.empId, me?.docId);
    const uidK = auth.currentUser?.uid || me?.authUid || '';
    const existing = loadSavedHistory(empK, uidK);
    const savedId = loadActiveChatId(empK, uidK);
    const matched = (savedId && existing.find((s) => s.id === savedId)) || existing[0];
    return matched ? matched.id : savedId || `chat_${Date.now()}`;
  });
  const [thread, setThread] = useState<AgentThreadItem[]>(() => {
    const empK = normalizeUserEmpKey(me?.empId, me?.docId);
    const uidK = auth.currentUser?.uid || me?.authUid || '';
    const existing = loadSavedHistory(empK, uidK);
    const savedId = loadActiveChatId(empK, uidK);
    const matched = (savedId && existing.find((s) => s.id === savedId)) || existing[0];
    return matched ? matched.thread : [];
  });
  const [pendingAttachments, setPendingAttachments] = useState<AgentAttachmentPayload[]>([]);
  const [uploadNotice, setUploadNotice] = useState<string>('');
  const [syncFeed, setSyncFeed] = useState<SyncFeedEntry[]>([]);
  const [savedHistory, setSavedHistory] = useState<SavedChatSession[]>(() =>
    loadSavedHistory(normalizeUserEmpKey(me?.empId, me?.docId), auth.currentUser?.uid || me?.authUid)
  );
  const [mailUpdates, setMailUpdates] = useState<MailUpdateRecord[]>([]);
  const [trainedDocs, setTrainedDocs] = useState<Array<{ name: string; content: string }>>([]);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const promptInputRef = useRef<HTMLInputElement | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const pasteLockRef = useRef(false);

  const displayUserLabel = useMemo(() => {
    const empName = (me?.name || '').trim();
    if (empName) return empName;
    const userId = (me?.empId || me?.docId || auth.currentUser?.uid || '').trim();
    return userId || 'User';
  }, [me?.name, me?.empId, me?.docId]);

  useEffect(() => {
    if (folderInputRef.current) {
      folderInputRef.current.setAttribute('webkitdirectory', '');
      folderInputRef.current.setAttribute('directory', '');
    }
  }, []);

  // Automatically restore the exact chat & history belonging to the logged-in user
  useEffect(() => {
    let cancelled = false;
    const localSessions = loadSavedHistory(userEmpKey, userAuthUid);
    const savedId = loadActiveChatId(userEmpKey, userAuthUid);
    const matchedLocal =
      (savedId && localSessions.find((s) => s.id === savedId)) || localSessions[0] || null;

    setSavedHistory(localSessions);
    setPrompt(loadUserDraftPrompt(userEmpKey, userAuthUid));
    setPendingAttachments([]);
    setUploadNotice('');

    if (matchedLocal) {
      setActiveChatId(matchedLocal.id);
      setThread(matchedLocal.thread);
      persistActiveChatId(userEmpKey, userAuthUid, matchedLocal.id);
      window.setTimeout(() => {
        endRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
      }, 40);
    } else {
      const freshId = savedId || `chat_${Date.now()}`;
      setActiveChatId(freshId);
      setThread([]);
    }

    void fetchUserSessionsFromFirestore(userEmpKey, userAuthUid).then((cloudSessions) => {
      if (cancelled || cloudSessions.length === 0) return;
      const latestLocal = loadSavedHistory(userEmpKey, userAuthUid);
      const merged = mergeUserSessions(latestLocal, cloudSessions, userEmpKey, userAuthUid);
      persistSavedHistory(userEmpKey, userAuthUid, merged);
      setSavedHistory(merged);

      const currentSavedId = loadActiveChatId(userEmpKey, userAuthUid);
      const matchedMerged =
        (currentSavedId && merged.find((s) => s.id === currentSavedId)) || merged[0] || null;
      if (matchedMerged) {
        setActiveChatId(matchedMerged.id);
        setThread((prevThread) =>
          prevThread.length >= matchedMerged.thread.length ? prevThread : matchedMerged.thread
        );
        persistActiveChatId(userEmpKey, userAuthUid, matchedMerged.id);
        window.setTimeout(() => {
          endRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
        }, 40);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [userEmpKey, userAuthUid]);

  useEffect(() => {
    persistUserDraftPrompt(userEmpKey, userAuthUid, prompt);
  }, [userEmpKey, userAuthUid, prompt]);

  useEffect(() => {
    if (!canAccessMailUpdate) {
      setMailUpdates([]);
      return;
    }
    const istToday = getTodayIstDateStr();
    return subscribeDailyMailUpdates(
      istToday,
      (records) => setMailUpdates(records.slice(0, 40)),
      () => {}
    );
  }, [canAccessMailUpdate]);

  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        try {
          window.speechSynthesis.cancel();
        } catch {
          // ignore
        }
      }
    };
  }, []);

  const buildLiveWorkspaceSnapshot = useCallback(() => {
    const today = todayStr();
    const nowTime = new Date().toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });
    const tzName = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local';
    const dayIdx = new Date().getDay();
    const dayName = DAY_NAMES[dayIdx] || '';
    const isWorkingDay = (settings.wd || []).includes(dayIdx);
    const todayHolidays = holidays.filter((h) => h.date === today);

    // 1. Employees Directory
    const activeEmployees = directory.filter((d) => d.active);
    const inactiveEmployees = directory.filter((d) => !d.active);
    const empLines = directory
      .slice(0, 150)
      .map(
        (d) =>
          `- ${d.name} (@${d.empId}) | Role: ${d.role} | Branch: ${d.branch} | Location: ${d.location}${
            d.designation ? ` | Title: ${d.designation}` : ''
          } | Joined: ${d.joinedAt || 'N/A'} | ${d.active ? 'Active' : 'Inactive'}`
      );

    // 2. Live Attendance Breakdown for Today + Recent History
    const todayRecords = attendance.filter((a) => a.date === today);
    const presentNow = todayRecords.filter((a) => a.in && !a.out);
    const clockedOutToday = todayRecords.filter((a) => a.in && a.out);
    const presentEmpIds = new Set(todayRecords.map((a) => a.uid));
    const presentNames = new Set(
      todayRecords.map((a) => a.employeeName.trim().toLowerCase())
    );
    const notCheckedInToday = activeEmployees.filter(
      (e) => !presentEmpIds.has(e.empId) && !presentNames.has(e.name.trim().toLowerCase())
    );

    const presentNowLines = presentNow.map((a) => {
      const breaksCount = Array.isArray(a.breaks) ? a.breaks.length : 0;
      const onBreak = breaksCount % 2 === 1;
      const empMeta = activeEmployees.find(
        (e) => e.empId === a.uid || e.name.toLowerCase() === a.employeeName.toLowerCase()
      );
      return `- ${a.employeeName}${empMeta ? ` (@${empMeta.empId}, ${empMeta.role}, ${empMeta.branch})` : ''} | Clock-in: ${a.in} | Status: ${
        onBreak ? 'On Break' : 'Working / Present'
      } | Location: ${a.location}${breaksCount ? ` | Breaks: ${breaksCount}` : ''}${
        a.note ? ` | Note: ${a.note}` : ''
      }`;
    });

    const clockedOutLines = clockedOutToday.map((a) => {
      const breaksCount = Array.isArray(a.breaks) ? a.breaks.length : 0;
      return `- ${a.employeeName} | In: ${a.in} | Out: ${a.out} | Location: ${a.location}${
        breaksCount ? ` | Breaks: ${breaksCount}` : ''
      }${a.note ? ` | Note: ${a.note}` : ''}`;
    });

    const recentAttLines = [...attendance]
      .sort((a, b) => {
        const dc = (b.date || '').localeCompare(a.date || '');
        if (dc !== 0) return dc;
        return (b.in || '').localeCompare(a.in || '');
      })
      .slice(0, 100)
      .map(
        (a) =>
          `- ${a.date} | ${a.employeeName} | In: ${a.in || '-'} | Out: ${a.out || 'Active'} | Loc: ${a.location}${
            a.note ? ` | Note: ${a.note}` : ''
          }${a.correctedBy ? ` | CorrectedBy: ${a.correctedBy}` : ''}`
      );

    // 3. Tasks & Workflows
    const taskPool = tasks.length > 0 ? tasks : myTasks;
    const openTasks = taskPool.filter((t) => t.status !== 'closed');
    const closedTasks = taskPool.filter((t) => t.status === 'closed');
    const overdueTasks = openTasks.filter((t) => t.dueAt && t.dueAt < today);
    const waitingOnMe = openTasks.filter((t) => t.path[t.stage] === me.name);

    const formatTaskLine = (t: TaskDoc) => {
      const currentOwner =
        t.status === 'closed' ? 'Completed' : t.path[t.stage] || 'Unassigned';
      const overdueFlag = t.status !== 'closed' && t.dueAt && t.dueAt < today ? ' OVERDUE' : '';
      return `- [${t.status.toUpperCase()}${overdueFlag} | ${t.priority}] ${t.title} | Branch: ${t.branch} | Loc: ${t.location} | Due: ${t.dueAt}${
        t.dueTime ? ` ${t.dueTime}` : ''
      }${t.repeatMode === 'daily' ? ' (Daily)' : ''} | Stage ${Math.min(t.stage + 1, Math.max(1, t.path.length))}/${t.path.length} (Owner: ${currentOwner}) | Path: ${t.path.join(' -> ')} | By: ${t.createdBy} | Proofs: ${
        t.proofs?.length || 0
      }${t.lastSendBackReason ? ` | SendBack: ${t.lastSendBackReason}` : ''}`;
    };

    const taskLines = [
      ...openTasks.slice(0, 100).map(formatTaskLine),
      ...closedTasks.slice(0, 40).map(formatTaskLine),
    ];

    const pathLines = paths
      .slice(0, 40)
      .map((p) => `- ${p.name}: ${p.stages.join(' -> ')} (by ${p.createdBy})`);

    // 4. KPI Leaderboard & Score Events
    const kpiTotals = new Map<string, { name: string; points: number; events: number }>();
    for (const emp of activeEmployees) {
      kpiTotals.set(emp.empId, { name: emp.name, points: 0, events: 0 });
    }
    for (const ev of scoreEvents) {
      const existing = kpiTotals.get(ev.uid) || {
        name: ev.employeeName,
        points: 0,
        events: 0,
      };
      existing.points = Math.round((existing.points + (ev.points || 0)) * 10) / 10;
      existing.events += 1;
      kpiTotals.set(ev.uid, existing);
    }
    const kpiBoardLines = Array.from(kpiTotals.values())
      .sort((a, b) => b.points - a.points)
      .map((k, idx) => `- #${idx + 1} ${k.name}: ${k.points} pts (${k.events} events)`);

    const recentScoreLines = [...scoreEvents]
      .sort((a, b) => (b.date || '').localeCompare(a.date || ''))
      .slice(0, 60)
      .map(
        (s) =>
          `- ${s.date} | ${s.employeeName}: ${s.points >= 0 ? '+' : ''}${s.points} pts | ${s.reason}`
      );

    // 5. Support Tickets
    const openTickets = supportTickets.filter((t) => t.status !== 'closed');
    const sortedTickets = [
      ...openTickets,
      ...supportTickets.filter((t) => t.status === 'closed'),
    ];
    const ticketLines = sortedTickets.slice(0, 70).map((t) => {
      const subsDone = (t.subs || []).filter((s) => s.d).length;
      const subsTotal = (t.subs || []).length;
      return `- #${t.ticketNumber} [${t.status.toUpperCase()} | ${t.pri} | ${t.type}] ${t.title} | Assignee: ${
        t.assignee || 'Unassigned'
      } | Reporter: ${t.reporter} | Incident: ${t.incident || 'N/A'}${
        subsTotal ? ` | Subtasks: ${subsDone}/${subsTotal}` : ''
      }${t.desc ? ` | Desc: ${t.desc.replace(/\s+/g, ' ').slice(0, 120)}` : ''}`;
    });

    // 6. Share Folder & Files
    const folderMap = new Map(sharedFolders.map((f) => [f.folderId, f.name]));
    const folderLines = sharedFolders
      .slice(0, 50)
      .map(
        (f) =>
          `- Folder "${f.name}" | Branch: ${f.branch} | Loc: ${f.location} | Scope: ${f.accessScope}${
            f.description ? ` | Desc: ${f.description}` : ''
          }`
      );
    const fileLines = sharedFiles
      .slice(0, 100)
      .map(
        (f) =>
          `- "${f.name}" | Category: ${f.category || 'General'} | Folder: ${
            folderMap.get(f.folderId) || 'Root'
          } | Branch: ${f.branch} | Loc: ${f.location} | ${Math.max(1, Math.round((f.sizeBytes || 0) / 1024))} KB | Uploaded by: ${f.uploadedBy}${
            f.description ? ` | Desc: ${f.description}` : ''
          }`
      );

    // 7. Holidays & Todos & Notifications & Roles & WhatsApp & Mail & Audit Logs
    const holidayLines = holidays
      .slice(0, 40)
      .map((h) => `- ${h.date} | ${h.name} | Location: ${h.location}`);

    const todoLines = calendarTodos
      .slice(0, 50)
      .map(
        (td) =>
          `- ${td.date} | ${td.employeeName} | [${td.done ? 'DONE' : 'OPEN'}] ${td.text}`
      );

    const notifLines = notifications
      .slice(0, 30)
      .map(
        (n) =>
          `- [${n.read ? 'Read' : 'Unread'} | ${n.type}] To: ${n.recipientName} | ${n.title}: ${n.message}`
      );

    const roleLines = roles.map((r) => {
      const permLabels = (r.permissions || [])
        .map((idx) => PERMISSIONS[idx])
        .filter(Boolean)
        .join(', ');
      return `- ${r.name} (Branch scope: ${r.branchScope}, Loc scope: ${r.locationScope}) | Permissions: ${
        permLabels || 'Basic'
      }`;
    });

    const waQueueLines = waQueue
      .slice(0, 25)
      .map(
        (w) =>
          `- [${w.status.toUpperCase()}] To ${w.employeeName} (${w.phone}) | Task: ${w.taskTitle} | Due: ${w.dueDate}${
            w.error ? ` | Error: ${w.error}` : ''
          }`
      );

    const mailLines = mailUpdates
      .slice(0, 25)
      .map(
        (m) =>
          `- [${(m.direction || 'inbound').toUpperCase()}] From: ${m.senderName || m.sender} | Subject: ${m.subject} | At: ${m.receivedAt}${
            m.actionRequired ? ` | Action: ${m.actionRequired}` : ''
          }${m.summary || m.bodySnippet ? ` | Summary: ${(m.summary || m.bodySnippet).replace(/\s+/g, ' ').slice(0, 140)}` : ''}`
      );

    const auditLines = auditLogs
      .slice(0, 40)
      .map(
        (l) =>
          `- [${l.category}] ${l.actor} (@${l.actorUserId}): ${l.action}${
            l.target ? ` (Target: ${l.target})` : ''
          }`
      );

    const trainedLines = trainedDocs.map(
      (td) => `File "${td.name}":\n${td.content.slice(0, 4000)}`
    );

    const summaryLines = [
      `Date: ${today} (${dayName}, ${isWorkingDay ? 'Working Day' : 'Off Day'}${
        todayHolidays.length ? `, Holiday: ${todayHolidays.map((h) => h.name).join(', ')}` : ''
      }) · Time: ${nowTime}`,
      `Employees: ${activeEmployees.length} active, ${inactiveEmployees.length} inactive`,
      `Today Attendance (${today}): ${presentNow.length} currently present/working, ${clockedOutToday.length} clocked out, ${notCheckedInToday.length} not checked in`,
      `Tasks (${canSeeAll ? 'Company-wide' : 'Assigned scope'}): ${taskPool.length} total (${openTasks.length} open, ${overdueTasks.length} overdue, ${closedTasks.length} closed, ${waitingOnMe.length} waiting on ${me.name})`,
      `Support Tickets: ${supportTickets.length} total (${openTickets.length} open)`,
      `KPI Events: ${scoreEvents.length} logged across ${kpiTotals.size} staff`,
      `Share Folder: ${sharedFolders.length} folders, ${sharedFiles.length} files`,
      `Branches (${branches.length}): ${branches.join(', ')}`,
      `Locations (${locations.length}): ${locations.join(', ')}`,
      `WhatsApp Bridge: ${whatsappStatus.status || 'disconnected'}${
        whatsappStatus.phone ? ` (${whatsappStatus.phone})` : ''
      }`,
    ];

    const fullSections: string[] = [
      `[CURRENT DATE & SHIFT RULES]`,
      `Local Date: ${today} (${dayName}) | Local Time: ${nowTime} (${tzName})`,
      `Shift Timing: ${settings.st} to ${settings.en} | Grace: ${settings.gr} mins | Working Days: ${(settings.wd || [])
        .map((d) => DAY_NAMES[d] || String(d))
        .join(', ')}`,
      ...(todayHolidays.length
        ? [`Today Holiday Notice: ${todayHolidays.map((h) => `${h.name} (${h.location})`).join(', ')}`]
        : []),
      '',
      `[TODAY'S LIVE ATTENDANCE — ${today}]`,
      `Currently Present / Working in Office Right Now (${presentNow.length}):`,
      ...(presentNowLines.length ? presentNowLines : ['- None currently clocked in (still working).']),
      `Clocked Out Today (${clockedOutToday.length}):`,
      ...(clockedOutLines.length ? clockedOutLines : ['- None clocked out yet today.']),
      `Active Employees Not Checked In Today (${notCheckedInToday.length}):`,
      notCheckedInToday.length
        ? notCheckedInToday.map((e) => `${e.name} (@${e.empId}, ${e.location})`).join(', ')
        : 'None (all active employees accounted for).',
      '',
      `[RECENT ATTENDANCE LOGS (Latest ${Math.min(100, attendance.length)} of ${attendance.length})]`,
      ...(recentAttLines.length ? recentAttLines : ['- No attendance records logged yet.']),
      '',
      `[EMPLOYEE DIRECTORY (${directory.length} total: ${activeEmployees.length} active, ${inactiveEmployees.length} inactive)]`,
      ...(empLines.length ? empLines : ['- No employees in directory.']),
      '',
      `[TASKS & WORKFLOWS (${taskPool.length} total: ${openTasks.length} open, ${overdueTasks.length} overdue, ${closedTasks.length} closed)]`,
      ...(taskLines.length ? taskLines : ['- No tasks recorded.']),
      ...(pathLines.length ? ['', `[WORKFLOW TEMPLATES (${paths.length})]`, ...pathLines] : []),
      '',
      `[KPI & SCOREBOARD]`,
      ...kpiBoardLines,
      ...(recentScoreLines.length
        ? [`Recent KPI Score Events (${recentScoreLines.length} of ${scoreEvents.length}):`, ...recentScoreLines]
        : ['No KPI score events recorded yet.']),
      '',
      `[SUPPORT TICKETS (${supportTickets.length} total, ${openTickets.length} open)]`,
      ...(ticketLines.length ? ticketLines : ['- No support tickets.']),
      '',
      `[SHARE FOLDER (${sharedFolders.length} folders, ${sharedFiles.length} files)]`,
      ...(folderLines.length ? ['Folders:', ...folderLines] : ['Folders: None']),
      ...(fileLines.length ? ['Files:', ...fileLines] : ['Files: None']),
      '',
      `[HOLIDAYS (${holidays.length})]`,
      ...(holidayLines.length ? holidayLines : ['- None configured.']),
      '',
      `[CALENDAR TO-DOS (${calendarTodos.length})]`,
      ...(todoLines.length ? todoLines : ['- None']),
      '',
      `[NOTIFICATIONS (${notifications.length})]`,
      ...(notifLines.length ? notifLines : ['- None']),
      '',
      `[ROLES & PERMISSIONS (${roles.length})]`,
      ...(roleLines.length ? roleLines : ['- Default roles active.']),
      '',
      `[WHATSAPP BRIDGE & QUEUE]`,
      `Status: ${whatsappStatus.status || 'disconnected'}${
        whatsappStatus.phone ? ` · Number: ${whatsappStatus.phone}` : ''
      }${whatsappStatus.name ? ` · Name: ${whatsappStatus.name}` : ''}`,
      ...(waQueueLines.length ? waQueueLines : ['- Queue empty.']),
      ...(canAccessMailUpdate
        ? [
            '',
            `[TODAY'S MAIL UPDATES (IST: ${getTodayIstDateStr()}) — ${mailUpdates.length} items]`,
            ...(mailLines.length ? mailLines : ['- No Mail Update records loaded for today yet.']),
          ]
        : []),
      ...(auditLines.length
        ? ['', `[RECENT ACTIVITY / AUDIT LOGS (${auditLines.length} of ${auditLogs.length})]`, ...auditLines]
        : []),
      ...(trainedLines.length
        ? ['', `[SESSION AUTO-TRAINED / UPLOADED FILES]`, ...trainedLines]
        : []),
    ];

    return {
      localDate: today,
      localTime: nowTime,
      summaryLines,
      fullAppContext: fullSections.join('\n').slice(0, 75000),
    };
  }, [
    attendance,
    auditLogs,
    branches,
    calendarTodos,
    canAccessMailUpdate,
    canSeeAll,
    directory,
    holidays,
    locations,
    mailUpdates,
    me.name,
    myTasks,
    notifications,
    paths,
    roles,
    scoreEvents,
    settings,
    sharedFiles,
    sharedFolders,
    supportTickets,
    tasks,
    trainedDocs,
    waQueue,
    whatsappStatus.name,
    whatsappStatus.phone,
    whatsappStatus.status,
  ]);

  const saveSessionToHistory = useCallback(
    (chatId: string, updatedThread: AgentThreadItem[]) => {
      if (updatedThread.length === 0) return;
      const firstUser = updatedThread.find((t) => t.role === 'user');
      const title =
        (firstUser?.promptText || 'Chat session').slice(0, 64) || 'Chat session';
      const nowStr = new Date().toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
      const entry: SavedChatSession = {
        id: chatId,
        title,
        updatedAt: nowStr,
        updatedMillis: Date.now(),
        thread: updatedThread,
        ownerEmpId: userEmpKey,
        ownerUid: userAuthUid,
      };
      persistActiveChatId(userEmpKey, userAuthUid, chatId);
      setSavedHistory((prev) => {
        const next = [entry, ...prev.filter((s) => s.id !== chatId)].slice(0, 30);
        persistSavedHistory(userEmpKey, userAuthUid, next);
        return next;
      });
      void syncSessionToFirestore(userEmpKey, userAuthUid, entry);
    },
    [userEmpKey, userAuthUid]
  );

  const sendPrompt = useCallback(
    async (customText?: string, overrideAttachments?: AgentAttachmentPayload[]) => {
      const text = (customText ?? prompt).trim();
      const filesToSend = overrideAttachments ?? pendingAttachments;
      if ((!text && filesToSend.length === 0) || busy) return;

      const effectivePrompt =
        text || inferDefaultPromptForFiles(filesToSend, selectedMode);

      setSubView('chat');
      setPlusOpen(false);
      if (!customText) setPrompt('');
      if (!overrideAttachments) {
        setPendingAttachments([]);
        setUploadNotice('');
      }

      const imagePreviews = filesToSend
        .filter((f) => typeof f.previewDataUrl === 'string')
        .map((f) => ({ name: f.name, dataUrl: f.previewDataUrl! }));

      const userTurn: AgentThreadItem = {
        id: `u_${Date.now()}`,
        role: 'user',
        promptText: effectivePrompt,
        attachmentNames: filesToSend.map((f) => f.name),
        ...(imagePreviews.length ? { attachmentPreviews: imagePreviews } : {}),
        createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };

      const historyPayload = thread
        .filter((t) => !t.error)
        .slice(-8)
        .map((t) => ({
          role: t.role,
          text:
            t.role === 'user'
              ? t.promptText || ''
              : `${t.result?.title || ''}\n${t.result?.reply || ''}`.trim(),
        }));

      const nextThread = [...thread, userTurn];
      setThread(nextThread);
      saveSessionToHistory(activeChatId, nextThread);
      setBusy(true);

      window.setTimeout(() => {
        endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
      }, 40);

      try {
        const token = await auth.currentUser?.getIdToken();
        if (!token) {
          throw new Error('Please sign in again to continue.');
        }

        const inferredMode: AgentCreationMode = selectedMode;
        const snapshot = buildLiveWorkspaceSnapshot();

        const resp = await fetch('/api/agent/run', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            prompt: effectivePrompt,
            mode: inferredMode,
            history: historyPayload,
            context: {
              userName: displayUserLabel,
              userRole: me.role,
              userBranch: me.branch,
              userLocation: me.location,
              localDate: snapshot.localDate,
              localTime: snapshot.localTime,
              summaryLines: snapshot.summaryLines,
              fullAppContext: snapshot.fullAppContext,
            },
            attachments: filesToSend.map((f) => ({
              name: f.name,
              mimeType: f.mimeType,
              ...(f.textContent ? { textContent: f.textContent } : {}),
              ...(f.base64Data ? { base64Data: f.base64Data } : {}),
            })),
          }),
        });

        const payload = (await resp.json().catch(() => ({}))) as {
          ok?: boolean;
          result?: AgentRunResult;
          error?: string;
        };

        if (!resp.ok || !payload.ok || !payload.result) {
          throw new Error(payload.error || `Request failed (${resp.status}).`);
        }

        let finalResult = payload.result;
        if (Array.isArray(finalResult.todoReminders) && finalResult.todoReminders.length > 0) {
          const syncedItems = await persistTodoRemindersToFirestore(finalResult.todoReminders, me);
          finalResult = { ...finalResult, todoReminders: syncedItems };
          onToast(
            `Saved ${syncedItems.length} item${syncedItems.length > 1 ? 's' : ''} to Calendar & Reminders`
          );
        }

        if (Array.isArray(finalResult.executedActions) && finalResult.executedActions.length > 0) {
          const td = todayStr();
          for (const act of finalResult.executedActions) {
            try {
              if (act.type === 'start_break' || act.type === 'end_break') {
                const myRec = attendance.find(
                  (r) => (r.uid === me.empId || r.employeeName === me.name) && r.date === td
                );
                if (myRec) {
                  const res = await toggleBreakToday(myRec, me);
                  onToast(res.started ? `Break started at ${res.time}` : `Break ended at ${res.time}`);
                } else {
                  const inRes = await clockInToday(me);
                  const brkRes = await toggleBreakToday(inRes.record, me);
                  onToast(`Clocked in at ${inRes.time} & break started at ${brkRes.time}`);
                }
              } else if (act.type === 'clock_in') {
                const res = await clockInToday(me);
                onToast(`Clocked in at ${res.time}`);
              } else if (act.type === 'clock_out') {
                const myRec = attendance.find(
                  (r) => (r.uid === me.empId || r.employeeName === me.name) && r.date === td
                );
                if (myRec) {
                  const liveHours = calcLiveWorkedHours(myRec);
                  const res = await clockOutToday(myRec, me, fmtHours(liveHours));
                  onToast(`Clocked out at ${res.time}`);
                }
              } else if (act.type === 'create_task' && act.details?.title) {
                const taskTitle = String(act.details.title).trim();
                const taskPri = (act.details.priority as any) || 'Medium';
                const taskDue = (act.details.dueAt as string) || td;
                await createTask({
                  title: taskTitle,
                  branch: me.branch || 'General',
                  location: me.location || 'Head Office',
                  priority: taskPri,
                  dueAt: taskDue,
                  path: [me.name || me.empId || 'Employee'],
                  actor: me,
                });
                onToast(`Task created: "${taskTitle}"`);
              }
            } catch (actErr) {
              console.error('Failed executing AI action:', actErr);
            }
          }
        }

        const assistantTurn: AgentThreadItem = {
          id: `a_${Date.now()}`,
          role: 'assistant',
          promptText: effectivePrompt,
          result: finalResult,
          createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        };

        const completedThread = [...nextThread, assistantTurn];
        setThread(completedThread);
        setSelectedMode('auto');
        saveSessionToHistory(activeChatId, completedThread);

        if (isLive && !micMuted) {
          speakWithVoice(finalResult.reply, voiceProfile, micMuted);
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Unable to process request.';
        const erroredThread: AgentThreadItem[] = [
          ...nextThread,
          {
            id: `e_${Date.now()}`,
            role: 'assistant',
            promptText: effectivePrompt,
            error: msg,
            createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          },
        ];
        setThread(erroredThread);
        saveSessionToHistory(activeChatId, erroredThread);
      } finally {
        setBusy(false);
        window.setTimeout(() => {
          endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
        }, 60);
      }
    },
    [
      prompt,
      pendingAttachments,
      busy,
      thread,
      selectedMode,
      buildLiveWorkspaceSnapshot,
      displayUserLabel,
      me,
      activeChatId,
      saveSessionToHistory,
      isLive,
      micMuted,
      voiceProfile,
      onToast,
    ]
  );

  const appendUniqueAttachments = useCallback((incoming: AgentAttachmentPayload[]) => {
    if (incoming.length === 0) return 0;
    let addedCount = 0;
    setPendingAttachments((prev) => {
      const next = [...prev];
      const seenKeys = new Set(
        prev.map((att) =>
          att.base64Data
            ? `b64:${att.sizeBytes}:${att.base64Data}`
            : `txt:${att.name}:${att.sizeBytes}:${att.textContent || ''}`
        )
      );
      for (const item of incoming) {
        const key = item.base64Data
          ? `b64:${item.sizeBytes}:${item.base64Data}`
          : `txt:${item.name}:${item.sizeBytes}:${item.textContent || ''}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        next.push(item);
        addedCount += 1;
      }
      return next.slice(0, 6);
    });
    return addedCount;
  }, []);

  const attachImageBlob = useCallback(
    async (blob: Blob, labelPrefix = 'screenshot') => {
      const ext = blob.type.includes('png')
        ? 'png'
        : blob.type.includes('webp')
        ? 'webp'
        : 'jpg';
      const file = new File([blob], `${labelPrefix}-${Date.now()}.${ext}`, {
        type: blob.type || 'image/png',
      });
      const prepared = await prepareAttachment(file);
      appendUniqueAttachments([prepared]);
      onToast('Screenshot pasted');
    },
    [appendUniqueAttachments, onToast]
  );

  const handlePasteInChat = useCallback(
    async (e: React.ClipboardEvent) => {
      const items = e.clipboardData?.items;
      const imageFiles: File[] = [];
      if (items && items.length > 0) {
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          if (item.kind === 'file' && item.type.startsWith('image/')) {
            const f = item.getAsFile();
            if (f) imageFiles.push(f);
          }
        }
      } else if (e.clipboardData?.files?.length) {
        for (let i = 0; i < e.clipboardData.files.length; i++) {
          const f = e.clipboardData.files[i];
          if (f && f.type.startsWith('image/')) imageFiles.push(f);
        }
      }

      if (imageFiles.length === 0) return;
      e.preventDefault();
      e.stopPropagation();

      if (pasteLockRef.current) return;
      pasteLockRef.current = true;
      try {
        const preparedList: AgentAttachmentPayload[] = [];
        for (const img of imageFiles.slice(0, 4)) {
          const ext = img.type.includes('png')
            ? 'png'
            : img.type.includes('webp')
            ? 'webp'
            : 'jpg';
          const normalized = new File(
            [img],
            img.name && img.name !== 'image.png'
              ? img.name
              : `screenshot-${Date.now()}.${ext}`,
            { type: img.type || 'image/png' }
          );
          preparedList.push(await prepareAttachment(normalized));
        }
        appendUniqueAttachments(preparedList);
        onToast('Screenshot pasted');
      } catch {
        onToast('Could not read pasted screenshot');
      } finally {
        pasteLockRef.current = false;
      }
    },
    [appendUniqueAttachments, onToast]
  );

  const handlePasteButtonClick = async () => {
    setPlusOpen(false);
    setSubView('chat');
    if (typeof navigator === 'undefined' || !navigator.clipboard?.read) {
      promptInputRef.current?.focus();
      onToast('Press Ctrl+V (or Cmd+V) in the message box to paste a screenshot');
      return;
    }
    if (pasteLockRef.current) return;
    pasteLockRef.current = true;
    try {
      const clipItems = await navigator.clipboard.read();
      let foundImage = false;
      for (const clipItem of clipItems) {
        const imageType = clipItem.types.find((t) => t.startsWith('image/'));
        if (imageType) {
          const blob = await clipItem.getType(imageType);
          await attachImageBlob(blob, 'screenshot');
          foundImage = true;
          break;
        }
      }
      if (!foundImage) {
        promptInputRef.current?.focus();
        onToast('No screenshot found in clipboard — copy a screenshot first or press Ctrl+V');
      }
    } catch {
      promptInputRef.current?.focus();
      onToast('Press Ctrl+V (or Cmd+V) in the message box to paste your screenshot');
    } finally {
      pasteLockRef.current = false;
    }
  };

  const handleFilesSelected = async (files: FileList | null, isFolder: boolean) => {
    if (!files || files.length === 0) return;
    setPlusOpen(false);
    const chosen = Array.from(files).slice(0, 6);

    try {
      const prepared = await Promise.all(chosen.map((f) => prepareAttachment(f)));
      appendUniqueAttachments(prepared);
      const newDocs = prepared
        .filter((p) => typeof p.textContent === 'string' && p.textContent.trim().length > 0)
        .map((p) => ({ name: p.name, content: p.textContent!.slice(0, 8000) }));
      if (newDocs.length > 0) {
        setTrainedDocs((prev) => {
          const map = new Map(prev.map((d) => [d.name, d.content]));
          for (const d of newDocs) map.set(d.name, d.content);
          return Array.from(map.entries())
            .slice(-10)
            .map(([name, content]) => ({ name, content }));
        });
      }
      if (isFolder) {
        setUploadNotice(`Folder trained (${prepared.length} file${prepared.length > 1 ? 's' : ''}) — ready to analyze.`);
      } else {
        setUploadNotice('');
      }
      if (subView === 'share_folder') {
        setSyncFeed((prev) => [
          {
            id: `up_${Date.now()}`,
            name: isFolder ? `Folder (${prepared.length} files)` : prepared[0].name,
            status: 'Ready',
            detail: `${prepared.length} file(s) staged for Krishna 2.0`,
          },
          ...prev,
        ]);
      }
    } catch (err: unknown) {
      onToast(err instanceof Error ? err.message : 'Could not read selected file');
    }
  };

  const handleSyncDriveCheck = async (label: 'Drive' | 'Sheets') => {
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) {
        onToast('Sign in required');
        return;
      }
      const resp = await fetch('/api/drive/status', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = (await resp.json().catch(() => ({}))) as {
        connected?: boolean;
        rootFolderName?: string;
        error?: string;
      };
      const sheetCount = sharedFiles.filter((f) =>
        /\.(xlsx|xls|csv)$/i.test(f.name || '')
      ).length;

      setSyncFeed((prev) => [
        {
          id: `sync_${Date.now()}`,
          name: `${label} Sync`,
          status: data.connected ? 'Synced' : 'Not Connected',
          detail: data.connected
            ? label === 'Sheets'
              ? `${sheetCount} spreadsheet(s) available in Share Folder`
              : `${sharedFiles.length} file(s) across ${sharedFolders.length} folder(s)`
            : 'Connect Company Drive inside Share Folder first',
        },
        ...prev,
      ]);
    } catch {
      onToast(`Unable to check ${label} sync status`);
    }
  };

  const startVoiceCapture = () => {
    if (micMuted) {
      onToast('Microphone is muted');
      return;
    }
    const win = window as unknown as {
      SpeechRecognition?: new () => BrowserSpeechRecognition;
      webkitSpeechRecognition?: new () => BrowserSpeechRecognition;
    };
    const SpeechRec = win.SpeechRecognition || win.webkitSpeechRecognition;
    if (!SpeechRec) {
      onToast('Voice input is not supported in this browser — type below instead.');
      return;
    }

    if (listening && recognitionRef.current) {
      recognitionRef.current.stop();
      setListening(false);
      return;
    }

    try {
      const rec = new SpeechRec();
      rec.lang = 'en-IN';
      rec.interimResults = false;
      rec.continuous = false;
      rec.onresult = (ev) => {
        const transcript = ev.results?.[0]?.[0]?.transcript?.trim() || '';
        setListening(false);
        if (transcript) {
          if (isLive) {
            void sendPrompt(transcript);
          } else {
            setPrompt((prev) => (prev ? `${prev} ${transcript}` : transcript));
          }
        }
      };
      rec.onerror = () => {
        setListening(false);
        onToast('Voice capture stopped');
      };
      rec.onend = () => setListening(false);
      recognitionRef.current = rec;
      setListening(true);
      rec.start();
    } catch {
      setListening(false);
      onToast('Unable to start microphone');
    }
  };

  const toggleLiveInline = () => {
    const next = !isLive;
    setIsLive(next);
    setMicMuted(false);
    setSubView('chat');
    if (!next && typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  };

  const handleTestSpeak = () => {
    const latestReply = [...thread]
      .reverse()
      .find((t) => t.role === 'assistant' && t.result?.reply)?.result?.reply;
    const text =
      latestReply || `Hello ${displayUserLabel}, Krishna 2.0 is ready with ${voiceProfile} voice.`;
    speakWithVoice(text, voiceProfile, micMuted);
    onToast(`Speaking (${voiceProfile})`);
  };

  const resetChat = () => {
    const nextId = `chat_${Date.now()}`;
    setActiveChatId(nextId);
    setThread([]);
    setPendingAttachments([]);
    setUploadNotice('');
    setSelectedMode('auto');
    setSubView('chat');
    setPlusOpen(false);
  };

  const handleOpenHistory = () => {
    const latest = loadSavedHistory(userEmpKey, userAuthUid);
    setSavedHistory(latest);
    setPlusOpen(false);
    setSubView('history');
    void fetchUserSessionsFromFirestore(userEmpKey, userAuthUid).then((cloudSessions) => {
      if (cloudSessions.length === 0) return;
      const merged = mergeUserSessions(
        loadSavedHistory(userEmpKey, userAuthUid),
        cloudSessions,
        userEmpKey,
        userAuthUid
      );
      persistSavedHistory(userEmpKey, userAuthUid, merged);
      setSavedHistory(merged);
    });
  };

  const handleLoadSession = (session: SavedChatSession) => {
    if (!belongsToUser(session, userEmpKey, userAuthUid)) return;
    setActiveChatId(session.id);
    setThread(session.thread);
    persistActiveChatId(userEmpKey, userAuthUid, session.id);
    setSubView('chat');
    onToast('Chat history loaded');
    window.setTimeout(() => {
      endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }, 60);
  };

  const handleDeleteHistoryItem = (id: string) => {
    void deleteSessionFromFirestore(userAuthUid, id);
    setSavedHistory((prev) => {
      const next = prev.filter((s) => s.id !== id);
      persistSavedHistory(userEmpKey, userAuthUid, next);
      if (activeChatId === id) {
        if (next.length > 0) {
          setActiveChatId(next[0].id);
          setThread(next[0].thread);
          persistActiveChatId(userEmpKey, userAuthUid, next[0].id);
        } else {
          const freshId = `chat_${Date.now()}`;
          setActiveChatId(freshId);
          setThread([]);
          persistActiveChatId(userEmpKey, userAuthUid, '');
        }
      }
      return next;
    });
  };

  const handleClearHistory = () => {
    for (const s of savedHistory) {
      void deleteSessionFromFirestore(userAuthUid, s.id);
    }
    setSavedHistory([]);
    persistSavedHistory(userEmpKey, userAuthUid, []);
    persistActiveChatId(userEmpKey, userAuthUid, '');
    setActiveChatId(`chat_${Date.now()}`);
    setThread([]);
    onToast('History cleared');
  };

  const toggleThemeFromAgent = () => {
    const r = document.documentElement;
    const isDark =
      r.dataset.theme === 'dark' ||
      r.classList.contains('dark') ||
      (!r.dataset.theme && window.matchMedia('(prefers-color-scheme: dark)').matches);
    const next = isDark ? 'light' : 'dark';
    r.dataset.theme = next;
    if (next === 'dark') {
      r.classList.add('dark');
    } else {
      r.classList.remove('dark');
    }
    try {
      localStorage.setItem('kjtheme', next);
    } catch {
      // ignore storage errors
    }
  };

  const hasSendableInput = Boolean(prompt.trim() || pendingAttachments.length > 0);

  return (
    <section
      className={`view on k2-shell${isLive ? ' is-live' : ''}`}
      id="v-agent"
      onPaste={(e) => void handlePasteInChat(e)}
    >
      <div className="k2-bk">
        <i />
        <i />
        <i />
        <i />
      </div>

      <div className="k2-panel k2-glass">
        <header className="k2-header">
          <button
            type="button"
            onClick={() => setSubView('chat')}
            className="text-left"
          >
            <h1>Krishna 2.0</h1>
            <small>Operations assistant</small>
          </button>

          <div className="k2-sp" />

          <button
            type="button"
            onClick={resetChat}
            className="k2-ib"
            title="New chat"
            aria-label="New chat"
          >
            <svg className="k2-icon" viewBox="0 0 24 24">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>

          <button
            type="button"
            onClick={handleOpenHistory}
            className="k2-ib"
            title={`Chat History (${savedHistory.length})`}
            aria-label="Chat History"
          >
            <svg className="k2-icon" viewBox="0 0 24 24">
              <circle cx="12" cy="12" r="9" />
              <path d="M12 7v5l3 2" />
            </svg>
          </button>

          <button
            type="button"
            id="theme"
            onClick={toggleThemeFromAgent}
            className="k2-ib"
            title="Switch light or dark theme"
            aria-label="Switch light or dark theme"
          >
            <svg className="k2-icon" viewBox="0 0 24 24">
              <path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z" />
            </svg>
          </button>

          <label className="k2-pill k2-glass k2-v">
            <svg className="k2-icon" viewBox="0 0 24 24">
              <rect x="9" y="3" width="6" height="12" rx="3" />
              <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
            </svg>
            <select
              aria-label="Voice"
              value={voiceProfile}
              onChange={(e) => setVoiceProfile(e.target.value as VoiceProfile)}
            >
              {VOICE_OPTIONS.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </label>

          <button
            type="button"
            onClick={toggleLiveInline}
            className="k2-pill k2-glass k2-live"
            title={isLive ? 'End Live voice session' : 'Start Live voice session'}
          >
            <i />
            <span>{isLive ? 'Live On' : 'Live'}</span>
          </button>

          <button
            type="button"
            onClick={onBack}
            className="k2-ib"
            title="Back to workspace"
            aria-label="Back to workspace"
          >
            <svg className="k2-icon" viewBox="0 0 24 24">
              <path d="M19 12H5M12 19l-7-7 7-7" />
            </svg>
          </button>
        </header>

        {/* Inline Live Strip (No Popup) */}
        {isLive && (
          <div className="mx-6 mb-2 rounded-2xl border border-white/40 bg-white/30 px-4 py-2 text-xs backdrop-blur-md dark:border-white/10 dark:bg-white/5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="k2-wave inline-flex items-center gap-1">
                  <i />
                  <i />
                  <i />
                </div>
                <span className="font-medium">
                  {listening
                    ? 'Listening...'
                    : micMuted
                    ? 'Live (Mic Muted — Chat Mode)'
                    : 'Live — Speak or Type Below'}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleTestSpeak}
                  className="k2-chipb k2-glass !h-7 !px-3 !text-xs"
                >
                  Speak Reply
                </button>
                <button
                  type="button"
                  onClick={() => setMicMuted((m) => !m)}
                  className="k2-chipb k2-glass !h-7 !px-3 !text-xs"
                >
                  {micMuted ? 'Unmute' : 'Mute'}
                </button>
                <button
                  type="button"
                  onClick={toggleLiveInline}
                  className="k2-chipb !h-7 !bg-rose-600/90 !px-3 !text-xs !text-white"
                >
                  End Live
                </button>
              </div>
            </div>
          </div>
        )}

        {subView === 'chat' ? (
          <>
            <div className="k2-stream" id="stream">
              <div className="k2-col" id="col">
                {thread.length === 0 ? (
                  <div className="k2-hello" id="hello">
                    <div className="k2-orb">
                      <b />
                    </div>
                    <h2>Hello, {displayUserLabel}</h2>
                    <p>How can I help you today?</p>

                    <div className="mx-auto mt-6 w-full max-w-2xl space-y-3 px-2">
                      <div className="text-left text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        Capabilities & Smart Actions
                      </div>
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                        {/* 1. Set Reminder & To-Do */}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void sendPrompt('Set a reminder for tomorrow 10:00 AM: Review plant safety report and dispatch log')}
                          className="k2-glass group flex flex-col justify-between rounded-2xl p-3.5 text-left transition hover:scale-[1.01] hover:border-[#2E5A60]/60 hover:shadow-md"
                        >
                          <div className="space-y-1.5">
                            <div className="flex items-center gap-1.5 text-xs font-semibold text-[#2E5A60] dark:text-[#7FB0B0]">
                              <span className="inline-flex h-5 w-5 items-center justify-center rounded-lg bg-[#2E5A60]/10 text-xs">
                                ⏰
                              </span>
                              <span>Set Reminder / To-Do</span>
                            </div>
                            <p className="text-[11px] leading-relaxed text-slate-600 dark:text-slate-300">
                              Schedule reminders or add to-do lists directly to your calendar with dates and priorities.
                            </p>
                          </div>
                          <span className="mt-3 inline-flex items-center gap-1 text-[11px] font-semibold text-[#2E5A60] group-hover:underline dark:text-[#7FB0B0]">
                            Try reminder →
                          </span>
                        </button>

                        {/* 2. Pull Report & Download */}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void sendPrompt("Pull today's live attendance report with working hours and status for direct download")}
                          className="k2-glass group flex flex-col justify-between rounded-2xl p-3.5 text-left transition hover:scale-[1.01] hover:border-emerald-600/60 hover:shadow-md"
                        >
                          <div className="space-y-1.5">
                            <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                              <span className="inline-flex h-5 w-5 items-center justify-center rounded-lg bg-emerald-600/10 text-xs">
                                📊
                              </span>
                              <span>Pull Report & Download</span>
                            </div>
                            <p className="text-[11px] leading-relaxed text-slate-600 dark:text-slate-300">
                              Pull live attendance, tasks, or KPI reports with direct Excel (.xlsx), CSV, and printable HTML downloads.
                            </p>
                          </div>
                          <span className="mt-3 inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 group-hover:underline dark:text-emerald-300">
                            Pull report →
                          </span>
                        </button>

                        {/* 3. Compile File & HTML (Gemini Canvas) */}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void sendPrompt('Create a modern HTML file for an employee shift dashboard with interactive charts, live preview, and download')}
                          className="k2-glass group flex flex-col justify-between rounded-2xl p-3.5 text-left transition hover:scale-[1.01] hover:border-teal-600/60 hover:shadow-md"
                        >
                          <div className="space-y-1.5">
                            <div className="flex items-center gap-1.5 text-xs font-semibold text-teal-700 dark:text-teal-300">
                              <span className="inline-flex h-5 w-5 items-center justify-center rounded-lg bg-teal-600/10 text-xs">
                                💻
                              </span>
                              <span>Compile File / HTML</span>
                            </div>
                            <p className="text-[11px] leading-relaxed text-slate-600 dark:text-slate-300">
                              Generate complete HTML pages or code with Copy Code, Live Preview, and direct Download (Gemini style).
                            </p>
                          </div>
                          <span className="mt-3 inline-flex items-center gap-1 text-[11px] font-semibold text-teal-700 group-hover:underline dark:text-teal-300">
                            Compile file →
                          </span>
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  thread.map((turn) => {
                    if (turn.role === 'user') {
                      return (
                        <div key={turn.id} className="k2-msg me">
                          <div className="k2-bub space-y-2">
                            {turn.attachmentPreviews && turn.attachmentPreviews.length > 0 && (
                              <div className="flex flex-wrap gap-2">
                                {turn.attachmentPreviews.map((img, i) => (
                                  <img
                                    key={`${img.name}-${i}`}
                                    src={img.dataUrl}
                                    alt={img.name}
                                    className="h-24 w-24 rounded-2xl border border-white/30 bg-white/90 object-cover shadow-xs"
                                  />
                                ))}
                              </div>
                            )}
                            <div className="whitespace-pre-wrap text-[15px] leading-relaxed">
                              {turn.promptText}
                            </div>
                            {(() => {
                              const previewNames = new Set(
                                (turn.attachmentPreviews || []).map((p) => p.name)
                              );
                              const nonImageFiles = (turn.attachmentNames || []).filter(
                                (name) => !previewNames.has(name)
                              );
                              if (nonImageFiles.length === 0) return null;
                              return (
                                <div className="text-xs opacity-80">
                                  Files: {nonImageFiles.join(', ')}
                                </div>
                              );
                            })()}
                          </div>
                        </div>
                      );
                    }

                    if (turn.error) {
                      return (
                        <div key={turn.id} className="k2-msg ai done">
                          <div className="k2-mini-orb">
                            <b />
                          </div>
                          <div className="k2-bub k2-glass space-y-2">
                            <div className="text-sm text-rose-700 dark:text-rose-300">
                              {turn.error}
                            </div>
                            {turn.promptText && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void sendPrompt(turn.promptText)}
                                className="k2-chipb k2-glass !h-8 !px-3.5 !text-xs font-medium"
                              >
                                Retry
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    }

                    const res = turn.result!;
                    const safeSources = (res.sources || []).filter((s) => isSafeHttpUrl(s.uri));

                    return (
                      <div key={turn.id} className="k2-msg ai done">
                        <div className="k2-mini-orb">
                          <b />
                        </div>
                        <div className="k2-bub k2-glass min-w-0 space-y-3 text-sm leading-relaxed">
                          <MarkdownMessage
                            text={res.reply}
                            fallbackTitle={res.title}
                            onToast={onToast}
                          />

                          {(() => {
                            const displayImages: FetchedWebImage[] =
                              res.fetchedImages && res.fetchedImages.length > 0
                                ? res.fetchedImages
                                : res.imageUrl
                                ? [
                                    {
                                      imageUrl: res.imageUrl,
                                      title: res.title || 'Generated image',
                                      sourceUrl: '',
                                    },
                                  ]
                                : [];
                            if (displayImages.length === 0) return null;
                            return (
                              <div
                                className={`grid gap-3 ${
                                  displayImages.length > 1
                                    ? 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3'
                                    : 'max-w-md grid-cols-1'
                                }`}
                              >
                                {displayImages.map((img, imgIdx) => {
                                  const safeImgSource =
                                    img.sourceUrl && isSafeHttpUrl(img.sourceUrl)
                                      ? img.sourceUrl
                                      : '';
                                  const baseTitle =
                                    img.title || turn.promptText || res.title || 'image';
                                  return (
                                    <div
                                      key={`${imgIdx}-${baseTitle}`}
                                      className="k2-glass flex flex-col justify-between space-y-2 rounded-2xl p-3"
                                    >
                                      <div className="space-y-1.5">
                                        <img
                                          src={img.imageUrl}
                                          alt={baseTitle}
                                          className="max-h-72 w-full rounded-xl border border-white/40 bg-white/90 object-contain dark:border-white/10 dark:bg-slate-900"
                                        />
                                        {img.title && (
                                          <div className="truncate text-xs font-medium">
                                            {img.title}
                                          </div>
                                        )}
                                        {safeImgSource && (
                                          <a
                                            href={safeImgSource}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="block truncate text-[11px] underline opacity-80 hover:opacity-100"
                                          >
                                            {safeImgSource}
                                          </a>
                                        )}
                                      </div>
                                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                                        <button
                                          type="button"
                                          onClick={() =>
                                            void shareImageItem(
                                              img.imageUrl,
                                              baseTitle,
                                              safeImgSource,
                                              onToast
                                            )
                                          }
                                          className="k2-chipb k2-glass !h-7 !px-3 !text-xs font-medium"
                                        >
                                          Share
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            void copyImageToClipboard(img.imageUrl, onToast)
                                          }
                                          className="k2-chipb k2-glass !h-7 !px-3 !text-xs"
                                        >
                                          Copy
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => {
                                            downloadDataUrl(
                                              img.imageUrl,
                                              `${sanitizeFileSlug(baseTitle)}.png`
                                            );
                                            onToast('Image downloaded');
                                          }}
                                          className="k2-chipb k2-glass !h-7 !px-3 !text-xs"
                                        >
                                          Download
                                        </button>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            );
                          })()}

                          {res.stitch && (
                            <StitchOutputCard stitch={res.stitch} onToast={onToast} />
                          )}

                          {res.chart && <ChartOutputCard chart={res.chart} onToast={onToast} />}

                          {res.table && (
                            <TableOutputCard
                              table={res.table}
                              fallbackTitle={res.title}
                              onToast={onToast}
                            />
                          )}

                          {res.executedActions && res.executedActions.length > 0 && (
                            <div className="space-y-2">
                              {res.executedActions.map((act, aIdx) => (
                                <ActionExecutionCard
                                  key={`act-${aIdx}`}
                                  action={act}
                                  me={me}
                                  attendance={attendance}
                                  onToast={onToast}
                                />
                              ))}
                            </div>
                          )}

                          {res.todoReminders && res.todoReminders.length > 0 ? (
                            <TodoReminderOutputCard
                              items={res.todoReminders}
                              title={res.title}
                              me={me}
                              onToast={onToast}
                            />
                          ) : (
                            res.checklist &&
                            res.checklist.length > 0 && (
                              <div className="k2-glass space-y-2 rounded-2xl p-3 text-xs">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="font-semibold">{res.title}</div>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const mapped: AgentTodoReminderItem[] = (
                                        res.checklist || []
                                      ).map((c, idx) => ({
                                        id: `chk_${Date.now()}_${idx}`,
                                        kind: 'todo',
                                        text: c.step,
                                        date: todayStr(),
                                        color: 'blue',
                                        priority: c.priority || 'Medium',
                                        assignee: c.owner || me.name || me.empId || 'Employee',
                                      }));
                                      void persistTodoRemindersToFirestore(mapped, me).then(() => {
                                        onToast('Checklist saved to your Calendar To-Do List');
                                      });
                                    }}
                                    className="k2-btn rounded-full bg-[#2E5A60] px-3 py-1 text-[11px] font-semibold text-white hover:opacity-95"
                                  >
                                    Save to To-Do List
                                  </button>
                                </div>
                                {res.checklist.map((item, idx) => (
                                  <div key={idx} className="opacity-90">
                                    {idx + 1}. {item.step}
                                    {item.owner ? ` (${item.owner})` : ''}
                                  </div>
                                ))}
                              </div>
                            )
                          )}

                          {(() => {
                            const hasFencedCodeInReply = /```[a-zA-Z0-9_+-]*\r?\n[\s\S]*?```/.test(
                              res.reply || ''
                            );
                            const standaloneCompiledFiles = (res.generatedFiles || []).filter(
                              (gf) =>
                                !hasFencedCodeInReply ||
                                gf.fileName.endsWith('-report.html') ||
                                gf.fileName.endsWith('-data.csv')
                            );
                            if (standaloneCompiledFiles.length === 0) return null;
                            return (
                              <div className="space-y-2.5">
                                {standaloneCompiledFiles.map((gf, gIdx) => (
                                  <CompiledCodeArtifactCard
                                    key={`${gf.fileName}-${gIdx}`}
                                    code={gf.content}
                                    lang={gf.language}
                                    fileName={gf.fileName}
                                    description={gf.description}
                                    fallbackTitle={res.title}
                                    onToast={onToast}
                                  />
                                ))}
                              </div>
                            );
                          })()}

                          {(res.artifactType === 'document' ||
                            Boolean(res.table) ||
                            (res.generatedFiles || []).some((f) =>
                              f.fileName.endsWith('-report.html')
                            )) && <ReportDownloadShareBar res={res} onToast={onToast} />}

                          {safeSources.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1.5 pt-1">
                              {safeSources.map((src, sIdx) => (
                                <a
                                  key={`${src.uri}-${sIdx}`}
                                  href={src.uri}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="k2-glass inline-flex max-w-[230px] items-center truncate rounded-full px-2.5 py-0.5 text-[11px] font-medium hover:underline"
                                  title={src.title || src.uri}
                                >
                                  {src.title || src.uri}
                                </a>
                              ))}
                            </div>
                          )}

                          <div className="k2-acts">
                            <button
                              type="button"
                              onClick={() => onToast('Feedback recorded')}
                              className="k2-ib"
                              aria-label="Like"
                              title="Helpful"
                            >
                              <svg className="k2-icon" viewBox="0 0 24 24">
                                <path d="M7 11v9H4v-9zM7 11l4-7a2 2 0 0 1 2 2v4h6a2 2 0 0 1 2 2l-1.5 6a2 2 0 0 1-2 1.5H7" />
                              </svg>
                            </button>
                            {turn.promptText && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void sendPrompt(turn.promptText)}
                                className="k2-ib"
                                aria-label="Regenerate"
                                title="Regenerate"
                              >
                                <svg className="k2-icon" viewBox="0 0 24 24">
                                  <path d="M20 12a8 8 0 1 1-2.5-5.8M20 4v5h-5" />
                                </svg>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                void navigator.clipboard
                                  .writeText(res.reply)
                                  .then(() => onToast('Reply copied'))
                                  .catch(() => onToast('Copy failed'));
                              }}
                              className="k2-ib"
                              aria-label="Copy"
                              title="Copy reply"
                            >
                              <svg className="k2-icon" viewBox="0 0 24 24">
                                <rect x="8" y="8" width="12" height="12" rx="3" />
                                <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
                              </svg>
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}

                {busy && (
                  <div className="k2-msg ai">
                    <div className="k2-mini-orb">
                      <b />
                    </div>
                    <div className="k2-bub k2-glass">
                      <div className="k2-dots">
                        <i />
                        <i />
                        <i />
                      </div>
                    </div>
                  </div>
                )}
                <div ref={endRef} />
              </div>
            </div>

            <div className="k2-dock">
              <div className="k2-col space-y-2.5">
                {/* Attach & Mode Popover Menu */}
                {plusOpen && (
                  <div className="k2-glass w-64 rounded-3xl p-2 text-xs">
                    <button
                      type="button"
                      onClick={() => {
                        setPlusOpen(false);
                        fileInputRef.current?.click();
                      }}
                      className="k2-btn w-full rounded-2xl px-3 py-2 text-left font-medium hover:bg-white/40 dark:hover:bg-white/10"
                    >
                      Upload any file
                    </button>
                    <button
                      type="button"
                      onClick={() => void handlePasteButtonClick()}
                      className="k2-btn w-full rounded-2xl px-3 py-2 text-left font-medium hover:bg-white/40 dark:hover:bg-white/10"
                    >
                      Paste screenshot
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setPlusOpen(false);
                        folderInputRef.current?.click();
                      }}
                      className="k2-btn w-full rounded-2xl px-3 py-2 text-left font-medium hover:bg-white/40 dark:hover:bg-white/10"
                    >
                      Upload folder (Auto-Train)
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setPlusOpen(false);
                        setSubView('share_folder');
                      }}
                      className="k2-btn w-full rounded-2xl px-3 py-2 text-left font-medium hover:bg-white/40 dark:hover:bg-white/10"
                    >
                      Drive / Sheets Sync
                    </button>
                    <div className="my-1 border-t border-white/40 dark:border-white/10" />
                    {AGENT_MODE_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => {
                          setPlusOpen(false);
                          setSelectedMode(opt.value);
                          promptInputRef.current?.focus();
                        }}
                        className={`k2-btn flex w-full items-center justify-between rounded-2xl px-3 py-2 text-left font-medium transition ${
                          selectedMode === opt.value
                            ? 'bg-white/60 font-semibold dark:bg-white/15'
                            : 'hover:bg-white/40 dark:hover:bg-white/10'
                        }`}
                      >
                        <span>{opt.menuLabel}</span>
                        {selectedMode === opt.value && (
                          <span className="text-[10px] font-bold">Active</span>
                        )}
                      </button>
                    ))}
                  </div>
                )}

                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    void handleFilesSelected(e.target.files, false);
                    e.currentTarget.value = '';
                  }}
                />
                <input
                  ref={folderInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    void handleFilesSelected(e.target.files, true);
                    e.currentTarget.value = '';
                  }}
                />

                {(uploadNotice || selectedMode !== 'auto') && (
                  <div className="k2-glass flex flex-wrap items-center justify-between gap-2 rounded-2xl px-4 py-2 text-xs">
                    <span>
                      {selectedMode !== 'auto'
                        ? AGENT_MODE_OPTIONS.find((m) => m.value === selectedMode)?.hint || ''
                        : uploadNotice}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setUploadNotice('');
                        setSelectedMode('auto');
                      }}
                      className="k2-chipb k2-glass !h-6 !px-2.5 !text-[11px]"
                    >
                      {selectedMode !== 'auto' ? 'Auto' : 'Clear'}
                    </button>
                  </div>
                )}

                <div className="k2-box k2-glass">
                  {pendingAttachments.length > 0 && (
                    <div className="mb-2 flex flex-wrap items-center gap-2.5 pt-0.5">
                      {pendingAttachments.map((att, idx) => (
                        <div key={`${att.name}-${idx}`} className="relative shrink-0">
                          {att.previewDataUrl ? (
                            <div className="h-16 w-16 overflow-hidden rounded-2xl border border-white/60 bg-white/90 shadow-xs dark:border-white/15 dark:bg-slate-900">
                              <img
                                src={att.previewDataUrl}
                                alt={att.name}
                                className="h-full w-full object-cover"
                              />
                            </div>
                          ) : (
                            <div className="flex h-16 max-w-[180px] items-center gap-2 rounded-2xl border border-white/60 bg-white/80 px-3 py-2 shadow-xs dark:border-white/15 dark:bg-slate-900/80">
                              <span className="rounded-lg bg-black/10 px-1.5 py-0.5 text-[10px] font-bold uppercase dark:bg-white/10">
                                {(att.name.split('.').pop() || 'FILE').slice(0, 4)}
                              </span>
                              <span className="truncate text-xs font-medium">{att.name}</span>
                            </div>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              setPendingAttachments((prev) => prev.filter((_, i) => i !== idx))
                            }
                            aria-label={`Remove ${att.name}`}
                            title="Remove attachment"
                            className="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full border border-slate-200 bg-white text-xs font-semibold leading-none text-slate-700 shadow-xs transition hover:bg-slate-100 hover:text-rose-600 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200"
                          >
                            ×
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  <input
                    ref={promptInputRef}
                    id="in"
                    type="text"
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void sendPrompt();
                      }
                    }}
                    placeholder=""
                    aria-label="Message input"
                    className="k2-input"
                  />

                  <div className="k2-tools">
                    <button
                      id="k2-up"
                      type="button"
                      onClick={() => setPlusOpen((o) => !o)}
                      title="Attach"
                      aria-label="Attach"
                      className="k2-ib"
                    >
                      <svg className="k2-icon" viewBox="0 0 24 24">
                        <path d="M20 11l-8.5 8.5a5 5 0 0 1-7-7L13 4a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L14 7" />
                      </svg>
                    </button>

                    <button
                      type="button"
                      onClick={() => void handlePasteButtonClick()}
                      title="Paste screenshot from clipboard"
                      className="k2-chipb"
                    >
                      <svg className="k2-icon" viewBox="0 0 24 24">
                        <rect x="5" y="4" width="14" height="17" rx="3" />
                        <path d="M9 4V3h6v1M9 11h6M9 15h4" />
                      </svg>
                      Paste
                    </button>

                    <select
                      aria-label="Mode"
                      value={selectedMode}
                      onChange={(e) => setSelectedMode(e.target.value as AgentCreationMode)}
                      className="k2-select"
                    >
                      {AGENT_MODE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>

                    <div className="k2-sp" />

                    <button
                      type="button"
                      id="mic"
                      onClick={startVoiceCapture}
                      aria-label="Mic"
                      title={listening ? 'Listening...' : 'Voice input'}
                      className={`k2-ib k2-mic${listening ? ' rec' : ''}`}
                    >
                      <svg className="k2-icon" viewBox="0 0 24 24">
                        <rect x="9" y="3" width="6" height="12" rx="3" />
                        <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
                      </svg>
                    </button>

                    <button
                      type="button"
                      id="send"
                      disabled={busy || !hasSendableInput}
                      onClick={() => void sendPrompt()}
                      aria-label="Send"
                      title="Send"
                      className={`k2-send${hasSendableInput && !busy ? ' show' : ''}`}
                    >
                      <svg className="k2-icon" viewBox="0 0 24 24">
                        <path d="M12 19V5M5 12l7-7 7 7" />
                      </svg>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </>
        ) : subView === 'history' ? (
          <div className="k2-stream py-4">
            <div className="k2-col space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="m-0 text-base font-semibold">Chat History</h2>
                <div className="flex items-center gap-2">
                  {savedHistory.length > 0 && (
                    <button
                      type="button"
                      onClick={handleClearHistory}
                      className="k2-chipb k2-glass !h-8 !px-3.5 !text-xs text-rose-700 dark:text-rose-300"
                    >
                      Clear All
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setSubView('chat')}
                    className="k2-chipb k2-glass !h-8 !px-3.5 !text-xs"
                  >
                    Back to Chat
                  </button>
                </div>
              </div>

              {savedHistory.length === 0 ? (
                <div className="k2-glass rounded-3xl p-5 text-xs opacity-80">
                  No saved conversations yet. Start a chat and it will appear here when you open
                  History.
                </div>
              ) : (
                <div className="space-y-2.5 text-xs">
                  {savedHistory.map((item) => (
                    <div
                      key={item.id}
                      className="k2-glass flex items-center justify-between gap-3 rounded-3xl p-3.5"
                    >
                      <button
                        type="button"
                        onClick={() => handleLoadSession(item)}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="truncate text-sm font-medium">{item.title}</div>
                        <div className="mt-0.5 text-[11px] opacity-70">
                          {item.updatedAt} · {item.thread.length} messages
                        </div>
                      </button>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleLoadSession(item)}
                          className="k2-chipb k2-glass !h-7 !px-3 !text-xs font-medium"
                        >
                          Load
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteHistoryItem(item.id)}
                          className="k2-chipb k2-glass !h-7 !px-3 !text-xs opacity-80 hover:text-rose-600"
                        >
                          Delete
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="k2-stream py-4">
            <div className="k2-col space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="m-0 text-base font-semibold">Share Folder &amp; Sync</h2>
                <button
                  type="button"
                  onClick={() => setSubView('chat')}
                  className="k2-chipb k2-glass !h-8 !px-3.5 !text-xs"
                >
                  Back to Chat
                </button>
              </div>

              <div className="flex flex-wrap gap-2 text-xs">
                <button
                  type="button"
                  onClick={() => folderInputRef.current?.click()}
                  className="k2-chipb k2-glass font-medium"
                >
                  Upload Folder
                </button>
                <button
                  type="button"
                  onClick={() => void handleSyncDriveCheck('Drive')}
                  className="k2-chipb k2-glass"
                >
                  Sync Drive
                </button>
                <button
                  type="button"
                  onClick={() => void handleSyncDriveCheck('Sheets')}
                  className="k2-chipb k2-glass"
                >
                  Sync Sheets
                </button>
                {onOpenShareFolder && (
                  <button
                    type="button"
                    onClick={onOpenShareFolder}
                    className="k2-chipb k2-glass"
                  >
                    Open Share Folder
                  </button>
                )}
              </div>

              <div className="space-y-2 text-xs">
                {syncFeed.length === 0 ? (
                  <div className="k2-glass rounded-3xl p-4 opacity-80">
                    {sharedFolders.length} shared folders · {sharedFiles.length} shared files
                    indexed in workspace. Click Sync Drive or Sync Sheets to check live connection.
                  </div>
                ) : (
                  syncFeed.map((entry) => (
                    <div
                      key={entry.id}
                      className="k2-glass flex items-center justify-between gap-2 rounded-3xl p-3.5"
                    >
                      <div>
                        <div className="font-medium">{entry.name}</div>
                        <div className="text-[11px] opacity-70">{entry.detail}</div>
                      </div>
                      <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                        {entry.status}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
};
