import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { WorkSheet } from 'xlsx';
import {
  AttendanceRecord,
  AttendanceSettings,
  CalendarTodo,
  DAY_NAMES,
  DirectoryEntry,
  Holiday,
  isDeveloperRole,
  TodoNoteColor,
  ViewId,
} from '../types';
import {
  addDaysToDateStr,
  calcAttendanceStats,
  calcBreakMins,
  calcDayStatus,
  calcLiveWorkedHours,
  calcWorkedHours,
  findHoliday,
  fmtHours,
  initialsOf,
  isOnActiveBreak,
  isWorkingDay,
  localDateStr,
  nowTimeStr,
  pad,
  round1,
  todayStr,
  toMins,
} from '../utils/crypto';

interface AttendanceViewProps {
  isActive?: boolean;
  me: DirectoryEntry;
  canSeeTeam: boolean;
  canCorrectAttendance: boolean;
  isAdmin: boolean;
  directory: DirectoryEntry[];
  attendance: AttendanceRecord[];
  calendarTodos: CalendarTodo[];
  holidays: Holiday[];
  settings: AttendanceSettings;
  locations: string[];
  onClockIn: () => Promise<void>;
  onToggleBreak: (rec: AttendanceRecord) => Promise<void>;
  onClockOut: (rec: AttendanceRecord, workedLabel: string) => Promise<void>;
  onCorrectAttendance: (params: {
    targetEmployee: DirectoryEntry;
    date: string;
    inTime: string;
    outTime: string;
    reason: string;
    existingRec?: AttendanceRecord;
  }) => Promise<void>;
  onSaveSettings: (next: Omit<AttendanceSettings, 'updatedAt'>) => Promise<void>;
  onAddHoliday: (date: string, name: string, location: string) => Promise<void>;
  onRemoveHoliday: (holiday: Holiday) => Promise<void>;
  onAddCalendarTodo: (params: {
    date: string;
    text: string;
    color: TodoNoteColor;
  }) => Promise<void>;
  onUpdateCalendarTodo: (params: {
    todo: CalendarTodo;
    text?: string;
    done?: boolean;
    color?: TodoNoteColor;
    date?: string;
  }) => Promise<void>;
  onDeleteCalendarTodo: (todoId: string) => Promise<void>;
  onExportAttendance?: (meta: string) => void;
  onNavigate?: (view: ViewId) => void;
}

type AttTab = 'lk' | 'ak' | 'tm' | 'st';

const STICKY_COLORS: Array<{ id: TodoNoteColor; label: string }> = [
  { id: 'yellow', label: 'Amber note' },
  { id: 'blue', label: 'Sky note' },
  { id: 'green', label: 'Mint note' },
  { id: 'pink', label: 'Rose note' },
];

const SHORT_MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

const formatReadableDate = (dateStr: string): string => {
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString('en-IN', {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
};

const addMinsToTime = (hhmm: string, deltaMins: number): string => {
  const total = toMins(hhmm) + deltaMins;
  const normalized = ((total % 1440) + 1440) % 1440;
  return `${pad(Math.floor(normalized / 60))}:${pad(normalized % 60)}`;
};

const LiveSyncClock = React.memo(({ isActive = true }: { isActive?: boolean }) => {
  const [clockText, setClockText] = useState(() => new Date().toLocaleTimeString('en-IN'));
  useEffect(() => {
    if (!isActive) return;
    setClockText(new Date().toLocaleTimeString('en-IN'));
    const id = window.setInterval(() => {
      setClockText(new Date().toLocaleTimeString('en-IN'));
    }, 1000);
    return () => window.clearInterval(id);
  }, [isActive]);
  return <span>Live Sync: {clockText}</span>;
});

const TimeClockDigits = React.memo(({ isActive = true }: { isActive?: boolean }) => {
  const [now, setNow] = useState<Date>(() => new Date());
  useEffect(() => {
    if (!isActive) return;
    setNow(new Date());
    const id = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(id);
  }, [isActive]);
  const tcHour12 = now.getHours() % 12 || 12;
  const tcMinStr = pad(now.getMinutes());
  const tcSecStr = pad(now.getSeconds());
  const tcAp = now.getHours() >= 12 ? 'pm' : 'am';
  return (
    <div className="att-tc-time" id="clk">
      <span>
        {tcHour12}:{tcMinStr}:
      </span>
      <span key={tcSecStr} className="sec tick">
        {tcSecStr}
      </span>
      <span className="ap">{tcAp}</span>
    </div>
  );
});

export const AttendanceView: React.FC<AttendanceViewProps> = ({
  isActive = true,
  me,
  canSeeTeam,
  canCorrectAttendance,
  isAdmin,
  directory,
  attendance,
  calendarTodos,
  holidays,
  settings,
  locations,
  onClockIn,
  onToggleBreak,
  onClockOut,
  onCorrectAttendance,
  onSaveSettings,
  onAddHoliday,
  onRemoveHoliday,
  onAddCalendarTodo,
  onUpdateCalendarTodo,
  onDeleteCalendarTodo,
  onExportAttendance,
  onNavigate,
}) => {
  const td = todayStr();
  const [tab, setTab] = useState<AttTab>('lk');
  const [month, setMonth] = useState(() => td.slice(0, 7));
  const [selectedEmpName, setSelectedEmpName] = useState(me.name);
  const [selectedDay, setSelectedDay] = useState(td);
  const [nowDate, setNowDate] = useState<Date>(() => new Date());
  const [ringMounted, setRingMounted] = useState(false);
  const [busy, setBusy] = useState(false);

  // Holiday form
  const [holDate, setHolDate] = useState('');
  const [holName, setHolName] = useState('');
  const [holLoc, setHolLoc] = useState('All');

  // Correction modal
  const [showCorrect, setShowCorrect] = useState(false);
  const [corrIn, setCorrIn] = useState('09:30');
  const [corrOut, setCorrOut] = useState('18:30');
  const [corrReason, setCorrReason] = useState('');
  const [corrErr, setCorrErr] = useState('');

  // Calendar sticky-note to-do modal
  const [todoModalDate, setTodoModalDate] = useState<string | null>(null);
  const [todoDraft, setTodoDraft] = useState('');
  const [todoColor, setTodoColor] = useState<TodoNoteColor>('yellow');
  const [todoBusy, setTodoBusy] = useState(false);
  const [todoErr, setTodoErr] = useState('');
  const [editingTodoId, setEditingTodoId] = useState<string | null>(null);
  const [editingTodoText, setEditingTodoText] = useState('');
  const todoInputRef = useRef<HTMLInputElement | null>(null);

  // Team date-range viewer & Excel export filters
  const [teamFrom, setTeamFrom] = useState(() => `${td.slice(0, 7)}-01`);
  const [teamTo, setTeamTo] = useState(() => td);
  const [teamUserEmpId, setTeamUserEmpId] = useState<string>('ALL');
  const [teamViewMode, setTeamViewMode] = useState<'summary' | 'daily'>('summary');

  // Team Today roster search/filter
  const [rosterSearch, setRosterSearch] = useState('');
  const [rosterLocFilter, setRosterLocFilter] = useState('All');
  const [rosterStatusFilter, setRosterStatusFilter] = useState<'all' | 'working' | 'pending'>('all');

  // Settings draft state (saves explicitly with Discard / Save Configuration)
  const [draftWd, setDraftWd] = useState<number[]>(settings.wd);
  const [draftSt, setDraftSt] = useState<string>(settings.st);
  const [draftEn, setDraftEn] = useState<string>(settings.en);
  const [draftGr, setDraftGr] = useState<number>(settings.gr);
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsSavedFlag, setSettingsSavedFlag] = useState(false);

  useEffect(() => {
    setDraftWd(settings.wd);
    setDraftSt(settings.st);
    setDraftEn(settings.en);
    setDraftGr(settings.gr);
  }, [settings]);

  useEffect(() => {
    const sweep = window.setTimeout(() => setRingMounted(true), 100);
    return () => window.clearTimeout(sweep);
  }, []);

  useEffect(() => {
    if (!isActive) return;
    setNowDate(new Date());
    const id = window.setInterval(() => {
      setNowDate(new Date());
    }, 30_000);
    return () => window.clearInterval(id);
  }, [isActive]);

  const isDeveloper = isDeveloperRole(me.role);
  const canBrowseEmployees = canSeeTeam || canCorrectAttendance;

  useEffect(() => {
    if (!canBrowseEmployees && tab === 'tm') setTab('lk');
    if (!isAdmin && tab === 'st') setTab('lk');
  }, [canBrowseEmployees, isAdmin, tab]);

  useEffect(() => {
    if (!isDeveloper) setSelectedEmpName(me.name);
  }, [isDeveloper, me.name]);

  const recordsByEmpAndDate = useMemo(() => {
    const map: Record<string, Record<string, AttendanceRecord>> = {};
    attendance.forEach((r) => {
      if (!map[r.employeeName]) map[r.employeeName] = {};
      map[r.employeeName][r.date] = r;
    });
    return map;
  }, [attendance]);

  const activeEmp = useMemo(() => {
    const targetName = isDeveloper ? selectedEmpName : me.name;
    return directory.find((d) => d.name === targetName) || me;
  }, [isDeveloper, selectedEmpName, directory, me]);

  const isViewingOwnCalendar = activeEmp.empId === me.empId;

  const myTodosByDate = useMemo(() => {
    const map: Record<string, CalendarTodo[]> = {};
    const mine = calendarTodos
      .filter((t) => t.empId === me.empId)
      .sort((a, b) => (a.createdAt?.toMillis() || 0) - (b.createdAt?.toMillis() || 0));
    mine.forEach((t) => {
      if (!map[t.date]) map[t.date] = [];
      map[t.date].push(t);
    });
    return map;
  }, [calendarTodos, me.empId]);

  const monthTodoStats = useMemo(() => {
    let open = 0;
    let done = 0;
    Object.entries(myTodosByDate).forEach(([dateKey, items]) => {
      if (dateKey.slice(0, 7) !== month) return;
      items.forEach((item) => {
        if (item.done) done++;
        else open++;
      });
    });
    return { open, done, total: open + done };
  }, [myTodosByDate, month]);

  useEffect(() => {
    if (!todoModalDate) return;
    const focusTimer = window.setTimeout(() => {
      todoInputRef.current?.focus();
    }, 30);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setTodoModalDate(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [todoModalDate]);

  const openTodoModal = (dateStr: string) => {
    if (!isViewingOwnCalendar) return;
    setSelectedDay(dateStr);
    if (dateStr.slice(0, 7) !== month) {
      setMonth(dateStr.slice(0, 7));
    }
    const existing = myTodosByDate[dateStr] || [];
    const defaultColor = existing.find((t) => !t.done)?.color || existing[0]?.color || 'yellow';
    setTodoColor(defaultColor);
    setTodoDraft('');
    setTodoErr('');
    setEditingTodoId(null);
    setEditingTodoText('');
    setTodoModalDate(dateStr);
  };

  const handleAddTodo = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!todoModalDate) return;
    const clean = todoDraft.trim();
    if (!clean) {
      setTodoErr('Write a to-do item first.');
      todoInputRef.current?.focus();
      return;
    }
    setTodoBusy(true);
    setTodoErr('');
    try {
      await onAddCalendarTodo({
        date: todoModalDate,
        text: clean,
        color: todoColor,
      });
      setTodoDraft('');
      window.setTimeout(() => todoInputRef.current?.focus(), 20);
    } catch (err) {
      setTodoErr(err instanceof Error ? err.message : 'Could not save to-do.');
    } finally {
      setTodoBusy(false);
    }
  };

  const handleToggleTodo = async (todo: CalendarTodo) => {
    setTodoBusy(true);
    try {
      await onUpdateCalendarTodo({ todo, done: !todo.done });
    } finally {
      setTodoBusy(false);
    }
  };

  const handleSaveEditTodo = async (todo: CalendarTodo) => {
    const clean = editingTodoText.trim();
    if (!clean) {
      setTodoErr('To-do text cannot be empty.');
      return;
    }
    setTodoBusy(true);
    setTodoErr('');
    try {
      await onUpdateCalendarTodo({ todo, text: clean });
      setEditingTodoId(null);
      setEditingTodoText('');
    } catch (err) {
      setTodoErr(err instanceof Error ? err.message : 'Could not update to-do.');
    } finally {
      setTodoBusy(false);
    }
  };

  const handleDeleteTodo = async (todoId: string) => {
    setTodoBusy(true);
    try {
      await onDeleteCalendarTodo(todoId);
      if (editingTodoId === todoId) {
        setEditingTodoId(null);
        setEditingTodoText('');
      }
    } finally {
      setTodoBusy(false);
    }
  };

  const myRecordsMap = useMemo(
    () => ({ ...(recordsByEmpAndDate[me.name] || {}), ...(recordsByEmpAndDate[me.empId] || {}) }),
    [recordsByEmpAndDate, me.name, me.empId]
  );
  const myTodayRec = myRecordsMap[td];
  const onBreakNow = isOnActiveBreak(myTodayRec);
  const liveHours = calcLiveWorkedHours(myTodayRec);
  const shiftHours = Math.max(1, (toMins(settings.en) - toMins(settings.st)) / 60);
  const progressRatio = Math.min(1, liveHours / shiftHours);
  const ringPct = Math.round(progressRatio * 100);
  const remainingShiftHours = Math.max(0, shiftHours - liveHours);

  const nowMins = nowDate.getHours() * 60 + nowDate.getMinutes();
  const todayBreakMins = myTodayRec ? calcBreakMins(myTodayRec.breaks || [], myTodayRec.out ? undefined : nowMins) : 0;
  const activeBreakCount = myTodayRec?.breaks?.length || 0;

  const isPunctualToday = myTodayRec?.in ? toMins(myTodayRec.in) <= toMins(settings.st) + settings.gr : true;

  const tcState: 'work' | 'break' | 'out' | 'idle' = !myTodayRec
    ? 'idle'
    : myTodayRec.out
    ? 'out'
    : onBreakNow
    ? 'break'
    : 'work';
  const tcStatusLabel =
    tcState === 'work'
      ? 'Working'
      : tcState === 'break'
      ? 'On break'
      : tcState === 'out'
      ? 'Clocked out'
      : 'Not clocked in';
  const tcSinceText = !myTodayRec
    ? 'Not clocked in yet'
    : myTodayRec.out
    ? `Clocked in at ${myTodayRec.in} · Out at ${myTodayRec.out}`
    : `Clocked in at ${myTodayRec.in}`;
  const tcCircumference = 2 * Math.PI * 52;
  const tcRatio = ringMounted ? progressRatio : 0;
  const tcOffset = tcCircumference * (1 - tcRatio);
  const tcKnobDeg = tcRatio * 360;

  // Current week Mon -> Sat (or configured days) + 7-day S..S strip ending today
  const weekCircles = useMemo(() => {
    return [6, 5, 4, 3, 2, 1, 0].map((k) => {
      const d = new Date();
      d.setDate(d.getDate() - k);
      const s = localDateStr(d);
      const rec = myRecordsMap[s];
      const st = calcDayStatus(rec, s, me.joinedAt, me.location, settings, holidays);
      const hrs = s === td ? calcLiveWorkedHours(rec) : calcWorkedHours(rec);
      return {
        date: s,
        status: st,
        cls: st.replace(/[ -]/g, ''),
        letter: DAY_NAMES[d.getDay()][0],
        hoursLabel:
          hrs > 0
            ? `${round1(hrs)}h`
            : st === 'Weekly off' || st === 'Holiday'
            ? 'Off'
            : '-',
      };
    });
  }, [myRecordsMap, me, settings, holidays, td]);

  // Mon-Fri/Sat current calendar week roster
  const currentWeekRoster = useMemo(() => {
    const todayDate = new Date(`${td}T00:00:00`);
    const dow = todayDate.getDay(); // 0=Sun..6=Sat
    const diffToMon = dow === 0 ? -6 : 1 - dow;
    const monday = addDaysToDateStr(td, diffToMon);
    const maxOffset = settings.wd.includes(6) ? 6 : 5; // show Mon-Sat if Sat is working, else Mon-Fri
    const rows: Array<{
      date: string;
      dayNum: string;
      dayShort: string;
      rec?: AttendanceRecord;
      status: string;
      hours: number;
      overtime: number;
      working: boolean;
      hol?: Holiday;
    }> = [];
    for (let i = 0; i < maxOffset; i++) {
      const date = addDaysToDateStr(monday, i);
      const dObj = new Date(`${date}T00:00:00`);
      const rec = myRecordsMap[date];
      const working = isWorkingDay(date, me.location, settings, holidays);
      const hol = findHoliday(date, me.location, holidays);
      const st = calcDayStatus(rec, date, me.joinedAt, me.location, settings, holidays);
      const hours = date === td ? calcLiveWorkedHours(rec) : calcWorkedHours(rec);
      const overtime = rec?.out && working ? Math.max(0, hours - shiftHours) : 0;
      rows.push({
        date,
        dayNum: pad(dObj.getDate()),
        dayShort: DAY_NAMES[dObj.getDay()].slice(0, 3).toUpperCase(),
        rec,
        status: st || (date > td ? 'Scheduled' : working ? 'Pending' : 'Off'),
        hours,
        overtime,
        working,
        hol,
      });
    }
    return rows;
  }, [td, myRecordsMap, me.location, me.joinedAt, settings, holidays, shiftHours]);

  const weeklyStats = useMemo(() => {
    let totalHours = 0;
    let totalOt = 0;
    let presentDays = 0;
    let workingDays = 0;
    currentWeekRoster.forEach((r) => {
      if (r.working) workingDays++;
      if (r.hours > 0) totalHours += r.hours;
      if (r.overtime > 0) totalOt += r.overtime;
      if (r.rec?.in) presentDays++;
    });
    const scheduledHours = workingDays * shiftHours;
    const pct = scheduledHours > 0 ? Math.min(100, Math.round((totalHours / scheduledHours) * 100)) : 0;
    return {
      totalHours: round1(totalHours),
      totalOt: round1(totalOt),
      presentDays,
      workingDays,
      scheduledHours: round1(scheduledHours),
      pct,
    };
  }, [currentWeekRoster, shiftHours]);

  const myCurrentMonthStats = useMemo(() => {
    const curMo = td.slice(0, 7);
    return calcAttendanceStats(myRecordsMap, me.joinedAt, me.location, `${curMo}-01`, td, settings, holidays);
  }, [myRecordsMap, me.joinedAt, me.location, td, settings, holidays]);

  const shiftMonth = (delta: number) => {
    const [y, m] = month.split('-').map(Number);
    const next = new Date(y, m - 1 + delta, 1);
    const nextMo = `${next.getFullYear()}-${pad(next.getMonth() + 1)}`;
    setMonth(nextMo);
    setSelectedDay(td.slice(0, 7) === nextMo ? td : `${nextMo}-01`);
  };

  const monthData = useMemo(() => {
    const [y, m] = month.split('-').map(Number);
    const firstDow = new Date(y, m - 1, 1).getDay();
    const numDays = new Date(y, m, 0).getDate();
    const from = `${month}-01`;
    const lastDate = localDateStr(new Date(y, m, 0));
    const to = lastDate < td ? lastDate : td;
    const empMap = recordsByEmpAndDate[activeEmp.name] || {};
    const stats = calcAttendanceStats(
      empMap,
      activeEmp.joinedAt,
      activeEmp.location,
      from,
      to,
      settings,
      holidays
    );
    const cells: Array<{
      day: number;
      date: string;
      status: string;
      rec?: AttendanceRecord;
      hol?: Holiday;
    }> = [];
    for (let q = 1; q <= numDays; q++) {
      const date = `${month}-${pad(q)}`;
      const rec = empMap[date];
      const status = calcDayStatus(
        rec,
        date,
        activeEmp.joinedAt,
        activeEmp.location,
        settings,
        holidays
      );
      const hol = findHoliday(date, activeEmp.location, holidays);
      cells.push({ day: q, date, status, rec, hol });
    }
    return { firstDow, stats, cells, empMap };
  }, [month, td, recordsByEmpAndDate, activeEmp, settings, holidays]);

  const activeDay =
    selectedDay && selectedDay.slice(0, 7) === month
      ? selectedDay
      : td.slice(0, 7) === month
      ? td
      : `${month}-01`;
  const activeDayRec = monthData.empMap[activeDay];
  const activeDayStatus = calcDayStatus(
    activeDayRec,
    activeDay,
    activeEmp.joinedAt,
    activeEmp.location,
    settings,
    holidays
  );
  const activeDayHol = findHoliday(activeDay, activeEmp.location, holidays);
  const activeDayOt =
    activeDayRec && activeDayRec.out && isWorkingDay(activeDay, activeEmp.location, settings, holidays)
      ? Math.max(0, calcWorkedHours(activeDayRec) - shiftHours)
      : 0;
  const activeDayBreaks = activeDayRec ? calcBreakMins(activeDayRec.breaks || []) : 0;
  const activeDayTodos = isViewingOwnCalendar ? myTodosByDate[activeDay] || [] : [];
  const modalDayTodos = todoModalDate ? myTodosByDate[todoModalDate] || [] : [];

  const sortedHolidays = useMemo(
    () => [...holidays].sort((a, b) => (a.date < b.date ? -1 : 1)),
    [holidays]
  );

  const nextUpcomingHoliday = useMemo(
    () => sortedHolidays.find((h) => h.date >= td) || null,
    [sortedHolidays, td]
  );

  const openCorrectionModal = () => {
    if (!canCorrectAttendance) return;
    setCorrIn(activeDayRec?.in || settings.st);
    setCorrOut(activeDayRec?.out || settings.en);
    setCorrReason(activeDayRec?.note || '');
    setCorrErr('');
    setShowCorrect(true);
  };

  const handleSaveCorrection = async () => {
    if (!canCorrectAttendance) return;
    if (corrReason.trim().length < 3) {
      setCorrErr('A reason is required for attendance corrections.');
      return;
    }
    setBusy(true);
    try {
      await onCorrectAttendance({
        targetEmployee: activeEmp,
        date: activeDay,
        inTime: corrIn,
        outTime: corrOut,
        reason: corrReason.trim(),
        existingRec: activeDayRec,
      });
      setShowCorrect(false);
    } finally {
      setBusy(false);
    }
  };

  const sortedDirectory = useMemo(
    () => [...directory].sort((a, b) => a.name.localeCompare(b.name)),
    [directory]
  );

  // Live Today snapshot metrics for Team tab
  const todayRosterSummary = useMemo(() => {
    let working = 0;
    let notClocked = 0;
    let onBreakOrOff = 0;
    sortedDirectory.forEach((emp) => {
      const rec = (recordsByEmpAndDate[emp.name] || {})[td];
      const st = calcDayStatus(rec, td, emp.joinedAt, emp.location, settings, holidays);
      if (st === 'Working' || st === 'Present' || st === 'Late' || st === 'Half day') {
        working++;
      } else if (st === 'Not clocked in') {
        notClocked++;
      } else {
        onBreakOrOff++;
      }
    });
    const total = sortedDirectory.length;
    return {
      total,
      working,
      notClocked,
      onBreakOrOff,
      pendingPct: total ? Math.round((notClocked / total) * 100) : 0,
      offPct: total ? Math.round((onBreakOrOff / total) * 100) : 0,
    };
  }, [sortedDirectory, recordsByEmpAndDate, td, settings, holidays]);

  const filteredTodayRoster = useMemo(() => {
    const q = rosterSearch.trim().toLowerCase();
    return sortedDirectory.filter((emp) => {
      if (rosterLocFilter !== 'All' && emp.location !== rosterLocFilter) return false;
      const rec = (recordsByEmpAndDate[emp.name] || {})[td];
      const st = calcDayStatus(rec, td, emp.joinedAt, emp.location, settings, holidays);
      const isWorkingGroup = st === 'Working' || st === 'On break' || st === 'Present' || st === 'Late' || st === 'Half day';
      if (rosterStatusFilter === 'working' && !isWorkingGroup) return false;
      if (rosterStatusFilter === 'pending' && st !== 'Not clocked in') return false;
      if (
        q &&
        !emp.name.toLowerCase().includes(q) &&
        !emp.role.toLowerCase().includes(q) &&
        !emp.empId.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [sortedDirectory, rosterSearch, rosterLocFilter, rosterStatusFilter, recordsByEmpAndDate, td, settings, holidays]);

  const teamDateList = useMemo(() => {
    if (!teamFrom || !teamTo || teamFrom > teamTo) {
      return { dates: [] as string[], error: 'From date cannot be after To date.' };
    }
    const dates: string[] = [];
    let cursor = teamFrom;
    for (let i = 0; i < 366; i++) {
      dates.push(cursor);
      if (cursor === teamTo) {
        return { dates, error: '' };
      }
      cursor = addDaysToDateStr(cursor, 1);
    }
    return {
      dates,
      error: 'Showing the first 366 days. Narrow the date range if you need a longer span.',
    };
  }, [teamFrom, teamTo]);

  const teamExportData = useMemo(() => {
    const selectedEmployees =
      teamUserEmpId === 'ALL'
        ? sortedDirectory
        : sortedDirectory.filter((e) => e.empId === teamUserEmpId);

    const summaries = selectedEmployees.map((emp) => {
      const empMap = recordsByEmpAndDate[emp.name] || {};
      const stats = calcAttendanceStats(
        empMap,
        emp.joinedAt,
        emp.location,
        teamFrom,
        teamTo,
        settings,
        holidays
      );
      let halfDays = 0;
      let offDays = 0;
      teamDateList.dates.forEach((date) => {
        const rec = empMap[date];
        const st = calcDayStatus(rec, date, emp.joinedAt, emp.location, settings, holidays);
        if (st === 'Half day') halfDays++;
        else if (st === 'Holiday' || st === 'Weekly off') offDays++;
      });
      return {
        emp,
        ...stats,
        halfDays,
        offDays,
      };
    });

    const dailyRows: Array<{
      date: string;
      dayName: string;
      emp: DirectoryEntry;
      rec?: AttendanceRecord;
      status: string;
      inTime: string;
      outTime: string;
      breaksText: string;
      breakMins: number;
      workedHours: number;
      overtimeHours: number;
      note: string;
      approvedBy: string;
    }> = [];

    teamDateList.dates.forEach((date) => {
      const dayName = DAY_NAMES[new Date(`${date}T00:00:00`).getDay()] || '';
      selectedEmployees.forEach((emp) => {
        const rec = (recordsByEmpAndDate[emp.name] || {})[date];
        const rawStatus = calcDayStatus(rec, date, emp.joinedAt, emp.location, settings, holidays);
        const hol = findHoliday(date, emp.location, holidays);
        const status =
          rawStatus ||
          (date > td ? 'Upcoming' : emp.joinedAt && date < emp.joinedAt ? 'Before joining' : '-');

        const breaks = rec?.breaks || [];
        const breakMins = rec ? calcBreakMins(breaks) : 0;
        const workedHours = rec?.out ? round1(calcWorkedHours(rec)) : 0;
        const workingDay = isWorkingDay(date, emp.location, settings, holidays);
        const overtimeHours =
          rec?.out
            ? round1(workingDay ? Math.max(0, calcWorkedHours(rec) - shiftHours) : calcWorkedHours(rec))
            : 0;

        const noteParts: string[] = [];
        if (hol) noteParts.push(`Holiday: ${hol.name}`);
        if (rec?.note) noteParts.push(rec.note);

        dailyRows.push({
          date,
          dayName,
          emp,
          rec,
          status,
          inTime: rec?.in || '-',
          outTime: rec?.out || '-',
          breaksText: breaks.length ? breaks.join(', ') : '-',
          breakMins,
          workedHours,
          overtimeHours,
          note: noteParts.join(' · ') || '-',
          approvedBy: rec?.correctedBy || '-',
        });
      });
    });

    const totals = summaries.reduce(
      (acc, s) => {
        acc.workingDays += s.w;
        acc.presentDays += s.p;
        acc.lateMarks += s.l;
        acc.halfDays += s.halfDays;
        acc.absentDays += s.ab;
        acc.offDays += s.offDays;
        acc.totalHours += s.h;
        acc.overtimeHours += s.ot;
        return acc;
      },
      {
        workingDays: 0,
        presentDays: 0,
        lateMarks: 0,
        halfDays: 0,
        absentDays: 0,
        offDays: 0,
        totalHours: 0,
        overtimeHours: 0,
      }
    );

    return {
      selectedEmployees,
      summaries,
      dailyRows,
      totals: {
        ...totals,
        presentDays: round1(totals.presentDays),
        totalHours: round1(totals.totalHours),
        overtimeHours: round1(totals.overtimeHours),
      },
    };
  }, [
    teamUserEmpId,
    sortedDirectory,
    recordsByEmpAndDate,
    teamFrom,
    teamTo,
    settings,
    holidays,
    teamDateList.dates,
    td,
    shiftHours,
  ]);

  const handleExportSingleMonthTimesheet = async (emp: DirectoryEntry, targetMonth: string) => {
    const XLSX = await import('xlsx');
    const [y, m] = targetMonth.split('-').map(Number);
    const numDays = new Date(y, m, 0).getDate();
    const empMap = recordsByEmpAndDate[emp.name] || {};
    const rows: Array<Array<string | number>> = [];

    for (let q = 1; q <= numDays; q++) {
      const date = `${targetMonth}-${pad(q)}`;
      const dayName = DAY_NAMES[new Date(`${date}T00:00:00`).getDay()] || '';
      const rec = empMap[date];
      const st = calcDayStatus(rec, date, emp.joinedAt, emp.location, settings, holidays) || '-';
      const brkMins = rec ? calcBreakMins(rec.breaks || []) : 0;
      const hrs = rec?.out ? round1(calcWorkedHours(rec)) : 0;
      const working = isWorkingDay(date, emp.location, settings, holidays);
      const ot = rec?.out ? round1(working ? Math.max(0, hrs - shiftHours) : hrs) : 0;
      rows.push([
        date,
        dayName,
        st,
        rec?.in || '-',
        rec?.out || '-',
        brkMins,
        hrs,
        ot,
        rec?.note || '-',
      ]);
    }

    const wb = XLSX.utils.book_new();
    const aoa: Array<Array<string | number>> = [
      [`KEJMIN OPS — MONTHLY TIMESHEET (${targetMonth})`],
      [`Employee: ${emp.name} (${emp.empId}) | Role: ${emp.role} | Location: ${emp.location}`],
      [],
      ['Date', 'Day', 'Status', 'In', 'Out', 'Breaks (mins)', 'Worked Hours', 'Overtime Hours', 'Note'],
      ...rows,
    ];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = [
      { wch: 13 },
      { wch: 11 },
      { wch: 15 },
      { wch: 9 },
      { wch: 9 },
      { wch: 14 },
      { wch: 13 },
      { wch: 15 },
      { wch: 28 },
    ];
    XLSX.utils.book_append_sheet(wb, ws, 'Timesheet');
    const slug = emp.name.replace(/[^a-zA-Z0-9_-]+/g, '_') || emp.empId;
    XLSX.writeFile(wb, `KEJMIN_Timesheet_${slug}_${targetMonth}.xlsx`);
    onExportAttendance?.(`${emp.name} (${targetMonth})`);
  };

  const handleExportTeamExcel = async () => {
    if (!teamDateList.dates.length || teamFrom > teamTo) return;
    const XLSX = await import('xlsx');

    const selectedEmp =
      teamUserEmpId === 'ALL'
        ? null
        : sortedDirectory.find((e) => e.empId === teamUserEmpId) || null;
    const empFilterLabel = selectedEmp ? `${selectedEmp.name} (${selectedEmp.empId})` : 'All Employees';
    const generatedAt = `${td} ${nowTimeStr()}`;
    const filterLine = `Period: ${teamFrom} to ${teamTo}  |  Employee: ${empFilterLabel}  |  Generated: ${generatedAt}  |  By: ${me.name}`;

    const wb = XLSX.utils.book_new();

    const autoSizeSheet = (ws: WorkSheet, aoa: Array<Array<string | number>>) => {
      const colWidths: number[] = [];
      aoa.forEach((row, rIdx) => {
        if (rIdx <= 1) return;
        row.forEach((cell, cIdx) => {
          const len = String(cell ?? '').length;
          colWidths[cIdx] = Math.max(colWidths[cIdx] || 10, Math.min(len + 3, 40));
        });
      });
      ws['!cols'] = colWidths.map((wch) => ({ wch }));
    };

    const buildSheet = (
      title: string,
      headers: string[],
      rows: Array<Array<string | number>>,
      totalRow?: Array<string | number>
    ) => {
      const aoa: Array<Array<string | number>> = [
        [title],
        [filterLine],
        [],
        headers,
        ...(rows.length ? rows : [['No attendance records for the selected filters']]),
        ...(totalRow && rows.length ? [totalRow] : []),
      ];
      const ws = XLSX.utils.aoa_to_sheet(aoa);
      autoSizeSheet(ws, aoa);
      if (rows.length) {
        const lastCol = XLSX.utils.encode_col(headers.length - 1);
        const lastRow = 4 + rows.length;
        ws['!autofilter'] = { ref: `A4:${lastCol}${lastRow}` };
      }
      return ws;
    };

    const summaryHeaders = [
      'Sr. No.',
      'Employee Name',
      'User ID',
      'Role',
      'Branch',
      'Location',
      'Joined Date',
      'Working Days',
      'Present Days',
      'Late Marks',
      'Half Days',
      'Absent Days',
      'Holidays / Off',
      'Attendance %',
      'Worked Hours',
      'Overtime Hours',
    ];
    const summaryRows = teamExportData.summaries.map((s, idx) => [
      idx + 1,
      s.emp.name,
      s.emp.empId,
      s.emp.role,
      s.emp.branch,
      s.emp.location,
      s.emp.joinedAt || '-',
      s.w,
      s.p,
      s.l,
      s.halfDays,
      s.ab,
      s.offDays,
      `${s.pct}%`,
      s.h,
      s.ot,
    ]);
    const avgPct = teamExportData.summaries.length
      ? Math.round(
          teamExportData.summaries.reduce((acc, s) => acc + s.pct, 0) /
            teamExportData.summaries.length
        )
      : 0;
    const summaryTotalRow =
      teamExportData.summaries.length > 1
        ? [
            '',
            'TOTAL / AVERAGE',
            '',
            `${teamExportData.summaries.length} employees`,
            '',
            '',
            '',
            teamExportData.totals.workingDays,
            teamExportData.totals.presentDays,
            teamExportData.totals.lateMarks,
            teamExportData.totals.halfDays,
            teamExportData.totals.absentDays,
            teamExportData.totals.offDays,
            `${avgPct}%`,
            teamExportData.totals.totalHours,
            teamExportData.totals.overtimeHours,
          ]
        : undefined;

    XLSX.utils.book_append_sheet(
      wb,
      buildSheet(
        'KEJMIN OPS — TEAM ATTENDANCE SUMMARY',
        summaryHeaders,
        summaryRows,
        summaryTotalRow
      ),
      'Attendance Summary'
    );

    const dailyHeaders = [
      'Date',
      'Day',
      'Employee Name',
      'User ID',
      'Role',
      'Branch',
      'Location',
      'Status',
      'Clock In',
      'Clock Out',
      'Breaks',
      'Break (mins)',
      'Worked Hours',
      'Overtime Hours',
      'Holiday / Note',
      'Approved By',
    ];
    const dailySheetRows = teamExportData.dailyRows.map((r) => [
      r.date,
      r.dayName,
      r.emp.name,
      r.emp.empId,
      r.emp.role,
      r.emp.branch,
      r.emp.location,
      r.status,
      r.inTime,
      r.outTime,
      r.breaksText,
      r.breakMins,
      r.rec?.out ? r.workedHours : 0,
      r.rec?.out ? r.overtimeHours : 0,
      r.note,
      r.approvedBy,
    ]);

    XLSX.utils.book_append_sheet(
      wb,
      buildSheet('KEJMIN OPS — COMPLETE DAILY ATTENDANCE LOG', dailyHeaders, dailySheetRows),
      'Daily Attendance'
    );

    const wbOut = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    const blob = new Blob([wbOut], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const safeEmpSlug = selectedEmp
      ? selectedEmp.name.trim().replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || selectedEmp.empId
      : 'All';
    link.href = url;
    link.download = `KEJMIN_Attendance_${safeEmpSlug}_${teamFrom}_to_${teamTo}.xlsx`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 15_000);

    onExportAttendance?.(`${empFilterLabel} (${teamFrom} to ${teamTo})`);
  };

  const toggleDraftWorkDay = (dayIdx: number) => {
    setSettingsSavedFlag(false);
    setDraftWd((prev) =>
      prev.includes(dayIdx) ? prev.filter((x) => x !== dayIdx) : [...prev, dayIdx].sort((a, b) => a - b)
    );
  };

  const settingsDirty =
    JSON.stringify([...draftWd].sort()) !== JSON.stringify([...settings.wd].sort()) ||
    draftSt !== settings.st ||
    draftEn !== settings.en ||
    draftGr !== settings.gr;

  const draftShiftHours = Math.max(1, (toMins(draftEn) - toMins(draftSt)) / 60);

  const handleSaveSettingsConfig = async () => {
    setSavingSettings(true);
    try {
      await onSaveSettings({
        settingId: 'attendance',
        wd: draftWd,
        st: draftSt || settings.st,
        en: draftEn || settings.en,
        gr: Math.max(0, Math.min(240, Number(draftGr) || 0)),
        orgId: 'kejmin',
      });
      setSettingsSavedFlag(true);
      window.setTimeout(() => setSettingsSavedFlag(false), 2500);
    } finally {
      setSavingSettings(false);
    }
  };

  const handleDiscardSettings = () => {
    setDraftWd(settings.wd);
    setDraftSt(settings.st);
    setDraftEn(settings.en);
    setDraftGr(settings.gr);
    setSettingsSavedFlag(false);
  };

  const renderSubNav = (rightSlot?: React.ReactNode) => (
    <div className="att-subnav" id="atabs">
      <div className="att-subnav-pills">
        <button
          type="button"
          className={`att-stab${tab === 'lk' ? ' on' : ''}`}
          onClick={() => setTab('lk')}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 7v5l3 2" />
          </svg>
          <span>Today</span>
          {tab === 'lk' && <i className="att-stab-dot" />}
        </button>

        <button
          type="button"
          className={`att-stab${tab === 'ak' ? ' on' : ''}`}
          onClick={() => setTab('ak')}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <rect x="3" y="4" width="18" height="17" rx="2" />
            <path d="M8 2v4M16 2v4M3 10h18" />
          </svg>
          <span>My month</span>
          {tab === 'ak' && <i className="att-stab-dot" />}
        </button>

        {canBrowseEmployees && (
          <button
            type="button"
            className={`att-stab${tab === 'tm' ? ' on' : ''}`}
            onClick={() => setTab('tm')}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
              <circle cx="9" cy="7" r="4" />
              <path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
            </svg>
            <span>Team</span>
            {tab === 'tm' && <i className="att-stab-dot" />}
          </button>
        )}

        {isAdmin && (
          <button
            type="button"
            className={`att-stab${tab === 'st' ? ' on' : ''}`}
            onClick={() => setTab('st')}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.79 1.02 1.44 1.13H21a2 2 0 0 1 0 4h-.09c-.65.11-1.18.53-1.51 1.13Z" />
            </svg>
            <span>Settings</span>
            {tab === 'st' && <i className="att-stab-dot" />}
          </button>
        )}
      </div>

      <div className="att-subnav-r">
        {rightSlot || (
          <div className="att-sync-pill">
            <span className="att-live-dot" aria-hidden="true" />
            <LiveSyncClock isActive={isActive} />
          </div>
        )}
      </div>
    </div>
  );

  // Build real timeline entries for Today tab
  const todayTimelineEntries = useMemo(() => {
    if (!myTodayRec || !myTodayRec.in) return [];
    const entries: Array<{
      id: string;
      title: string;
      time: string;
      subtitle: string;
      badge?: string;
      tone: 'primary' | 'amber' | 'slate' | 'active';
    }> = [];

    entries.push({
      id: 'punch-in',
      title: 'Shift Clock In',
      time: myTodayRec.in,
      subtitle: `${myTodayRec.location || me.location} · Verified attendance check-in`,
      badge: isPunctualToday ? 'On-Time Punch' : 'Late Check-In',
      tone: 'primary',
    });

    (myTodayRec.breaks || []).forEach((b, idx) => {
      const [start, end] = b.split('-');
      if (start) {
        entries.push({
          id: `brk-start-${idx}`,
          title: `Break #${idx + 1} · Start`,
          time: start,
          subtitle: end
            ? `Break logged (${calcBreakMins([b])} mins duration)`
            : 'Active break in progress',
          tone: 'amber',
        });
      }
      if (end) {
        entries.push({
          id: `brk-end-${idx}`,
          title: `Break #${idx + 1} · End`,
          time: end,
          subtitle: `${myTodayRec.location || me.location} · Resumed active shift`,
          tone: 'slate',
        });
      }
    });

    if (myTodayRec.out) {
      entries.push({
        id: 'punch-out',
        title: 'Shift Clock Out',
        time: myTodayRec.out,
        subtitle: `Total worked: ${fmtHours(calcWorkedHours(myTodayRec))}`,
        badge: 'Completed',
        tone: 'slate',
      });
    } else {
      entries.push({
        id: 'active-now',
        title: onBreakNow ? 'Currently On Break' : 'Active Operational Session',
        time: nowTimeStr(),
        subtitle: onBreakNow
          ? 'Break timer active — end break to resume shift hours'
          : `Elapsed today: ${fmtHours(liveHours)} · Shift target: ${fmtHours(shiftHours)}`,
        badge: 'Current',
        tone: 'active',
      });
    }

    return entries;
  }, [myTodayRec, me.location, isPunctualToday, onBreakNow, liveHours, shiftHours]);

  return (
    <div className="view on" id="v-att">
      {/* ================= TODAY TAB ================= */}
      {tab === 'lk' && (
        <div className="att-page">
          <div className="att-head">
            <div>
              <div className="att-title-row">
                <h1>Attendance &amp; Time Tracking</h1>
                <span className={`att-live-pill${myTodayRec && !myTodayRec.out ? (onBreakNow ? ' brk' : ' on') : ''}`}>
                  <i className="att-live-dot" aria-hidden="true" />
                  {myTodayRec && !myTodayRec.out
                    ? onBreakNow
                      ? `ON BREAK · ${me.location.toUpperCase()}`
                      : `LIVE SHIFT ACTIVE · ${me.location.toUpperCase()}`
                    : myTodayRec?.out
                    ? `SHIFT COMPLETED · ${me.location.toUpperCase()}`
                    : `SHIFT STANDBY · ${me.location.toUpperCase()}`}
                </span>
              </div>
              <p className="sub">
                Real-time shift logs, break allocations, and weekly scheduled hours for KEJMIN OPS.
              </p>
            </div>

            <div className="att-head-acts">
              <div className="att-date-nav">
                <button
                  type="button"
                  aria-label="Inspect yesterday in My Month"
                  onClick={() => {
                    const prev = addDaysToDateStr(td, -1);
                    setMonth(prev.slice(0, 7));
                    setSelectedDay(prev);
                    setTab('ak');
                  }}
                >
                  ‹
                </button>
                <span className="att-date-lbl">Today ({formatReadableDate(td)})</span>
                <button
                  type="button"
                  aria-label="Inspect full calendar in My Month"
                  onClick={() => {
                    setMonth(td.slice(0, 7));
                    setSelectedDay(td);
                    setTab('ak');
                  }}
                >
                  ›
                </button>
              </div>

              {canCorrectAttendance && (
                <button
                  type="button"
                  className="btn g"
                  onClick={() => {
                    setMonth(td.slice(0, 7));
                    setSelectedDay(td);
                    setTab('ak');
                    openCorrectionModal();
                  }}
                >
                  Regularize Shift
                </button>
              )}

              <button
                type="button"
                className="btn"
                onClick={() => handleExportSingleMonthTimesheet(me, td.slice(0, 7))}
              >
                Download Timesheet
              </button>
            </div>
          </div>

          {renderSubNav()}

          {/* Time Clock Section (Reference: Time_clock___redesign_20fbde3a.html) */}
          <section className="att-tc-card" id="ck" data-s={tcState}>
            <div className="att-tc-ring" aria-label="Time worked today">
              <svg viewBox="0 0 120 120">
                <defs>
                  <linearGradient id="att-tc-g" x1="0" y1="0" x2="1" y2="1">
                    <stop offset="0" stopColor="var(--tc-a)" />
                    <stop offset="1" stopColor="var(--tc-b)" />
                  </linearGradient>
                </defs>
                <circle className="track" cx="60" cy="60" r="52" fill="none" strokeWidth="9" />
                <circle
                  className="bar glow"
                  cx="60"
                  cy="60"
                  r="52"
                  fill="none"
                  strokeWidth="9"
                  strokeDasharray={tcCircumference}
                  strokeDashoffset={tcOffset}
                />
                <circle
                  id="rgc"
                  className="bar"
                  cx="60"
                  cy="60"
                  r="52"
                  fill="none"
                  strokeWidth="9"
                  strokeDasharray={tcCircumference}
                  strokeDashoffset={tcOffset}
                />
                <g
                  style={{
                    transform: `rotate(${tcKnobDeg}deg)`,
                    transformOrigin: '60px 60px',
                    transition: 'transform .9s cubic-bezier(.22,1,.36,1)',
                  }}
                >
                  <circle className="dot" cx="112" cy="60" r="5.5" />
                </g>
              </svg>
              <div className="att-tc-ctr">
                <b id="rgt">{fmtHours(liveHours)}</b>
                <span>worked today</span>
                <small>
                  {myTodayRec?.out
                    ? 'Shift completed'
                    : remainingShiftHours > 0
                    ? `${fmtHours(remainingShiftHours)} to go`
                    : 'Goal reached'}
                </small>
              </div>
            </div>

            <div>
              <div className="att-tc-top">
                <span className="att-tc-pill">
                  <i aria-hidden="true" />
                  <em style={{ fontStyle: 'normal' }}>{tcStatusLabel}</em>
                </span>
                <span className="att-tc-since" id="cs">
                  {tcSinceText}
                </span>
              </div>

              <TimeClockDigits isActive={isActive} />

              <div className="att-tc-days" id="wk">
                {weekCircles.map((wc, idx) => {
                  const isTodayPill = wc.date === td;
                  const isWorkedDone = !isTodayPill && idx < weekCircles.length - 1 && wc.hoursLabel !== '-';
                  return (
                    <button
                      key={wc.date}
                      type="button"
                      className={`${isTodayPill ? 'on' : isWorkedDone ? 'done' : ''}`}
                      title={`${wc.date}: ${wc.status} (${wc.hoursLabel})`}
                      onClick={() => {
                        setMonth(wc.date.slice(0, 7));
                        setSelectedDay(wc.date);
                        setTab('ak');
                      }}
                    >
                      {wc.letter}
                    </button>
                  );
                })}
              </div>

              <div className="att-tc-actions">
                <button
                  type="button"
                  className="att-tc-btn primary"
                  id="ci"
                  disabled={busy || (!!myTodayRec && !!myTodayRec.in && !myTodayRec.out)}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await onClockIn();
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {myTodayRec?.out ? 'Clock in again' : 'Clock in'}
                </button>
                <button
                  type="button"
                  className="att-tc-btn"
                  disabled={busy || !myTodayRec || !!myTodayRec.out}
                  onClick={async () => {
                    if (!myTodayRec) return;
                    setBusy(true);
                    try {
                      await onToggleBreak(myTodayRec);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {onBreakNow ? 'End break' : 'Start break'}
                </button>
                <button
                  type="button"
                  className="att-tc-btn danger"
                  id="co"
                  disabled={busy || !myTodayRec || !!myTodayRec.out}
                  onClick={async () => {
                    if (!myTodayRec) return;
                    setBusy(true);
                    try {
                      await onClockOut(myTodayRec, fmtHours(liveHours));
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Clock out
                </button>
              </div>
            </div>
          </section>

          {/* 4 KPI Strip */}
          <div className="att-kpis">
            <div className="att-kpi">
              <div className="att-kpi-top">
                <span>TODAY&apos;S ACTIVE TIME</span>
                <span className="att-kpi-ic blue">
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <circle cx="12" cy="12" r="9" />
                    <path d="M12 7v5l3 2" />
                  </svg>
                </span>
              </div>
              <div className="att-kpi-val">{fmtHours(liveHours)}</div>
              <div className="att-kpi-sub">
                <span>Target: {fmtHours(shiftHours)}</span>
                <b>{ringPct}% Pace</b>
              </div>
              <div className="att-kpi-bar">
                <i style={{ width: `${Math.min(100, ringPct)}%` }} />
              </div>
            </div>

            <div className="att-kpi">
              <div className="att-kpi-top">
                <span>BREAK DURATION USED</span>
                <span className="att-kpi-ic slate">
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M18 8h1a4 4 0 0 1 0 8h-1M2 8h16v9a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V8Z" />
                  </svg>
                </span>
              </div>
              <div className="att-kpi-val">{todayBreakMins} mins</div>
              <div className="att-kpi-sub">
                <span>Breaks logged today: {activeBreakCount}</span>
                <b>{onBreakNow ? 'On break now' : 'Standard log'}</b>
              </div>
              <div className="att-kpi-bar">
                <i style={{ width: `${Math.min(100, Math.round((todayBreakMins / 60) * 100))}%` }} />
              </div>
            </div>

            <div className="att-kpi">
              <div className="att-kpi-top">
                <span>WEEKLY VELOCITY</span>
                <span className="att-kpi-ic blue">
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M3 17l6-6 4 4 8-8M14 7h7v7" />
                  </svg>
                </span>
              </div>
              <div className="att-kpi-val">{fmtHours(weeklyStats.totalHours)}</div>
              <div className="att-kpi-sub">
                <span className="blue">
                  {weeklyStats.totalOt > 0 ? `+${weeklyStats.totalOt}h overtime` : 'On shift pace'}
                </span>
                <b>
                  {weeklyStats.presentDays} of {weeklyStats.workingDays} days
                </b>
              </div>
              <div className="att-kpi-bar">
                <i style={{ width: `${weeklyStats.pct}%` }} />
              </div>
            </div>

            <div className="att-kpi">
              <div className="att-kpi-top">
                <span>MONTH ATTENDANCE RATE</span>
                <span className="att-kpi-ic teal">
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
                    <path d="m9 12 2 2 4-4" />
                  </svg>
                </span>
              </div>
              <div className="att-kpi-val">{myCurrentMonthStats.pct}%</div>
              <div className="att-kpi-sub">
                <span className="blue">{myCurrentMonthStats.p} present</span>
                <b>{myCurrentMonthStats.l} late marks</b>
              </div>
              <div className="att-kpi-bar">
                <i style={{ width: `${myCurrentMonthStats.pct}%` }} />
              </div>
            </div>
          </div>

          {/* 2-Col Bottom: Timeline + Weekly Roster */}
          <div className="att-today-split">
            <div className="att-panel-card">
              <div className="att-panel-hd">
                <div>
                  <h3>Today&apos;s Timeline &amp; Punch Activity</h3>
                  <div className="sub">Chronological attendance audit trace for {td}</div>
                </div>
                <button
                  type="button"
                  className="att-icon-btn"
                  title="Jump to full audit log"
                  onClick={() => {
                    setMonth(td.slice(0, 7));
                    setSelectedDay(td);
                    setTab('ak');
                  }}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6" />
                  </svg>
                </button>
              </div>

              {todayTimelineEntries.length === 0 ? (
                <div className="att-tl-empty">
                  <b>No clock-in recorded yet today</b>
                  <p className="sub">Click &ldquo;Clock In&rdquo; above to begin recording your shift punches and breaks.</p>
                </div>
              ) : (
                <div className="att-tl-list">
                  {todayTimelineEntries.map((ev) => (
                    <div key={ev.id} className="att-tl-item">
                      <span className={`att-tl-dot ${ev.tone}`} />
                      <div className={`att-tl-box ${ev.tone}`}>
                        <div className="att-tl-row">
                          <b>{ev.title}</b>
                          <span className="att-tl-time">{ev.time}</span>
                        </div>
                        <div className="att-tl-desc">{ev.subtitle}</div>
                        {ev.badge && <span className="att-tl-badge">{ev.badge}</span>}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <button
                type="button"
                className="att-panel-link"
                onClick={() => {
                  setMonth(td.slice(0, 7));
                  setSelectedDay(td);
                  setTab('ak');
                }}
              >
                View Monthly Attendance Audit Log →
              </button>
            </div>

            <div className="att-right-stack">
              <div className="att-panel-card">
                <div className="att-panel-hd">
                  <div>
                    <h3>Weekly Shift Roster &amp; Hours Log</h3>
                    <div className="sub">
                      Scheduled: {round1(weeklyStats.scheduledHours)}h · Completed: {weeklyStats.totalHours}h
                      {weeklyStats.totalOt > 0 ? ` · Overtime: +${weeklyStats.totalOt}h` : ''}
                    </div>
                  </div>
                  <span className="att-week-pill">{td.slice(0, 7)}</span>
                </div>

                <div className="att-roster-list">
                  {currentWeekRoster.map((r) => {
                    const isActiveDay = r.date === td && r.rec?.in && !r.rec.out;
                    const badgeCls =
                      r.status === 'Present'
                        ? 'present'
                        : isActiveDay || r.status === 'Working'
                        ? 'active'
                        : r.status === 'Late' || r.status === 'Half day'
                        ? 'warn'
                        : 'muted';
                    return (
                      <div
                        key={r.date}
                        className={`att-roster-row${r.date === td ? ' is-today' : ''}`}
                        onClick={() => {
                          setMonth(r.date.slice(0, 7));
                          setSelectedDay(r.date);
                          setTab('ak');
                        }}
                      >
                        <div className="att-roster-day">
                          <b>{r.dayNum}</b>
                          <span>{r.dayShort}</span>
                        </div>
                        <div className="att-roster-main">
                          <div className="att-roster-time">
                            {r.rec?.in
                              ? `${r.rec.in} – ${r.rec.out || 'In Progress'}`
                              : r.hol
                              ? `Holiday: ${r.hol.name}`
                              : r.working
                              ? `Scheduled: ${settings.st} – ${settings.en}`
                              : 'Weekly Off'}
                          </div>
                          <div className="sub">
                            {r.rec?.location || me.location}
                            {r.rec?.note ? ` · ${r.rec.note}` : ''}
                          </div>
                        </div>
                        <div className="att-roster-hrs">
                          <b>{r.hours > 0 ? fmtHours(r.hours) : r.working ? `${round1(shiftHours)}h Planned` : 'Off'}</b>
                          {r.overtime > 0 && <span>+{round1(r.overtime)}h OT</span>}
                        </div>
                        <span className={`att-roster-badge ${badgeCls}`}>
                          {isActiveDay ? 'Active Now' : r.status}
                        </span>
                      </div>
                    );
                  })}
                </div>

                <div className="att-roster-foot">
                  <span>
                    Weekly target completion: <b>{weeklyStats.pct}%</b>
                  </span>
                  <button
                    type="button"
                    className="att-text-link"
                    onClick={() => setTab('ak')}
                  >
                    Open Monthly Calendar →
                  </button>
                </div>
              </div>

              <div className="att-policy-callout">
                <div className="att-policy-ic">
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
                  </svg>
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <b>Shift &amp; Regularization Policy</b>
                  <div className="sub">
                    Core window {settings.st}–{settings.en} with {settings.gr}-min grace period ({addMinsToTime(settings.st, settings.gr)} cutoff).
                  </div>
                </div>
                {isAdmin && (
                  <button type="button" className="btn g" onClick={() => setTab('st')}>
                    Policy Settings
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ================= MY MONTH TAB ================= */}
      {tab === 'ak' && (
        <div className="att-page" id="rc3">
          {renderSubNav(
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span className="att-loc-chip">
                {activeEmp.location} · {activeEmp.role}
              </span>
              {isViewingOwnCalendar && (
                <button
                  className="btn td-add-btn"
                  id="att-add-todo"
                  type="button"
                  onClick={() => openTodoModal(activeDay)}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M12 5v14M5 12h14" />
                  </svg>
                  <span>+ Add To-Do / Note</span>
                </button>
              )}
            </div>
          )}

          {/* Month & Employee Filter Bar */}
          <div className="att-ak-bar">
            <div className="att-ak-ctrl">
              <label htmlFor="am">AUDIT MONTH</label>
              <div className="att-month-combo">
                <input
                  type="month"
                  id="am"
                  value={month}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val) {
                      setMonth(val);
                      setSelectedDay(td.slice(0, 7) === val ? td : `${val}-01`);
                    }
                  }}
                />
                <button className="att-step-btn" id="mp" type="button" onClick={() => shiftMonth(-1)}>
                  ‹
                </button>
                <button className="att-step-btn" id="mn" type="button" onClick={() => shiftMonth(1)}>
                  ›
                </button>
              </div>
            </div>

            {isDeveloper && (
              <div className="att-ak-ctrl" id="aew">
                <label htmlFor="ae">EMPLOYEE PERSONNEL</label>
                <select
                  id="ae"
                  value={activeEmp.name}
                  onChange={(e) => setSelectedEmpName(e.target.value)}
                >
                  {directory.map((d) => (
                    <option key={d.docId} value={d.name}>
                      {d.name} ({d.empId} · {d.role})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="att-ak-actions">
              <button
                type="button"
                className="btn g"
                onClick={() => handleExportSingleMonthTimesheet(activeEmp, month)}
              >
                Export Log (.xlsx)
              </button>
            </div>
          </div>

          {/* 7 KPI Strip */}
          <div className="att-ak-kpis" id="ak">
            {(
              [
                ['WORKING DAYS', monthData.stats.w, 'Scheduled to date', ''],
                ['PRESENT', monthData.stats.p, `${monthData.stats.w} working days`, 'b'],
                ['LATE MARKS', monthData.stats.l, `>${settings.gr}m grace`, 'o'],
                ['ABSENT', monthData.stats.ab, 'Unlogged workdays', 'r'],
                ['HOURS WORKED', `${monthData.stats.h}h`, `${round1(shiftHours)}h daily target`, ''],
                ['OVERTIME (H)', `${monthData.stats.ot}h`, 'Above shift close', 'o'],
                ['ATTENDANCE', `${monthData.stats.pct}%`, 'Monthly compliance', 'b'],
              ] as Array<[string, string | number, string, string]>
            ).map(([label, val, subTxt, cls]) => (
              <div key={label} className="att-ak-kpi">
                <span className="att-ak-kpi-lbl">{label}</span>
                <div className={`att-ak-kpi-val ${cls}`}>{val}</div>
                <span className="att-ak-kpi-sub">{subTxt}</span>
              </div>
            ))}
          </div>

          {/* Calendar Panel */}
          <div className="att-cal-panel">
            <div className="att-cal-top">
              <span className="cal-hint">
                Double-click any date card to view or add a sticky-note to-do list.
              </span>
              <div className="att-cal-meta">
                {isViewingOwnCalendar && monthTodoStats.total > 0 && (
                  <span className="cal-todo-sum">
                    {monthTodoStats.open} open · {monthTodoStats.done} done this month
                  </span>
                )}
                <div className="lgd">
                  <span>
                    <i style={{ background: 'var(--blue)' }} />
                    Present
                  </span>
                  <span>
                    <i style={{ background: 'var(--org)' }} />
                    Late / half day
                  </span>
                  <span>
                    <i style={{ background: 'var(--red)' }} />
                    Absent
                  </span>
                  <span>
                    <i style={{ background: '#6b7a90' }} />
                    Holiday
                  </span>
                  {isViewingOwnCalendar && (
                    <span>
                      <i style={{ background: '#f5d76e', border: '1px solid #d4a72c' }} />
                      Sticky-note to-do
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="cal" id="cal">
              {DAY_NAMES.map((d) => (
                <div key={d} className="ch">
                  {d}
                </div>
              ))}
              {Array.from({ length: monthData.firstDow }).map((_, idx) => (
                <div key={`e-${idx}`} className="cd e" />
              ))}
              {monthData.cells.map((c) => {
                const dayTodos = isViewingOwnCalendar ? myTodosByDate[c.date] || [] : [];
                const noteColor: TodoNoteColor =
                  dayTodos.find((t) => !t.done)?.color || dayTodos[0]?.color || 'yellow';
                const allDone = dayTodos.length > 0 && dayTodos.every((t) => t.done);
                const visibleTodos = dayTodos.slice(0, 2);
                const extraCount = dayTodos.length - visibleTodos.length;

                return (
                  <div
                    key={c.date}
                    className={`cd ${c.status ? `s-${c.status.replace(/[ -]/g, '')}` : ''} ${
                      c.date === td ? 'td' : ''
                    } ${c.date === activeDay ? 'sel' : ''} ${dayTodos.length > 0 ? 'has-note' : ''}`}
                    title={
                      isViewingOwnCalendar
                        ? 'Click to select · Double-click to add or edit sticky-note to-do'
                        : undefined
                    }
                    onClick={() => setSelectedDay(c.date)}
                    onDoubleClick={() => {
                      if (isViewingOwnCalendar) {
                        openTodoModal(c.date);
                      }
                    }}
                  >
                    <div className="cd-top">
                      <b className="cd-num">{c.day}</b>
                      <div className="cd-top-r">
                        {(c.rec?.in || c.hol) && (
                          <span className="cd-time">
                            {c.rec?.in ? c.rec.in : c.hol ? 'Holiday' : ''}
                          </span>
                        )}
                        {isViewingOwnCalendar && (
                          <button
                            type="button"
                            className="cd-add"
                            aria-label={`Add to-do for ${c.date}`}
                            title="Add to-do"
                            onClick={(e) => {
                              e.stopPropagation();
                              openTodoModal(c.date);
                            }}
                          >
                            +
                          </button>
                        )}
                      </div>
                    </div>

                    {dayTodos.length > 0 && (
                      <div className={`cd-sticky st-${noteColor}${allDone ? ' all-done' : ''}`}>
                        {visibleTodos.map((item) => (
                          <div
                            key={item.todoId}
                            className={`cd-sticky-ln${item.done ? ' done' : ''}`}
                          >
                            <span className="cd-sticky-chk" aria-hidden="true">
                              {item.done ? '✓' : '·'}
                            </span>
                            <span className="cd-sticky-tx">{item.text}</span>
                          </div>
                        ))}
                        {extraCount > 0 && (
                          <div className="cd-sticky-more">+{extraCount} more</div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Date Audit Record Card */}
          <div className="att-audit-card" id="dd">
            <div className="att-audit-top">
              <div>
                <div className="att-audit-kicker">
                  <span>DATE AUDIT RECORD</span>
                  <span className="att-audit-pill">{activeDayStatus || 'Upcoming'}</span>
                </div>
                <h4>
                  {activeDay} · {DAY_NAMES[new Date(`${activeDay}T00:00:00`).getDay()]}
                  {activeDayHol ? ` — ${activeDayHol.name}` : ` — ${activeEmp.name}`}
                </h4>
                <div className="sub">
                  Location: {activeDayRec?.location || activeEmp.location} · Shift Window: {settings.st} – {settings.en}
                </div>
              </div>

              <div className="att-audit-metrics">
                <div>
                  <span>PUNCH IN</span>
                  <b>{activeDayRec?.in || '-'}</b>
                </div>
                <div>
                  <span>PUNCH OUT</span>
                  <b>{activeDayRec?.out || '-'}</b>
                </div>
                <div>
                  <span>BREAKS</span>
                  <b>{activeDayBreaks ? `${activeDayBreaks}m` : '-'}</b>
                </div>
                <div>
                  <span>EFFECTIVE HOURS</span>
                  <b className="blue">
                    {activeDayRec?.out ? fmtHours(calcWorkedHours(activeDayRec)) : '-'}
                  </b>
                </div>
                <div>
                  <span>OVERTIME</span>
                  <b>{activeDayOt ? `+${fmtHours(activeDayOt)}` : '-'}</b>
                </div>
                {canCorrectAttendance && activeDay <= td && (
                  <button
                    className="btn g att-corr-btn"
                    type="button"
                    onClick={openCorrectionModal}
                  >
                    Correct / Regularize
                  </button>
                )}
              </div>
            </div>

            {activeDayRec?.note && (
              <div className="att-corr-note">
                Correction note: <b>{activeDayRec.note}</b>
                {activeDayRec.correctedBy ? ` (approved by ${activeDayRec.correctedBy})` : ''}
              </div>
            )}

            {isViewingOwnCalendar && (
              <div className="dd-todo">
                <div className="dd-todo-hd">
                  <div className="dd-todo-title">
                    <b>To-Do Sticky Note:</b>
                    <span className="sub">
                      {activeDayTodos.length > 0
                        ? `${activeDayTodos.filter((t) => t.done).length}/${activeDayTodos.length} completed for ${activeDay}`
                        : 'No items pinned for this date yet.'}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn g"
                    style={{ padding: '6px 12px', fontSize: 12 }}
                    onClick={() => openTodoModal(activeDay)}
                  >
                    {activeDayTodos.length > 0 ? 'Manage note' : '+ Add To-Do'}
                  </button>
                </div>

                {activeDayTodos.length > 0 && (
                  <div className="dd-todo-list">
                    {activeDayTodos.map((item) => (
                      <div
                        key={item.todoId}
                        className={`dd-todo-row st-${item.color}${item.done ? ' done' : ''}`}
                      >
                        <label className="dd-todo-lbl">
                          <input
                            type="checkbox"
                            checked={item.done}
                            disabled={todoBusy}
                            onChange={() => handleToggleTodo(item)}
                          />
                          <span>{item.text}</span>
                        </label>
                        <div className="dd-todo-acts">
                          <button
                            type="button"
                            className="td-mini-btn"
                            onClick={() => {
                              openTodoModal(activeDay);
                              setEditingTodoId(item.todoId);
                              setEditingTodoText(item.text);
                            }}
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            className="td-mini-btn danger"
                            disabled={todoBusy}
                            onClick={() => handleDeleteTodo(item.todoId)}
                          >
                            Remove
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ================= TEAM TAB ================= */}
      {tab === 'tm' && canBrowseEmployees && (
        <div className="att-page tm-stack">
          {renderSubNav(
            <button
              type="button"
              className="btn tm-exp-btn"
              disabled={!teamDateList.dates.length || teamFrom > teamTo || !teamExportData.selectedEmployees.length}
              onClick={handleExportTeamExcel}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
              </svg>
              <span>Export Roster (.xlsx)</span>
            </button>
          )}

          {/* 4 Live Roster KPI Cards */}
          <div className="att-tm-kpis">
            <div className="att-kpi">
              <div className="att-kpi-top">
                <span>ACTIVE ON DUTY</span>
                <span className="att-kpi-ic blue">
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                    <circle cx="9" cy="7" r="4" />
                    <path d="m17 11 2 2 4-4" />
                  </svg>
                </span>
              </div>
              <div className="att-kpi-val">
                {pad(todayRosterSummary.working)}
                <small className="att-live-txt"> · Live</small>
              </div>
              <div className="att-kpi-sub">
                <span>Out of {todayRosterSummary.total} directory personnel</span>
              </div>
            </div>

            <div className="att-kpi">
              <div className="att-kpi-top">
                <span>NOT CLOCKED IN</span>
                <span className="att-kpi-ic slate">
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <circle cx="12" cy="12" r="9" />
                    <path d="m4.9 4.9 14.2 14.2" />
                  </svg>
                </span>
              </div>
              <div className="att-kpi-val">
                {pad(todayRosterSummary.notClocked)}
                <small className="att-pct-txt"> {todayRosterSummary.pendingPct}%</small>
              </div>
              <div className="att-kpi-sub">
                <span>Awaiting check-in punch</span>
              </div>
            </div>

            <div className="att-kpi">
              <div className="att-kpi-top">
                <span>BREAK / OFF / SIGNED OUT</span>
                <span className="att-kpi-ic amber">
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <rect x="3" y="4" width="18" height="17" rx="2" />
                    <path d="M8 2v4M16 2v4M3 10h18" />
                  </svg>
                </span>
              </div>
              <div className="att-kpi-val">
                {pad(todayRosterSummary.onBreakOrOff)}
                <small className="att-pct-txt"> {todayRosterSummary.offPct}% of roster</small>
              </div>
              <div className="att-kpi-sub">
                <span>On break, off duty, or absent</span>
              </div>
            </div>

            <div className="att-kpi">
              <div className="att-kpi-top">
                <span>MORNING CADENCE</span>
                <span className="att-kpi-ic blue">
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <circle cx="12" cy="12" r="9" />
                    <path d="M12 7v5l3 2" />
                  </svg>
                </span>
              </div>
              <div className="att-kpi-val">
                {settings.st}
                <small className="att-pct-txt"> – {settings.en}</small>
              </div>
              <div className="att-kpi-sub">
                <span>Grace window: {settings.gr} mins</span>
              </div>
            </div>
          </div>

          {/* Live Today Snapshot Table */}
          <div className="glass sec att-tm-today" id="lb">
            <div className="att-tm-hd">
              <div>
                <div className="att-tm-title-row">
                  <h3>Today across the company</h3>
                  <span className="att-cnt-pill">{filteredTodayRoster.length} Members</span>
                </div>
                <div className="sub">Real-time shift check-ins &amp; active session hours across KEJMIN hubs</div>
              </div>

              <div className="att-tm-tools">
                <input
                  type="text"
                  className="att-tm-search"
                  placeholder="Filter employee or role..."
                  value={rosterSearch}
                  onChange={(e) => setRosterSearch(e.target.value)}
                />
                <select
                  className="att-tm-loc"
                  value={rosterLocFilter}
                  onChange={(e) => setRosterLocFilter(e.target.value)}
                >
                  <option value="All">All Locations</option>
                  {locations.map((loc) => (
                    <option key={loc} value={loc}>
                      {loc}
                    </option>
                  ))}
                </select>
                <div className="att-tm-seg">
                  <button
                    type="button"
                    className={rosterStatusFilter === 'all' ? 'on' : ''}
                    onClick={() => setRosterStatusFilter('all')}
                  >
                    All ({sortedDirectory.length})
                  </button>
                  <button
                    type="button"
                    className={rosterStatusFilter === 'working' ? 'on' : ''}
                    onClick={() => setRosterStatusFilter('working')}
                  >
                    Working ({todayRosterSummary.working})
                  </button>
                  <button
                    type="button"
                    className={rosterStatusFilter === 'pending' ? 'on' : ''}
                    onClick={() => setRosterStatusFilter('pending')}
                  >
                    Pending ({todayRosterSummary.notClocked})
                  </button>
                </div>
              </div>
            </div>

            <div className="tbl m-card-tbl">
              <table id="lt">
                <thead>
                  <tr>
                    <th>Employee</th>
                    <th>Role</th>
                    <th>Location</th>
                    <th>Status</th>
                    <th>In</th>
                    <th>Out</th>
                    <th>Hours</th>
                    <th style={{ textAlign: 'right' }}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredTodayRoster.map((emp) => {
                    const rec = (recordsByEmpAndDate[emp.name] || {})[td];
                    const st = calcDayStatus(rec, td, emp.joinedAt, emp.location, settings, holidays);
                    const hrs =
                      st === 'Working' || st === 'On break'
                        ? calcLiveWorkedHours(rec)
                        : rec?.out
                        ? calcWorkedHours(rec)
                        : 0;
                    const isSelfWorking = emp.empId === me.empId && rec && !rec.out;
                    return (
                      <tr
                        key={emp.docId}
                        className={emp.empId === me.empId ? 'is-me' : ''}
                      >
                        <td data-label="Employee">
                          <div className="att-emp-cell">
                            <span className="att-emp-av">{initialsOf(emp.name)}</span>
                            <div className="att-emp-meta">
                              <div className="att-emp-name">
                                <b>{emp.name}</b>
                                {emp.empId === me.empId && <span className="att-you-pill">YOU</span>}
                              </div>
                              <small>
                                {emp.empId} · {emp.branch}
                              </small>
                            </div>
                          </div>
                        </td>
                        <td data-label="Role">{emp.role}</td>
                        <td data-label="Location">{emp.location}</td>
                        <td data-label="Status">
                          <span className={`tag ${st.replace(/[ -]/g, '')}`}>{st}</span>
                        </td>
                        <td data-label="In">{rec?.in || '—'}</td>
                        <td data-label="Out">{rec?.out || '—'}</td>
                        <td data-label="Hours" style={{ fontWeight: hrs > 0 ? 700 : 400 }}>
                          {hrs > 0 ? fmtHours(hrs) : '—'}
                        </td>
                        <td data-label="Action" style={{ textAlign: 'right' }}>
                          {isSelfWorking ? (
                            <button
                              type="button"
                              className="att-row-btn"
                              disabled={busy}
                              onClick={async () => {
                                if (!rec) return;
                                setBusy(true);
                                try {
                                  await onClockOut(rec, fmtHours(hrs));
                                } finally {
                                  setBusy(false);
                                }
                              }}
                            >
                              Clock Out
                            </button>
                          ) : isDeveloper ? (
                            <button
                              type="button"
                              className="att-row-link"
                              title={`Inspect ${emp.name}'s monthly attendance`}
                              onClick={() => {
                                setSelectedEmpName(emp.name);
                                setTab('ak');
                              }}
                            >
                              View Log →
                            </button>
                          ) : (
                            <span className="sub">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {filteredTodayRoster.length === 0 && (
                    <tr>
                      <td colSpan={8} style={{ textAlign: 'center', color: 'var(--mut)', padding: 20 }}>
                        No personnel match your current search or status filter.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Date-Range Team Attendance Register & Excel Export */}
          <div className="glass sec" id="tm-export">
            <div className="tm-exp-hd">
              <div>
                <h3>Team attendance &amp; Excel export</h3>
                <div className="sub">
                  Select From date, To date, and employee filter to preview attendance or export to Excel (.xlsx).
                </div>
              </div>
              <button
                type="button"
                className="btn tm-exp-btn"
                disabled={!teamDateList.dates.length || teamFrom > teamTo || !teamExportData.selectedEmployees.length}
                onClick={handleExportTeamExcel}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
                </svg>
                <span>Export Excel (.xlsx)</span>
              </button>
            </div>

            <div className="row tm-filters" style={{ marginTop: 12 }}>
              <div>
                <label htmlFor="tm-from">From date</label>
                <input
                  id="tm-from"
                  type="date"
                  value={teamFrom}
                  onChange={(e) => {
                    if (e.target.value) setTeamFrom(e.target.value);
                  }}
                />
              </div>
              <div>
                <label htmlFor="tm-to">To date</label>
                <input
                  id="tm-to"
                  type="date"
                  value={teamTo}
                  onChange={(e) => {
                    if (e.target.value) setTeamTo(e.target.value);
                  }}
                />
              </div>
              <div>
                <label htmlFor="tm-user">Employee filter</label>
                <select
                  id="tm-user"
                  value={teamUserEmpId}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setTeamUserEmpId(nextVal);
                    if (nextVal !== 'ALL') {
                      setTeamViewMode('daily');
                    }
                  }}
                >
                  <option value="ALL">All employees ({sortedDirectory.length})</option>
                  {sortedDirectory.map((emp) => (
                    <option key={emp.docId} value={emp.empId}>
                      {emp.name} ({emp.empId})
                    </option>
                  ))}
                </select>
              </div>
              <div className="tm-preset-wrap">
                <label>Quick range</label>
                <div className="tm-presets">
                  <button
                    type="button"
                    className={`tm-chip${teamFrom === td && teamTo === td ? ' on' : ''}`}
                    onClick={() => {
                      setTeamFrom(td);
                      setTeamTo(td);
                    }}
                  >
                    Today
                  </button>
                  <button
                    type="button"
                    className={`tm-chip${teamFrom === addDaysToDateStr(td, -6) && teamTo === td ? ' on' : ''}`}
                    onClick={() => {
                      setTeamFrom(addDaysToDateStr(td, -6));
                      setTeamTo(td);
                    }}
                  >
                    Last 7 days
                  </button>
                  <button
                    type="button"
                    className={`tm-chip${teamFrom === `${td.slice(0, 7)}-01` && teamTo === td ? ' on' : ''}`}
                    onClick={() => {
                      setTeamFrom(`${td.slice(0, 7)}-01`);
                      setTeamTo(td);
                    }}
                  >
                    This month
                  </button>
                </div>
              </div>
              <div className="tm-mode-wrap">
                <label>Table view</label>
                <div className="tm-vt" role="group" aria-label="Attendance preview view">
                  <button
                    type="button"
                    className={teamViewMode === 'summary' ? 'on' : ''}
                    onClick={() => setTeamViewMode('summary')}
                  >
                    Summary
                  </button>
                  <button
                    type="button"
                    className={teamViewMode === 'daily' ? 'on' : ''}
                    onClick={() => setTeamViewMode('daily')}
                  >
                    Daily log
                  </button>
                </div>
              </div>
            </div>

            {teamDateList.error && (
              <div className="er" style={{ marginTop: 10 }}>
                {teamDateList.error}
              </div>
            )}

            {/* Range Summary KPI Strip */}
            <div className="grid tm-kpis" style={{ marginTop: 14 }}>
              <div className="glass card">
                <div className="sub">{teamUserEmpId === 'ALL' ? 'Employees' : 'Working days'}</div>
                <div className="big">
                  {teamUserEmpId === 'ALL'
                    ? teamExportData.summaries.length
                    : teamExportData.totals.workingDays}
                </div>
              </div>
              <div className="glass card">
                <div className="sub">Present days</div>
                <div className="big">{teamExportData.totals.presentDays}</div>
              </div>
              <div className="glass card">
                <div className="sub">Late marks</div>
                <div className="big o">{teamExportData.totals.lateMarks}</div>
              </div>
              <div className="glass card">
                <div className="sub">Half days</div>
                <div className="big o">{teamExportData.totals.halfDays}</div>
              </div>
              <div className="glass card">
                <div className="sub">Absent</div>
                <div className="big r">{teamExportData.totals.absentDays}</div>
              </div>
              <div className="glass card">
                <div className="sub">Hours (OT {teamExportData.totals.overtimeHours}h)</div>
                <div className="big">{teamExportData.totals.totalHours}h</div>
              </div>
            </div>

            {/* Preview Table: Employee Summary OR Day-by-Day Attendance */}
            {teamViewMode === 'summary' ? (
              <div className="tbl m-card-tbl tm-tbl-scroll" style={{ marginTop: 14 }}>
                <table>
                  <thead>
                    <tr>
                      <th>Employee</th>
                      <th>Role</th>
                      <th>Location</th>
                      <th>Working</th>
                      <th>Present</th>
                      <th>Late</th>
                      <th>Half day</th>
                      <th>Absent</th>
                      <th>Attendance</th>
                      <th>Hours</th>
                      <th>Overtime</th>
                    </tr>
                  </thead>
                  <tbody>
                    {teamExportData.summaries.map((s) => (
                      <tr
                        key={s.emp.docId}
                        style={{ cursor: 'pointer' }}
                        title={`View ${s.emp.name}'s daily attendance`}
                        onClick={() => {
                          setTeamUserEmpId(s.emp.empId);
                          setTeamViewMode('daily');
                        }}
                      >
                        <td data-label="Employee">
                          <b>{s.emp.name}</b>
                        </td>
                        <td data-label="Role">{s.emp.role}</td>
                        <td data-label="Location">{s.emp.location}</td>
                        <td data-label="Working">{s.w}</td>
                        <td data-label="Present">{s.p}</td>
                        <td data-label="Late">{s.l}</td>
                        <td data-label="Half day">{s.halfDays}</td>
                        <td data-label="Absent">{s.ab}</td>
                        <td data-label="Attendance">
                          <span
                            className={`tag ${
                              s.pct >= 90 ? 'Present' : s.pct >= 75 ? 'Late' : 'Absent'
                            }`}
                          >
                            {s.pct}%
                          </span>
                        </td>
                        <td data-label="Hours">{s.h}h</td>
                        <td data-label="Overtime">{s.ot}h</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <>
                {teamExportData.dailyRows.length > 500 && (
                  <div className="sub" style={{ marginTop: 10 }}>
                    Showing first 500 of {teamExportData.dailyRows.length} rows in preview — Export Excel downloads all {teamExportData.dailyRows.length} rows.
                  </div>
                )}
                <div className="tbl m-card-tbl tm-tbl-scroll" style={{ marginTop: 12 }}>
                  <table>
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>Day</th>
                        <th>Employee</th>
                        <th>Location</th>
                        <th>Status</th>
                        <th>In</th>
                        <th>Out</th>
                        <th>Breaks</th>
                        <th>Hours</th>
                        <th>Overtime</th>
                        <th>Note</th>
                      </tr>
                    </thead>
                    <tbody>
                      {teamExportData.dailyRows.slice(0, 500).map((r) => (
                        <tr key={`${r.date}_${r.emp.empId}`}>
                          <td data-label="Date">{r.date}</td>
                          <td data-label="Day">{r.dayName}</td>
                          <td data-label="Employee">
                            <b>{r.emp.name}</b>
                          </td>
                          <td data-label="Location">{r.emp.location}</td>
                          <td data-label="Status">
                            <span className={`tag ${r.status.replace(/[ -]/g, '')}`}>{r.status}</span>
                          </td>
                          <td data-label="In">{r.inTime}</td>
                          <td data-label="Out">{r.outTime}</td>
                          <td data-label="Breaks">{r.breakMins ? `${r.breakMins}m` : '-'}</td>
                          <td data-label="Hours">{r.rec?.out ? fmtHours(calcWorkedHours(r.rec)) : '-'}</td>
                          <td data-label="Overtime">{r.overtimeHours ? `${r.overtimeHours}h` : '-'}</td>
                          <td data-label="Note">{r.note}</td>
                        </tr>
                      ))}
                      {teamExportData.dailyRows.length === 0 && (
                        <tr>
                          <td colSpan={11} style={{ textAlign: 'center', color: 'var(--mut)', padding: 18 }}>
                            Select a valid From and To date range to view attendance.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>

          {/* Bottom 3 Real Policy & Roster Summary Cards */}
          <div className="att-tm-foot-cards">
            <div className="att-foot-card">
              <div className="att-foot-hd">
                <b>Operational Shift Policy</b>
                <span className="att-foot-pill blue">Active</span>
              </div>
              <p className="sub">
                Core working window spans {settings.st} to {settings.en} ({round1(shiftHours)}h total) across{' '}
                {settings.wd.length} active days per week.
              </p>
              <div className="att-foot-meta">
                <span>Grace cutoff: {addMinsToTime(settings.st, settings.gr)}</span>
                {isAdmin && (
                  <button type="button" className="att-text-link" onClick={() => setTab('st')}>
                    Configure →
                  </button>
                )}
              </div>
            </div>

            <div className="att-foot-card">
              <div className="att-foot-hd">
                <b>Overtime &amp; Half-Day Rules</b>
                <span className="att-foot-pill slate">{round1(shiftHours)}h Std</span>
              </div>
              <p className="sub">
                Shifts logged under 4 hours are flagged as Half-Day. Hours worked beyond {settings.en} or on non-working days accrue overtime automatically.
              </p>
              <div className="att-foot-meta">
                <span>Grace Allowed: {settings.gr} mins</span>
                <span>Locations: {locations.length}</span>
              </div>
            </div>

            <div className="att-foot-card">
              <div className="att-foot-hd">
                <b>Upcoming Holiday &amp; Roster</b>
                <span className="att-foot-pill ok">Live Sync</span>
              </div>
              <p className="sub">
                {nextUpcomingHoliday
                  ? `Next gazetted holiday: ${nextUpcomingHoliday.name} on ${nextUpcomingHoliday.date} (${nextUpcomingHoliday.location}).`
                  : 'No upcoming holidays configured in the active roster calendar.'}
              </p>
              <div className="att-foot-meta">
                <span>Pending check-ins today: {todayRosterSummary.notClocked}</span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ================= SETTINGS TAB ================= */}
      {tab === 'st' && isAdmin && (
        <div className="att-page" id="asx">
          <div className="att-head">
            <div>
              <div className="att-kicker-crumb">ATTENDANCE MANAGEMENT / OPERATIONAL POLICIES</div>
              <h1>Attendance Settings &amp; Shift Policy</h1>
              <p className="sub">
                Configure core operational shifts, punctuality grace thresholds, and regional holidays.
              </p>
            </div>
            <div className="att-head-acts">
              {onNavigate && (
                <button type="button" className="btn g" onClick={() => onNavigate('log')}>
                  Audit Log
                </button>
              )}
              {settingsDirty && (
                <button type="button" className="btn g" onClick={handleDiscardSettings}>
                  Discard
                </button>
              )}
              <button
                type="button"
                className="btn"
                disabled={savingSettings || !settingsDirty}
                onClick={() => void handleSaveSettingsConfig()}
              >
                {savingSettings
                  ? 'Saving...'
                  : settingsSavedFlag
                  ? 'Saved'
                  : 'Save Configuration'}
              </button>
            </div>
          </div>

          {renderSubNav()}

          {/* 4 Policy KPI Cards */}
          <div className="att-st-kpis">
            <div className="att-kpi">
              <div className="att-kpi-top">
                <span>STANDARD WORK WEEK</span>
                <span className="att-kpi-ic blue">
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <rect x="3" y="4" width="18" height="17" rx="2" />
                    <path d="M8 2v4M16 2v4M3 10h18" />
                  </svg>
                </span>
              </div>
              <div className="att-kpi-val">
                {draftWd.length} Days · {round1(draftWd.length * draftShiftHours)} hrs
              </div>
              <div className="att-kpi-sub">
                <span>{draftWd.map((i) => DAY_NAMES[i].slice(0, 3)).join(', ') || 'No days active'}</span>
              </div>
            </div>

            <div className="att-kpi">
              <div className="att-kpi-top">
                <span>CORE SHIFT WINDOW</span>
                <span className="att-kpi-ic slate">
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <circle cx="12" cy="12" r="9" />
                    <path d="M12 7v5l3 2" />
                  </svg>
                </span>
              </div>
              <div className="att-kpi-val">
                {draftSt} – {draftEn}
              </div>
              <div className="att-kpi-sub">
                <span>{round1(draftShiftHours)}h total operational span</span>
              </div>
            </div>

            <div className="att-kpi">
              <div className="att-kpi-top">
                <span>PUNCTUALITY GRACE</span>
                <span className="att-kpi-ic amber">
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
                  </svg>
                </span>
              </div>
              <div className="att-kpi-val">{draftGr} Minutes</div>
              <div className="att-kpi-sub">
                <span>Late mark triggered after {addMinsToTime(draftSt, draftGr)}</span>
              </div>
            </div>

            <div className="att-kpi">
              <div className="att-kpi-top">
                <span>GAZETTED HOLIDAYS</span>
                <span className="att-kpi-ic blue">
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z" />
                  </svg>
                </span>
              </div>
              <div className="att-kpi-val">{sortedHolidays.length} Configured</div>
              <div className="att-kpi-sub">
                <span>
                  {nextUpcomingHoliday
                    ? `Next: ${nextUpcomingHoliday.name}`
                    : 'No upcoming dates'}
                </span>
              </div>
            </div>
          </div>

          {/* Working Days & Shift Schedule Card */}
          <div className="att-st-card">
            <div className="att-st-card-hd">
              <div>
                <h3>Working Days, Shift Schedule &amp; Grace Period</h3>
                <div className="sub">
                  Configure baseline operational parameters for shift compliance, attendance logs, and late calculation.
                </div>
              </div>
              <div className="att-st-presets">
                <span>PRESETS:</span>
                <button
                  type="button"
                  className={`att-preset-btn${
                    JSON.stringify([...draftWd].sort()) === JSON.stringify([1, 2, 3, 4, 5]) ? ' on' : ''
                  }`}
                  onClick={() => {
                    setDraftWd([1, 2, 3, 4, 5]);
                    setSettingsSavedFlag(false);
                  }}
                >
                  5-Day (Mon–Fri)
                </button>
                <button
                  type="button"
                  className={`att-preset-btn${
                    JSON.stringify([...draftWd].sort()) === JSON.stringify([1, 2, 3, 4, 5, 6]) ? ' on' : ''
                  }`}
                  onClick={() => {
                    setDraftWd([1, 2, 3, 4, 5, 6]);
                    setSettingsSavedFlag(false);
                  }}
                >
                  6-Day (Mon–Sat)
                </button>
              </div>
            </div>

            <div className="att-st-days-hd">
              <span>Standard Operational Days</span>
              <small className="sub">Tap day to toggle working status</small>
            </div>
            <div className="att-st-days" id="wdc">
              {DAY_NAMES.map((d, i) => {
                const active = draftWd.includes(i);
                return (
                  <button
                    key={d}
                    type="button"
                    className={`att-day-tile${active ? ' on' : ''}`}
                    onClick={() => toggleDraftWorkDay(i)}
                  >
                    <div className="att-day-top">
                      <b>{d.slice(0, 3)}</b>
                      <span className={`att-day-chk${active ? ' on' : ''}`}>
                        {active ? '✓' : ''}
                      </span>
                    </div>
                    <span className="att-day-sub">
                      {active ? `${draftSt} – ${draftEn}` : 'Rest Day'}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="att-st-params">
              <div className="att-st-param">
                <label htmlFor="ss">SHIFT START</label>
                <input
                  type="time"
                  id="ss"
                  value={draftSt}
                  onChange={(e) => {
                    setDraftSt(e.target.value || settings.st);
                    setSettingsSavedFlag(false);
                  }}
                />
                <span className="sub">Standard morning start time</span>
              </div>
              <div className="att-st-param">
                <label htmlFor="se">SHIFT END</label>
                <input
                  type="time"
                  id="se"
                  value={draftEn}
                  onChange={(e) => {
                    setDraftEn(e.target.value || settings.en);
                    setSettingsSavedFlag(false);
                  }}
                />
                <span className="sub">{round1(draftShiftHours)} hrs total span</span>
              </div>
              <div className="att-st-param">
                <label htmlFor="sg">GRACE ALLOWED (MIN)</label>
                <input
                  type="number"
                  id="sg"
                  min={0}
                  max={240}
                  value={draftGr}
                  onChange={(e) => {
                    setDraftGr(Math.max(0, Math.min(240, Number(e.target.value) || 0)));
                    setSettingsSavedFlag(false);
                  }}
                />
                <span className="sub">Late mark logged after {addMinsToTime(draftSt, draftGr)}</span>
              </div>
              <div className="att-st-param readonly">
                <label>HALF-DAY THRESHOLD</label>
                <div className="att-st-static">4.0 Hours</div>
                <span className="sub">Worked &lt; 4h counts as Half Day</span>
              </div>
            </div>
          </div>

          {/* Holiday Calendar Card */}
          <div className="att-st-card">
            <div className="att-st-card-hd">
              <div>
                <h3>Holiday Calendar &amp; Observances</h3>
                <div className="sub">
                  Define national, statutory, and site-specific holidays across KEJMIN locations.
                </div>
              </div>
              <span className="att-cnt-pill">{sortedHolidays.length} Total</span>
            </div>

            <div className="att-hol-form">
              <div>
                <label htmlFor="hd">DATE</label>
                <input
                  type="date"
                  id="hd"
                  value={holDate}
                  onChange={(e) => setHolDate(e.target.value)}
                />
              </div>
              <div style={{ flex: 1.6 }}>
                <label htmlFor="hn">HOLIDAY NAME</label>
                <input
                  id="hn"
                  placeholder="e.g. Diwali, Gandhi Jayanti"
                  value={holName}
                  onChange={(e) => setHolName(e.target.value)}
                />
              </div>
              <div>
                <label htmlFor="hlc">LOCATION SCOPE</label>
                <select id="hlc" value={holLoc} onChange={(e) => setHolLoc(e.target.value)}>
                  <option value="All">All Locations</option>
                  {locations.map((l) => (
                    <option key={l} value={l}>
                      {l}
                    </option>
                  ))}
                </select>
              </div>
              <div className="att-hol-add-wrap">
                <button
                  className="btn"
                  id="hadd"
                  type="button"
                  disabled={!holDate || !holName.trim()}
                  onClick={async () => {
                    if (!holDate || !holName.trim()) return;
                    await onAddHoliday(holDate, holName.trim(), holLoc);
                    setHolDate('');
                    setHolName('');
                  }}
                >
                  + Add Holiday
                </button>
              </div>
            </div>

            <div className="att-hol-list" id="hl">
              {sortedHolidays.map((h) => {
                const [, mo, dy] = h.date.split('-');
                const moLabel = SHORT_MONTHS[Math.max(0, (Number(mo) || 1) - 1)] || 'HOL';
                return (
                  <div key={h.holidayId} className="att-hol-row">
                    <div className="att-hol-date-badge">
                      <span>{moLabel}</span>
                      <b>{dy || h.date.slice(-2)}</b>
                    </div>
                    <div className="att-hol-info">
                      <div className="att-hol-title">
                        <b>{h.name}</b>
                        <span className={`att-hol-scope ${h.location === 'All' ? 'all' : 'site'}`}>
                          {h.location === 'All' ? 'All Locations' : h.location}
                        </span>
                      </div>
                      <span className="sub">{h.date}</span>
                    </div>
                    <button
                      className="att-hol-rm"
                      type="button"
                      onClick={() => onRemoveHoliday(h)}
                    >
                      Remove
                    </button>
                  </div>
                );
              })}
              {sortedHolidays.length === 0 && (
                <div className="sub" style={{ textAlign: 'center', padding: 16 }}>
                  No holidays configured yet. Add a scheduled holiday above.
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Attendance Correction Modal */}
      {showCorrect && canCorrectAttendance && (
        <div
          className="ov"
          onClick={(e) => e.target === e.currentTarget && setShowCorrect(false)}
        >
          <div className="md">
            <h3>Correct attendance</h3>
            <div className="sub">
              {activeEmp.name} · {activeDay}
            </div>
            <div className="row">
              <div>
                <label>Clock in</label>
                <input
                  type="time"
                  value={corrIn}
                  onChange={(e) => setCorrIn(e.target.value)}
                />
              </div>
              <div>
                <label>Clock out</label>
                <input
                  type="time"
                  value={corrOut}
                  onChange={(e) => setCorrOut(e.target.value)}
                />
              </div>
            </div>
            <label>Reason (required, logged with approver)</label>
            <input
              placeholder="e.g. Forgot to clock out after Plant 1 shift"
              value={corrReason}
              onChange={(e) => {
                setCorrReason(e.target.value);
                setCorrErr('');
              }}
            />
            {corrErr && <div className="er">{corrErr}</div>}
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 18 }}>
              <button
                className="btn g"
                type="button"
                onClick={() => setShowCorrect(false)}
              >
                Cancel
              </button>
              <button
                className="btn"
                type="button"
                disabled={busy}
                onClick={handleSaveCorrection}
              >
                Save correction
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Calendar Sticky-Note To-Do Modal */}
      {todoModalDate &&
        isViewingOwnCalendar &&
        createPortal(
          <div
            className="ov"
            style={{ zIndex: 130 }}
            role="dialog"
            aria-modal="true"
            aria-labelledby="td-modal-title"
            onClick={(e) => {
              if (e.target === e.currentTarget) setTodoModalDate(null);
            }}
          >
            <div className="md td-modal">
              <div className="td-hd">
                <div>
                  <h3 id="td-modal-title" className="td-title">
                    Sticky-note to-do list
                  </h3>
                  <div className="td-sub">
                    {todoModalDate} · {DAY_NAMES[new Date(`${todoModalDate}T00:00:00`).getDay()]}
                  </div>
                </div>
                <button
                  type="button"
                  className="al-icon-close"
                  aria-label="Close to-do list"
                  onClick={() => setTodoModalDate(null)}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M18 6 6 18M6 6l12 12" />
                  </svg>
                </button>
              </div>

              <div className="td-controls">
                <div className="td-date-wrap">
                  <label htmlFor="td-date-input">Date</label>
                  <input
                    id="td-date-input"
                    type="date"
                    value={todoModalDate}
                    onChange={(e) => {
                      const nextDate = e.target.value;
                      if (nextDate) {
                        setTodoModalDate(nextDate);
                        setSelectedDay(nextDate);
                        if (nextDate.slice(0, 7) !== month) {
                          setMonth(nextDate.slice(0, 7));
                        }
                        setEditingTodoId(null);
                      }
                    }}
                  />
                </div>
                <div className="td-color-wrap">
                  <label>Sticky-note color</label>
                  <div className="td-swatches" role="radiogroup" aria-label="Sticky-note color">
                    {STICKY_COLORS.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        className={`td-swatch st-${c.id}${todoColor === c.id ? ' on' : ''}`}
                        aria-label={c.label}
                        aria-checked={todoColor === c.id}
                        role="radio"
                        title={c.label}
                        onClick={() => setTodoColor(c.id)}
                      />
                    ))}
                  </div>
                </div>
              </div>

              <form className="td-form" onSubmit={handleAddTodo}>
                <input
                  ref={todoInputRef}
                  type="text"
                  maxLength={240}
                  placeholder="Write a to-do item and press Enter..."
                  value={todoDraft}
                  onChange={(e) => {
                    setTodoDraft(e.target.value);
                    if (todoErr) setTodoErr('');
                  }}
                />
                <button className="btn" type="submit" disabled={todoBusy}>
                  Add
                </button>
              </form>
              {todoErr && <div className="er" style={{ marginTop: 8 }}>{todoErr}</div>}

              <div className={`td-pad st-${todoColor}`}>
                {modalDayTodos.length === 0 ? (
                  <div className="td-empty">
                    No to-do items pinned to {todoModalDate} yet. Add one above to place a sticky note on this date card.
                  </div>
                ) : (
                  <div className="td-list">
                    {modalDayTodos.map((item) => {
                      const isEditing = editingTodoId === item.todoId;
                      return (
                        <div
                          key={item.todoId}
                          className={`td-item${item.done ? ' done' : ''}`}
                        >
                          <input
                            type="checkbox"
                            className="td-chk"
                            checked={item.done}
                            disabled={todoBusy}
                            aria-label={`Mark "${item.text}" as ${item.done ? 'incomplete' : 'complete'}`}
                            onChange={() => handleToggleTodo(item)}
                          />
                          {isEditing ? (
                            <div className="td-edit-row">
                              <input
                                type="text"
                                maxLength={240}
                                value={editingTodoText}
                                autoFocus
                                onChange={(e) => setEditingTodoText(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    void handleSaveEditTodo(item);
                                  } else if (e.key === 'Escape') {
                                    setEditingTodoId(null);
                                  }
                                }}
                              />
                              <button
                                type="button"
                                className="td-mini-btn save"
                                disabled={todoBusy}
                                onClick={() => handleSaveEditTodo(item)}
                              >
                                Save
                              </button>
                              <button
                                type="button"
                                className="td-mini-btn"
                                onClick={() => setEditingTodoId(null)}
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <>
                              <span
                                className="td-item-text"
                                onDoubleClick={() => {
                                  setEditingTodoId(item.todoId);
                                  setEditingTodoText(item.text);
                                }}
                              >
                                {item.text}
                              </span>
                              <div className="td-item-acts">
                                <button
                                  type="button"
                                  className="td-mini-btn"
                                  onClick={() => {
                                    setEditingTodoId(item.todoId);
                                    setEditingTodoText(item.text);
                                  }}
                                >
                                  Edit
                                </button>
                                <button
                                  type="button"
                                  className="td-mini-btn danger"
                                  disabled={todoBusy}
                                  onClick={() => handleDeleteTodo(item.todoId)}
                                >
                                  Delete
                                </button>
                              </div>
                            </>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="td-foot">
                <span>
                  {modalDayTodos.length > 0
                    ? `${modalDayTodos.filter((t) => t.done).length} of ${modalDayTodos.length} completed`
                    : 'Tip: double-click any date card anytime'}
                </span>
                <button
                  type="button"
                  className="btn g"
                  style={{ padding: '7px 14px', fontSize: 13 }}
                  onClick={() => setTodoModalDate(null)}
                >
                  Done
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};
