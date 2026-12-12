import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Bell, Check } from 'lucide-react';
import {
  AttendanceRecord,
  DirectoryEntry,
  TaskDoc,
  ViewId,
  WhatsAppSystemState,
} from '../types';
import { addDaysToDateStr, localDateStr, todayStr } from '../utils/crypto';
import {
  formatWhatsAppPhoneDisplay,
  resolveUserPhone,
  UserPhoneLookupIndex,
} from '../services/whatsappService';
import { StrataArt } from './StrataArt';
import { useFullscreenMode } from '../utils/fullscreen';

interface DashboardViewProps {
  isActive?: boolean;
  me: DirectoryEntry;
  myTasks: TaskDoc[];
  branches: string[];
  locations?: string[];
  attendance?: AttendanceRecord[];
  selectedLocation?: string;
  onSelectLocation?: (loc: string) => void;
  canCreateTasks?: boolean;
  canDesignPaths?: boolean;
  canViewReports?: boolean;
  theme?: 'light' | 'dark';
  onToggleTheme?: () => void;
  unreadNotifsCount?: number;
  onOpenNotifications?: () => void;
  whatsappStatus?: WhatsAppSystemState;
  userPhoneLookup?: UserPhoneLookupIndex;
  sentTaskIds?: Set<string>;
  onSendWhatsAppReminder?: (task: TaskDoc) => Promise<void>;
  onNavigate: (v: ViewId) => void;
}

type WorkloadPeriod = 'all' | 'week' | 'month';

const DashboardClock = React.memo(({ isActive = true }: { isActive?: boolean }) => {
  const [nowTime, setNowTime] = useState(() =>
    new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true })
  );
  useEffect(() => {
    if (!isActive) return;
    setNowTime(
      new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true })
    );
    const id = window.setInterval(() => {
      setNowTime(
        new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true })
      );
    }, 30_000);
    return () => window.clearInterval(id);
  }, [isActive]);
  return <span>IST {nowTime.toUpperCase()}</span>;
});

export const DashboardView: React.FC<DashboardViewProps> = React.memo(({
  isActive = true,
  me,
  myTasks,
  branches,
  locations = [],
  attendance = [],
  selectedLocation = 'All',
  onSelectLocation,
  canCreateTasks = false,
  canDesignPaths = false,
  canViewReports = true,
  theme = 'light',
  onToggleTheme,
  unreadNotifsCount = 0,
  onOpenNotifications,
  whatsappStatus,
  userPhoneLookup,
  sentTaskIds,
  onSendWhatsAppReminder,
  onNavigate,
}) => {
  const td = todayStr();
  const [branchLocFilter, setBranchLocFilter] = useState<string>(selectedLocation);
  const [periodFilter, setPeriodFilter] = useState<WorkloadPeriod>('all');
  const [waBusyTaskId, setWaBusyTaskId] = useState<string | null>(null);
  const { isFullscreen, toggleFullscreen } = useFullscreenMode();

  useEffect(() => {
    setBranchLocFilter(selectedLocation);
  }, [selectedLocation]);

  const scopedTasks = useMemo(
    () =>
      selectedLocation === 'All'
        ? myTasks
        : myTasks.filter((t) => t.location === selectedLocation),
    [myTasks, selectedLocation]
  );

  const open = useMemo(
    () => scopedTasks.filter((t) => t.stage < t.path.length && t.status !== 'closed'),
    [scopedTasks]
  );
  const doneTasks = useMemo(
    () => scopedTasks.filter((t) => !(t.stage < t.path.length && t.status !== 'closed')),
    [scopedTasks]
  );
  const highOpenTasks = useMemo(
    () => open.filter((t) => t.priority === 'High'),
    [open]
  );
  const overdueCount = useMemo(
    () => open.filter((t) => t.dueAt < td).length,
    [open, td]
  );
  const myTurnCount = useMemo(
    () =>
      open.filter(
        (t) => t.path[t.stage] === me.name && !(t.repeatMode === 'daily' && t.dueAt > td)
      ).length,
    [open, me.name, td]
  );

  const createdTodayCount = useMemo(
    () =>
      scopedTasks.filter((t) => {
        if (!t.createdAt) return false;
        return localDateStr(t.createdAt.toDate()) === td;
      }).length,
    [scopedTasks, td]
  );

  const myTodayAttendance = useMemo(
    () => attendance.find((a) => a.employeeName === me.name && a.date === td) || null,
    [attendance, me.name, td]
  );

  const hour = new Date().getHours();
  const greeting =
    hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  const firstName = me.name.split(' ')[0];

  const plural = (n: number) => `${n} task${n === 1 ? '' : 's'}`;
  const subtitle = myTurnCount
    ? `${myTurnCount > 1 ? `${myTurnCount} tasks are` : '1 task is'} waiting on you${
        overdueCount ? `, ${overdueCount} overdue on your list` : ''
      }.`
    : open.length
    ? `${plural(open.length)} in progress${
        overdueCount ? `, ${overdueCount} overdue` : ''
      }. Nothing is waiting on you.`
    : 'Every task is signed off.';

  const dateLabel = new Date().toLocaleDateString('en-IN', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });

  const shiftBadgeText = myTodayAttendance
    ? myTodayAttendance.out
      ? `SHIFT COMPLETED · ${me.location.toUpperCase()}`
      : `SHIFT ACTIVE · IN ${myTodayAttendance.in} · ${me.location.toUpperCase()}`
    : `OPERATIONAL CONSOLE · ${me.location.toUpperCase()}`;

  const completionPct = scopedTasks.length
    ? Math.round((doneTasks.length / scopedTasks.length) * 100)
    : 0;

  // Branch workload filtering
  const weekCutoff = useMemo(() => addDaysToDateStr(td, -7), [td]);
  const monthPrefix = td.slice(0, 7);

  const workloadTasks = useMemo(() => {
    return myTasks.filter((t) => {
      if (branchLocFilter !== 'All' && t.location !== branchLocFilter) return false;
      if (periodFilter === 'week') {
        const created = t.createdAt ? localDateStr(t.createdAt.toDate()) : t.dueAt;
        return t.dueAt >= weekCutoff || created >= weekCutoff;
      }
      if (periodFilter === 'month') {
        const created = t.createdAt ? localDateStr(t.createdAt.toDate()) : t.dueAt;
        return t.dueAt.startsWith(monthPrefix) || created.startsWith(monthPrefix);
      }
      return true;
    });
  }, [myTasks, branchLocFilter, periodFilter, weekCutoff, monthPrefix]);

  const branchRows = useMemo(() => {
    const rows = branches.map((b) => ({
      name: b,
      count: workloadTasks.filter((t) => t.branch === b).length,
    }));
    const maxCount = Math.max(1, ...rows.map((r) => r.count));
    return rows.map((r) => ({
      ...r,
      barPct: r.count > 0 ? Math.max(8, Math.round((r.count / maxCount) * 100)) : 0,
    }));
  }, [branches, workloadTasks]);

  const activeBranchCount = branchRows.filter((r) => r.count > 0).length;
  const idleBranchCount = branchRows.length - activeBranchCount;

  // Capacity Insights metrics (derived strictly from live tasks)
  const loadPct = scopedTasks.length
    ? Math.round((open.length / scopedTasks.length) * 100)
    : 0;
  const ringCircumference = 2 * Math.PI * 24;
  const ringOffset = ringCircumference * (1 - loadPct / 100);

  const capacityBand =
    overdueCount > 0 || loadPct >= 80
      ? {
          title: 'High Load',
          desc:
            overdueCount > 0
              ? `${overdueCount} overdue item${overdueCount === 1 ? '' : 's'} need attention`
              : 'Most tasks are currently in active queue',
        }
      : loadPct >= 50
      ? {
          title: 'Balanced Load',
          desc: 'Active workflows steady across teams',
        }
      : {
          title: 'Optimal Band',
          desc: 'Healthy margin across active branches',
        };

  const statCards: Array<{
    label: string;
    val: number;
    tone: 'info' | 'warn' | 'ok' | 'crit';
    badgeText: string;
    footerText: string;
    icon: React.ReactNode;
    badgeCheck?: boolean;
  }> = [
    {
      label: 'Total tasks',
      val: scopedTasks.length,
      tone: 'info',
      badgeText: createdTodayCount > 0 ? `+${createdTodayCount} today` : `${scopedTasks.length} total`,
      footerText:
        selectedLocation === 'All'
          ? `${activeBranchCount} active department${activeBranchCount === 1 ? '' : 's'}`
          : `Filtered to ${selectedLocation}`,
      icon: (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <rect x="4" y="4" width="16" height="16" rx="3" />
          <path d="M8 9h8M8 13h8M8 17h5" />
        </svg>
      ),
    },
    {
      label: 'In progress',
      val: open.length,
      tone: 'warn',
      badgeText: open.length > 0 ? 'Active now' : 'All clear',
      footerText: open[0]?.title || 'No open tasks in queue',
      icon: (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3 2" />
        </svg>
      ),
    },
    {
      label: 'Completed',
      val: doneTasks.length,
      tone: 'ok',
      badgeText: scopedTasks.length ? `${completionPct}% done` : 'On schedule',
      badgeCheck: true,
      footerText: doneTasks[0]?.title || 'No completed tasks yet',
      icon: (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="M8.5 12.5l2.5 2.5 4.8-5" />
        </svg>
      ),
    },
    {
      label: 'High priority open',
      val: highOpenTasks.length,
      tone: 'crit',
      badgeText: highOpenTasks.length > 0 ? 'Action needed' : 'Nominal',
      footerText: highOpenTasks[0]?.title || 'No high-priority blockers',
      icon: (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M5 4v16M5 5h11l-2 4 2 4H5" />
        </svg>
      ),
    },
  ];

  const canUseBuilder = canCreateTasks || canDesignPaths;

  const countLabel = unreadNotifsCount > 99 ? '99+' : String(unreadNotifsCount);

  return (
    <div className="view on" id="v-dash">
      {/* Signature Deep Navy Executive Hero */}
      <div className="dhero">
        <StrataArt />
        <div className="dhero-inner">
          <div className="dcopy" style={{ maxWidth: '100%', width: '100%' }}>
            <div className="dhero-top-row">
              <div className="dhero-pill">
                <span className={`dhero-dot${myTodayAttendance && !myTodayAttendance.out ? ' on' : ''}`} aria-hidden="true" />
                <span>{shiftBadgeText}</span>
              </div>

              <div className="dhero-top-acts">
                <button
                  type="button"
                  className={`pcov-fs-btn dhero-fs-btn${isFullscreen ? ' is-fs' : ''}`}
                  aria-pressed={isFullscreen}
                  aria-label={isFullscreen ? 'Exit full screen' : 'Full screen mode'}
                  title={isFullscreen ? 'Exit full screen' : 'Full screen mode'}
                  onClick={() => void toggleFullscreen()}
                >
                  {isFullscreen ? (
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3" />
                    </svg>
                  ) : (
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3" />
                    </svg>
                  )}
                  <span>{isFullscreen ? 'Normal' : 'Full Screen'}</span>
                </button>
                {onToggleTheme && (
                  <button
                    type="button"
                    className={`dhero-theme-btn${theme === 'dark' ? ' is-dark' : ''}`}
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
                )}
                {onOpenNotifications && (
                  <button
                    type="button"
                    className={`dhero-notif-btn${unreadNotifsCount > 0 ? ' unread' : ''}`}
                    aria-label={
                      unreadNotifsCount > 0
                        ? `Notifications, ${unreadNotifsCount} unread`
                        : 'Notifications'
                    }
                    onClick={onOpenNotifications}
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M18 8a6 6 0 10-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
                      <path d="M13.73 21a2 2 0 01-3.46 0" />
                    </svg>
                    <span>Notifications</span>
                    {unreadNotifsCount > 0 && (
                      <span className="dhero-notif-count">{countLabel}</span>
                    )}
                  </button>
                )}
              </div>
            </div>
            <h2 id="dht">
              {greeting}, {firstName}
            </h2>
            <p id="dhs">{subtitle}</p>
            <div className="dd" id="dhd">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <rect x="3" y="5" width="18" height="16" rx="2" />
                <path d="M16 3v4M8 3v4M3 10h18" />
              </svg>
              <span>{dateLabel}</span>
              <span aria-hidden="true">·</span>
              <DashboardClock isActive={isActive} />
            </div>
          </div>
        </div>
      </div>

      {/* 4-Column Executive KPI Row */}
      <div className="grid dash-kpis" id="stats">
        {statCards.map((card, idx) => (
          <button
            key={card.label}
            type="button"
            className="glass card dash-stat"
            style={{ animationDelay: `${idx * 0.05}s` }}
            onClick={() => onNavigate('tasks')}
          >
            <div className="dash-stat-top">
              <span className="dash-stat-lbl">{card.label}</span>
              <span className={`dash-stat-ic tone-${card.tone}`}>{card.icon}</span>
            </div>

            <div className="dash-stat-mid">
              <div
                className={`big ${
                  card.tone === 'warn'
                    ? 'o'
                    : card.tone === 'crit'
                    ? 'r'
                    : card.tone === 'ok'
                    ? 'b'
                    : ''
                }`}
              >
                {card.val}
              </div>
              <span className={`dash-stat-pill tone-${card.tone}`}>
                {card.badgeCheck ? '✓ ' : ''}
                {card.badgeText}
              </span>
            </div>

            <div className="dash-stat-foot">
              <span className={`dash-foot-dot tone-${card.tone}`} aria-hidden="true" />
              <span className="dash-stat-cap">{card.footerText}</span>
            </div>
          </button>
        ))}
      </div>

      {/* Bottom 2-Column Operations Split: Branch Workload + Capacity Insights */}
      <div className="dash-split">
        <div className="glass sec dash-workload">
          <div className="dash-sec-hd">
            <div>
              <h3>Branch workload</h3>
              <div className="sub">
                Real-time operational distribution across active departments
              </div>
            </div>

            <div className="dash-wl-ctrls">
              {locations.length > 0 && (
                <select
                  aria-label="Filter workload by location"
                  className="dash-wl-sel"
                  value={branchLocFilter}
                  onChange={(e) => {
                    const next = e.target.value;
                    setBranchLocFilter(next);
                    onSelectLocation?.(next);
                  }}
                >
                  <option value="All">All Branches</option>
                  {locations.map((loc) => (
                    <option key={loc} value={loc}>
                      {loc}
                    </option>
                  ))}
                </select>
              )}

              <div className="dash-wl-seg" role="group" aria-label="Workload timeframe">
                {(
                  [
                    ['all', 'All'],
                    ['week', 'This Week'],
                    ['month', 'Month'],
                  ] as Array<[WorkloadPeriod, string]>
                ).map(([k, lbl]) => (
                  <button
                    key={k}
                    type="button"
                    className={periodFilter === k ? 'on' : ''}
                    onClick={() => setPeriodFilter(k)}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div id="br" className="dash-br-list">
            {branchRows.map((row) => {
              const isActive = row.count > 0;
              return (
                <div
                  key={row.name}
                  className={`br-row dash-br-row${isActive ? ' active' : ''}`}
                  onClick={() => onNavigate('tasks')}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onNavigate('tasks');
                    }
                  }}
                >
                  <div className="dash-br-label">
                    <span className={`dash-br-dot${isActive ? ' on' : ''}`} aria-hidden="true" />
                    <span className="br-name">{row.name}</span>
                    {isActive && <span className="dash-br-tag">ACTIVE</span>}
                  </div>
                  <div className="bar br-bar">
                    <i style={{ width: `${row.barPct}%` }} />
                  </div>
                  <b className="br-cnt">{row.count}</b>
                </div>
              );
            })}
          </div>

          <div className="dash-wl-foot">
            <div className="dash-wl-legend">
              <span>
                <i className="leg-dot blue" />
                Allocated tasks ({workloadTasks.length})
              </span>
              <span>
                <i className="leg-dot mut" />
                Idle queues ({idleBranchCount})
              </span>
            </div>
            <div className="dash-wl-sync">
              Synced · <DashboardClock isActive={isActive} />
            </div>
          </div>
        </div>

        {/* Capacity Insights Card */}
        <section className="glass sec dash-insights" aria-label="Capacity Insights">
          <div className="dash-ins-hd">
            <h3>Capacity Insights</h3>
            {canViewReports && (
              <button
                type="button"
                className="dash-ins-btn"
                title="Open detailed reports"
                aria-label="Open detailed reports"
                onClick={() => onNavigate('rep')}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M4 19h16M7 15l4-4 3 3 5-6" />
                </svg>
              </button>
            )}
          </div>

          <div className="dash-cap-box">
            <div className="dash-cap-ring">
              <svg viewBox="0 0 60 60" aria-hidden="true">
                <circle
                  className="dash-cap-track"
                  cx="30"
                  cy="30"
                  r="24"
                  fill="none"
                  stroke="#DBEAFE"
                  strokeWidth="5.5"
                />
                <circle
                  className="dash-cap-prog"
                  cx="30"
                  cy="30"
                  r="24"
                  fill="none"
                  stroke="#2563EB"
                  strokeWidth="5.5"
                  strokeLinecap="round"
                  strokeDasharray={ringCircumference}
                  strokeDashoffset={ringOffset}
                  transform="rotate(-90 30 30)"
                />
              </svg>
              <span className="dash-cap-pct">{loadPct}%</span>
            </div>

            <div className="dash-cap-copy">
              <div className="dash-cap-kicker">OPEN WORKLOAD</div>
              <div className="dash-cap-title">{capacityBand.title}</div>
              <div className="dash-cap-desc">{capacityBand.desc}</div>
            </div>
          </div>

          <div className="dash-ins-metrics">
            <div className="dash-ins-row">
              <span>Overdue Tasks</span>
              <b className={overdueCount === 0 ? 'ok' : 'crit'}>
                {overdueCount === 0 ? '✓ None' : `${overdueCount} overdue`}
              </b>
            </div>
            <div className="dash-ins-row">
              <span>Operational Status</span>
              <b className={overdueCount > 0 || highOpenTasks.length > 2 ? 'warn' : 'ok'}>
                ● {overdueCount > 0 || highOpenTasks.length > 2 ? 'Attention' : 'Optimal'}
              </b>
            </div>
            <div className="dash-ins-row">
              <span>Waiting on You</span>
              <b>
                {myTurnCount} task{myTurnCount === 1 ? '' : 's'}
              </b>
            </div>
          </div>

          <button
            type="button"
            className="dash-ins-cta"
            onClick={() => onNavigate(canUseBuilder ? 'flow' : 'tasks')}
          >
            <span className="dash-ins-cta-ic" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <rect x="3" y="3" width="6" height="6" rx="1.2" />
                <rect x="15" y="15" width="6" height="6" rx="1.2" />
                <path d="M6 9v3a3 3 0 003 3h6" />
              </svg>
            </span>
            <span className="dash-ins-cta-copy">
              <b>{canUseBuilder ? 'Workflow Builder' : 'Tasks Queue'}</b>
              <small>
                {canUseBuilder ? 'Configure operations pipelines' : 'Review active workflow stages'}
              </small>
            </span>
            <span className="dash-ins-cta-arr" aria-hidden="true">
              →
            </span>
          </button>
        </section>
      </div>

      {/* Pending Tasks Quick WhatsApp Reminder Queue */}
      {open.length > 0 && userPhoneLookup && onSendWhatsAppReminder && (
        <section className="glass sec dash-wa-sec" aria-label="Pending tasks quick reminders">
          <div className="dash-sec-hd">
            <div>
              <h3>Active Pending Tasks</h3>
              <div className="sub">
                Send one-click WhatsApp task reminders directly to the assigned stage owner
              </div>
            </div>
            <button
              type="button"
              className="btn g"
              style={{ padding: '7px 12px', fontSize: 12.5 }}
              onClick={() => onNavigate('tasks')}
            >
              View all ({open.length}) →
            </button>
          </div>

          <div className="dash-wa-list">
            {[...open]
              .sort((a, b) => (a.dueAt < b.dueAt ? -1 : a.dueAt > b.dueAt ? 1 : 0))
              .slice(0, 8)
              .map((t) => {
                const assignee = t.path[t.stage] || 'Unassigned';
                const resolved = resolveUserPhone(assignee, userPhoneLookup);
                const isWaConnected = whatsappStatus?.status === 'connected';
                const isSent = Boolean(sentTaskIds?.has(t.taskId));
                const isOverdue = t.dueAt < td;

                return (
                  <div key={t.taskId} className={`dash-wa-row${isOverdue ? ' is-over' : ''}`}>
                    <div className="dash-wa-main">
                      <div className="dash-wa-title-row">
                        <button
                          type="button"
                          className="dash-wa-title"
                          onClick={() => onNavigate('tasks')}
                        >
                          {t.title}
                        </button>
                        <span className={`tag ${t.priority}`}>{t.priority}</span>
                        {isOverdue && <span className="dash-wa-over">Overdue</span>}
                      </div>
                      <div className="dash-wa-meta">
                        <span>{t.branch}</span>
                        <span>·</span>
                        <span>
                          Stage {t.stage + 1}/{t.path.length}: <b>{assignee}</b>
                        </span>
                        <span>·</span>
                        <span>
                          Due {t.dueAt}
                          {t.dueTime ? ` ${t.dueTime}` : ''}
                        </span>
                      </div>
                    </div>

                    <div className="dash-wa-act">
                      {!isWaConnected ? (
                        <button
                          type="button"
                          className="wa-bell-btn is-disabled"
                          disabled
                          title="Connect WhatsApp in Workflow Builder first"
                        >
                          <Bell size={14} />
                        </button>
                      ) : !resolved.isReady ? (
                        <span
                          className="wa-bell-nophone"
                          title="Add mobile number in User management"
                        >
                          <AlertTriangle size={13} />
                          <span>No Phone</span>
                        </span>
                      ) : isSent ? (
                        <button
                          type="button"
                          className="wa-bell-btn is-sent"
                          disabled={waBusyTaskId === t.taskId}
                          title={`Reminder sent to ${resolved.employeeName} (${formatWhatsAppPhoneDisplay(resolved.phone)})`}
                          onClick={async () => {
                            setWaBusyTaskId(t.taskId);
                            try {
                              await onSendWhatsAppReminder(t);
                            } finally {
                              setWaBusyTaskId(null);
                            }
                          }}
                        >
                          <Check size={14} />
                          <span>Sent</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="wa-bell-btn"
                          disabled={waBusyTaskId === t.taskId}
                          title={`Send WhatsApp reminder to ${resolved.employeeName} (${formatWhatsAppPhoneDisplay(resolved.phone)})`}
                          onClick={async () => {
                            setWaBusyTaskId(t.taskId);
                            try {
                              await onSendWhatsAppReminder(t);
                            } finally {
                              setWaBusyTaskId(null);
                            }
                          }}
                        >
                          <Bell size={14} />
                          <span>{waBusyTaskId === t.taskId ? 'Sending...' : 'Remind'}</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
          </div>
        </section>
      )}
    </div>
  );
});
