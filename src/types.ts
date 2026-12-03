import { Timestamp } from 'firebase/firestore';

export type ViewId =
  | 'dash'
  | 'tasks'
  | 'share'
  | 'att'
  | 'flow'
  | 'kpi'
  | 'tickets'
  | 'rep'
  | 'roles'
  | 'blue'
  | 'usr'
  | 'log'
  | 'mail'
  | 'prof';

export type MailDepartment =
  | 'Operations'
  | 'Dispatch'
  | 'Lab/Quality'
  | 'Finance'
  | 'HR'
  | 'General';

export type MailFolderId =
  | 'all'
  | 'important'
  | 'finance'
  | 'sent'
  | 'drafts'
  | MailDepartment
  | 'spam';

export interface MailAttachmentItem {
  id?: string;
  filename: string;
  mimeType?: string;
  sizeBytes?: number;
  attachmentId?: string;
  messageId?: string;
  contentId?: string;
  inline?: boolean;
  url?: string;
  dataUrl?: string;
  storagePath?: string;
  uploadedBy?: string;
  uploadedAt?: string;
}

export interface MailUpdateRecord {
  id: string;
  sender: string;
  subject: string;
  receivedAt: string;
  bodySnippet: string;
  senderName?: string;
  senderEmail?: string;
  recipient?: string;
  to?: string;
  cc?: string;
  direction?: 'inbound' | 'sent' | 'draft';
  folder?: string;
  category?: string;
  department?: string;
  status?: string;
  labels?: string[];
  isDraft?: boolean;
  draft?: boolean;
  priority?: string;
  urgent?: boolean;
  spam?: boolean;
  refMetric?: string;
  summary?: string;
  actionRequired?: string;
  action_required?: string;
  attachments?: string[];
  attachmentDetails?: MailAttachmentItem[];
  rawBody?: string;
  bodyHtml?: string;
  gmailMessageId?: string;
  threadId?: string;
}

export interface ClassifiedMailItem extends MailUpdateRecord {
  direction: 'inbound' | 'sent' | 'draft';
  isDraft: boolean;
  senderName: string;
  senderEmail: string;
  recipient?: string;
  cc?: string;
  department: MailDepartment;
  formattedTimeIst: string;
  sortMillis: number;
  urgent: boolean;
  spam: boolean;
  refMetric: string;
  summary: string;
  actionRequired: string;
  actionItems: string[];
  attachments: string[];
  attachmentDetails: MailAttachmentItem[];
  rawBody: string;
  bodyHtml?: string;
  gmailMessageId?: string;
  threadId?: string;
  isNoise: boolean;
  noiseReason?: string;
}

export interface MailDepartmentGroup {
  department: MailDepartment;
  items: ClassifiedMailItem[];
  actionItems: { text: string; from: string; time: string; subject: string }[];
}

export interface MailTonnageStats {
  outwardMt: number;
  inwardMt: number;
  totalMt: number;
  vehicleCount: number;
  detailLine: string;
}

export interface MailBriefingSummary {
  dateStr: string;
  totalRaw: number;
  companyItems: ClassifiedMailItem[];
  draftItems: ClassifiedMailItem[];
  ignoredItems: ClassifiedMailItem[];
  groups: MailDepartmentGroup[];
  allActionItems: {
    department: MailDepartment;
    text: string;
    from: string;
    time: string;
    subject: string;
  }[];
  tonnage: MailTonnageStats;
  hasCompanyUpdates: boolean;
  emptyMessage: string;
}

export interface MailAiExtracted {
  department: MailDepartment;
  refMetric: string;
  urgent: boolean;
  actionRequired: string;
  summary: string;
}

export interface MailAiChatResponse {
  title: string;
  answer: string;
  highlights: string[];
  actionItems: string[];
  matchedIds: string[];
  extracted?: MailAiExtracted;
}

export interface MailAiQuickPeekResponse {
  headline: string;
  urgentDecisions: {
    department: string;
    action: string;
    source: string;
    metric: string;
  }[];
  dispatchAndDeals: {
    sender: string;
    metric: string;
    summary: string;
  }[];
  financeUpdates: {
    sender: string;
    metric: string;
    summary: string;
  }[];
  executiveShareText: string;
}

export type Priority = 'Low' | 'Medium' | 'High';
export type RepeatMode = 'none' | 'daily';

export type AuditCategory =
  | 'Sign-in'
  | 'Navigation'
  | 'Task'
  | 'User'
  | 'Delete'
  | 'Attendance'
  | 'Calendar'
  | 'Role'
  | 'Security'
  | 'Export'
  | 'Upload'
  | 'Share'
  | 'Ticket'
  | 'Mail'
  | 'WhatsApp'
  | 'System';

export const ALL_AUDIT_CATEGORIES: AuditCategory[] = [
  'Sign-in',
  'Navigation',
  'Task',
  'Attendance',
  'Calendar',
  'Ticket',
  'Share',
  'Upload',
  'Mail',
  'WhatsApp',
  'User',
  'Role',
  'Security',
  'Export',
  'Delete',
  'System',
];

export interface DirectoryEntry {
  empId: string;
  docId: string;
  name: string;
  role: string;
  branch: string;
  location: string;
  designation: string;
  joinedAt: string;
  photoUrl: string;
  active: boolean;
  authUid: string;
  orgId: 'kejmin';
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface UserPrivate {
  empId: string;
  docId: string;
  authUid: string;
  email: string;
  phone: string;
  whatsappPhone?: string;
  passwordHash: string;
  passwordSalt: string;
  twoStepEnabled: boolean;
  active: boolean;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export type WhatsAppConnectionStatus =
  | 'connected'
  | 'disconnected'
  | 'qr'
  | 'connecting'
  | 'initializing';

export interface WhatsAppSystemState {
  status: WhatsAppConnectionStatus | string;
  qr?: string | null;
  phone?: string | null;
  connectedNumber?: string | null;
  number?: string | null;
  name?: string | null;
  command?: string | null;
  updatedAt?: number | null;
  error?: string | null;
}

export interface RtdbUserPhoneProfile {
  userId?: string;
  docId?: string;
  empId?: string;
  employeeId?: string;
  authUid?: string;
  name?: string;
  fullName?: string;
  email?: string;
  department?: string;
  branch?: string;
  role?: string;
  whatsappPhone?: string;
  phone?: string;
  mobile?: string;
  contactNumber?: string;
  updatedAt?: number;
}

export interface ResolvedUserPhoneInfo {
  userId: string;
  empId: string;
  employeeName: string;
  phone: string;
  isReady: boolean;
  directoryEntry?: DirectoryEntry;
}

export type WhatsAppQueueStatus = 'pending' | 'sent' | 'failed';

export interface WhatsAppQueueItem {
  id: string;
  taskId: string;
  userId: string;
  employeeName: string;
  phone: string;
  resolvedPhone?: string;
  department: string;
  taskTitle: string;
  dueDate: string;
  message: string;
  status: WhatsAppQueueStatus;
  error?: string;
  createdAt?: number;
  sentAt?: number;
}

export interface RoleDefinition {
  roleId: string;
  name: string;
  branchScope: string;
  locationScope: string;
  permissions: number[];
  builtin: boolean;
  orgId: 'kejmin';
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface OrgUnit {
  id: string;
  name: string;
  code: string;
  active: boolean;
  orgId: 'kejmin';
  createdAt?: Timestamp;
}

export interface WorkflowPath {
  pathId: string;
  name: string;
  stages: string[];
  orgId: 'kejmin';
  createdBy: string;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface TaskDoc {
  taskId: string;
  title: string;
  branch: string;
  location: string;
  priority: Priority;
  pathId: string;
  path: string[];
  stage: number;
  dueAt: string;
  dueTime?: string;
  repeatMode?: RepeatMode;
  repeatSeriesId?: string;
  status: 'open' | 'closed';
  proofs: string[];
  lastSendBackReason: string;
  createdBy: string;
  createdByUid: string;
  orgId: 'kejmin';
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface ScoreEvent {
  eventId: string;
  uid: string;
  employeeName: string;
  taskId: string;
  points: number;
  reason: string;
  date: string;
  actorUid: string;
  orgId: 'kejmin';
  at?: Timestamp;
}

export interface AttendanceRecord {
  recordId: string;
  uid: string;
  employeeName: string;
  date: string;
  in: string;
  out: string;
  breaks: string[];
  location: string;
  note: string;
  correctedBy: string;
  actorUid: string;
  orgId: 'kejmin';
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export type TodoNoteColor = 'yellow' | 'blue' | 'green' | 'pink';

export interface CalendarTodo {
  todoId: string;
  empId: string;
  employeeName: string;
  date: string;
  text: string;
  done: boolean;
  color: TodoNoteColor;
  actorUid: string;
  orgId: 'kejmin';
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface Holiday {
  holidayId: string;
  date: string;
  location: string;
  name: string;
  orgId: 'kejmin';
  createdAt?: Timestamp;
}

export interface AttendanceSettings {
  settingId: 'attendance';
  wd: number[];
  st: string;
  en: string;
  gr: number;
  orgId: 'kejmin';
  updatedAt?: Timestamp;
}

export interface AuditLogEntry {
  logId: string;
  actor: string;
  actorUserId: string;
  actorUid: string;
  category: AuditCategory;
  action: string;
  target: string;
  before: string;
  after: string;
  orgId: 'kejmin';
  at?: Timestamp;
}

export interface NotificationDoc {
  notifId: string;
  recipientName: string;
  title: string;
  message: string;
  type: 'assigned' | 'sendback' | 'reminder' | 'overdue' | 'escalation';
  taskId: string;
  read: boolean;
  actorUid: string;
  orgId: 'kejmin';
  createdAt?: Timestamp;
}

export type ShareAccessScope = 'all' | 'branch' | 'location' | 'selected';

export const SHARED_FILE_CATEGORIES = [
  'General',
  'Reports',
  'SOP / Policy',
  'Lab / Quality',
  'Finance',
  'Plant Ops',
  'HR & Admin',
] as const;

export interface SharedFolderDoc {
  folderId: string;
  name: string;
  parentId: string;
  driveFolderId: string;
  driveUrl: string;
  branch: string;
  location: string;
  accessScope: ShareAccessScope;
  allowedEmpIds: string[];
  description: string;
  createdBy: string;
  createdByEmpId: string;
  createdByUid: string;
  orgId: 'kejmin';
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface SharedFileDoc {
  fileId: string;
  folderId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  driveFileId: string;
  webViewLink: string;
  webContentLink: string;
  branch: string;
  location: string;
  category: string;
  description: string;
  accessScope: ShareAccessScope;
  allowedEmpIds: string[];
  allowDownload: boolean;
  uploadedBy: string;
  uploadedByEmpId: string;
  uploadedByUid: string;
  orgId: 'kejmin';
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export type TicketStatus = 'created' | 'review' | 'resp' | 'closed' | 'reopen';
export type TicketAttachmentCategory = 'Inspection' | 'Proof' | 'Reference';

export interface TicketSubtask {
  id: string;
  t: string;
  d: boolean;
}

export interface TicketComment {
  id: string;
  u: string;
  empId: string;
  t: string;
  at: string;
}

export interface TicketLogEntry {
  t: string;
  at: string;
}

export interface SupportTicketDoc {
  ticketId: string;
  ticketNumber: number;
  title: string;
  desc: string;
  type: string;
  pri: Priority;
  status: TicketStatus;
  assignee: string;
  reporter: string;
  reporterEmpId: string;
  reporterUid: string;
  incident: string;
  labels: string[];
  subs: TicketSubtask[];
  comments: TicketComment[];
  log: TicketLogEntry[];
  attachmentCount: number;
  orgId: 'kejmin';
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface TicketAttachmentDoc {
  attachmentId: string;
  ticketId: string;
  name: string;
  type: string;
  size: number;
  cat: TicketAttachmentCategory;
  by: string;
  byUid: string;
  at: string;
  data: string;
  orgId: 'kejmin';
  createdAt?: Timestamp;
}

export const WEIGHTS: Record<Priority, number> = {
  Low: 1,
  Medium: 3,
  High: 5,
};

export const PERMISSIONS = [
  'Create tasks',
  'Design paths',
  'Approve / send back',
  'View all KPI',
  'Export reports',
  'Manage roles',
  'Manage users',
  'Correct attendance',
  'Delete tasks',
  'Share Folder',
  'Tickets',
  'Mail update',
  'View Reports',
  'View Blueprint',
  'WhatsApp Messaging, Log & Templates',
] as const;

export type PermissionCategory =
  | 'Tasks & Workflow'
  | 'KPI & Reports'
  | 'Attendance'
  | 'Workspace Modules'
  | 'Administration';

export interface PermissionMeta {
  index: number;
  label: string;
  shortLabel: string;
  category: PermissionCategory;
  description: string;
}

export const PERMISSION_CATEGORIES: PermissionCategory[] = [
  'Tasks & Workflow',
  'KPI & Reports',
  'Attendance',
  'Workspace Modules',
  'Administration',
];

export const PERMISSION_META: PermissionMeta[] = [
  {
    index: 0,
    label: 'Create tasks',
    shortLabel: 'Create tasks',
    category: 'Tasks & Workflow',
    description: 'Create operational tasks & open Workflow builder launcher',
  },
  {
    index: 1,
    label: 'Design paths',
    shortLabel: 'Design paths',
    category: 'Tasks & Workflow',
    description: 'Build and save reusable workflow path templates',
  },
  {
    index: 2,
    label: 'Approve / send back',
    shortLabel: 'Send back',
    category: 'Tasks & Workflow',
    description: 'Send active workflow tasks back to a previous stage',
  },
  {
    index: 8,
    label: 'Delete tasks',
    shortLabel: 'Delete tasks',
    category: 'Tasks & Workflow',
    description: 'Remove tasks permanently from the queue',
  },
  {
    index: 12,
    label: 'View Reports',
    shortLabel: 'Reports',
    category: 'KPI & Reports',
    description: 'Access the Reports & Analytics dashboard',
  },
  {
    index: 3,
    label: 'View all KPI',
    shortLabel: 'All KPI',
    category: 'KPI & Reports',
    description: 'View company-wide tasks, KPI scores, reports & team attendance',
  },
  {
    index: 4,
    label: 'Export reports',
    shortLabel: 'Export Excel',
    category: 'KPI & Reports',
    description: 'Download Excel reports from Reports, Tasks & Attendance',
  },
  {
    index: 7,
    label: 'Correct attendance',
    shortLabel: 'Fix attend.',
    category: 'Attendance',
    description: 'Correct employee check-in, check-out & attendance notes',
  },
  {
    index: 9,
    label: 'Share Folder',
    shortLabel: 'Share Folder',
    category: 'Workspace Modules',
    description: 'Access Share Folder & company Drive file vault',
  },
  {
    index: 10,
    label: 'Tickets',
    shortLabel: 'Tickets',
    category: 'Workspace Modules',
    description: 'Access Tickets desk to raise, track & update tickets',
  },
  {
    index: 11,
    label: 'Mail update',
    shortLabel: 'Mail update',
    category: 'Workspace Modules',
    description: 'Access daily IST Mail update briefing & share summaries',
  },
  {
    index: 13,
    label: 'View Blueprint',
    shortLabel: 'Blueprint',
    category: 'Workspace Modules',
    description: 'View system operational Blueprint documentation',
  },
  {
    index: 14,
    label: 'WhatsApp Messaging, Log & Templates',
    shortLabel: 'WhatsApp',
    category: 'Workspace Modules',
    description: 'Send WhatsApp messages & task reminders, view WhatsApp Dispatch Log, and use Message Templates',
  },
  {
    index: 5,
    label: 'Manage roles',
    shortLabel: 'Manage roles',
    category: 'Administration',
    description: 'Create custom roles & edit permissions for lower roles',
  },
  {
    index: 6,
    label: 'Manage users',
    shortLabel: 'Manage users',
    category: 'Administration',
    description: 'Access User management to create, edit & reset staff logins',
  },
];

export const BUILTIN_ROLE_DEFAULT_PERMS: Record<string, number[]> = {
  Developer: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14],
  'Company Owner': [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
  Finalizer: [0, 2, 3, 4, 9, 10, 11, 12, 13],
  Auditor: [2, 3, 4, 9, 10, 12, 13],
  'Process Coordinator': [0, 9, 10, 11, 12],
  'Plant Staff': [0, 9, 10, 12],
};

export const BUILTIN_ROLES = [
  'Developer',
  'Company Owner',
  'Finalizer',
  'Auditor',
  'Process Coordinator',
  'Plant Staff',
] as const;

export const DEFAULT_BRANCHES = [
  'MIS',
  'Operations',
  'Sales',
  'Accounts & Finance',
  'Plant Coordination',
  'HR',
];

export const DEFAULT_LOCATIONS = [
  'Bengaluru Office',
  'Plant 1',
  'Plant 2',
];

export const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

export const BOOTSTRAP_ADMIN_EMAIL = 'krushna.hka2@gmail.com';

export const ROLE_RANK: Record<string, number> = {
  Developer: 100,
  'Company Owner': 80,
  Finalizer: 60,
  Auditor: 50,
  'Process Coordinator': 30,
  'Plant Staff': 10,
};

export function getRoleRank(roleName: string): number {
  if (!roleName) return 0;
  return ROLE_RANK[roleName] ?? 20;
}

export function isDeveloperRole(roleName: string): boolean {
  return roleName === 'Developer';
}

/**
 * Task edit authorization:
 * - Only Developer, Company Owner (Owner), and Auditor can edit tasks.
 * - Process Coordinator and other roles cannot edit tasks (even ones they created).
 */
export function canEditTaskRole(roleName: string): boolean {
  const normalized = (roleName || '').trim().toLowerCase();
  return (
    normalized === 'developer' ||
    normalized === 'company owner' ||
    normalized === 'owner' ||
    normalized === 'auditor'
  );
}

/**
 * Roles & Access page visibility:
 * - Only Developer, Company Owner (Owner), Finalizer, and Auditor can view the Roles & Access page.
 * - Hidden for Process Coordinator, Plant Staff, and other roles.
 */
export function canViewRolesAccessRole(roleName: string): boolean {
  const normalized = (roleName || '').trim().toLowerCase();
  return (
    normalized === 'developer' ||
    normalized === 'company owner' ||
    normalized === 'owner' ||
    normalized === 'finalizer' ||
    normalized === 'auditor'
  );
}

/**
 * Strict role hierarchy rule:
 * - Developer has unrestricted access across the entire app.
 * - Any other role can ONLY manage or assign roles strictly lower than their own rank.
 */
export function canManageTargetRole(actorRole: string, targetRole: string): boolean {
  if (isDeveloperRole(actorRole)) return true;
  return getRoleRank(actorRole) > getRoleRank(targetRole);
}

/**
 * Strict user management rule (edit, change role, reset password, delete):
 * - Developer has full unrestricted access across the entire app.
 * - Any other user CANNOT modify/edit/delete themselves, peers (same rank), or upper roles.
 * - They can ONLY modify/edit/delete users whose role is strictly lower than their own.
 */
export function canManageUser(actor: DirectoryEntry, target: DirectoryEntry): boolean {
  if (isDeveloperRole(actor.role)) return true;
  if (actor.empId === target.empId) return false;
  return getRoleRank(actor.role) > getRoleRank(target.role);
}

