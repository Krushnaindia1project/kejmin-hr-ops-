import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  DirectoryEntry,
  NotificationDoc,
  Priority,
  SupportTicketDoc,
  TaskDoc,
  ViewId,
} from '../types';

interface TopbarProps {
  me: DirectoryEntry;
  activeView: ViewId;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  mobileOpen: boolean;
  notifications: NotificationDoc[];
  tasks?: TaskDoc[];
  supportTickets?: SupportTicketDoc[];
  notifsOpen: boolean;
  onSetNotifsOpen: (open: boolean) => void;
  onToggleMobile: () => void;
  onNavigate: (v: ViewId) => void;
  onMarkRead: (notifId: string) => Promise<void> | void;
  onMarkAllRead: (notifIds: string[]) => Promise<void> | void;
}

const VIEW_TITLES: Record<ViewId, string> = {
  dash: 'KEJMIN OPS',
  tasks: 'Tasks',
  share: 'Share Folder',
  att: 'Attendance',
  flow: 'Workflow Builder',
  kpi: 'KPI & Scores',
  tickets: 'Tickets',
  rep: 'Reports',
  roles: 'Roles & Access',
  usr: 'User Management',
  mail: 'Mail Update',
  prof: 'My Profile',
  log: 'Activity Log',
  blue: 'Blueprint',
};

type AlertTab = 'all' | 'unread' | 'read';

const PRIORITY_META: Record<Priority, { label: string; cls: string }> = {
  High: { label: 'High', cls: 'p-high' },
  Medium: { label: 'Medium', cls: 'p-medium' },
  Low: { label: 'Low', cls: 'p-low' },
};

function resolveAlertPriority(
  n: NotificationDoc,
  taskPriorityMap: Map<string, Priority>,
  ticketPriorityMap: Map<string, Priority>
): Priority {
  if (n.type === 'overdue' || n.type === 'escalation') return 'High';

  if (n.taskId) {
    const taskPri = taskPriorityMap.get(n.taskId);
    if (taskPri) return taskPri;
    const ticketPri = ticketPriorityMap.get(n.taskId);
    if (ticketPri) return ticketPri;
  }

  const combined = `${n.title || ''} ${n.message || ''}`;
  if (/\b(high|urgent|critical)\s*priority\b|\boverdue\b|\bescalat/i.test(combined)) {
    return 'High';
  }
  if (/\bmedium\s*priority\b/i.test(combined)) {
    return 'Medium';
  }
  if (/\blow\s*priority\b/i.test(combined)) {
    return 'Low';
  }

  if (n.type === 'sendback' || n.type === 'reminder') return 'Medium';
  return 'Low';
}

function formatAlertTime(ts?: NotificationDoc['createdAt']): string {
  if (!ts) return 'Just now';
  try {
    const d = ts.toDate();
    const diffMs = Date.now() - d.getTime();
    const diffMin = Math.floor(diffMs / 60_000);
    if (diffMin < 1) return 'Just now';
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    const datePart = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
      d.getDate()
    ).padStart(2, '0')}`;
    const timePart = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return `${datePart} · ${timePart}`;
  } catch {
    return '';
  }
}

export const Topbar: React.FC<TopbarProps> = React.memo(({
  me,
  activeView,
  theme,
  onToggleTheme,
  mobileOpen,
  notifications,
  tasks,
  supportTickets,
  notifsOpen,
  onSetNotifsOpen,
  onToggleMobile,
  onNavigate,
  onMarkRead,
  onMarkAllRead,
}) => {
  const [activeTab, setActiveTab] = useState<AlertTab>('all');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);

  const taskPriorityMap = useMemo(() => {
    const map = new Map<string, Priority>();
    if (tasks) {
      for (const t of tasks) {
        if (t.taskId && t.priority) map.set(t.taskId, t.priority);
      }
    }
    return map;
  }, [tasks]);

  const ticketPriorityMap = useMemo(() => {
    const map = new Map<string, Priority>();
    if (supportTickets) {
      for (const t of supportTickets) {
        if (t.ticketId && t.pri) map.set(t.ticketId, t.pri);
      }
    }
    return map;
  }, [supportTickets]);

  const myNotifs = useMemo(
    () =>
      notifications
        .filter((n) => n.recipientName === me.name)
        .sort((a, b) => (b.createdAt?.toMillis() || 0) - (a.createdAt?.toMillis() || 0))
        .map((n) => ({
          ...n,
          resolvedPriority: resolveAlertPriority(n, taskPriorityMap, ticketPriorityMap),
        })),
    [notifications, me.name, taskPriorityMap, ticketPriorityMap]
  );

  const unreadNotifs = useMemo(() => myNotifs.filter((n) => !n.read), [myNotifs]);
  const unreadCount = unreadNotifs.length;
  const readCount = myNotifs.length - unreadCount;

  const filteredNotifs = useMemo(() => {
    if (activeTab === 'unread') return unreadNotifs;
    if (activeTab === 'read') return myNotifs.filter((n) => n.read);
    return myNotifs;
  }, [activeTab, myNotifs, unreadNotifs]);

  // Default to unread tab only when transitioning from closed -> open
  const prevNotifsOpenRef = useRef(false);
  useEffect(() => {
    if (notifsOpen && !prevNotifsOpenRef.current) {
      setActiveTab(unreadCount > 0 ? 'unread' : 'all');
    }
    prevNotifsOpenRef.current = notifsOpen;
  }, [notifsOpen, unreadCount]);

  // Close popup on Escape key
  useEffect(() => {
    if (!notifsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onSetNotifsOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [notifsOpen, onSetNotifsOpen]);

  const openAlerts = () => {
    onSetNotifsOpen(true);
  };

  const handleMarkSingle = async (notifId: string) => {
    setBusyId(notifId);
    try {
      await onMarkRead(notifId);
    } finally {
      setBusyId(null);
    }
  };

  const handleMarkAll = async () => {
    if (unreadCount === 0) return;
    setMarkingAll(true);
    try {
      await onMarkAllRead(unreadNotifs.map((n) => n.notifId));
    } finally {
      setMarkingAll(false);
    }
  };

  const handleOpenTaskFromAlert = async (n: NotificationDoc) => {
    if (!n.read) {
      await handleMarkSingle(n.notifId);
    }
    onSetNotifsOpen(false);
    onNavigate(n.taskId.startsWith('tkt_') ? 'tickets' : 'tasks');
  };

  const countLabel = unreadCount > 99 ? '99+' : String(unreadCount);

  return (
    <>
      <div className="top glass">
        <div className="top-l" style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          <button
            className="btn g"
            id="mnu"
            type="button"
            aria-label={mobileOpen ? 'Close menu' : 'Open menu'}
            aria-expanded={mobileOpen}
            aria-controls="sidenav"
            onClick={onToggleMobile}
          >
            <svg className="mnu-ic" viewBox="0 0 24 24" aria-hidden="true">
              {mobileOpen ? (
                <path d="M18 6L6 18M6 6l12 12" />
              ) : (
                <path d="M4 7h16M4 12h16M4 17h16" />
              )}
            </svg>
            <span className="mnu-lbl">Menu</span>
          </button>
          <div className="top-d-title">
            <b id="wl">Welcome, {me.name}</b>
            <div className="sub" id="wr">
              {me.role} · {me.location}
            </div>
          </div>
          <div className="top-m-title m-only">
            <b>{VIEW_TITLES[activeView]}</b>
            <div className="sub">
              {me.name} · {me.location}
            </div>
          </div>
        </div>

        <div className="top-r" style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
          <button
            type="button"
            className={`th-btn${theme === 'dark' ? ' is-dark' : ''}`}
            aria-label={theme === 'dark' ? 'Switch to Light theme' : 'Switch to Dark theme'}
            title={theme === 'dark' ? 'Switch to Light theme' : 'Switch to Dark theme'}
            onClick={onToggleTheme}
          >
            {theme === 'dark' ? (
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="12" cy="12" r="4" />
                <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z" />
              </svg>
            )}
          </button>
          <button
            type="button"
            className={`al-btn${unreadCount > 0 ? ' unread' : ''}`}
            aria-label={
              unreadCount > 0
                ? `Notifications, ${unreadCount} unread alert${unreadCount === 1 ? '' : 's'}`
                : 'Notifications, no unread alerts'
            }
            title={
              unreadCount > 0
                ? `${unreadCount} unread notification${unreadCount === 1 ? '' : 's'}`
                : 'Notifications'
            }
            onClick={openAlerts}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M18 8a6 6 0 10-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
              <path d="M13.73 21a2 2 0 01-3.46 0" />
            </svg>
            <span className="al-lbl">Notifications</span>
            {unreadCount > 0 && <span className="al-count">{countLabel}</span>}
          </button>
        </div>
      </div>

      {notifsOpen &&
        createPortal(
          <div
            className="ov al-ov"
            role="dialog"
            aria-modal="true"
            aria-labelledby="al-modal-title"
            onClick={(e) => {
              if (e.target === e.currentTarget) onSetNotifsOpen(false);
            }}
          >
            <div className="md al-modal al-futuristic">
              <div className="al-hd">
                <div className="al-hd-copy">
                  <h3 className="al-title" id="al-modal-title">
                    Notifications
                  </h3>
                  <div className="al-sub">
                    {unreadCount > 0
                      ? `${unreadCount} unread`
                      : myNotifs.length > 0
                      ? 'All caught up'
                      : 'No notifications yet'}
                  </div>
                </div>
                <div className="al-hd-acts">
                  {unreadCount > 0 && (
                    <button
                      type="button"
                      className="al-markall"
                      disabled={markingAll}
                      onClick={() => void handleMarkAll()}
                    >
                      {markingAll ? 'Marking...' : 'Mark all read'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="al-icon-close"
                    aria-label="Close notifications"
                    onClick={() => onSetNotifsOpen(false)}
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M18 6L6 18M6 6l12 12" />
                    </svg>
                  </button>
                </div>
              </div>

              <div className="al-bar">
                <div className="al-seg" role="tablist" aria-label="Filter notifications">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'all'}
                    className={activeTab === 'all' ? 'on' : ''}
                    onClick={() => setActiveTab('all')}
                  >
                    All <span className="al-tab-num">{myNotifs.length}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'unread'}
                    className={activeTab === 'unread' ? 'on' : ''}
                    onClick={() => setActiveTab('unread')}
                  >
                    Unread <span className="al-tab-num">{unreadCount}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'read'}
                    className={activeTab === 'read' ? 'on' : ''}
                    onClick={() => setActiveTab('read')}
                  >
                    Read <span className="al-tab-num">{readCount}</span>
                  </button>
                </div>
              </div>

              <div className="al-body">
                {filteredNotifs.length === 0 ? (
                  <div className="al-empty">
                    <div className="al-empty-t">
                      {activeTab === 'unread'
                        ? 'No unread notifications'
                        : activeTab === 'read'
                        ? 'No read notifications'
                        : 'No notifications yet'}
                    </div>
                    <div className="al-empty-s">
                      {activeTab === 'unread'
                        ? 'You are all caught up.'
                        : 'Task assignments and reminders will appear here.'}
                    </div>
                  </div>
                ) : (
                  <div className="al-cards">
                    {filteredNotifs.slice(0, 40).map((n) => {
                      const priMeta = PRIORITY_META[n.resolvedPriority];
                      const isBusy = busyId === n.notifId || markingAll;
                      return (
                        <article
                          key={n.notifId}
                          className={`al-card ${priMeta.cls} ${n.read ? 'read' : 'unread'}`}
                          data-priority={n.resolvedPriority.toLowerCase()}
                        >
                          <div className="al-card-main">
                            <div className="al-card-meta">
                              <span className={`al-pri-dot ${priMeta.cls}`} aria-hidden="true" />
                              <span className={`al-pri-label ${priMeta.cls}`}>{priMeta.label}</span>
                              <span className="al-meta-sep" aria-hidden="true">·</span>
                              <time className="al-time">{formatAlertTime(n.createdAt)}</time>
                            </div>
                            <h4 className="al-row-title">{n.title}</h4>
                            <p className="al-msg">{n.message}</p>
                          </div>

                          <div className="al-row-acts">
                            {n.taskId && (
                              <button
                                type="button"
                                className="al-act-open"
                                disabled={isBusy}
                                onClick={() => void handleOpenTaskFromAlert(n)}
                              >
                                {n.taskId.startsWith('tkt_') ? 'Open ticket' : 'Open'}
                              </button>
                            )}
                            {!n.read && (
                              <button
                                type="button"
                                className="al-act"
                                disabled={isBusy}
                                onClick={() => void handleMarkSingle(n.notifId)}
                              >
                                {busyId === n.notifId ? 'Saving...' : 'Mark read'}
                              </button>
                            )}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="al-foot">
                <span className="al-foot-count">
                  {filteredNotifs.length} {filteredNotifs.length === 1 ? 'notification' : 'notifications'}
                </span>
                <button
                  type="button"
                  className="al-foot-close"
                  onClick={() => onSetNotifsOpen(false)}
                >
                  Close
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
});

