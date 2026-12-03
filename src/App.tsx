import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, signOut, User } from 'firebase/auth';
import {
  auth,
  clearDriveAccessToken,
  signInEmployeeWithPassword,
} from './firebase';
import {
  AttendanceRecord,
  AttendanceSettings,
  AuditLogEntry,
  BOOTSTRAP_ADMIN_EMAIL,
  CalendarTodo,
  canEditTaskRole,
  canViewRolesAccessRole,
  DEFAULT_BRANCHES,
  DEFAULT_LOCATIONS,
  DirectoryEntry,
  Holiday,
  isDeveloperRole,
  NotificationDoc,
  OrgUnit,
  PERMISSIONS,
  Priority,
  RoleDefinition,
  RtdbUserPhoneProfile,
  ScoreEvent,
  SharedFileDoc,
  SharedFolderDoc,
  SupportTicketDoc,
  TaskDoc,
  UserPrivate,
  ViewId,
  WhatsAppQueueItem,
  WhatsAppSystemState,
  WorkflowPath,
} from './types';
import {
  addHolidayRecord,
  adminCreateUser,
  adminDeleteUser,
  adminResetPassword,
  adminUpdateUser,
  advanceTaskStage,
  attachTaskProof,
  changeOwnPassword,
  clockInToday,
  clockOutToday,
  correctAttendanceRecord,
  createCalendarTodo,
  createCustomRole,
  createSharedFileRecord,
  createSharedFolderRecord,
  createTask,
  deleteCalendarTodo,
  deleteSharedFileRecord,
  deleteSharedFolderRecord,
  deleteTaskRecord,
  fetchLoginSlotVersion,
  getDirectoryEntryByEmpId,
  getUserPrivateRecord,
  logAuditEvent,
  markAllNotificationsRead,
  markNotificationRead,
  removeHolidayRecord,
  resetOrganizationData,
  saveAttendanceSettings,
  saveWorkflowPathTemplate,
  seedOrganizationDataIfNeeded,
  sendBackTask,
  subscribeAuditLog,
  subscribeCalendarTodos,
  subscribeCoreOrgData,
  subscribeSecondaryOrgData,
  subscribeShareFolderData,
  subscribeWorkflowPaths,
  syncAllAuthBindingSlots,
  syncBuiltInRoleAppPermissions,
  syncDailyRecurringTasks,
  toggleBreakToday,
  updateCalendarTodo,
  updateOwnPhoto,
  updateOwnProfile,
  updateRoleRecord,
  updateSharedFileRecord,
  updateSharedFolderRecord,
  updateTaskDetails,
} from './services/firestoreService';
import {
  buildUserPhoneLookup,
  enqueueMissingPhoneLog,
  enqueueWhatsAppReminder,
  fetchServerWhatsAppStatus,
  formatWhatsAppPhoneDisplay,
  getCachedWhatsAppStatus,
  isValidIndianWhatsAppPhone,
  normalizeIndianPhone,
  resolveUserPhone,
  subscribeRtdbUsers,
  subscribeWhatsAppQueue,
  subscribeWhatsAppSystem,
  syncUserPhoneToRtdb,
} from './services/whatsappService';
import { todayStr } from './utils/crypto';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LoginView } from './components/LoginView';
import { Sidebar } from './components/Sidebar';
import { Topbar } from './components/Topbar';
import { DashboardView } from './components/DashboardView';
import { LoadingScreen } from './components/LoadingScreen';
import { WhatsAppModal } from './components/WhatsAppModal';

// Code-split heavy workspace views so initial startup only downloads Login + Shell + Dashboard
const loadTasksView = () => import('./components/TasksView').then((m) => ({ default: m.TasksView }));
const loadShareFolderView = () =>
  import('./components/ShareFolderView').then((m) => ({ default: m.ShareFolderView }));
const loadWorkflowBuilderView = () =>
  import('./components/WorkflowBuilderView').then((m) => ({ default: m.WorkflowBuilderView }));
const loadKpiView = () => import('./components/KpiView').then((m) => ({ default: m.KpiView }));
const loadAttendanceView = () =>
  import('./components/AttendanceView').then((m) => ({ default: m.AttendanceView }));
const loadReportsView = () => import('./components/ReportsView').then((m) => ({ default: m.ReportsView }));
const loadRolesView = () => import('./components/RolesView').then((m) => ({ default: m.RolesView }));
const loadUsersView = () => import('./components/UsersView').then((m) => ({ default: m.UsersView }));
const loadProfileView = () => import('./components/ProfileView').then((m) => ({ default: m.ProfileView }));
const loadLogView = () => import('./components/LogView').then((m) => ({ default: m.LogView }));
const loadBlueprintView = () =>
  import('./components/BlueprintView').then((m) => ({ default: m.BlueprintView }));
const loadTicketsView = () => import('./components/TicketsView').then((m) => ({ default: m.TicketsView }));
const loadMailUpdateView = () =>
  import('./components/MailUpdateView').then((m) => ({ default: m.MailUpdateView }));

const TasksView = lazy(loadTasksView);
const ShareFolderView = lazy(loadShareFolderView);
const WorkflowBuilderView = lazy(loadWorkflowBuilderView);
const KpiView = lazy(loadKpiView);
const AttendanceView = lazy(loadAttendanceView);
const ReportsView = lazy(loadReportsView);
const RolesView = lazy(loadRolesView);
const UsersView = lazy(loadUsersView);
const ProfileView = lazy(loadProfileView);
const LogView = lazy(loadLogView);
const BlueprintView = lazy(loadBlueprintView);
const TicketsView = lazy(loadTicketsView);
const MailUpdateView = lazy(loadMailUpdateView);

const VIEW_PRELOADERS: Partial<Record<ViewId, () => Promise<unknown>>> = {
  tasks: loadTasksView,
  share: loadShareFolderView,
  flow: loadWorkflowBuilderView,
  kpi: loadKpiView,
  att: loadAttendanceView,
  rep: loadReportsView,
  roles: loadRolesView,
  usr: loadUsersView,
  prof: loadProfileView,
  log: loadLogView,
  blue: loadBlueprintView,
  tickets: loadTicketsView,
  mail: loadMailUpdateView,
};

const preloadViewChunk = (v: ViewId) => {
  const loader = VIEW_PRELOADERS[v];
  if (loader) {
    void loader().catch(() => {});
  }
};

const VIEW_LABELS: Record<ViewId, string> = {
  dash: 'Dashboard',
  tasks: 'Tasks',
  share: 'Share Folder',
  att: 'Attendance',
  flow: 'Workflow Builder',
  kpi: 'KPI & Scores',
  tickets: 'Tickets',
  rep: 'Reports',
  roles: 'Roles & Access',
  blue: 'Blueprint',
  usr: 'User Management',
  log: 'Activity Log',
  mail: 'Mail Update',
  prof: 'My Profile',
};

const DEFAULT_SETTINGS: AttendanceSettings = {
  settingId: 'attendance',
  wd: [1, 2, 3, 4, 5, 6],
  st: '09:30',
  en: '18:30',
  gr: 15,
  orgId: 'kejmin',
};

function KejminOpsApp() {
  const [authReady, setAuthReady] = useState(false);
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [activeEmpId, setActiveEmpId] = useState<string | null>(() => {
    try {
      return localStorage.getItem('kj');
    } catch {
      return null;
    }
  });
  const [authBusy, setAuthBusy] = useState(false);

  // Firestore synced collections
  const [directory, setDirectory] = useState<DirectoryEntry[]>([]);
  const [roles, setRoles] = useState<RoleDefinition[]>([]);
  const [branchesDocs, setBranchesDocs] = useState<OrgUnit[]>([]);
  const [locationsDocs, setLocationsDocs] = useState<OrgUnit[]>([]);
  const [paths, setPaths] = useState<WorkflowPath[]>([]);
  const [tasks, setTasks] = useState<TaskDoc[]>([]);
  const [scoreEvents, setScoreEvents] = useState<ScoreEvent[]>([]);
  const [attendance, setAttendance] = useState<AttendanceRecord[]>([]);
  const [holidays, setHolidays] = useState<Holiday[]>([]);
  const [settings, setSettings] = useState<AttendanceSettings>(DEFAULT_SETTINGS);
  const [notifications, setNotifications] = useState<NotificationDoc[]>([]);
  const [sharedFolders, setSharedFolders] = useState<SharedFolderDoc[]>([]);
  const [sharedFiles, setSharedFiles] = useState<SharedFileDoc[]>([]);
  const [calendarTodos, setCalendarTodos] = useState<CalendarTodo[]>([]);
  const [supportTickets, setSupportTickets] = useState<SupportTicketDoc[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [auditLogsLoaded, setAuditLogsLoaded] = useState(false);
  const [myPrivate, setMyPrivate] = useState<UserPrivate | null>(null);
  const [boundEmpIds, setBoundEmpIds] = useState<string[] | null>(null);

  // WhatsApp RTDB live state (hydrated immediately from remembered session cache until RTDB syncs)
  const [whatsappStatus, setWhatsappStatus] = useState<WhatsAppSystemState>(() =>
    getCachedWhatsAppStatus()
  );
  const [rtdbUsers, setRtdbUsers] = useState<Record<string, RtdbUserPhoneProfile>>({});
  const [waQueue, setWaQueue] = useState<WhatsAppQueueItem[]>([]);
  const [waModalOpen, setWaModalOpen] = useState(false);
  const [sentTaskIds, setSentTaskIds] = useState<Set<string>>(() => new Set());

  const [activeView, setActiveView] = useState<ViewId>('dash');
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      return localStorage.getItem('kjtheme') === 'dark' ? 'dark' : 'light';
    } catch {
      return 'light';
    }
  });
  const [mobileOpen, setMobileOpen] = useState(false);
  const [notifsOpen, setNotifsOpen] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem('kjtheme', theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
  }, []);

  useEffect(() => {
    if (!toastMsg) return;
    const t = window.setTimeout(() => setToastMsg(null), 3400);
    return () => window.clearTimeout(t);
  }, [toastMsg]);

  // Firebase Auth listener (fast-path repeat loads without blocking on seed check)
  useEffect(() => {
    const handleSeedFailure = async (e: unknown, user: User) => {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes('permission-denied') || msg.includes('Missing or insufficient permissions')) {
        await signOut(auth).catch(() => {});
        try {
          localStorage.removeItem('kj');
          localStorage.removeItem('kj_org_seeded_v1');
        } catch {
          // ignore
        }
        setActiveEmpId(null);
        setFirebaseUser(null);
      } else {
        console.error('Seeding check failed:', e);
        setFirebaseUser(user);
      }
    };

    const unsub = onAuthStateChanged(auth, async (user) => {
      if (user) {
        let alreadySeeded = false;
        try {
          alreadySeeded = localStorage.getItem('kj_org_seeded_v1') === '1';
        } catch {
          alreadySeeded = false;
        }
        if (alreadySeeded) {
          // Unlock UI immediately from Firestore IndexedDB cache while verifying in background
          setFirebaseUser(user);
          setAuthReady(true);
          void seedOrganizationDataIfNeeded(user).catch((e) => handleSeedFailure(e, user));
          return;
        }
        try {
          await seedOrganizationDataIfNeeded(user);
          setFirebaseUser(user);
        } catch (e) {
          await handleSeedFailure(e, user);
        }
      } else {
        setFirebaseUser(null);
      }
      setAuthReady(true);
    });
    return () => unsub();
  }, []);

  const isBootstrapAdmin =
    !!firebaseUser &&
    firebaseUser.email?.toLowerCase() === BOOTSTRAP_ADMIN_EMAIL.toLowerCase() &&
    firebaseUser.emailVerified;

  // Tier 1: Core workspace subscriptions (immediate on sign-in)
  useEffect(() => {
    if (!authReady || !firebaseUser || authBusy) {
      if (!firebaseUser) {
        setDirectory([]);
        setRoles([]);
        setPaths([]);
        setTasks([]);
        setScoreEvents([]);
        setAttendance([]);
        setHolidays([]);
        setNotifications([]);
        setSharedFolders([]);
        setSharedFiles([]);
        setCalendarTodos([]);
        setSupportTickets([]);
        setAuditLogs([]);
      }
      return;
    }

    const unsub = subscribeCoreOrgData({
      onDirectory: setDirectory,
      onRoles: setRoles,
      onBranches: setBranchesDocs,
      onLocations: setLocationsDocs,
      onTasks: setTasks,
      onAttendance: setAttendance,
      onSettings: (s) => {
        if (s) setSettings(s);
      },
      onNotifications: setNotifications,
    });
    return () => unsub();
  }, [authReady, firebaseUser, authBusy]);

  // Tier 2: Secondary collections (scoreEvents, holidays, supportTickets) — deferred slightly so first paint is instant
  useEffect(() => {
    if (!authReady || !firebaseUser || authBusy) return;
    let unsub: (() => void) | null = null;
    const immediate = activeView !== 'dash';
    const attach = () => {
      unsub = subscribeSecondaryOrgData({
        onScoreEvents: setScoreEvents,
        onHolidays: setHolidays,
        onSupportTickets: setSupportTickets,
      });
    };
    if (immediate) {
      attach();
      return () => {
        unsub?.();
      };
    }
    const timer = window.setTimeout(attach, 140);
    return () => {
      window.clearTimeout(timer);
      unsub?.();
    };
  }, [authReady, firebaseUser, authBusy, activeView === 'dash']);

  // Tier 3 (On-demand): Share Folder collections only subscribed while Share Folder is open
  useEffect(() => {
    if (!authReady || !firebaseUser || authBusy || activeView !== 'share') return;
    return subscribeShareFolderData({
      onSharedFolders: setSharedFolders,
      onSharedFiles: setSharedFiles,
    });
  }, [authReady, firebaseUser, authBusy, activeView]);

  // Tier 3 (On-demand): Workflow path templates only subscribed while Workflow Builder is open
  useEffect(() => {
    if (!authReady || !firebaseUser || authBusy || activeView !== 'flow') return;
    return subscribeWorkflowPaths(setPaths);
  }, [authReady, firebaseUser, authBusy, activeView]);

  // Tier 3 (On-demand): Calendar sticky-note to-dos only subscribed while Attendance is open
  useEffect(() => {
    if (!authReady || !firebaseUser || authBusy || activeView !== 'att') return;
    return subscribeCalendarTodos(setCalendarTodos);
  }, [authReady, firebaseUser, authBusy, activeView]);

  // Active KEJMIN OPS employee profile (falls back to matching authUid if localStorage was cleared)
  const me = useMemo(() => {
    if (!firebaseUser) return null;
    if (activeEmpId) {
      const byId = directory.find((d) => d.empId === activeEmpId && d.active);
      if (byId) return byId;
    }
    return directory.find((d) => d.authUid === firebaseUser.uid && d.active) || null;
  }, [firebaseUser, activeEmpId, directory]);

  useEffect(() => {
    if (me && activeEmpId !== me.empId) {
      setActiveEmpId(me.empId);
      try {
        localStorage.setItem('kj', me.empId);
      } catch {
        // ignore
      }
    }
  }, [me, activeEmpId]);

  // Record session start once per browser tab when an already-authenticated user opens/reloads the workspace
  const sessionLoggedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!authReady || !firebaseUser || !me || authBusy) return;
    const key = `${firebaseUser.uid}:${me.empId}`;
    if (sessionLoggedRef.current === key) return;
    sessionLoggedRef.current = key;
    try {
      const storageKey = `kj_sess_logged_${key}`;
      if (sessionStorage.getItem(storageKey) === '1') return;
      sessionStorage.setItem(storageKey, '1');
    } catch {
      // ignore storage errors
    }
    void logAuditEvent({
      actor: me.name,
      actorUserId: me.empId,
      category: 'Sign-in',
      action: `opened active workspace session (${me.role} · ${me.location})`,
      target: me.empId,
    });
  }, [authReady, firebaseUser, me, authBusy]);

  // Load private record (phone/2FA) for active user when available
  useEffect(() => {
    if (!firebaseUser || !me) {
      setMyPrivate(null);
      return;
    }
    getUserPrivateRecord(me.empId)
      .then(setMyPrivate)
      .catch(() => setMyPrivate(null));
  }, [firebaseUser, me]);

  // Live WhatsApp bridge status (built-in server bridge + Firebase RTDB sync), user phone map, and dispatch queue
  useEffect(() => {
    if (!authReady || !firebaseUser || authBusy) {
      if (!firebaseUser) {
        setWhatsappStatus({ status: 'disconnected', qr: null, phone: null });
        setRtdbUsers({});
        setWaQueue([]);
        setSentTaskIds(new Set());
      }
      return;
    }
    let active = true;
    fetchServerWhatsAppStatus()
      .then((serverState) => {
        if (active) setWhatsappStatus(serverState);
      })
      .catch(() => {});

    const unsubSys = subscribeWhatsAppSystem((rtdbState) => {
      if (!active) return;
      // Preserve live server QR / connected state if RTDB lags behind server bridge
      setWhatsappStatus((prev) => {
        if (rtdbState.status === 'connected' || rtdbState.qr) return rtdbState;
        if (prev.status === 'connected' || prev.qr) return prev;
        return rtdbState;
      });
    });
    const unsubUsers = subscribeRtdbUsers(setRtdbUsers);
    const unsubQueue = subscribeWhatsAppQueue(setWaQueue);
    return () => {
      active = false;
      unsubSys();
      unsubUsers();
      unsubQueue();
    };
  }, [authReady, firebaseUser, authBusy]);

  // One-way backfill of current user's normalized phone from Firestore to RTDB if RTDB lacks it
  useEffect(() => {
    if (!me || !myPrivate) return;
    const raw = myPrivate.whatsappPhone || myPrivate.phone || '';
    const normalized = normalizeIndianPhone(raw);
    if (!isValidIndianWhatsAppPhone(normalized)) return;
    const existing = rtdbUsers[me.docId];
    const existingNorm = normalizeIndianPhone(existing?.whatsappPhone || existing?.phone);
    if (existingNorm === normalized) return;
    syncUserPhoneToRtdb({
      userId: me.docId,
      empId: me.empId,
      name: me.name,
      email: myPrivate.email,
      department: me.branch,
      role: me.role,
      rawPhone: normalized,
    }).catch(() => {});
  }, [me, myPrivate, rtdbUsers]);

  // Live user phone dictionary keyed by userId/docId, empId, authUid, email, and fullName
  const userPhoneLookup = useMemo(
    () => buildUserPhoneLookup(directory, rtdbUsers, myPrivate),
    [directory, rtdbUsers, myPrivate]
  );

  const handleSignIn = async (empId: string, password: string): Promise<string | null> => {
    const cleanId = empId.trim().toLowerCase();
    if (!cleanId || !password) {
      return 'Please enter your User ID and password.';
    }
    if (!/^[a-z0-9._]{3,20}$/.test(cleanId)) {
      return 'Incorrect user ID or password.';
    }

    setAuthBusy(true);
    try {
      const serverVersion = await fetchLoginSlotVersion(cleanId);
      const versionsToTry =
        serverVersion === 1 ? [1, 2, 3] : [serverVersion, serverVersion + 1];

      let fbUser: User | null = null;
      let lastAuthErr: unknown = null;
      for (const v of versionsToTry) {
        try {
          fbUser = await signInEmployeeWithPassword(cleanId, password, v);
          break;
        } catch (err: unknown) {
          lastAuthErr = err;
          const code = (err as { code?: string })?.code || '';
          if (
            code === 'auth/invalid-credential' ||
            code === 'auth/wrong-password' ||
            code === 'auth/user-not-found'
          ) {
            continue;
          }
          throw err;
        }
      }

      if (!fbUser) {
        throw lastAuthErr || new Error('Incorrect user ID or password.');
      }

      setFirebaseUser(fbUser);

      // Confirm the signed-in Firebase UID matches an active KEJMIN OPS directory profile
      let dir: DirectoryEntry | null = null;
      try {
        dir = await getDirectoryEntryByEmpId(cleanId);
      } catch {
        dir = null;
      }

      if (!dir || !dir.active || (dir.authUid && dir.authUid !== fbUser.uid)) {
        await signOut(auth).catch(() => {});
        setFirebaseUser(null);
        return !dir
          ? 'This account is no longer active. Contact an administrator.'
          : !dir.active
            ? 'This account has been deactivated.'
            : 'Your password was recently reset. Please ask your administrator for the latest password.';
      }

      try {
        localStorage.setItem('kj', dir.empId);
      } catch {
        // ignore
      }
      setActiveEmpId(dir.empId);
      setActiveView('dash');
      const key = `${fbUser.uid}:${dir.empId}`;
      sessionLoggedRef.current = key;
      try {
        sessionStorage.setItem(`kj_sess_logged_${key}`, '1');
      } catch {
        // ignore
      }
      await logAuditEvent({
        actor: dir.name,
        actorUserId: dir.empId,
        category: 'Sign-in',
        action: `signed in (${dir.role} · ${dir.branch} · ${dir.location})`,
        target: dir.empId,
      });
      return null;
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code || '';
      if (code === 'auth/operation-not-allowed') {
        return 'Direct User ID sign-in is not enabled in Firebase Authentication yet. Ask the administrator to enable Email/Password sign-in in Firebase Console.';
      }
      if (code === 'auth/too-many-requests') {
        return 'Too many failed sign-in attempts. Please wait a few minutes and try again.';
      }
      if (
        code === 'auth/invalid-credential' ||
        code === 'auth/wrong-password' ||
        code === 'auth/user-not-found' ||
        code === 'auth/invalid-email'
      ) {
        return 'Incorrect user ID or password. Passwords are case-sensitive — check the exact password or reset it once in Users (after signing in with Google as Admin).';
      }
      const msg = err instanceof Error ? err.message : String(err);
      return msg || 'Sign-in failed.';
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogout = useCallback(async () => {
    if (me) {
      await logAuditEvent({
        actor: me.name,
        actorUserId: me.empId,
        category: 'Sign-in',
        action: 'signed out',
        target: me.empId,
      });
      try {
        if (firebaseUser) {
          sessionStorage.removeItem(`kj_sess_logged_${firebaseUser.uid}:${me.empId}`);
        }
      } catch {
        // ignore
      }
    }
    sessionLoggedRef.current = null;
    try {
      localStorage.removeItem('kj');
    } catch {
      // ignore
    }
    setActiveEmpId(null);
    clearDriveAccessToken();
    await signOut(auth).catch(() => {});
  }, [me, firebaseUser]);

  // Always keep LoginView and pre-auth LoadingScreen in Light Mode; apply user's selected theme inside authenticated workspace
  const effectiveTheme: 'light' | 'dark' =
    authReady && firebaseUser && me ? theme : 'light';

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = effectiveTheme;
    root.classList.toggle('dark', effectiveTheme === 'dark');
    const csMeta = document.querySelector('meta[name="color-scheme"]');
    if (csMeta) csMeta.setAttribute('content', effectiveTheme);
    const tcMeta = document.querySelector('meta[name="theme-color"]');
    if (tcMeta) tcMeta.setAttribute('content', effectiveTheme === 'dark' ? '#000000' : '#1E3A8A');
    const sbMeta = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
    if (sbMeta) sbMeta.setAttribute('content', effectiveTheme === 'dark' ? 'black-translucent' : 'default');
  }, [effectiveTheme]);

  // Derived permissions & lists
  const branches = useMemo(
    () => (branchesDocs.length ? branchesDocs.filter((b) => b.active).map((b) => b.name) : DEFAULT_BRANCHES),
    [branchesDocs]
  );
  const locations = useMemo(
    () => (locationsDocs.length ? locationsDocs.filter((l) => l.active).map((l) => l.name) : DEFAULT_LOCATIONS),
    [locationsDocs]
  );

  const myRoleObj = useMemo(() => {
    if (!me) return null;
    const target = me.role.trim().toLowerCase();
    return roles.find((r) => r.name.trim().toLowerCase() === target) || null;
  }, [me, roles]);

  const isDev = !!me && isDeveloperRole(me.role);
  const isAdmin = !!me && (isDev || me.role === 'Company Owner');
  const myRolePermissions = useMemo(
    () => (isDev ? PERMISSIONS.map((_, idx) => idx) : myRoleObj?.permissions || []),
    [isDev, myRoleObj]
  );

  const hasV2RolePerms = useMemo(
    () => roles.some((r) => (r.permissions || []).some((p) => p >= 10)),
    [roles]
  );

  // Dedicated live auditLog subscription for Developers — kept continuously active while signed in so every record streams in real time
  useEffect(() => {
    if (!authReady || !firebaseUser || (!isBootstrapAdmin && !isDev)) {
      setAuditLogs([]);
      setAuditLogsLoaded(false);
      return;
    }
    const unsub = subscribeAuditLog((items) => {
      setAuditLogs(items);
      setAuditLogsLoaded(true);
    });
    return () => unsub();
  }, [authReady, firebaseUser, isBootstrapAdmin, isDev]);

  // Keep server login-slot version cache synced whenever an Admin/Developer opens User Management or Profile
  useEffect(() => {
    if (!authReady || !firebaseUser || (!isBootstrapAdmin && !isAdmin)) {
      setBoundEmpIds(null);
      return;
    }
    if (activeView !== 'usr' && activeView !== 'prof') return;
    syncAllAuthBindingSlots()
      .then(setBoundEmpIds)
      .catch(() => {});
  }, [authReady, firebaseUser, isBootstrapAdmin, isAdmin, activeView]);

  // One-time auto-sync of new app option permissions onto existing built-in roles when Developer opens app
  const roleSyncAttemptedRef = useRef(false);
  useEffect(() => {
    if (
      !authReady ||
      !firebaseUser ||
      !me ||
      !isDev ||
      !auditLogsLoaded ||
      roles.length === 0 ||
      hasV2RolePerms ||
      roleSyncAttemptedRef.current
    ) {
      return;
    }
    if (auditLogs.some((l) => l.target === 'roles_v2_sync')) return;
    roleSyncAttemptedRef.current = true;
    syncBuiltInRoleAppPermissions({ actor: me, roles }).catch((err) => {
      console.error('Role app permissions sync failed:', err);
    });
  }, [authReady, firebaseUser, me, isDev, auditLogsLoaded, roles, hasV2RolePerms, auditLogs]);

  const canCreateTasks = !!me && (isDev || myRolePermissions.includes(0));
  const canDesignPaths = !!me && (isDev || myRolePermissions.includes(1));
  const canSendBack = !!me && (isDev || myRolePermissions.includes(2));
  const canSeeAll = !!me && (isDev || myRolePermissions.includes(3));
  const canExportReports = !!me && (isDev || myRolePermissions.includes(4));
  const canManageRoles = !!me && (isDev || myRolePermissions.includes(5));
  const canManageUsers = !!me && (isDev || myRolePermissions.includes(6));
  const canCorrectAttendance = !!me && (isDev || myRolePermissions.includes(7));
  const canDeleteTasks = !!me && (isDev || myRolePermissions.includes(8));
  const canAccessShareFolder = !!me && (isDev || myRolePermissions.includes(9));
  const canAccessTickets = !!me && (isDev || !hasV2RolePerms || myRolePermissions.includes(10));
  const canAccessMailUpdate = !!me && (isDev || !hasV2RolePerms || myRolePermissions.includes(11));
  const canViewReports = !!me && (isDev || !hasV2RolePerms || myRolePermissions.includes(12));
  const canViewBlueprint = !!me && (isDev || !hasV2RolePerms || myRolePermissions.includes(13));
  const canAccessWhatsApp = !!me && (isDev || myRolePermissions.includes(14));
  const canViewRolesAccess = !!me && canViewRolesAccessRole(me.role);

  useEffect(() => {
    if (!canAccessWhatsApp && waModalOpen) {
      setWaModalOpen(false);
    }
  }, [canAccessWhatsApp, waModalOpen]);

  const handleOpenWhatsApp = useCallback(() => {
    if (!canAccessWhatsApp) {
      showToast('Your role does not have WhatsApp access');
      return;
    }
    if (me) {
      void logAuditEvent({
        actor: me.name,
        actorUserId: me.empId,
        category: 'WhatsApp',
        action: 'opened WhatsApp link & status modal',
        target: 'whatsapp_modal',
      });
    }
    setWaModalOpen(true);
  }, [canAccessWhatsApp, me, showToast]);

  const handleSendWhatsAppReminder = useCallback(
    async (task: TaskDoc) => {
      if (!canAccessWhatsApp) {
        showToast('Your role does not have WhatsApp access');
        return;
      }
      if (whatsappStatus.status !== 'connected') {
        showToast('Connect WhatsApp in Workflow Builder first');
        return;
      }
      const assignee = task.path[task.stage] || '';
      const resolved = resolveUserPhone(assignee, userPhoneLookup);
      if (!resolved.isReady) {
        showToast(`No valid mobile number for ${assignee || 'assignee'} — add it in User management`);
        return;
      }
      try {
        const res = await enqueueWhatsAppReminder({ task, resolved });
        setSentTaskIds((prev) => {
          const next = new Set(prev);
          next.add(task.taskId);
          return next;
        });
        if (me) {
          void logAuditEvent({
            actor: me.name,
            actorUserId: me.empId,
            category: 'WhatsApp',
            action: `sent WhatsApp task reminder to ${res.employeeName} (${formatWhatsAppPhoneDisplay(res.phone)}) for "${task.title}"`,
            target: task.taskId,
          });
        }
        showToast(
          `WhatsApp reminder queued for ${res.employeeName} (${formatWhatsAppPhoneDisplay(res.phone)})`
        );
      } catch (err: unknown) {
        showToast(
          err instanceof Error ? err.message : 'Could not queue WhatsApp reminder'
        );
      }
    },
    [canAccessWhatsApp, whatsappStatus.status, userPhoneLookup, me, showToast]
  );

  const handleNotifyAllPending = useCallback(
    async (pendingTasks: TaskDoc[]) => {
      if (!canAccessWhatsApp) {
        showToast('Your role does not have WhatsApp access');
        return;
      }
      if (whatsappStatus.status !== 'connected') {
        showToast('Connect WhatsApp in Workflow Builder first');
        return;
      }
      let queued = 0;
      let skipped = 0;
      const newlySent: string[] = [];

      for (const task of pendingTasks) {
        const assignee = task.path[task.stage] || '';
        const resolved = resolveUserPhone(assignee, userPhoneLookup);
        if (!resolved.isReady) {
          skipped++;
          await enqueueMissingPhoneLog({ task, resolved }).catch(() => {});
          continue;
        }
        try {
          await enqueueWhatsAppReminder({ task, resolved });
          queued++;
          newlySent.push(task.taskId);
        } catch {
          skipped++;
        }
      }

      if (newlySent.length > 0) {
        setSentTaskIds((prev) => {
          const next = new Set(prev);
          newlySent.forEach((id) => next.add(id));
          return next;
        });
      }

      if (me && (queued > 0 || skipped > 0)) {
        void logAuditEvent({
          actor: me.name,
          actorUserId: me.empId,
          category: 'WhatsApp',
          action: `bulk notified pending task assignees via WhatsApp · ${queued} queued, ${skipped} skipped`,
          target: 'whatsapp_bulk_pending',
        });
      }

      if (queued > 0 && skipped > 0) {
        showToast(
          `Queued ${queued} WhatsApp reminder${queued === 1 ? '' : 's'} · ${skipped} skipped (no phone number)`
        );
      } else if (queued > 0) {
        showToast(
          `Queued ${queued} WhatsApp reminder${queued === 1 ? '' : 's'} for pending tasks`
        );
      } else if (skipped > 0) {
        showToast(
          `${skipped} pending task${skipped === 1 ? '' : 's'} skipped — add mobile numbers in User management`
        );
      } else {
        showToast('No pending tasks to notify');
      }
    },
    [canAccessWhatsApp, whatsappStatus.status, userPhoneLookup, me, showToast]
  );

  // If live role permissions are updated and revoke access to the active view, return to dashboard immediately
  useEffect(() => {
    if (!me || (!isDev && roles.length === 0)) return;
    if (activeView === 'log' && !isDev) {
      setActiveView('dash');
    } else if (activeView === 'usr' && !canManageUsers) {
      setActiveView('dash');
    } else if (activeView === 'roles' && !canViewRolesAccess) {
      setActiveView('dash');
    } else if (activeView === 'flow' && !canCreateTasks && !canDesignPaths) {
      setActiveView('dash');
    } else if (activeView === 'share' && !canAccessShareFolder) {
      setActiveView('dash');
    } else if (activeView === 'tickets' && !canAccessTickets) {
      setActiveView('dash');
    } else if (activeView === 'mail' && !canAccessMailUpdate) {
      setActiveView('dash');
    } else if (activeView === 'rep' && !canViewReports) {
      setActiveView('dash');
    } else if (activeView === 'blue' && !canViewBlueprint) {
      setActiveView('dash');
    }
  }, [
    me,
    isDev,
    roles.length,
    activeView,
    canManageUsers,
    canViewRolesAccess,
    canCreateTasks,
    canDesignPaths,
    canAccessShareFolder,
    canAccessTickets,
    canAccessMailUpdate,
    canViewReports,
    canViewBlueprint,
  ]);

  // Track calendar date rollover so daily tasks auto-open when a new day starts
  const [todayKey, setTodayKey] = useState(() => todayStr());
  useEffect(() => {
    const id = window.setInterval(() => {
      const next = todayStr();
      setTodayKey((prev) => (prev === next ? prev : next));
    }, 60 * 1000);
    return () => window.clearInterval(id);
  }, []);

  // Auto-run daily recurring tasks for today if today is not Sunday or a Holiday
  const lastDailySyncKeyRef = useRef('');
  useEffect(() => {
    if (!authReady || !firebaseUser || !me || tasks.length === 0) return;
    const dailySignature = tasks
      .filter((t) => t.repeatMode === 'daily')
      .map((t) => `${t.repeatSeriesId || t.taskId}:${t.dueAt}`)
      .sort()
      .join('|');
    if (!dailySignature) return;
    const syncKey = `${todayKey}|${me.empId}|${holidays.length}|${dailySignature}`;
    if (lastDailySyncKeyRef.current === syncKey) return;
    lastDailySyncKeyRef.current = syncKey;
    syncDailyRecurringTasks({ tasks, holidays, actor: me }).catch((err) => {
      console.error('Daily recurring task sync failed:', err);
    });
  }, [authReady, firebaseUser, me, tasks, holidays, todayKey]);

  const myTasks = useMemo(() => {
    if (!me) return [];
    const seriesKeyOf = (t: TaskDoc) =>
      t.repeatSeriesId || `${t.title.trim().toLowerCase()}|${t.branch}|${t.location}`;
    const dailySeriesWithTodayRun = new Set(
      tasks
        .filter((t) => t.repeatMode === 'daily' && t.dueAt === todayKey)
        .map(seriesKeyOf)
    );
    const visible = tasks.filter((t) => {
      if (
        t.repeatMode === 'daily' &&
        t.status === 'open' &&
        t.dueAt > todayKey &&
        dailySeriesWithTodayRun.has(seriesKeyOf(t))
      ) {
        return false;
      }
      return true;
    });
    const sorted = [...visible].sort(
      (a, b) => (b.createdAt?.toMillis() || 0) - (a.createdAt?.toMillis() || 0)
    );
    return canSeeAll ? sorted : sorted.filter((t) => t.path.includes(me.name));
  }, [me, tasks, canSeeAll, todayKey]);

  const waitingOnMeCount = useMemo(() => {
    if (!me) return 0;
    return myTasks.filter(
      (t) =>
        t.stage < t.path.length &&
        t.status !== 'closed' &&
        !(t.repeatMode === 'daily' && t.dueAt > todayKey) &&
        t.path[t.stage] === me.name
    ).length;
  }, [me, myTasks, todayKey]);

  const openTicketsCount = useMemo(
    () => supportTickets.filter((t) => t.status !== 'closed').length,
    [supportTickets]
  );

  // Activity feed for Reports & Profile derived from real auditLog or recent scoreEvents
  const activityFeed = useMemo(() => {
    if (auditLogs.length) {
      return [...auditLogs]
        .sort((a, b) => (b.at?.toMillis() || 0) - (a.at?.toMillis() || 0))
        .slice(0, 30)
        .map((l) => ({
          date: l.at
            ? `${l.at.toDate().getFullYear()}-${String(l.at.toDate().getMonth() + 1).padStart(
                2,
                '0'
              )}-${String(l.at.toDate().getDate()).padStart(2, '0')}`
            : todayStr(),
          text: `${l.actor} ${l.action}`,
        }));
    }
    return [...scoreEvents]
      .sort((a, b) => (b.at?.toMillis() || 0) - (a.at?.toMillis() || 0))
      .slice(0, 20)
      .map((s) => ({
        date: s.date,
        text: `${s.employeeName}: ${s.reason} (${s.points >= 0 ? '+' : ''}${s.points} pts)`,
      }));
  }, [auditLogs, scoreEvents]);

  const handleNavigate = useCallback((v: ViewId) => {
    const denyAccess = (label: string, toastText?: string) => {
      if (toastText) showToast(toastText);
      if (me) {
        void logAuditEvent({
          actor: me.name,
          actorUserId: me.empId,
          category: 'Security',
          action: `attempted to open restricted module "${label}"`,
          target: v,
        });
      }
      setActiveView('dash');
    };

    if (v === 'log' && !isDev) {
      denyAccess(VIEW_LABELS.log);
      return;
    }
    if (v === 'usr' && !canManageUsers) {
      denyAccess(VIEW_LABELS.usr);
      return;
    }
    if (v === 'roles' && !canViewRolesAccess) {
      denyAccess(VIEW_LABELS.roles, 'Your role does not have access to Roles & access');
      return;
    }
    if (v === 'flow' && !canCreateTasks && !canDesignPaths) {
      denyAccess(VIEW_LABELS.flow, 'Your role does not have permission to create tasks or design paths');
      return;
    }
    if (v === 'share' && !canAccessShareFolder) {
      denyAccess(VIEW_LABELS.share, 'Your role does not have access to Share Folder');
      return;
    }
    if (v === 'tickets' && !canAccessTickets) {
      denyAccess(VIEW_LABELS.tickets, 'Your role does not have access to Tickets');
      return;
    }
    if (v === 'mail' && !canAccessMailUpdate) {
      denyAccess(VIEW_LABELS.mail, 'Your role does not have access to Mail update');
      return;
    }
    if (v === 'rep' && !canViewReports) {
      denyAccess(VIEW_LABELS.rep, 'Your role does not have access to Reports');
      return;
    }
    if (v === 'blue' && !canViewBlueprint) {
      denyAccess(VIEW_LABELS.blue, 'Your role does not have access to Blueprint');
      return;
    }
    if (me && v !== activeView) {
      void logAuditEvent({
        actor: me.name,
        actorUserId: me.empId,
        category: 'Navigation',
        action: `opened ${VIEW_LABELS[v] || v} page`,
        target: v,
        before: VIEW_LABELS[activeView] || activeView,
        after: VIEW_LABELS[v] || v,
      });
    }
    setActiveView(v);
    try {
      window.scrollTo({ top: 0, behavior: 'auto' });
    } catch {
      // ignore scroll errors
    }
  }, [
    me,
    activeView,
    isDev,
    canManageUsers,
    canViewRolesAccess,
    canCreateTasks,
    canDesignPaths,
    canAccessShareFolder,
    canAccessTickets,
    canAccessMailUpdate,
    canViewReports,
    canViewBlueprint,
    showToast,
  ]);

  const handleSetTheme = useCallback(
    (nextTheme: 'light' | 'dark') => {
      setTheme((prev) => {
        if (prev !== nextTheme && me) {
          void logAuditEvent({
            actor: me.name,
            actorUserId: me.empId,
            category: 'System',
            action: `switched workspace theme to ${nextTheme === 'dark' ? 'Dark' : 'Light'} mode`,
            target: 'theme',
            before: prev,
            after: nextTheme,
          });
        }
        return nextTheme;
      });
    },
    [me]
  );

  const handleToggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === 'dark' ? 'light' : 'dark';
      if (me) {
        void logAuditEvent({
          actor: me.name,
          actorUserId: me.empId,
          category: 'System',
          action: `switched workspace theme to ${next === 'dark' ? 'Dark' : 'Light'} mode`,
          target: 'theme',
          before: prev,
          after: next,
        });
      }
      return next;
    });
  }, [me]);

  const handleCloseMobile = useCallback(() => {
    setMobileOpen(false);
  }, []);

  const handleToggleMobile = useCallback(() => {
    setMobileOpen((o) => !o);
  }, []);

  const handleOpenNotifications = useCallback(() => {
    setNotifsOpen(true);
    if (me) {
      void logAuditEvent({
        actor: me.name,
        actorUserId: me.empId,
        category: 'System',
        action: 'opened notifications panel',
        target: 'notifications',
      });
    }
  }, [me]);

  const handleMarkRead = useCallback(
    async (id: string) => {
      const targetNotif = notifications.find((n) => n.notifId === id);
      await markNotificationRead(id).catch(() => {});
      if (me) {
        void logAuditEvent({
          actor: me.name,
          actorUserId: me.empId,
          category: 'System',
          action: targetNotif
            ? `marked notification read: "${targetNotif.title}"`
            : `marked notification ${id} as read`,
          target: id,
        });
      }
    },
    [notifications, me]
  );

  const handleMarkAllRead = useCallback(
    async (ids: string[]) => {
      await markAllNotificationsRead(ids).catch(() => {});
      if (me && ids.length > 0) {
        void logAuditEvent({
          actor: me.name,
          actorUserId: me.empId,
          category: 'System',
          action: `marked all ${ids.length} notification${ids.length === 1 ? '' : 's'} as read`,
          target: 'notifications',
        });
      }
    },
    [me]
  );

  const unreadNotifsCount = useMemo(() => {
    if (!me) return 0;
    let count = 0;
    for (let i = 0; i < notifications.length; i++) {
      if (notifications[i].recipientName === me.name && !notifications[i].read) count++;
    }
    return count;
  }, [notifications, me]);

  // Loading state while checking auth / syncing directory for authenticated session (prevents Login flash)
  if (!authReady || (firebaseUser && !me && directory.length === 0)) {
    return (
      <LoadingScreen
        message={!authReady ? 'Starting KEJMIN OPS...' : 'Loading your workspace...'}
      />
    );
  }

  if (!firebaseUser || !me) {
    return (
      <LoginView
        busy={authBusy}
        onSignIn={handleSignIn}
      />
    );
  }

  return (
    <section id="app" style={{ display: 'block' }}>
      <Sidebar
        me={me}
        canManageUsers={canManageUsers}
        canCreateTasks={canCreateTasks}
        canDesignPaths={canDesignPaths}
        canAccessShareFolder={canAccessShareFolder}
        canAccessTickets={canAccessTickets}
        canAccessMailUpdate={canAccessMailUpdate}
        canViewReports={canViewReports}
        canViewRolesAccess={canViewRolesAccess}
        canViewBlueprint={canViewBlueprint}
        activeView={activeView}
        theme={theme}
        onSetTheme={handleSetTheme}
        waitingOnMeCount={waitingOnMeCount}
        openTicketsCount={openTicketsCount}
        mobileOpen={mobileOpen}
        onCloseMobile={handleCloseMobile}
        onNavigate={handleNavigate}
        onPreloadView={preloadViewChunk}
        onLogout={handleLogout}
      />

      <main>
        <Topbar
          me={me}
          activeView={activeView}
          theme={theme}
          onToggleTheme={handleToggleTheme}
          mobileOpen={mobileOpen}
          notifications={notifications}
          tasks={tasks}
          supportTickets={supportTickets}
          notifsOpen={notifsOpen}
          onSetNotifsOpen={setNotifsOpen}
          onToggleMobile={handleToggleMobile}
          onNavigate={handleNavigate}
          onMarkRead={handleMarkRead}
          onMarkAllRead={handleMarkAllRead}
        />

        {activeView === 'dash' && (
          <DashboardView
            me={me}
            myTasks={myTasks}
            branches={branches}
            locations={locations}
            attendance={attendance}
            canCreateTasks={canCreateTasks}
            canDesignPaths={canDesignPaths}
            canViewReports={canViewReports}
            theme={theme}
            onToggleTheme={handleToggleTheme}
            unreadNotifsCount={unreadNotifsCount}
            onOpenNotifications={handleOpenNotifications}
            whatsappStatus={whatsappStatus}
            userPhoneLookup={userPhoneLookup}
            sentTaskIds={sentTaskIds}
            onSendWhatsAppReminder={canAccessWhatsApp ? handleSendWhatsAppReminder : undefined}
            onNavigate={handleNavigate}
          />
        )}

        <Suspense
          fallback={
            <div
              className="sec"
              style={{
                minHeight: 240,
                display: 'grid',
                placeItems: 'center',
                color: 'var(--mut)',
                fontSize: 13.5,
                fontWeight: 500,
              }}
            >
              Loading workspace module…
            </div>
          }
        >

        {activeView === 'tasks' && (
          <TasksView
            me={me}
            canCreateTasks={canCreateTasks}
            canSeeAll={canSeeAll}
            canSendBack={canSendBack}
            canDeleteTasks={canDeleteTasks}
            canExportReports={canExportReports}
            canCorrectAttendance={canCorrectAttendance}
            canAccessWhatsApp={canAccessWhatsApp}
            isAdmin={isAdmin}
            myTasks={myTasks}
            directory={directory}
            branches={branches}
            locations={locations}
            holidays={holidays}
            attendance={attendance}
            settings={settings}
            whatsappStatus={whatsappStatus}
            userPhoneLookup={userPhoneLookup}
            waQueue={waQueue}
            sentTaskIds={sentTaskIds}
            onSendWhatsAppReminder={handleSendWhatsAppReminder}
            onNotifyAllPending={handleNotifyAllPending}
            onNavigate={handleNavigate}
            onToast={showToast}
            onExportReport={(kind, meta) => {
              logAuditEvent({
                actor: me.name,
                actorUserId: me.empId,
                category: 'Export',
                action:
                  kind === 'attendance'
                    ? `exported attendance Excel · ${meta}`
                    : `exported task Excel report · ${meta}`,
              }).catch(() => {});
              showToast(
                kind === 'attendance'
                  ? 'Attendance Excel report downloaded'
                  : 'Complete task Excel report downloaded'
              );
            }}
            onAdvance={async (task) => {
              const res = await advanceTaskStage({ task, actor: me, directory, holidays });
              showToast(
                res.nextScheduledDate
                  ? `Stage completed, +${res.pts} pts · Next daily run opens on ${res.nextScheduledDate}`
                  : `Stage completed, +${res.pts} points awarded`
              );
            }}
            onSendBack={async (task, reason) => {
              await sendBackTask({ task, reason, actor: me, directory, scoreEvents });
              showToast('Task sent back to the previous level');
            }}
            onEditTask={async (params) => {
              if (!canEditTaskRole(me.role)) {
                showToast('Only Auditor, Company Owner, or Developer can edit tasks');
                return;
              }
              await updateTaskDetails({
                ...params,
                holidays,
                actor: me,
              });
              showToast('Task updated');
            }}
            onDeleteTask={async (task) => {
              await deleteTaskRecord({ task, actor: me });
              showToast('Task deleted');
            }}
            onAttachProof={async (task, file) => {
              await attachTaskProof({
                task,
                fileName: file.name,
                fileType: file.type,
                fileSizeBytes: file.size,
                actor: me,
              });
              showToast('Proof attached to task');
            }}
          />
        )}

        {activeView === 'share' && canAccessShareFolder && (
          <ShareFolderView
            me={me}
            firebaseUid={firebaseUser.uid}
            isAdmin={isAdmin}
            directory={directory}
            branches={branches}
            locations={locations}
            sharedFolders={sharedFolders}
            sharedFiles={sharedFiles}
            onCreateFolderRecord={(params) =>
              createSharedFolderRecord({ ...params, actor: me })
            }
            onUpdateFolderRecord={(params) =>
              updateSharedFolderRecord({ ...params, actor: me })
            }
            onDeleteFolderRecord={(folder) =>
              deleteSharedFolderRecord({ folder, actor: me })
            }
            onCreateFileRecord={(params) =>
              createSharedFileRecord({ ...params, actor: me })
            }
            onUpdateFileRecord={(params) =>
              updateSharedFileRecord({ ...params, actor: me })
            }
            onDeleteFileRecord={(file, removedFromDrive) =>
              deleteSharedFileRecord({ file, removedFromDrive, actor: me })
            }
            onToast={showToast}
          />
        )}

        {activeView === 'flow' && (canCreateTasks || canDesignPaths) && (
          <WorkflowBuilderView
            directory={directory}
            branches={branches}
            locations={locations}
            holidays={holidays}
            paths={paths}
            canCreateTasks={canCreateTasks}
            canDesignPaths={canDesignPaths}
            whatsappStatus={whatsappStatus}
            onWhatsAppStateChange={setWhatsappStatus}
            onOpenWhatsApp={canAccessWhatsApp ? handleOpenWhatsApp : undefined}
            onToast={showToast}
            onCreateTask={async (params) => {
              if (!canCreateTasks) {
                showToast('Your role does not have permission to create tasks');
                return;
              }
              const created = await createTask({ ...params, holidays, actor: me });
              showToast(
                params.repeatMode === 'daily'
                  ? `Daily task scheduled for ${created.effectiveDueAt}${params.dueTime ? ` at ${params.dueTime}` : ''} (excl. Sun & holidays)`
                  : 'Task created'
              );
              handleNavigate('tasks');
            }}
            onSaveTemplate={async (name, stages) => {
              if (!canDesignPaths) {
                showToast('Your role does not have permission to design workflow paths');
                return;
              }
              await saveWorkflowPathTemplate({ name, stages, actor: me });
              showToast('Workflow template saved');
            }}
          />
        )}

        {activeView === 'kpi' && (
          <KpiView
            me={me}
            canSeeAll={canSeeAll}
            scoreEvents={scoreEvents}
            directory={directory}
            onToast={showToast}
          />
        )}

        {activeView === 'tickets' && canAccessTickets && (
          <TicketsView
            me={me}
            currentUid={firebaseUser.uid}
            isDev={isDev}
            isAdmin={isAdmin}
            directory={directory}
            tickets={supportTickets}
            onToast={showToast}
          />
        )}

        {activeView === 'att' && (
          <AttendanceView
            me={me}
            canSeeTeam={canSeeAll}
            canCorrectAttendance={canCorrectAttendance}
            isAdmin={isAdmin}
            directory={directory}
            attendance={attendance}
            calendarTodos={calendarTodos}
            holidays={holidays}
            settings={settings}
            locations={locations}
            onNavigate={handleNavigate}
            onClockIn={async () => {
              const t = await clockInToday(me);
              showToast(`Clocked in at ${t}`);
            }}
            onToggleBreak={async (rec) => {
              const res = await toggleBreakToday(rec, me);
              showToast(res.started ? `Break started at ${res.time}` : `Break ended at ${res.time}`);
            }}
            onClockOut={async (rec, workedLabel) => {
              const t = await clockOutToday(rec, me, workedLabel);
              showToast(`Clocked out at ${t}`);
            }}
            onCorrectAttendance={async (params) => {
              await correctAttendanceRecord({ ...params, actor: me });
              showToast('Attendance correction saved');
            }}
            onSaveSettings={async (next) => {
              await saveAttendanceSettings(next, settings, me);
              showToast('Attendance settings saved');
            }}
            onAddHoliday={async (date, name, location) => {
              await addHolidayRecord({ date, name, location, actor: me });
              showToast('Holiday added');
            }}
            onRemoveHoliday={async (holiday) => {
              await removeHolidayRecord(holiday, me);
              showToast('Holiday removed');
            }}
            onAddCalendarTodo={async (params) => {
              await createCalendarTodo({ ...params, actor: me });
              showToast('Sticky note to-do added');
            }}
            onUpdateCalendarTodo={async (params) => {
              await updateCalendarTodo({ ...params, actor: me });
            }}
            onDeleteCalendarTodo={async (todoId) => {
              const targetTodo = calendarTodos.find((t) => t.todoId === todoId);
              await deleteCalendarTodo(todoId, { todo: targetTodo, actor: me });
              showToast('To-do removed');
            }}
            onExportAttendance={(meta) => {
              logAuditEvent({
                actor: me.name,
                actorUserId: me.empId,
                category: 'Export',
                action: `exported attendance Excel · ${meta}`,
              }).catch(() => {});
              showToast('Attendance Excel downloaded');
            }}
          />
        )}

        {activeView === 'rep' && canViewReports && (
          <ReportsView
            me={me}
            canSeeAll={canSeeAll}
            canExportReports={canExportReports}
            directory={directory}
            branches={branches}
            locations={locations}
            myTasks={myTasks}
            scoreEvents={scoreEvents}
            attendance={attendance}
            holidays={holidays}
            settings={settings}
            auditLogs={auditLogs}
            onNavigate={handleNavigate}
            onExportCsv={(meta) => {
              logAuditEvent({
                actor: me.name,
                actorUserId: me.empId,
                category: 'Export',
                action: `exported Excel report · ${meta}`,
              }).catch(() => {});
              showToast('Excel report downloaded');
            }}
            onPrint={() => {
              logAuditEvent({
                actor: me.name,
                actorUserId: me.empId,
                category: 'Export',
                action: 'printed a report',
              }).catch(() => {});
            }}
          />
        )}

        {activeView === 'roles' && canViewRolesAccess && (
          <RolesView
            me={me}
            canManageRoles={canManageRoles}
            myRolePermissions={myRolePermissions}
            roles={roles}
            branches={branches}
            locations={locations}
            onCreateRole={async (params) => {
              await createCustomRole({
                ...params,
                permNames: params.permissions.map((i) => PERMISSIONS[i]),
                actor: me,
                actorPermissions: myRolePermissions,
              });
            }}
            onUpdateRole={async (params) => {
              await updateRoleRecord({
                ...params,
                directory,
                actor: me,
                actorPermissions: myRolePermissions,
              });
            }}
            onToast={showToast}
          />
        )}

        {activeView === 'usr' && canManageUsers && (
          <UsersView
            me={me}
            directory={directory}
            roles={roles}
            branches={branches}
            locations={locations}
            tasks={tasks}
            boundEmpIds={boundEmpIds}
            userPhoneLookup={userPhoneLookup}
            onCreateUser={async (params) => {
              await adminCreateUser({ ...params, actor: me });
              syncAllAuthBindingSlots().then(setBoundEmpIds).catch(() => {});
              showToast(`User @${params.empId} created and direct login activated`);
            }}
            onUpdateUser={async (params) => {
              await adminUpdateUser({ ...params, tasks, directory, actor: me });
              showToast('User updated');
            }}
            onResetPassword={async (target, newPassword) => {
              await adminResetPassword({ target, newPassword, actor: me });
              syncAllAuthBindingSlots().then(setBoundEmpIds).catch(() => {});
              showToast(`Direct login activated / password saved for ${target.name}`);
            }}
            onDeleteUser={async (target) => {
              await adminDeleteUser({ target, directory, actor: me });
              syncAllAuthBindingSlots().then(setBoundEmpIds).catch(() => {});
              showToast('User deleted');
            }}
          />
        )}

        {activeView === 'mail' && canAccessMailUpdate && (
          <MailUpdateView me={me} isAdmin={isAdmin} onToast={showToast} />
        )}

        {activeView === 'prof' && (
          <ProfileView
            me={me}
            myPrivate={myPrivate}
            directory={directory}
            scoreEvents={scoreEvents}
            attendance={attendance}
            holidays={holidays}
            settings={settings}
            activityFeed={activityFeed}
            onSaveProfile={async (name, phone, designation) => {
              await updateOwnProfile({ me, name, phone, designation });
              const refreshed = await getUserPrivateRecord(me.empId).catch(() => null);
              setMyPrivate(refreshed);
            }}
            onUploadPhoto={async (dataUrl) => {
              await updateOwnPhoto(me, dataUrl);
            }}
            onRemovePhoto={async () => {
              await updateOwnPhoto(me, '');
            }}
            onChangePassword={async (currentPassword, newPassword) => {
              const res = await changeOwnPassword({ me, currentPassword, newPassword });
              if (res.ok && (isBootstrapAdmin || isAdmin)) {
                syncAllAuthBindingSlots().then(setBoundEmpIds).catch(() => {});
              }
              return res;
            }}
            onToast={showToast}
          />
        )}

        {activeView === 'log' && isDev && (
          <LogView
            me={me}
            auditLogs={auditLogs}
            waQueue={waQueue}
            counts={{
              tasks: tasks.length,
              kpi: scoreEvents.length,
              attendance: attendance.length,
              logs: auditLogs.length,
            }}
            onResetData={async (scope) => {
              const res = await resetOrganizationData({ scope, actor: me });
              const doneParts: string[] = [];
              if (scope.resetTasks) doneParts.push(`Tasks (${res.deletedTasks})`);
              if (scope.resetKpi) doneParts.push(`KPI (${res.deletedKpi})`);
              if (scope.resetAttendance) doneParts.push(`Attendance (${res.deletedAttendance})`);
              if (scope.resetLogs) doneParts.push(`Log (${res.deletedLogs})`);
              showToast(`Reset complete: ${doneParts.join(', ')} cleared to 0`);
              return res;
            }}
          />
        )}

        {activeView === 'blue' && canViewBlueprint && <BlueprintView />}
        </Suspense>
      </main>

      <WhatsAppModal
        open={waModalOpen && canAccessWhatsApp}
        me={me}
        state={whatsappStatus}
        onStateChange={setWhatsappStatus}
        onClose={() => setWaModalOpen(false)}
        onToast={showToast}
      />

      {toastMsg && <div className="toast">{toastMsg}</div>}
    </section>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <KejminOpsApp />
    </ErrorBoundary>
  );
}
