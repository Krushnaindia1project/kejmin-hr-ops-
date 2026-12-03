import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Bell, Check, FileText, MessageSquare } from 'lucide-react';
import {
  AttendanceRecord,
  AttendanceSettings,
  canEditTaskRole,
  DirectoryEntry,
  Holiday,
  Priority,
  RepeatMode,
  TaskDoc,
  ViewId,
  WEIGHTS,
  WhatsAppQueueItem,
  WhatsAppSystemState,
} from '../types';
import {
  findHoliday,
  initialsOf,
  isSundayDate,
  localDateStr,
  nextDailyRunDate,
  nowTimeStr,
  todayStr,
} from '../utils/crypto';
import {
  downloadTaskReportExcel,
  downloadTeamAttendanceExcel,
  getTaskStageRoleForEmployee,
} from '../utils/excelReports';
import {
  formatWhatsAppPhoneDisplay,
  resolveUserPhone,
  UserPhoneLookupIndex,
} from '../services/whatsappService';
import { logAuditEvent } from '../services/firestoreService';
import { WhatsAppDispatchLog } from './WhatsAppDispatchLog';
import { WhatsAppTemplatesView } from './WhatsAppTemplatesView';

interface TasksViewProps {
  me: DirectoryEntry;
  canCreateTasks: boolean;
  canSeeAll: boolean;
  canSendBack: boolean;
  canDeleteTasks: boolean;
  canExportReports: boolean;
  canCorrectAttendance: boolean;
  canAccessWhatsApp: boolean;
  isAdmin: boolean;
  myTasks: TaskDoc[];
  directory: DirectoryEntry[];
  branches: string[];
  locations: string[];
  holidays: Holiday[];
  attendance: AttendanceRecord[];
  settings: AttendanceSettings;
  whatsappStatus: WhatsAppSystemState;
  userPhoneLookup: UserPhoneLookupIndex;
  waQueue: WhatsAppQueueItem[];
  sentTaskIds: Set<string>;
  onSendWhatsAppReminder: (task: TaskDoc) => Promise<void>;
  onNotifyAllPending: (pendingTasks: TaskDoc[]) => Promise<void>;
  onNavigate: (v: ViewId) => void;
  onToast?: (msg: string) => void;
  onExportReport?: (kind: 'tasks' | 'attendance', meta: string) => void;
  onAdvance: (task: TaskDoc) => Promise<void>;
  onSendBack: (task: TaskDoc, reason: string) => Promise<void>;
  onEditTask: (params: {
    task: TaskDoc;
    title: string;
    branch: string;
    location: string;
    priority: Priority;
    dueAt: string;
    dueTime: string;
    repeatMode: RepeatMode;
    path: string[];
  }) => Promise<void>;
  onDeleteTask: (task: TaskDoc) => Promise<void>;
  onAttachProof: (task: TaskDoc, file: File) => Promise<void>;
}

type TabFilter = 'all' | 'mine' | 'prog' | 'over' | 'done';
type SortMode = 'due' | 'imp' | 'new';

export const TasksView: React.FC<TasksViewProps> = ({
  me,
  canCreateTasks,
  canSeeAll,
  canSendBack,
  canDeleteTasks,
  canExportReports,
  canCorrectAttendance,
  canAccessWhatsApp,
  isAdmin,
  myTasks,
  directory,
  branches,
  locations,
  holidays,
  attendance,
  settings,
  whatsappStatus,
  userPhoneLookup,
  waQueue,
  sentTaskIds,
  onSendWhatsAppReminder,
  onNotifyAllPending,
  onNavigate,
  onToast,
  onExportReport,
  onAdvance,
  onSendBack,
  onEditTask,
  onDeleteTask,
  onAttachProof,
}) => {
  const [sectionTab, setSectionTab] = useState<'tasks' | 'dispatchLog' | 'templates'>('tasks');

  useEffect(() => {
    if (!canAccessWhatsApp && sectionTab !== 'tasks') {
      setSectionTab('tasks');
    }
  }, [canAccessWhatsApp, sectionTab]);
  const [waBusyTaskId, setWaBusyTaskId] = useState<string | null>(null);
  const [bulkWaBusy, setBulkWaBusy] = useState(false);
  const [defaultTodayFocus, setDefaultTodayFocus] = useState(true);
  const [brokenPhotos, setBrokenPhotos] = useState<Record<string, boolean>>({});
  const [filterTab, setFilterTab] = useState<TabFilter>('all');
  const [search, setSearch] = useState('');
  const [branchFilter, setBranchFilter] = useState('All');
  const [locFilter, setLocFilter] = useState('All');
  const [impFilter, setImpFilter] = useState('All');
  const [empFilter, setEmpFilter] = useState('All');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [preferCardsWhenSelected, setPreferCardsWhenSelected] = useState(false);
  const [sortBy, setSortBy] = useState<SortMode>('due');
  const [viewMode, setViewMode] = useState<'list' | 'board'>(() => {
    try {
      return localStorage.getItem('kjtv') === 'board' ? 'board' : 'list';
    } catch {
      return 'list';
    }
  });

  const [detailTaskId, setDetailTaskId] = useState<string | null>(null);
  const [sendBackTarget, setSendBackTarget] = useState<TaskDoc | null>(null);
  const [sendBackReason, setSendBackReason] = useState('');
  const [sendBackErr, setSendBackErr] = useState('');
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);

  // Edit task modal state
  const [editTarget, setEditTarget] = useState<TaskDoc | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editBranch, setEditBranch] = useState('');
  const [editLocation, setEditLocation] = useState('');
  const [editDueAt, setEditDueAt] = useState('');
  const [editDueTime, setEditDueTime] = useState('');
  const [editRepeatMode, setEditRepeatMode] = useState<RepeatMode>('none');
  const [editPriority, setEditPriority] = useState<Priority>('Medium');
  const [editStages, setEditStages] = useState<string[]>([]);
  const [editErr, setEditErr] = useState('');

  // Delete task confirmation modal state
  const [deleteTarget, setDeleteTarget] = useState<TaskDoc | null>(null);

  const [proofError, setProofError] = useState('');
  const proofInputRef = useRef<HTMLInputElement>(null);

  const td = todayStr();
  const nowHm = nowTimeStr();

  const dirByName = useMemo(() => {
    const map: Record<string, DirectoryEntry> = {};
    directory.forEach((d) => {
      map[d.name] = d;
      const norm = d.name.trim().toLowerCase();
      if (norm && !map[norm]) map[norm] = d;
    });
    return map;
  }, [directory]);

  const allEmployeeNames = useMemo(() => {
    const names = new Set<string>(directory.map((d) => d.name));
    myTasks.forEach((t) => {
      if (t.createdBy) names.add(t.createdBy);
      t.path.forEach((p) => {
        if (p) names.add(p);
      });
    });
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [directory, myTasks]);

  const sortedDirectory = useMemo(
    () => [...directory].sort((a, b) => a.name.localeCompare(b.name)),
    [directory]
  );

  const canDownloadAllAttendance =
    canSeeAll || canCorrectAttendance || canExportReports || isAdmin;

  const hasReportSelection =
    empFilter !== 'All' || Boolean(fromDate) || Boolean(toDate);

  const invalidDateRange = Boolean(fromDate && toDate && fromDate > toDate);

  const hasAnyFilter =
    hasReportSelection ||
    branchFilter !== 'All' ||
    locFilter !== 'All' ||
    impFilter !== 'All' ||
    Boolean(search.trim()) ||
    filterTab !== 'all';

  const isDefaultTodayMode = defaultTodayFocus && !hasAnyFilter;

  const clearAllFilters = () => {
    setEmpFilter('All');
    setFromDate('');
    setToDate('');
    setBranchFilter('All');
    setLocFilter('All');
    setImpFilter('All');
    setSearch('');
    setFilterTab('all');
    setDefaultTodayFocus(true);
    setPreferCardsWhenSelected(false);
  };

  const isOpen = (t: TaskDoc) => t.stage < t.path.length && t.status !== 'closed';
  const isFutureDaily = (t: TaskDoc) => isOpen(t) && t.repeatMode === 'daily' && t.dueAt > td;
  const isOver = (t: TaskDoc) =>
    isOpen(t) && (t.dueAt < td || (t.dueAt === td && Boolean(t.dueTime) && nowHm > (t.dueTime || '')));
  const isMineTurn = (t: TaskDoc) => isOpen(t) && !isFutureDaily(t) && t.path[t.stage] === me.name;
  const canEditAnyTask = canEditTaskRole(me.role);
  const canEditTask = (_t?: TaskDoc) => canEditAnyTask;
  const canDeleteTask = () => canDeleteTasks;

  const scopedTasks = useMemo(() => {
    if (invalidDateRange) return [];
    return myTasks.filter((t) => {
      if (empFilter !== 'All') {
        const involved = t.path.includes(empFilter) || t.createdBy === empFilter;
        if (!involved) return false;
      }
      if (fromDate || toDate) {
        const dueOk = (!fromDate || t.dueAt >= fromDate) && (!toDate || t.dueAt <= toDate);
        const createdDate = t.createdAt ? localDateStr(t.createdAt.toDate()) : '';
        const createdOk =
          Boolean(createdDate) &&
          (!fromDate || createdDate >= fromDate) &&
          (!toDate || createdDate <= toDate);
        if (!dueOk && !createdOk) return false;
      }
      return true;
    });
  }, [myTasks, empFilter, fromDate, toDate, invalidDateRange]);

  const counts = useMemo(
    () => ({
      all: scopedTasks.length,
      mine: scopedTasks.filter(isMineTurn).length,
      prog: scopedTasks.filter(isOpen).length,
      over: scopedTasks.filter(isOver).length,
      done: scopedTasks.filter((t) => !isOpen(t)).length,
    }),
    [scopedTasks, td, me.name]
  );

  const sortTasks = (list: TaskDoc[]) => {
    const cmpDate = (a: TaskDoc, b: TaskDoc) =>
      a.dueAt < b.dueAt
        ? -1
        : a.dueAt > b.dueAt
          ? 1
          : (a.dueTime || '').localeCompare(b.dueTime || '');

    return [...list].sort((a, b) => {
      if (sortBy === 'due') {
        const openDiff = Number(isOpen(b)) - Number(isOpen(a));
        return openDiff || cmpDate(a, b);
      }
      if (sortBy === 'imp') {
        return WEIGHTS[b.priority] - WEIGHTS[a.priority] || cmpDate(a, b);
      }
      const at = a.createdAt?.toMillis() || 0;
      const bt = b.createdAt?.toMillis() || 0;
      return bt - at;
    });
  };

  const defaultTodayTasks = useMemo(
    () => sortTasks(scopedTasks.filter((t) => t.dueAt === td && !isOver(t))),
    [scopedTasks, sortBy, td, nowHm]
  );

  const defaultOverdueTasks = useMemo(
    () => sortTasks(scopedTasks.filter((t) => isOver(t))),
    [scopedTasks, sortBy, td, nowHm]
  );

  const filteredTasks = useMemo(() => {
    if (isDefaultTodayMode) {
      return [...defaultTodayTasks, ...defaultOverdueTasks];
    }
    const q = search.trim().toLowerCase();
    const list = scopedTasks.filter((t) => {
      if (filterTab === 'mine' && !isMineTurn(t)) return false;
      if (filterTab === 'prog' && !isOpen(t)) return false;
      if (filterTab === 'over' && !isOver(t)) return false;
      if (filterTab === 'done' && isOpen(t)) return false;
      if (branchFilter !== 'All' && t.branch !== branchFilter) return false;
      if (locFilter !== 'All' && t.location !== locFilter) return false;
      if (impFilter !== 'All' && t.priority !== impFilter) return false;
      if (q) {
        const hay = `${t.title} ${t.path.join(' ')} ${t.branch} ${t.location} ${t.createdBy || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return sortTasks(list);
  }, [
    isDefaultTodayMode,
    defaultTodayTasks,
    defaultOverdueTasks,
    scopedTasks,
    filterTab,
    search,
    branchFilter,
    locFilter,
    impFilter,
    sortBy,
    td,
    nowHm,
    me.name,
  ]);

  const reportSummary = useMemo(() => {
    const total = filteredTasks.length;
    const done = filteredTasks.filter((t) => !isOpen(t)).length;
    const overdue = filteredTasks.filter(isOver).length;
    const inProg = total - done - overdue;
    const dueToday = filteredTasks.filter((t) => isOpen(t) && !isOver(t) && t.dueAt === td).length;
    const highCount = filteredTasks.filter((t) => t.priority === 'High').length;
    const medCount = filteredTasks.filter((t) => t.priority === 'Medium').length;
    const lowCount = filteredTasks.filter((t) => t.priority === 'Low').length;
    const totalPoints = filteredTasks.reduce((s, t) => s + (WEIGHTS[t.priority] || 0), 0);
    const totalProofs = filteredTasks.reduce((s, t) => s + (t.proofs?.length || 0), 0);
    const completionPct = total ? Math.round((done / total) * 100) : 0;
    const waitingOnSelected =
      empFilter === 'All'
        ? 0
        : filteredTasks.filter(
            (t) => isOpen(t) && !isFutureDaily(t) && t.path[t.stage] === empFilter
          ).length;

    const branchBreakdown = Array.from(new Set(filteredTasks.map((t) => t.branch)))
      .sort()
      .map((branch) => {
        const list = filteredTasks.filter((t) => t.branch === branch);
        const brDone = list.filter((t) => !isOpen(t)).length;
        const brOver = list.filter(isOver).length;
        return {
          branch,
          total: list.length,
          done: brDone,
          overdue: brOver,
          pct: list.length ? Math.round((brDone / list.length) * 100) : 0,
        };
      });

    return {
      total,
      done,
      overdue,
      inProg,
      dueToday,
      highCount,
      medCount,
      lowCount,
      totalPoints,
      totalProofs,
      completionPct,
      waitingOnSelected,
      branchBreakdown,
    };
  }, [filteredTasks, empFilter, td]);

  const detailTask = useMemo(
    () => (detailTaskId ? myTasks.find((t) => t.taskId === detailTaskId) || null : null),
    [detailTaskId, myTasks]
  );

  const dueDaysDelta = (t: TaskDoc) =>
    Math.round(
      (new Date(`${t.dueAt}T00:00:00Z`).getTime() - new Date(`${td}T00:00:00Z`).getTime()) /
        864e5
    );

  const renderDueBadge = (t: TaskDoc) => {
    if (!isOpen(t)) return <span className="tk-due ok">Completed</span>;
    const d = dueDaysDelta(t);
    const timeSuffix = t.dueTime ? ` · ${t.dueTime}` : '';
    if (d < 0) {
      return (
        <span className="tk-due late">
          Overdue by {-d} day{d === -1 ? '' : 's'}
          {timeSuffix}
        </span>
      );
    }
    if (d === 0) {
      if (t.dueTime && nowHm > t.dueTime) {
        return <span className="tk-due late">Overdue (due {t.dueTime})</span>;
      }
      return <span className="tk-due warn">Due today{timeSuffix}</span>;
    }
    if (t.repeatMode === 'daily' && d > 0) {
      return (
        <span className="tk-due">
          Scheduled for {t.dueAt}
          {timeSuffix}
        </span>
      );
    }
    return (
      <span className="tk-due">
        Due in {d} day{d === 1 ? '' : 's'}
        {timeSuffix}
      </span>
    );
  };

  const escalationText = (t: TaskDoc): string | null => {
    if (!isOpen(t)) return null;
    const d = dueDaysDelta(t);
    if (d <= -3) return 'Escalation: 3+ days overdue — Company Owner notified';
    if (d <= -1) return 'Escalation: 1+ day overdue — Finalizer notified';
    if (d === 0) return 'Alert: Due today — Process Coordinator notified';
    return null;
  };

  const handleAdvance = async (t: TaskDoc) => {
    setBusyTaskId(t.taskId);
    try {
      await onAdvance(t);
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleConfirmSendBack = async () => {
    if (!sendBackTarget) return;
    const trimmed = sendBackReason.trim();
    if (trimmed.length < 3) {
      setSendBackErr('Please enter a reason (at least 3 characters) to send this task back.');
      return;
    }
    setBusyTaskId(sendBackTarget.taskId);
    try {
      await onSendBack(sendBackTarget, trimmed);
      setSendBackTarget(null);
      setSendBackReason('');
      setSendBackErr('');
    } finally {
      setBusyTaskId(null);
    }
  };

  const openDetailModal = (t: TaskDoc) => {
    setDetailTaskId(t.taskId);
    setProofError('');
    void logAuditEvent({
      actor: me.name,
      actorUserId: me.empId,
      category: 'Task',
      action: `opened task details "${t.title}" (${t.branch})`,
      target: t.taskId,
    });
  };

  const openEditModal = (t: TaskDoc) => {
    if (!canEditAnyTask) return;
    setEditTarget(t);
    setEditTitle(t.title);
    setEditBranch(t.branch);
    setEditLocation(t.location);
    setEditDueAt(t.dueAt);
    setEditDueTime(t.dueTime || (t.repeatMode === 'daily' ? '18:00' : ''));
    setEditRepeatMode(t.repeatMode === 'daily' ? 'daily' : 'none');
    setEditPriority(t.priority);
    setEditStages([...t.path]);
    setEditErr('');
  };

  const handleSaveEdit = async () => {
    if (!editTarget) return;
    if (!canEditAnyTask) {
      setEditErr('Only Auditor, Company Owner, or Developer can edit tasks.');
      return;
    }
    const cleanTitle = editTitle.trim();
    const cleanStages = editStages.filter(Boolean);
    if (!cleanTitle) {
      setEditErr('Please enter a task title.');
      return;
    }
    if (!editDueAt) {
      setEditErr('Please select a due date.');
      return;
    }
    if (editRepeatMode === 'daily' && !editDueTime) {
      setEditErr('Please set a due time for daily repeated tasks.');
      return;
    }
    if (!cleanStages.length) {
      setEditErr('Add at least one person to the approval path.');
      return;
    }
    setEditErr('');
    setBusyTaskId(editTarget.taskId);
    try {
      await onEditTask({
        task: editTarget,
        title: cleanTitle,
        branch: editBranch,
        location: editLocation,
        priority: editPriority,
        dueAt: editDueAt,
        dueTime: editDueTime,
        repeatMode: editRepeatMode,
        path: cleanStages,
      });
      setEditTarget(null);
    } catch (err: unknown) {
      setEditErr(err instanceof Error ? err.message : 'Could not save task changes.');
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || !canDeleteTasks) return;
    setBusyTaskId(deleteTarget.taskId);
    try {
      const deletedId = deleteTarget.taskId;
      await onDeleteTask(deleteTarget);
      setDeleteTarget(null);
      if (detailTaskId === deletedId) {
        setDetailTaskId(null);
      }
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleProofFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !detailTask) return;
    setProofError('');
    const validType = /^image\//.test(file.type) || file.type === 'application/pdf';
    if (!validType) {
      setProofError('Uploaded proofs must be images or PDFs only.');
      return;
    }
    if (file.size > 10 * 1048576) {
      setProofError('Proof file exceeds the 10 MB limit.');
      return;
    }
    setBusyTaskId(detailTask.taskId);
    try {
      await onAttachProof(detailTask, file);
    } finally {
      setBusyTaskId(null);
    }
  };

  const isWaConnected = whatsappStatus.status === 'connected';

  const visiblePendingTasks = useMemo(
    () => filteredTasks.filter((t) => t.stage < t.path.length && t.status !== 'closed'),
    [filteredTasks]
  );

  const handleBellClick = async (task: TaskDoc) => {
    setWaBusyTaskId(task.taskId);
    try {
      await onSendWhatsAppReminder(task);
    } finally {
      setWaBusyTaskId(null);
    }
  };

  const handleBulkNotifyClick = async () => {
    if (!canAccessWhatsApp || !isWaConnected || visiblePendingTasks.length === 0) return;
    setBulkWaBusy(true);
    try {
      await onNotifyAllPending(visiblePendingTasks);
    } finally {
      setBulkWaBusy(false);
    }
  };

  const renderWhatsAppBell = (t: TaskDoc) => {
    if (!canAccessWhatsApp || !isOpen(t)) return null;
    const assigneeName = t.path[t.stage] || '';
    const resolved = resolveUserPhone(assigneeName, userPhoneLookup);
    const isSent = sentTaskIds.has(t.taskId);
    const isSending = waBusyTaskId === t.taskId || bulkWaBusy;

    if (!isWaConnected) {
      return (
        <button
          type="button"
          className="wa-bell-btn is-disabled"
          disabled
          title="Connect WhatsApp in Workflow Builder first"
          aria-label="Connect WhatsApp in Workflow Builder first"
        >
          <Bell size={14} />
        </button>
      );
    }

    if (!resolved.isReady) {
      return (
        <span
          className="wa-bell-nophone"
          title="Add mobile number in User management"
          aria-label={`No mobile number for ${assigneeName || 'assignee'}. Add mobile number in User management.`}
        >
          <AlertTriangle size={13} />
          <span>No Phone</span>
        </span>
      );
    }

    if (isSent) {
      return (
        <button
          type="button"
          className="wa-bell-btn is-sent"
          disabled={isSending}
          title={`Reminder sent to ${resolved.employeeName} (${formatWhatsAppPhoneDisplay(resolved.phone)}) · Click to resend`}
          onClick={() => void handleBellClick(t)}
        >
          <Check size={14} />
          <span>Sent</span>
        </button>
      );
    }

    return (
      <button
        type="button"
        className="wa-bell-btn"
        disabled={isSending}
        title={`Send WhatsApp reminder to ${resolved.employeeName} (${formatWhatsAppPhoneDisplay(resolved.phone)})`}
        aria-label={`Send WhatsApp reminder to ${resolved.employeeName}`}
        onClick={() => void handleBellClick(t)}
      >
        <Bell size={14} />
        <span>{waBusyTaskId === t.taskId ? 'Sending...' : 'Remind'}</span>
      </button>
    );
  };

  const renderCard = (t: TaskDoc, board: boolean) => {
    const open = isOpen(t);
    const futureDaily = isFutureDaily(t);
    const mineTurn = isMineTurn(t);
    const over = isOver(t);
    const pct = Math.round((Math.min(t.stage, t.path.length) / t.path.length) * 100);
    const canMarkDone = open && !futureDaily && (t.path[t.stage] === me.name || canSeeAll);
    const showSendBack = open && !futureDaily && t.stage > 0 && canSendBack;
    const editable = canEditTask(t);
    const deletable = canDeleteTask();
    const isBusy = busyTaskId === t.taskId;

    return (
      <article
        key={t.taskId}
        className={`glass tk-card p-${t.priority}${over ? ' late' : ''}${mineTurn ? ' mine' : ''}`}
      >
        <div>
          <div>
            <button
              className="tk-title"
              type="button"
              onClick={() => openDetailModal(t)}
            >
              {t.title}
            </button>
            {mineTurn && <span className="tk-me">Your turn</span>}
          </div>
          <div className="tk-meta">
            <span>{t.branch}</span>
            <span>&middot;</span>
            <span>{t.location}</span>
            <span className={`tag ${t.priority}`}>
              {t.priority} &middot; {WEIGHTS[t.priority]}pt
            </span>
            {t.repeatMode === 'daily' && (
              <span className="tag Low" title="Runs daily except Sunday & holidays">
                Daily{t.dueTime ? ` · ${t.dueTime}` : ''}
              </span>
            )}
          </div>
        </div>

        {board ? (
          <div>
            <div className="bar">
              <i style={{ width: `${pct}%` }} />
            </div>
            <div className="tk-wait" style={{ marginTop: 6 }}>
              {open ? (
                <>
                  Stage {t.stage + 1} of {t.path.length} &middot; waiting on{' '}
                  <b>{t.path[t.stage]}</b>
                </>
              ) : (
                <>All {t.path.length} stages signed off</>
              )}
            </div>
          </div>
        ) : (
          <div className="tk-st">
            {t.path.map((p, j) => {
              const stageDone = j < t.stage;
              const stageCurr = j === t.stage && open;
              const matchedDir = dirByName[p] || dirByName[p.trim().toLowerCase()];
              const rawPhoto = matchedDir?.photoUrl?.trim() || '';
              const photoUrl = rawPhoto && !brokenPhotos[rawPhoto] ? rawPhoto : '';
              return (
                <div
                  key={`${t.taskId}-${j}-${p}`}
                  className={`tk-s ${stageDone ? 'd' : stageCurr ? 'c' : ''}`}
                  title={p}
                >
                  <span className={`tk-dot${photoUrl ? ' has-photo' : ''}`}>
                    {photoUrl ? (
                      <>
                        <img
                          src={photoUrl}
                          alt={p}
                          className="tk-dot-img"
                          onError={() =>
                            setBrokenPhotos((prev) =>
                              prev[photoUrl] ? prev : { ...prev, [photoUrl]: true }
                            )
                          }
                        />
                        {stageDone && (
                          <span className="tk-dot-chk" aria-hidden="true">
                            {'\u2713'}
                          </span>
                        )}
                      </>
                    ) : stageDone ? (
                      '\u2713'
                    ) : (
                      initialsOf(p)
                    )}
                  </span>
                  <span className="tk-nm">{p}</span>
                </div>
              );
            })}
          </div>
        )}

        <div className="tk-side">
          {renderDueBadge(t)}
          {!board && (
            <div className="tk-wait">
              {open ? (
                <>
                  Stage {t.stage + 1} of {t.path.length} &middot; waiting on{' '}
                  <b>{t.path[t.stage]}</b>
                </>
              ) : (
                <>All {t.path.length} stages signed off</>
              )}
            </div>
          )}
          <div className="tk-act">
            {renderWhatsAppBell(t)}
            {canMarkDone && (
              <button
                className="btn"
                type="button"
                disabled={isBusy}
                onClick={() => handleAdvance(t)}
              >
                Mark done
              </button>
            )}
            {showSendBack && (
              <button
                className="btn g"
                type="button"
                disabled={isBusy}
                onClick={() => {
                  setSendBackTarget(t);
                  setSendBackReason('');
                  setSendBackErr('');
                }}
              >
                Send back
              </button>
            )}
            {editable && (
              <button
                className="btn g"
                type="button"
                disabled={isBusy}
                onClick={() => openEditModal(t)}
              >
                Edit
              </button>
            )}
            {deletable && (
              <button
                className="btn r"
                type="button"
                disabled={isBusy}
                onClick={() => setDeleteTarget(t)}
              >
                Delete
              </button>
            )}
          </div>
        </div>
      </article>
    );
  };

  const tabsList: Array<[TabFilter, string, string]> = [
    ['all', 'All tasks', ''],
    ['mine', 'Waiting on you', 'o'],
    ['prog', 'In progress', ''],
    ['over', 'Overdue', 'r'],
    ['done', 'Completed', ''],
  ];

  const activeTabLabel =
    tabsList.find(([key]) => key === filterTab)?.[1] || 'All tasks';

  const handleDownloadTaskReport = async () => {
    if (invalidDateRange) return;
    const exportList = !hasAnyFilter && isDefaultTodayMode ? scopedTasks : filteredTasks;
    const res = await downloadTaskReportExcel({
      tasks: exportList,
      directory,
      actor: me,
      filters: {
        empFilter,
        fromDate,
        toDate,
        branchFilter,
        locFilter,
        impFilter,
        statusTabLabel: isDefaultTodayMode ? 'All tasks' : activeTabLabel,
        search,
      },
    });
    const dateDesc =
      fromDate || toDate ? `${fromDate || 'start'} to ${toDate || 'open'}` : 'All dates';
    onExportReport?.(
      'tasks',
      `${res.taskCount} tasks · Employee ${empFilter} · ${dateDesc}`
    );
  };

  const handleDownloadAttendanceReport = async () => {
    if (invalidDateRange) return;
    let targetEmps: DirectoryEntry[] = [];
    let empLabel = 'All Employees';

    if (!canDownloadAllAttendance) {
      targetEmps = [me];
      empLabel = `${me.name} (${me.empId})`;
    } else if (empFilter !== 'All') {
      const matched = sortedDirectory.find((d) => d.name === empFilter);
      if (matched) {
        targetEmps = [matched];
        empLabel = `${matched.name} (${matched.empId})`;
      } else {
        targetEmps = sortedDirectory;
        empLabel = `All Employees (note: ${empFilter} not in directory)`;
      }
    } else {
      targetEmps = sortedDirectory.length ? sortedDirectory : [me];
      empLabel = 'All Employees';
    }

    const res = await downloadTeamAttendanceExcel({
      employees: targetEmps,
      attendance,
      holidays,
      settings,
      fromDate,
      toDate,
      actor: me,
      empFilterLabel: empLabel,
    });
    onExportReport?.('attendance', `${empLabel} (${res.from} to ${res.to})`);
  };

  const switchView = (mode: 'list' | 'board') => {
    setViewMode(mode);
    if (hasReportSelection) {
      setPreferCardsWhenSelected(true);
    }
    try {
      localStorage.setItem('kjtv', mode);
    } catch {
      // ignore
    }
  };

  const showReportView = hasReportSelection && !preferCardsWhenSelected;

  const selectionSummaryText = useMemo(() => {
    const parts: string[] = [];
    parts.push(empFilter === 'All' ? 'All employees' : `Employee: ${empFilter}`);
    if (fromDate && toDate) parts.push(`${fromDate} to ${toDate}`);
    else if (fromDate) parts.push(`From ${fromDate}`);
    else if (toDate) parts.push(`Up to ${toDate}`);
    else parts.push('All dates');
    return parts.join(' · ');
  }, [empFilter, fromDate, toDate]);

  const editBranchOptions = useMemo(
    () =>
      editBranch && !branches.includes(editBranch)
        ? [editBranch, ...branches]
        : branches,
    [editBranch, branches]
  );

  const editLocationOptions = useMemo(
    () =>
      editLocation && !locations.includes(editLocation)
        ? [editLocation, ...locations]
        : locations,
    [editLocation, locations]
  );

  return (
    <div className="view on" id="v-tasks">
      <div className="tk-head">
        <div>
          <h2>Tasks</h2>
          <div className="sub" id="tk-sub">
            {filteredTasks.length} of {myTasks.length} task{myTasks.length === 1 ? '' : 's'} shown
            {isDefaultTodayMode
              ? ` · Today (${defaultTodayTasks.length}) & pending overdue (${defaultOverdueTasks.length})`
              : hasReportSelection
                ? ` · ${selectionSummaryText}`
                : canSeeAll
                  ? ' · all branches'
                  : ' · tasks you are on the path for'}
          </div>
        </div>
        <div className="tk-head-acts">
          {canAccessWhatsApp && (
            <button
              className="wa-notify-all-btn"
              id="tk-wa-notify-all"
              type="button"
              disabled={!isWaConnected || visiblePendingTasks.length === 0 || bulkWaBusy}
              title={
                !isWaConnected
                  ? 'Connect WhatsApp in Workflow Builder first'
                  : visiblePendingTasks.length === 0
                  ? 'No pending tasks to notify'
                  : `Send WhatsApp reminders for ${visiblePendingTasks.length} visible pending task${visiblePendingTasks.length === 1 ? '' : 's'}`
              }
              onClick={() => void handleBulkNotifyClick()}
            >
              <Bell size={15} />
              <span>
                {bulkWaBusy
                  ? 'Notifying...'
                  : `Notify All Pending${visiblePendingTasks.length > 0 ? ` (${visiblePendingTasks.length})` : ''}`}
              </span>
            </button>
          )}
          <button
            className="btn g tk-dl-btn"
            id="tk-dl-tasks"
            type="button"
            disabled={invalidDateRange}
            title={
              hasAnyFilter
                ? 'Download filtered complete task report in Excel (.xlsx)'
                : 'Download complete report for all tasks in Excel (.xlsx)'
            }
            onClick={handleDownloadTaskReport}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 3v12m0 0l-4-4m4 4l4-4" />
              <path d="M4 17v2a2 2 0 002 2h12a2 2 0 002-2v-2" />
            </svg>
            <span>{hasAnyFilter ? 'Task Report (.xlsx)' : 'All Task Report (.xlsx)'}</span>
          </button>
          <button
            className="btn g tk-dl-btn"
            id="tk-dl-att"
            type="button"
            disabled={invalidDateRange}
            title={
              canDownloadAllAttendance
                ? empFilter !== 'All'
                  ? `Download ${empFilter} attendance report in Excel (.xlsx)`
                  : 'Download attendance report for all employees in Excel (.xlsx)'
                : 'Download your attendance report in Excel (.xlsx)'
            }
            onClick={handleDownloadAttendanceReport}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <rect x="3" y="4" width="18" height="17" rx="2" />
              <path d="M8 2v4M16 2v4M3 10h18M9 15l2 2 4-4" />
            </svg>
            <span>
              {canDownloadAllAttendance
                ? empFilter !== 'All'
                  ? 'Employee Attendance (.xlsx)'
                  : 'All Attendance (.xlsx)'
                : 'My Attendance (.xlsx)'}
            </span>
          </button>
          {canCreateTasks && (
            <button className="btn" id="tk-new" type="button" onClick={() => onNavigate('flow')}>
              + New task
            </button>
          )}
        </div>
      </div>

      {canAccessWhatsApp && (
        <div className="wa-view-tabs" role="tablist" aria-label="Tasks sections">
          <button
            type="button"
            role="tab"
            aria-selected={sectionTab === 'tasks'}
            className={sectionTab === 'tasks' ? 'on' : ''}
            onClick={() => {
              if (sectionTab !== 'tasks') {
                setSectionTab('tasks');
                void logAuditEvent({
                  actor: me.name,
                  actorUserId: me.empId,
                  category: 'Navigation',
                  action: 'switched Tasks section to Task Queue',
                  target: 'tasks:queue',
                });
              }
            }}
          >
            Task Queue
            <span className="wa-tab-cnt">{myTasks.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sectionTab === 'dispatchLog'}
            className={sectionTab === 'dispatchLog' ? 'on' : ''}
            onClick={() => {
              if (sectionTab !== 'dispatchLog') {
                setSectionTab('dispatchLog');
                void logAuditEvent({
                  actor: me.name,
                  actorUserId: me.empId,
                  category: 'Navigation',
                  action: 'switched Tasks section to WhatsApp Dispatch Log',
                  target: 'tasks:dispatchLog',
                });
              }
            }}
          >
            <MessageSquare size={14} />
            WhatsApp Dispatch Log
            <span className="wa-tab-cnt">{waQueue.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sectionTab === 'templates'}
            className={sectionTab === 'templates' ? 'on' : ''}
            onClick={() => {
              if (sectionTab !== 'templates') {
                setSectionTab('templates');
                void logAuditEvent({
                  actor: me.name,
                  actorUserId: me.empId,
                  category: 'Navigation',
                  action: 'switched Tasks section to Message Templates',
                  target: 'tasks:templates',
                });
              }
            }}
          >
            <FileText size={14} />
            Message Templates
          </button>
        </div>
      )}

      {canAccessWhatsApp && sectionTab === 'dispatchLog' ? (
        <WhatsAppDispatchLog items={waQueue} />
      ) : canAccessWhatsApp && sectionTab === 'templates' ? (
        <WhatsAppTemplatesView
          me={me}
          directory={directory}
          branches={branches}
          whatsappStatus={whatsappStatus}
          userPhoneLookup={userPhoneLookup}
          onNavigate={onNavigate}
          onToast={onToast}
        />
      ) : (
      <>
      <div className="tk-tabs" id="tk-tabs">
        {tabsList.map(([key, label, cls]) => (
          <button
            key={key}
            type="button"
            className={`tk-tab ${cls} ${!isDefaultTodayMode && filterTab === key ? 'on' : ''}`}
            data-f={key}
            onClick={() => {
              setDefaultTodayFocus(false);
              setFilterTab(key);
            }}
          >
            <b>{counts[key]}</b>
            <span>{label}</span>
          </button>
        ))}
      </div>

      <div className="glass tk-bar">
        <div className="tk-sq">
          <label htmlFor="tks">Search</label>
          <input
            id="tks"
            type="search"
            placeholder="Task, person, branch"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div>
          <label htmlFor="tkemp">Employee</label>
          <select
            id="tkemp"
            value={empFilter}
            onChange={(e) => {
              const next = e.target.value;
              setEmpFilter(next);
              if (next === 'All' && !fromDate && !toDate) {
                setPreferCardsWhenSelected(false);
              } else {
                setPreferCardsWhenSelected(false);
              }
            }}
          >
            <option value="All">All employees</option>
            {allEmployeeNames.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="tkfrom">From date</label>
          <input
            id="tkfrom"
            type="date"
            value={fromDate}
            onChange={(e) => {
              const next = e.target.value;
              setFromDate(next);
              setPreferCardsWhenSelected(false);
            }}
          />
        </div>
        <div>
          <label htmlFor="tkto">To date</label>
          <input
            id="tkto"
            type="date"
            value={toDate}
            onChange={(e) => {
              const next = e.target.value;
              setToDate(next);
              setPreferCardsWhenSelected(false);
            }}
          />
        </div>
        <div>
          <label htmlFor="tkb">Branch</label>
          <select id="tkb" value={branchFilter} onChange={(e) => setBranchFilter(e.target.value)}>
            <option value="All">All</option>
            {branches.map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="tkl">Location</label>
          <select id="tkl" value={locFilter} onChange={(e) => setLocFilter(e.target.value)}>
            <option value="All">All</option>
            {locations.map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="tkp">Importance</label>
          <select id="tkp" value={impFilter} onChange={(e) => setImpFilter(e.target.value)}>
            <option value="All">All</option>
            <option value="Low">Low</option>
            <option value="Medium">Medium</option>
            <option value="High">High</option>
          </select>
        </div>
        <div>
          <label htmlFor="tkso">Sort by</label>
          <select
            id="tkso"
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as SortMode)}
          >
            <option value="due">Due date</option>
            <option value="imp">Importance</option>
            <option value="new">Newest first</option>
          </select>
        </div>
        <div className="tk-bar-acts">
          {(hasAnyFilter || !defaultTodayFocus) && (
            <button
              type="button"
              className="btn g tk-clear-btn"
              onClick={clearAllFilters}
            >
              Reset
            </button>
          )}
          <div className="tk-vt" role="group" aria-label="View">
            <button
              type="button"
              className={!showReportView && viewMode === 'list' ? 'on' : ''}
              onClick={() => switchView('list')}
            >
              List
            </button>
            <button
              type="button"
              className={!showReportView && viewMode === 'board' ? 'on' : ''}
              onClick={() => switchView('board')}
            >
              Board
            </button>
            {hasReportSelection && (
              <button
                type="button"
                className={showReportView ? 'on' : ''}
                onClick={() => setPreferCardsWhenSelected(false)}
              >
                Report
              </button>
            )}
          </div>
        </div>
      </div>

      {invalidDateRange && (
        <div className="er tk-date-err">
          From date ({fromDate}) cannot be later than To date ({toDate}). Adjust the date range to view and download the report.
        </div>
      )}

      <div id="tk-body">
        {showReportView ? (
          <section className="tk-report" aria-label="Complete task report">
            <div className="tk-rep-head">
              <div>
                <h3>Complete Task Report</h3>
                <div className="sub">
                  {selectionSummaryText}
                  {branchFilter !== 'All' ? ` · Branch: ${branchFilter}` : ''}
                  {locFilter !== 'All' ? ` · Location: ${locFilter}` : ''}
                  {impFilter !== 'All' ? ` · ${impFilter} priority` : ''}
                  {' · '}
                  {filteredTasks.length} task{filteredTasks.length === 1 ? '' : 's'} matched
                </div>
              </div>
              <div className="tk-rep-head-acts">
                <button
                  type="button"
                  className="btn g"
                  onClick={handleDownloadTaskReport}
                  disabled={invalidDateRange}
                >
                  Download Task Excel
                </button>
                <button
                  type="button"
                  className="btn g"
                  onClick={handleDownloadAttendanceReport}
                  disabled={invalidDateRange}
                >
                  {canDownloadAllAttendance
                    ? empFilter !== 'All'
                      ? 'Download Employee Attendance'
                      : 'Download All Attendance'
                    : 'Download My Attendance'}
                </button>
                <button
                  type="button"
                  className="btn g"
                  onClick={clearAllFilters}
                >
                  Clear selection
                </button>
              </div>
            </div>

            {/* 5 Executive Summary KPI Cards */}
            <div className="tk-rep-kpis">
              <div className="tk-rep-kpi">
                <span className="tk-rep-kpi-lbl">Matched Tasks</span>
                <b className="tk-rep-kpi-val">{reportSummary.total}</b>
                <span className="tk-rep-kpi-sub">
                  {reportSummary.highCount} High · {reportSummary.medCount} Med · {reportSummary.lowCount} Low
                </span>
              </div>
              <div className="tk-rep-kpi">
                <span className="tk-rep-kpi-lbl">Completed</span>
                <b className="tk-rep-kpi-val ok">{reportSummary.done}</b>
                <span className="tk-rep-kpi-sub">
                  {reportSummary.completionPct}% completion rate
                </span>
              </div>
              <div className="tk-rep-kpi">
                <span className="tk-rep-kpi-lbl">In Progress</span>
                <b className="tk-rep-kpi-val">{reportSummary.inProg}</b>
                <span className="tk-rep-kpi-sub">
                  {empFilter !== 'All'
                    ? `${reportSummary.waitingOnSelected} waiting on ${empFilter}`
                    : `${reportSummary.dueToday} due today`}
                </span>
              </div>
              <div className="tk-rep-kpi">
                <span className="tk-rep-kpi-lbl">Overdue</span>
                <b className={`tk-rep-kpi-val ${reportSummary.overdue > 0 ? 'late' : ''}`}>
                  {reportSummary.overdue}
                </b>
                <span className="tk-rep-kpi-sub">
                  {reportSummary.overdue === 0 ? 'All on schedule' : 'Needs attention'}
                </span>
              </div>
              <div className="tk-rep-kpi">
                <span className="tk-rep-kpi-lbl">Weight &amp; Proofs</span>
                <b className="tk-rep-kpi-val">{reportSummary.totalPoints} pts</b>
                <span className="tk-rep-kpi-sub">
                  {reportSummary.totalProofs} proof file{reportSummary.totalProofs === 1 ? '' : 's'} attached
                </span>
              </div>
            </div>

            {filteredTasks.length === 0 ? (
              <div className="glass tk-empty">
                <b>
                  {invalidDateRange
                    ? 'Invalid date range selected.'
                    : 'No tasks match the selected employee or date range.'}
                </b>
                <div className="sub" style={{ marginTop: 6 }}>
                  {invalidDateRange
                    ? 'Set From date on or before To date.'
                    : 'Adjust the Employee or Date filters, or clear selection to return to the standard task view.'}
                </div>
              </div>
            ) : (
              <div className="tk-rep-card">
                <div className="tk-rep-table-wrap">
                  <table className="tk-rep-table">
                    <thead>
                      <tr>
                        <th>#</th>
                        <th>Task</th>
                        <th>Branch / Location</th>
                        <th>Priority</th>
                        <th>Status &amp; Due</th>
                        <th>Stage &amp; Owner</th>
                        {empFilter !== 'All' && <th>Employee Role</th>}
                        <th>Approval Path</th>
                        <th>Proofs &amp; Notes</th>
                        <th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredTasks.map((t, idx) => {
                        const open = isOpen(t);
                        const over = isOver(t);
                        const futureDaily = isFutureDaily(t);
                        const canMarkDone =
                          open && !futureDaily && (t.path[t.stage] === me.name || canSeeAll);
                        const createdDate = t.createdAt ? localDateStr(t.createdAt.toDate()) : '-';
                        const statusText = !open
                          ? 'Completed'
                          : over
                            ? `Overdue (${-dueDaysDelta(t) > 0 ? `${-dueDaysDelta(t)}d` : 'today'})`
                            : t.dueAt === td
                              ? 'Due today'
                              : futureDaily
                                ? 'Scheduled'
                                : 'In progress';
                        const statusCls = !open
                          ? 'ok'
                          : over
                            ? 'late'
                            : t.dueAt === td
                              ? 'warn'
                              : 'prog';
                        const isBusy = busyTaskId === t.taskId;

                        return (
                          <tr key={t.taskId} className={over ? 'is-over' : ''}>
                            <td className="num">{idx + 1}</td>
                            <td className="tk-rep-task-cell">
                              <button
                                type="button"
                                className="tk-rep-title"
                                onClick={() => openDetailModal(t)}
                              >
                                {t.title}
                              </button>
                              <div className="tk-rep-sub">
                                Created {createdDate}
                                {t.createdBy ? ` · by ${t.createdBy}` : ''}
                                {t.repeatMode === 'daily'
                                  ? ` · Daily${t.dueTime ? ` (${t.dueTime})` : ''}`
                                  : ''}
                              </div>
                            </td>
                            <td>
                              <div className="tk-rep-strong">{t.branch}</div>
                              <div className="tk-rep-sub">{t.location}</div>
                            </td>
                            <td className="num">
                              <span className={`tk-rep-pri p-${t.priority}`}>
                                {t.priority} · {WEIGHTS[t.priority]}pt
                              </span>
                            </td>
                            <td className="num">
                              <div className={`tk-rep-st ${statusCls}`}>{statusText}</div>
                              <div className="tk-rep-sub">
                                Due {t.dueAt}
                                {t.dueTime ? ` · ${t.dueTime}` : ''}
                              </div>
                            </td>
                            <td>
                              {open ? (
                                <>
                                  <div className="tk-rep-strong">
                                    Stage {t.stage + 1}/{t.path.length}
                                  </div>
                                  <div className="tk-rep-sub">
                                    Waiting on <b>{t.path[t.stage] || '-'}</b>
                                  </div>
                                </>
                              ) : (
                                <>
                                  <div className="tk-rep-st ok">
                                    {t.path.length}/{t.path.length} Signed off
                                  </div>
                                  <div className="tk-rep-sub">Closed</div>
                                </>
                              )}
                            </td>
                            {empFilter !== 'All' && (
                              <td>
                                <div className="tk-rep-sub tk-rep-emp-role">
                                  {getTaskStageRoleForEmployee(t, empFilter)}
                                </div>
                              </td>
                            )}
                            <td className="tk-rep-path-cell">
                              <div className="tk-rep-path">
                                {t.path.map((p, sIdx) => (
                                  <span
                                    key={`${t.taskId}-rp-${sIdx}`}
                                    className={
                                      !open || sIdx < t.stage
                                        ? 'done'
                                        : sIdx === t.stage
                                          ? 'curr'
                                          : 'wait'
                                    }
                                  >
                                    {sIdx > 0 ? ' → ' : ''}
                                    {p}
                                  </span>
                                ))}
                              </div>
                            </td>
                            <td className="num">
                              <div>
                                {t.proofs?.length || 0} proof
                                {(t.proofs?.length || 0) === 1 ? '' : 's'}
                              </div>
                              {t.lastSendBackReason && (
                                <div className="tk-rep-note" title={t.lastSendBackReason}>
                                  Sent back: {t.lastSendBackReason}
                                </div>
                              )}
                            </td>
                            <td>
                              <div className="tk-rep-row-acts">
                                {renderWhatsAppBell(t)}
                                <button
                                  type="button"
                                  className="btn g"
                                  onClick={() => openDetailModal(t)}
                                >
                                  Details
                                </button>
                                {canMarkDone && (
                                  <button
                                    type="button"
                                    className="btn"
                                    disabled={isBusy}
                                    onClick={() => handleAdvance(t)}
                                  >
                                    Mark done
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {reportSummary.branchBreakdown.length > 0 && (
                  <div className="tk-rep-foot">
                    <div className="tk-rep-branches">
                      <span>Branch summary:</span>
                      {reportSummary.branchBreakdown.map((b) => (
                        <span key={b.branch} className="tk-rep-br-item">
                          <b>{b.branch}</b> {b.done}/{b.total} ({b.pct}%)
                          {b.overdue > 0 ? ` · ${b.overdue} overdue` : ''}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>
        ) : filteredTasks.length === 0 ? (
          <div className="glass tk-empty">
            <b>
              {isDefaultTodayMode && myTasks.length > 0
                ? 'No tasks due today or overdue.'
                : myTasks.length
                  ? 'No tasks match these filters.'
                  : 'No tasks yet.'}
            </b>
            <div className="sub" style={{ marginTop: 6 }}>
              {isDefaultTodayMode && myTasks.length > 0
                ? 'Select any filter or tab above to view upcoming or completed tasks.'
                : myTasks.length
                  ? 'Clear the search or choose another tab.'
                  : canCreateTasks
                    ? 'Create one from the Workflow builder.'
                    : 'Tasks assigned to you will appear here.'}
            </div>
            {isDefaultTodayMode && myTasks.length > 0 && (
              <div style={{ marginTop: 12 }}>
                <button
                  type="button"
                  className="btn g"
                  onClick={() => {
                    setDefaultTodayFocus(false);
                    setFilterTab('all');
                  }}
                >
                  View all {myTasks.length} tasks
                </button>
              </div>
            )}
          </div>
        ) : viewMode === 'board' ? (
          <div className="tk-board">
            {(
              [
                ['Not started', filteredTasks.filter((t) => t.stage === 0 && isOpen(t))],
                ['In progress', filteredTasks.filter((t) => t.stage > 0 && isOpen(t))],
                ['Completed', filteredTasks.filter((t) => !isOpen(t))],
              ] as Array<[string, TaskDoc[]]>
            ).map(([colTitle, items]) => (
              <div key={colTitle} className="tk-col">
                <h4>
                  {colTitle}
                  <span className="tag Low">{items.length}</span>
                </h4>
                {items.length ? (
                  items.map((t) => renderCard(t, true))
                ) : (
                  <div className="tk-empty" style={{ padding: 18 }}>
                    Nothing here
                  </div>
                )}
              </div>
            ))}
          </div>
        ) : isDefaultTodayMode ? (
          <div className="tk-default-sections">
            <section className="tk-sec-group" aria-label="Today's tasks">
              <div className="tk-sec-hd">
                <div className="tk-sec-title">
                  <span className="tk-sec-dot today" aria-hidden="true" />
                  <h3>Today&apos;s Tasks</h3>
                  <span className="tk-sec-date">{td}</span>
                  <span className="tk-sec-cnt">{defaultTodayTasks.length}</span>
                </div>
                {myTasks.length > filteredTasks.length && (
                  <button
                    type="button"
                    className="tk-sec-all-link"
                    onClick={() => {
                      setDefaultTodayFocus(false);
                      setFilterTab('all');
                    }}
                  >
                    Show all {myTasks.length} tasks &rarr;
                  </button>
                )}
              </div>
              {defaultTodayTasks.length > 0 ? (
                <div className="tk-list">
                  {defaultTodayTasks.map((t) => renderCard(t, false))}
                </div>
              ) : (
                <div className="glass tk-sec-empty">No tasks scheduled for today.</div>
              )}
            </section>

            <section className="tk-sec-group" aria-label="Pending overdue tasks">
              <div className="tk-sec-hd">
                <div className="tk-sec-title">
                  <span className="tk-sec-dot over" aria-hidden="true" />
                  <h3>Pending Overdue Tasks</h3>
                  <span className="tk-sec-cnt over">{defaultOverdueTasks.length}</span>
                </div>
              </div>
              {defaultOverdueTasks.length > 0 ? (
                <div className="tk-list">
                  {defaultOverdueTasks.map((t) => renderCard(t, false))}
                </div>
              ) : (
                <div className="glass tk-sec-empty">No pending overdue tasks.</div>
              )}
            </section>
          </div>
        ) : (
          <div className="tk-list">{filteredTasks.map((t) => renderCard(t, false))}</div>
        )}
      </div>
      </>
      )}

      {/* Send Back Modal (Requires Reason per Blueprint) */}
      {sendBackTarget && (
        <div
          className="ov"
          onClick={(e) => e.target === e.currentTarget && setSendBackTarget(null)}
        >
          <div className="md">
            <h3>Send back task</h3>
            <div className="sub">
              Return <b>{sendBackTarget.title}</b> one stage to{' '}
              <b>{sendBackTarget.path[sendBackTarget.stage - 1]}</b>. Points earned for the
              reversed stage will be removed via an append-only reversal event.
            </div>
            <label htmlFor="sb-reason">Reason for send-back (required)</label>
            <textarea
              id="sb-reason"
              style={{ minHeight: 80, fontFamily: 'inherit', fontSize: 14 }}
              placeholder="Explain what needs correction..."
              value={sendBackReason}
              onChange={(e) => {
                setSendBackReason(e.target.value);
                setSendBackErr('');
              }}
            />
            {sendBackErr && <div className="er">{sendBackErr}</div>}
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 18 }}>
              <button
                className="btn g"
                type="button"
                onClick={() => setSendBackTarget(null)}
              >
                Cancel
              </button>
              <button
                className="btn r"
                type="button"
                disabled={busyTaskId === sendBackTarget.taskId}
                onClick={handleConfirmSendBack}
              >
                Confirm send back
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Edit Task Modal */}
      {editTarget && (
        <div
          className="ov"
          onClick={(e) => e.target === e.currentTarget && setEditTarget(null)}
        >
          <div className="md">
            <h3>Edit task</h3>
            <label htmlFor="et-title">Task title</label>
            <input
              id="et-title"
              value={editTitle}
              maxLength={160}
              onChange={(e) => setEditTitle(e.target.value)}
            />
            <div className="row">
              <div>
                <label htmlFor="et-branch">Branch</label>
                <select
                  id="et-branch"
                  value={editBranch}
                  onChange={(e) => setEditBranch(e.target.value)}
                >
                  {editBranchOptions.map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="et-loc">Location</label>
                <select
                  id="et-loc"
                  value={editLocation}
                  onChange={(e) => setEditLocation(e.target.value)}
                >
                  {editLocationOptions.map((l) => (
                    <option key={l} value={l}>
                      {l}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="row">
              <div>
                <label htmlFor="et-due">Due date</label>
                <input
                  id="et-due"
                  type="date"
                  value={editDueAt}
                  onChange={(e) => setEditDueAt(e.target.value)}
                />
              </div>
              <div>
                <label htmlFor="et-imp">Importance</label>
                <select
                  id="et-imp"
                  value={editPriority}
                  onChange={(e) => setEditPriority(e.target.value as Priority)}
                >
                  <option value="Low">Low</option>
                  <option value="Medium">Medium</option>
                  <option value="High">High</option>
                </select>
              </div>
            </div>
            <div className="row">
              <div>
                <label htmlFor="et-rep">Repeated due date</label>
                <select
                  id="et-rep"
                  value={editRepeatMode}
                  onChange={(e) => {
                    const m = e.target.value as RepeatMode;
                    setEditRepeatMode(m);
                    if (m === 'daily') {
                      if (!editDueTime) setEditDueTime('18:00');
                      if (editDueAt) {
                        setEditDueAt(nextDailyRunDate(editDueAt, editLocation, holidays, true));
                      }
                    }
                  }}
                >
                  <option value="none">One-time (does not repeat)</option>
                  <option value="daily">Daily (except Sunday &amp; holidays)</option>
                </select>
              </div>
              <div>
                <label htmlFor="et-time">Due time</label>
                <input
                  id="et-time"
                  type="time"
                  value={editDueTime}
                  onChange={(e) => setEditDueTime(e.target.value)}
                />
              </div>
            </div>
            {editRepeatMode === 'daily' && editDueAt && (isSundayDate(editDueAt) || findHoliday(editDueAt, editLocation, holidays)) && (
              <div className="sub" style={{ color: 'var(--org)', marginTop: 6 }}>
                Selected date is a Sunday or holiday — it will shift to{' '}
                <b>{nextDailyRunDate(editDueAt, editLocation, holidays, true)}</b> on save.
              </div>
            )}
            <label>Approval path stages</label>
            {editStages.map((st, idx) => (
              <div key={idx} style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                <select
                  value={st}
                  onChange={(e) => {
                    const copy = [...editStages];
                    copy[idx] = e.target.value;
                    setEditStages(copy);
                  }}
                >
                  <option value="">-- Remove stage --</option>
                  {allEmployeeNames.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </div>
            ))}
            {editStages.length < 12 && (
              <div style={{ marginTop: 10 }}>
                <button
                  className="btn g"
                  type="button"
                  onClick={() => setEditStages([...editStages, allEmployeeNames[0] || ''])}
                >
                  + Add stage
                </button>
              </div>
            )}
            {editErr && <div className="er">{editErr}</div>}
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 18 }}>
              <button
                className="btn g"
                type="button"
                onClick={() => setEditTarget(null)}
              >
                Cancel
              </button>
              <button
                className="btn"
                type="button"
                disabled={busyTaskId === editTarget.taskId}
                onClick={handleSaveEdit}
              >
                {busyTaskId === editTarget.taskId ? 'Saving...' : 'Save changes'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Task Confirmation Modal */}
      {deleteTarget && canDeleteTasks && (
        <div
          className="ov"
          onClick={(e) => e.target === e.currentTarget && setDeleteTarget(null)}
        >
          <div className="md">
            <h3>Delete task</h3>
            <div className="sub" style={{ marginTop: 6 }}>
              Are you sure you want to permanently delete <b>{deleteTarget.title}</b> (
              {deleteTarget.branch} &middot; {deleteTarget.location})? This action will be
              recorded in the audit log and cannot be undone.
            </div>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 18 }}>
              <button
                className="btn g"
                type="button"
                onClick={() => setDeleteTarget(null)}
              >
                Cancel
              </button>
              <button
                className="btn r"
                type="button"
                disabled={busyTaskId === deleteTarget.taskId}
                onClick={handleConfirmDelete}
              >
                {busyTaskId === deleteTarget.taskId ? 'Deleting...' : 'Delete task'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Task Detail Modal */}
      {detailTask && (
        <div
          className="ov"
          onClick={(e) => e.target === e.currentTarget && setDetailTaskId(null)}
        >
          <div className="md">
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
              <h3 style={{ margin: 0 }}>{detailTask.title}</h3>
              <span className={`tag ${detailTask.priority}`}>
                {detailTask.priority} · {WEIGHTS[detailTask.priority]}pt
              </span>
            </div>
            <div className="sub" style={{ margin: '6px 0 14px' }}>
              {detailTask.branch} · {detailTask.location} · Due {detailTask.dueAt}
              {detailTask.dueTime ? ` at ${detailTask.dueTime}` : ''}
              {detailTask.repeatMode === 'daily' ? ' · Daily (excl. Sun & holidays)' : ''} ·{' '}
              {detailTask.status === 'closed' ? 'Locked (Closed)' : 'Open'}
            </div>

            {escalationText(detailTask) && (
              <div className="er" style={{ marginTop: 0, marginBottom: 14 }}>
                {escalationText(detailTask)}
              </div>
            )}

            {detailTask.lastSendBackReason && (
              <div
                style={{
                  padding: '8px 12px',
                  borderRadius: 6,
                  border: '1px solid var(--org)',
                  marginBottom: 14,
                  fontSize: 13,
                }}
              >
                <b>Last send-back note:</b> {detailTask.lastSendBackReason}
              </div>
            )}

            <div className="tl">
              {detailTask.path.map((p, j) => {
                const info = dirByName[p];
                const cls =
                  j < detailTask.stage
                    ? 'd'
                    : j === detailTask.stage && isOpen(detailTask)
                    ? 'c'
                    : '';
                return (
                  <div key={`${p}-${j}`} className={cls}>
                    <b>
                      Level {j + 1} · {p}
                    </b>
                    <div className="sub">
                      {info?.location || ''} · {info?.role || ''} ·{' '}
                      {j < detailTask.stage
                        ? 'Completed'
                        : j === detailTask.stage && isOpen(detailTask)
                        ? 'Waiting on this level'
                        : 'Queued'}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Proofs Archive Section (Blueprint) */}
            <div style={{ borderTop: '1px solid var(--bd)', paddingTop: 12, marginTop: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <b style={{ fontSize: 13 }}>Proofs &amp; attachments</b>
                {isOpen(detailTask) && (
                  <>
                    <button
                      className="btn g"
                      type="button"
                      style={{ padding: '5px 10px', fontSize: 12 }}
                      onClick={() => proofInputRef.current?.click()}
                    >
                      + Attach proof
                    </button>
                    <input
                      ref={proofInputRef}
                      type="file"
                      accept="image/*,application/pdf"
                      style={{ display: 'none' }}
                      onChange={handleProofFile}
                    />
                  </>
                )}
              </div>
              {proofError && <div className="er">{proofError}</div>}
              {(detailTask.proofs || []).length === 0 ? (
                <div className="sub" style={{ marginTop: 4 }}>
                  No proofs attached yet (images or PDFs up to 10 MB).
                </div>
              ) : (
                <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontSize: 12.5 }}>
                  {detailTask.proofs.map((pr, idx) => (
                    <li key={idx}>{pr}</li>
                  ))}
                </ul>
              )}
            </div>

            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 10,
                marginTop: 18,
              }}
            >
              <div style={{ display: 'flex', gap: 8 }}>
                {canEditTask(detailTask) && (
                  <button
                    className="btn g"
                    type="button"
                    onClick={() => {
                      setDetailTaskId(null);
                      openEditModal(detailTask);
                    }}
                  >
                    Edit task
                  </button>
                )}
                {canDeleteTask() && (
                  <button
                    className="btn r"
                    type="button"
                    onClick={() => setDeleteTarget(detailTask)}
                  >
                    Delete
                  </button>
                )}
              </div>
              <button
                className="btn"
                id="mc"
                type="button"
                onClick={() => setDetailTaskId(null)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
