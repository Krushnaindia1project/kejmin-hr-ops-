import type * as XLSXTypes from 'xlsx';
import {
  AttendanceRecord,
  AttendanceSettings,
  DAY_NAMES,
  DirectoryEntry,
  Holiday,
  TaskDoc,
  WEIGHTS,
} from '../types';
import {
  addDaysToDateStr,
  calcAttendanceStats,
  calcBreakMins,
  calcDayStatus,
  calcWorkedHours,
  findHoliday,
  isWorkingDay,
  localDateStr,
  nowTimeStr,
  round1,
  todayStr,
  toMins,
} from './crypto';

const autoSizeSheet = (ws: XLSXTypes.WorkSheet, aoa: Array<Array<string | number>>) => {
  const colWidths: number[] = [];
  aoa.forEach((row, rIdx) => {
    if (rIdx <= 1) return;
    row.forEach((cell, cIdx) => {
      const len = String(cell ?? '').length;
      colWidths[cIdx] = Math.max(colWidths[cIdx] || 10, Math.min(len + 3, 46));
    });
  });
  ws['!cols'] = colWidths.map((wch) => ({ wch }));
};

const buildTableSheet = (
  XLSX: typeof XLSXTypes,
  bannerTitle: string,
  filterLine: string,
  headers: string[],
  rows: Array<Array<string | number>>,
  emptyMessage: string,
  totalRow?: Array<string | number>
): XLSXTypes.WorkSheet => {
  const aoa: Array<Array<string | number>> = [
    [bannerTitle],
    [filterLine],
    [],
    headers,
    ...(rows.length ? rows : [[emptyMessage]]),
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

const triggerWorkbookDownload = (XLSX: typeof XLSXTypes, wb: XLSXTypes.WorkBook, filename: string) => {
  const wbOut = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
  const blob = new Blob([wbOut], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 15_000);
};

const slugify = (val: string) =>
  val
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 28) || 'All';

export interface TaskReportExportFilters {
  empFilter: string;
  fromDate: string;
  toDate: string;
  branchFilter: string;
  locFilter: string;
  impFilter: string;
  statusTabLabel: string;
  search: string;
}

export function getTaskStageRoleForEmployee(t: TaskDoc, empName: string): string {
  const closed = t.stage >= t.path.length || t.status === 'closed';
  const stageIdx = t.path.indexOf(empName);
  const isCreator = t.createdBy === empName;
  if (stageIdx === -1) {
    return isCreator ? 'Creator' : '-';
  }
  if (closed) {
    return isCreator ? `Creator & Stage ${stageIdx + 1} (Signed off)` : `Stage ${stageIdx + 1} (Signed off)`;
  }
  if (stageIdx < t.stage) {
    return `Stage ${stageIdx + 1} (Signed off)`;
  }
  if (stageIdx === t.stage) {
    return `Stage ${stageIdx + 1} (Waiting on employee)`;
  }
  return `Stage ${stageIdx + 1} (Queued)`;
}

export async function downloadTaskReportExcel(params: {
  tasks: TaskDoc[];
  directory: DirectoryEntry[];
  actor: DirectoryEntry;
  filters: TaskReportExportFilters;
}): Promise<{ taskCount: number; filename: string }> {
  const XLSX = await import('xlsx');
  const { tasks, directory, actor, filters } = params;
  const td = todayStr();
  const nowHm = nowTimeStr();
  const generatedAt = `${td} ${nowHm}`;

  const dirByName: Record<string, DirectoryEntry> = {};
  directory.forEach((d) => {
    dirByName[d.name] = d;
  });

  const isClosed = (t: TaskDoc) => t.stage >= t.path.length || t.status === 'closed';
  const isOverdue = (t: TaskDoc) =>
    !isClosed(t) && (t.dueAt < td || (t.dueAt === td && Boolean(t.dueTime) && nowHm > (t.dueTime || '')));
  const isFutureDaily = (t: TaskDoc) => !isClosed(t) && t.repeatMode === 'daily' && t.dueAt > td;

  const getStatusLabel = (t: TaskDoc) => {
    if (isClosed(t)) return 'Completed';
    if (isOverdue(t)) return 'Overdue';
    if (t.dueAt === td) return 'Due Today';
    if (isFutureDaily(t)) return 'Scheduled Daily';
    return 'In Progress';
  };

  const getOverdueDays = (t: TaskDoc) => {
    if (!isOverdue(t)) return 0;
    const diff = Math.round(
      (new Date(`${td}T00:00:00Z`).getTime() - new Date(`${t.dueAt}T00:00:00Z`).getTime()) / 864e5
    );
    return Math.max(0, diff);
  };

  const statusRank = (t: TaskDoc) => (isOverdue(t) ? 0 : !isClosed(t) ? 1 : 2);
  const priorityRank: Record<string, number> = { High: 0, Medium: 1, Low: 2 };

  const orderedTasks = [...tasks].sort(
    (a, b) =>
      statusRank(a) - statusRank(b) ||
      a.dueAt.localeCompare(b.dueAt) ||
      (priorityRank[a.priority] ?? 2) - (priorityRank[b.priority] ?? 2) ||
      a.title.localeCompare(b.title)
  );

  const dateRangeLabel =
    filters.fromDate && filters.toDate
      ? `${filters.fromDate} to ${filters.toDate}`
      : filters.fromDate
        ? `From ${filters.fromDate}`
        : filters.toDate
          ? `Up to ${filters.toDate}`
          : 'All Dates';

  const filterLine = [
    `Employee: ${filters.empFilter === 'All' ? 'All Employees' : filters.empFilter}`,
    `Period: ${dateRangeLabel}`,
    `Branch: ${filters.branchFilter}`,
    `Location: ${filters.locFilter}`,
    `Priority: ${filters.impFilter}`,
    `Status Tab: ${filters.statusTabLabel}`,
    ...(filters.search.trim() ? [`Search: "${filters.search.trim()}"`] : []),
    `Generated: ${generatedAt} by ${actor.name}`,
  ].join('  |  ');

  const wb = XLSX.utils.book_new();

  // ===== Sheet 1: Task Summary =====
  const totalCount = orderedTasks.length;
  const doneCount = orderedTasks.filter(isClosed).length;
  const overdueCount = orderedTasks.filter(isOverdue).length;
  const inProgCount = totalCount - doneCount - overdueCount;
  const completionPct = totalCount ? Math.round((doneCount / totalCount) * 100) : 0;
  const totalPoints = orderedTasks.reduce((s, t) => s + (WEIGHTS[t.priority] || 0), 0);
  const totalProofs = orderedTasks.reduce((s, t) => s + (t.proofs?.length || 0), 0);

  const priorityRows = (['High', 'Medium', 'Low'] as const).map((pri) => {
    const group = orderedTasks.filter((t) => t.priority === pri);
    return [
      `${pri} (${WEIGHTS[pri]} pt)`,
      group.length,
      group.filter(isClosed).length,
      group.filter((t) => !isClosed(t) && !isOverdue(t)).length,
      group.filter(isOverdue).length,
      group.length * WEIGHTS[pri],
    ];
  });

  const branchNames = Array.from(new Set(orderedTasks.map((t) => t.branch))).sort();
  const branchRows = branchNames.map((b) => {
    const list = orderedTasks.filter((t) => t.branch === b);
    const dn = list.filter(isClosed).length;
    const ov = list.filter(isOverdue).length;
    const ip = list.length - dn - ov;
    return [b, list.length, dn, ip, ov, `${list.length ? Math.round((dn / list.length) * 100) : 0}%`];
  });

  const summaryAoa: Array<Array<string | number>> = [
    ['KEJMIN OPS — COMPLETE TASK REPORT SUMMARY'],
    [`Generated On: ${generatedAt}  |  Generated By: ${actor.name} (${actor.role})`],
    [],
    ['1. APPLIED SELECTION & FILTERS', 'VALUE'],
    ['Employee', filters.empFilter === 'All' ? 'All Employees' : filters.empFilter],
    ['From Date', filters.fromDate || 'All (No start bound)'],
    ['To Date', filters.toDate || 'All (No end bound)'],
    ['Branch', filters.branchFilter],
    ['Location', filters.locFilter],
    ['Importance', filters.impFilter],
    ['Status Tab', filters.statusTabLabel],
    ['Search Query', filters.search.trim() || '-'],
    [],
    ['2. OVERALL TASK METRICS', 'VALUE'],
    ['Total Tasks Matched', totalCount],
    ['Completed Tasks', doneCount],
    ['In Progress Tasks', inProgCount],
    ['Overdue Tasks', overdueCount],
    ['Completion Rate', `${completionPct}%`],
    ['Total Weighted Points', totalPoints],
    ['Total Proofs Attached', totalProofs],
    [],
    ['3. PRIORITY BREAKDOWN', 'Total Tasks', 'Completed', 'In Progress', 'Overdue', 'Weighted Points'],
    ...priorityRows,
    [],
    ['4. BRANCH BREAKDOWN', 'Total Tasks', 'Completed', 'In Progress', 'Overdue', 'Completion %'],
    ...(branchRows.length ? branchRows : [['No tasks matched selection', 0, 0, 0, 0, '0%']]),
  ];
  const summaryWs = XLSX.utils.aoa_to_sheet(summaryAoa);
  summaryWs['!cols'] = [
    { wch: 30 },
    { wch: 24 },
    { wch: 14 },
    { wch: 14 },
    { wch: 14 },
    { wch: 18 },
  ];
  XLSX.utils.book_append_sheet(wb, summaryWs, '1. Task Summary');

  // ===== Sheet 2: Complete Task Report =====
  const hasEmpFilter = filters.empFilter !== 'All';
  const taskHeaders = [
    'Sr. No.',
    'Task Title',
    'Branch',
    'Location',
    'Priority',
    'Points Weight',
    'Status',
    'Overdue Days',
    'Due Date',
    'Due Time',
    'Schedule Type',
    'Created Date',
    'Created By',
    'Stage Progress',
    'Completion %',
    'Current Waiting On',
    ...(hasEmpFilter ? [`${filters.empFilter} Involvement`] : []),
    'Full Approval Path',
    'Proofs Count',
    'Proof Files',
    'Last Send-Back Reason',
  ];

  const taskRows = orderedTasks.map((t, idx) => {
    const closed = isClosed(t);
    const pct = t.path.length ? Math.round((Math.min(t.stage, t.path.length) / t.path.length) * 100) : 0;
    const createdDate = t.createdAt ? localDateStr(t.createdAt.toDate()) : '-';
    const waitingOn = closed ? 'All stages signed off' : t.path[t.stage] || '-';
    const stageStr = closed
      ? `${t.path.length}/${t.path.length} (Done)`
      : `Stage ${t.stage + 1} of ${t.path.length}`;

    return [
      idx + 1,
      t.title,
      t.branch,
      t.location,
      t.priority,
      WEIGHTS[t.priority] || 0,
      getStatusLabel(t),
      getOverdueDays(t),
      t.dueAt,
      t.dueTime || '-',
      t.repeatMode === 'daily' ? 'Daily (excl. Sun & holidays)' : 'One-time',
      createdDate,
      t.createdBy || '-',
      stageStr,
      `${pct}%`,
      waitingOn,
      ...(hasEmpFilter ? [getTaskStageRoleForEmployee(t, filters.empFilter)] : []),
      t.path.join(' > '),
      t.proofs?.length || 0,
      t.proofs?.length ? t.proofs.join(', ') : '-',
      t.lastSendBackReason || '-',
    ];
  });

  XLSX.utils.book_append_sheet(
    wb,
    buildTableSheet(
      XLSX,
      'KEJMIN OPS — COMPLETE TASK REPORT',
      filterLine,
      taskHeaders,
      taskRows,
      'No tasks match the selected filters'
    ),
    '2. Complete Task Report'
  );

  // ===== Sheet 3: Stage-by-Stage Breakdown =====
  const stageHeaders = [
    'Sr. No.',
    'Task Title',
    'Branch',
    'Location',
    'Task Status',
    'Due Date',
    'Stage No.',
    'Total Stages',
    'Assigned Employee',
    'User ID',
    'Role',
    'Stage Status',
  ];
  const stageRows: Array<Array<string | number>> = [];
  let stageSr = 0;
  orderedTasks.forEach((t) => {
    const closed = isClosed(t);
    const taskStatus = getStatusLabel(t);
    t.path.forEach((empName, sIdx) => {
      if (hasEmpFilter && empName !== filters.empFilter) return;
      stageSr++;
      const info = dirByName[empName];
      const stageStatus =
        closed || sIdx < t.stage
          ? 'Completed'
          : sIdx === t.stage
            ? 'Current (Waiting)'
            : 'Queued';
      stageRows.push([
        stageSr,
        t.title,
        t.branch,
        t.location,
        taskStatus,
        t.dueAt,
        sIdx + 1,
        t.path.length,
        empName,
        info?.empId || '-',
        info?.role || '-',
        stageStatus,
      ]);
    });
  });

  XLSX.utils.book_append_sheet(
    wb,
    buildTableSheet(
      XLSX,
      'KEJMIN OPS — TASK STAGE BREAKDOWN',
      filterLine,
      stageHeaders,
      stageRows,
      'No stage records match the selected filters'
    ),
    '3. Stage Breakdown'
  );

  const empSlug = filters.empFilter === 'All' ? 'All' : slugify(filters.empFilter);
  const dateSlug =
    filters.fromDate && filters.toDate
      ? `${filters.fromDate}_to_${filters.toDate}`
      : filters.fromDate
        ? `From_${filters.fromDate}`
        : filters.toDate
          ? `To_${filters.toDate}`
          : td;
  const filename = `KEJMIN_Task_Report_${empSlug}_${dateSlug}.xlsx`;
  triggerWorkbookDownload(XLSX, wb, filename);

  return { taskCount: orderedTasks.length, filename };
}

export async function downloadTeamAttendanceExcel(params: {
  employees: DirectoryEntry[];
  attendance: AttendanceRecord[];
  holidays: Holiday[];
  settings: AttendanceSettings;
  fromDate: string;
  toDate: string;
  actor: DirectoryEntry;
  empFilterLabel: string;
}): Promise<{ empCount: number; dayCount: number; from: string; to: string; filename: string }> {
  const XLSX = await import('xlsx');
  const { employees, attendance, holidays, settings, actor, empFilterLabel } = params;
  const td = todayStr();

  const effectiveTo = params.toDate || td;
  const effectiveFrom =
    params.fromDate ||
    (effectiveTo.slice(0, 7) === td.slice(0, 7)
      ? `${td.slice(0, 7)}-01`
      : `${effectiveTo.slice(0, 7)}-01`);

  const safeFrom = effectiveFrom <= effectiveTo ? effectiveFrom : effectiveTo;
  const safeTo = effectiveFrom <= effectiveTo ? effectiveTo : effectiveFrom;

  const dates: string[] = [];
  let cursor = safeFrom;
  for (let i = 0; i < 366; i++) {
    dates.push(cursor);
    if (cursor === safeTo) break;
    cursor = addDaysToDateStr(cursor, 1);
  }

  const recordsByEmpAndDate: Record<string, Record<string, AttendanceRecord>> = {};
  attendance.forEach((r) => {
    if (!recordsByEmpAndDate[r.employeeName]) recordsByEmpAndDate[r.employeeName] = {};
    recordsByEmpAndDate[r.employeeName][r.date] = r;
  });

  const sortedEmps = [...employees].sort((a, b) => a.name.localeCompare(b.name));
  const shiftHours = Math.max(1, (toMins(settings.en) - toMins(settings.st)) / 60);

  const summaries = sortedEmps.map((emp) => {
    const empMap = recordsByEmpAndDate[emp.name] || {};
    const stats = calcAttendanceStats(
      empMap,
      emp.joinedAt,
      emp.location,
      safeFrom,
      safeTo,
      settings,
      holidays
    );
    let halfDays = 0;
    let offDays = 0;
    dates.forEach((date) => {
      const rec = empMap[date];
      const st = calcDayStatus(rec, date, emp.joinedAt, emp.location, settings, holidays);
      if (st === 'Half day') halfDays++;
      else if (st === 'Holiday' || st === 'Weekly off') offDays++;
    });
    return { emp, ...stats, halfDays, offDays };
  });

  const dailyRows: Array<Array<string | number>> = [];
  dates.forEach((date) => {
    const dayName = DAY_NAMES[new Date(`${date}T00:00:00`).getDay()] || '';
    sortedEmps.forEach((emp) => {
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
      const overtimeHours = rec?.out
        ? round1(workingDay ? Math.max(0, calcWorkedHours(rec) - shiftHours) : calcWorkedHours(rec))
        : 0;

      const noteParts: string[] = [];
      if (hol) noteParts.push(`Holiday: ${hol.name}`);
      if (rec?.note) noteParts.push(rec.note);

      dailyRows.push([
        date,
        dayName,
        emp.name,
        emp.empId,
        emp.role,
        emp.branch,
        emp.location,
        status,
        rec?.in || '-',
        rec?.out || '-',
        breaks.length ? breaks.join(', ') : '-',
        breakMins,
        rec?.out ? workedHours : 0,
        rec?.out ? overtimeHours : 0,
        noteParts.join(' · ') || '-',
        rec?.correctedBy || '-',
      ]);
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

  const generatedAt = `${td} ${nowTimeStr()}`;
  const filterLine = `Period: ${safeFrom} to ${safeTo}  |  Employee: ${empFilterLabel}  |  Generated: ${generatedAt}  |  By: ${actor.name}`;

  const wb = XLSX.utils.book_new();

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
  const summaryRows = summaries.map((s, idx) => [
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
  const avgPct = summaries.length
    ? Math.round(summaries.reduce((acc, s) => acc + s.pct, 0) / summaries.length)
    : 0;
  const summaryTotalRow =
    summaries.length > 1
      ? [
          '',
          'TOTAL / AVERAGE',
          '',
          `${summaries.length} employees`,
          '',
          '',
          '',
          totals.workingDays,
          round1(totals.presentDays),
          totals.lateMarks,
          totals.halfDays,
          totals.absentDays,
          totals.offDays,
          `${avgPct}%`,
          round1(totals.totalHours),
          round1(totals.overtimeHours),
        ]
      : undefined;

  XLSX.utils.book_append_sheet(
    wb,
    buildTableSheet(
      XLSX,
      'KEJMIN OPS — TEAM ATTENDANCE SUMMARY',
      filterLine,
      summaryHeaders,
      summaryRows,
      'No attendance records for the selected filters',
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

  XLSX.utils.book_append_sheet(
    wb,
    buildTableSheet(
      XLSX,
      'KEJMIN OPS — COMPLETE DAILY ATTENDANCE LOG',
      filterLine,
      dailyHeaders,
      dailyRows,
      'No attendance records for the selected filters'
    ),
    'Daily Attendance'
  );

  const empSlug = sortedEmps.length === 1 ? slugify(sortedEmps[0].name) : 'All';
  const filename = `KEJMIN_Attendance_${empSlug}_${safeFrom}_to_${safeTo}.xlsx`;
  triggerWorkbookDownload(XLSX, wb, filename);

  return {
    empCount: sortedEmps.length,
    dayCount: dates.length,
    from: safeFrom,
    to: safeTo,
    filename,
  };
}
