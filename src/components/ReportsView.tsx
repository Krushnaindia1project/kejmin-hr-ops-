import React, { useMemo, useState } from 'react';
import type { WorkSheet } from 'xlsx';
import {
  AttendanceRecord,
  AttendanceSettings,
  AuditLogEntry,
  DirectoryEntry,
  Holiday,
  ScoreEvent,
  TaskDoc,
  ViewId,
} from '../types';
import { exportStyledKejminReport } from '../utils/excelExporter';
import {
  calcAttendanceStats,
  calcBreakMins,
  calcDayStatus,
  calcWorkedHours,
  dayOffset,
  initialsOf,
  localDateStr,
  nowTimeStr,
  pad,
  round1,
  todayStr,
} from '../utils/crypto';

interface ReportsViewProps {
  me: DirectoryEntry;
  canSeeAll: boolean;
  canExportReports: boolean;
  directory: DirectoryEntry[];
  branches: string[];
  locations: string[];
  myTasks: TaskDoc[];
  scoreEvents: ScoreEvent[];
  attendance: AttendanceRecord[];
  holidays: Holiday[];
  settings: AttendanceSettings;
  auditLogs: AuditLogEntry[];
  onNavigate?: (view: ViewId) => void;
  onExportCsv: (meta: string) => void;
  onPrint: () => void;
}

export const ReportsView: React.FC<ReportsViewProps> = ({
  me,
  canSeeAll,
  canExportReports,
  directory,
  branches,
  locations,
  myTasks,
  scoreEvents,
  attendance,
  holidays,
  settings,
  onNavigate,
  onExportCsv,
  onPrint,
}) => {
  const [fromDate, setFromDate] = useState(() => dayOffset(90));
  const [toDate, setToDate] = useState(() => dayOffset(0));
  const [branchFilter, setBranchFilter] = useState('All');
  const [locFilter, setLocFilter] = useState('All');
  const [empFilter, setEmpFilter] = useState('All');
  const [viewBy, setViewBy] = useState<'Overall' | 'Employee wise' | 'Team wise' | 'Role wise'>('Overall');
  const [selectVal, setSelectVal] = useState('All');

  const td = todayStr();

  const empNames = useMemo(
    () =>
      canSeeAll
        ? Array.from(new Set(directory.map((d) => d.name)))
        : [me.name],
    [directory, canSeeAll, me.name]
  );
  const roleNames = useMemo(() => Array.from(new Set(directory.map((d) => d.role))), [directory]);
  const dirByName = useMemo(() => {
    const m: Record<string, DirectoryEntry> = {};
    directory.forEach((d) => (m[d.name] = d));
    return m;
  }, [directory]);
  const locByName = useMemo(() => {
    const m: Record<string, string> = {};
    directory.forEach((d) => (m[d.name] = d.location));
    return m;
  }, [directory]);
  const roleByName = useMemo(() => {
    const m: Record<string, string> = {};
    directory.forEach((d) => (m[d.name] = d.role));
    return m;
  }, [directory]);
  const branchByName = useMemo(() => {
    const m: Record<string, string> = {};
    directory.forEach((d) => (m[d.name] = d.branch));
    return m;
  }, [directory]);
  const taskById = useMemo(() => {
    const m: Record<string, TaskDoc> = {};
    myTasks.forEach((t) => (m[t.taskId] = t));
    return m;
  }, [myTasks]);

  const attByEmp = useMemo(() => {
    const map: Record<string, Record<string, AttendanceRecord>> = {};
    attendance.forEach((r) => {
      if (!map[r.employeeName]) map[r.employeeName] = {};
      map[r.employeeName][r.date] = r;
    });
    return map;
  }, [attendance]);

  const selectOptions = useMemo(() => {
    if (viewBy === 'Overall') return ['All'];
    if (viewBy === 'Employee wise') return ['All', ...empNames];
    if (viewBy === 'Team wise') return ['All', ...locations];
    return ['All', ...roleNames];
  }, [viewBy, empNames, locations, roleNames]);

  const inView = (name: string) => {
    if (viewBy === 'Overall' || selectVal === 'All') return true;
    if (viewBy === 'Employee wise') return name === selectVal;
    if (viewBy === 'Team wise') return locByName[name] === selectVal;
    return roleByName[name] === selectVal;
  };

  const reportData = useMemo(() => {
    const isTaskInDateRange = (t: TaskDoc) => {
      const dueInRange = t.dueAt >= fromDate && t.dueAt <= toDate;
      const createdDate = t.createdAt ? localDateStr(t.createdAt.toDate()) : '';
      const createdInRange = Boolean(createdDate) && createdDate >= fromDate && createdDate <= toDate;
      return dueInRange || createdInRange;
    };

    const tk = myTasks.filter(
      (t) =>
        isTaskInDateRange(t) &&
        (branchFilter === 'All' || t.branch === branchFilter) &&
        (locFilter === 'All' || t.location === locFilter) &&
        (empFilter === 'All' || t.path.includes(empFilter)) &&
        (viewBy === 'Overall' || selectVal === 'All' || t.path.some(inView))
    );

    const baseScores = scoreEvents.filter((ev) => {
      if (!canSeeAll && ev.employeeName !== me.name) return false;
      if (locFilter !== 'All' && locByName[ev.employeeName] !== locFilter) return false;
      if (empFilter !== 'All' && ev.employeeName !== empFilter) return false;
      if (!inView(ev.employeeName)) return false;
      if (branchFilter !== 'All') {
        const linkedTaskBranch = ev.taskId ? taskById[ev.taskId]?.branch : undefined;
        const empBranch = branchByName[ev.employeeName];
        if (linkedTaskBranch) {
          if (linkedTaskBranch !== branchFilter) return false;
        } else if (empBranch !== branchFilter && empBranch !== 'All') {
          return false;
        }
      }
      return true;
    });
    const filteredScores = baseScores.filter((ev) => ev.date >= fromDate && ev.date <= toDate);

    const isTaskClosed = (t: TaskDoc) => t.stage >= t.path.length || t.status === 'closed';
    const isTaskOverdue = (t: TaskDoc) => !isTaskClosed(t) && t.dueAt < td;

    const doneCount = tk.filter(isTaskClosed).length;
    const overdueCount = tk.filter(isTaskOverdue).length;
    const inProgCount = tk.length - doneCount - overdueCount;

    const byEmp: Record<string, number> = {};
    const byLoc: Record<string, number> = {};
    filteredScores.forEach((ev) => {
      byEmp[ev.employeeName] = (byEmp[ev.employeeName] || 0) + ev.points;
      const loc = locByName[ev.employeeName] || 'Other';
      byLoc[loc] = (byLoc[loc] || 0) + ev.points;
    });

    const empRows: Array<[string, number]> = Object.entries(byEmp)
      .map(([n, pts]): [string, number] => [n, round1(pts)])
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const locRows: Array<[string, number]> = Object.entries(byLoc)
      .map(([l, pts]): [string, number] => [l, round1(pts)])
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

    const months = Array.from({ length: 6 }, (_, k) => {
      const d = new Date();
      d.setDate(1);
      d.setMonth(d.getMonth() - (5 - k));
      return d;
    });
    const monthKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
    const trendVals = months.map((d) =>
      round1(
        baseScores
          .filter((ev) => ev.date.slice(0, 7) === monthKey(d))
          .reduce((s, ev) => s + ev.points, 0)
      )
    );
    const trendLabels = months.map((d) => d.toLocaleString('en', { month: 'short' }));
    const totalPts = round1(filteredScores.reduce((s, ev) => s + ev.points, 0));

    const branchDetails = branches
      .filter((b) => branchFilter === 'All' || b === branchFilter)
      .map((b) => {
        const list = tk.filter((t) => t.branch === b);
        const dn = list.filter(isTaskClosed).length;
        const ov = list.filter(isTaskOverdue).length;
        const ip = list.length - dn - ov;
        const pct = list.length ? Math.round((dn / list.length) * 100) : 0;
        return { branch: b, total: list.length, done: dn, inProg: ip, overdue: ov, pct };
      })
      .filter((b) => b.total > 0)
      .sort((a, b) => b.pct - a.pct || b.total - a.total || a.branch.localeCompare(b.branch));

    const branchRows: Array<[string, number]> = branchDetails.map((b) => [b.branch, b.pct]);

    const taskParticipantNames = new Set(tk.flatMap((t) => t.path));
    const scoredEmpNames = new Set(filteredScores.map((ev) => ev.employeeName));

    const visibleEmps = directory.filter(
      (d) =>
        inView(d.name) &&
        (locFilter === 'All' || d.location === locFilter) &&
        (empFilter === 'All' || d.name === empFilter) &&
        (canSeeAll || d.name === me.name) &&
        (branchFilter === 'All' ||
          d.branch === branchFilter ||
          taskParticipantNames.has(d.name) ||
          scoredEmpNames.has(d.name))
    );

    const visibleEmpSet = new Set(visibleEmps.map((d) => d.name));

    const employeeDetails = visibleEmps
      .map((d) => {
        const st = calcAttendanceStats(
          attByEmp[d.name] || {},
          d.joinedAt,
          d.location,
          fromDate,
          toDate,
          settings,
          holidays
        );
        const empTasks = tk.filter((t) => t.path.includes(d.name));
        const empDone = empTasks.filter(isTaskClosed).length;
        const empOverdue = empTasks.filter(isTaskOverdue).length;
        const empOpen = empTasks.length - empDone;
        return {
          emp: d,
          pts: round1(byEmp[d.name] || 0),
          tasksAssigned: empTasks.length,
          tasksDone: empDone,
          tasksOpen: empOpen,
          tasksOverdue: empOverdue,
          stats: st,
        };
      })
      .sort(
        (a, b) =>
          b.pts - a.pts ||
          b.stats.pct - a.stats.pct ||
          a.emp.name.localeCompare(b.emp.name)
      );

    const attRows: Array<[string, number]> = employeeDetails.map((row) => [
      row.emp.name,
      row.stats.pct,
    ]);

    const groupKey = (d: DirectoryEntry) =>
      viewBy === 'Employee wise' ? d.name : viewBy === 'Team wise' ? d.location : d.role;
    const groups = Array.from(new Set(visibleEmps.map(groupKey)));
    const breakdownRows = groups
      .map((g) => {
        const members = visibleEmps.filter((d) => groupKey(d) === g);
        if (!members.length) return null;
        const mNames = new Set(members.map((m) => m.name));
        const pts = round1(
          filteredScores
            .filter((ev) => mNames.has(ev.employeeName))
            .reduce((s, ev) => s + ev.points, 0)
        );
        const tt = tk.filter((t) => t.path.some((p) => mNames.has(p)));
        const dd = tt.filter(isTaskClosed).length;
        const sts = members.map((m) =>
          calcAttendanceStats(
            attByEmp[m.name] || {},
            m.joinedAt,
            m.location,
            fromDate,
            toDate,
            settings,
            holidays
          )
        );
        return {
          group: g,
          members: members.length,
          pts,
          tasks: tt.length,
          done: dd,
          attPct: Math.round(sts.reduce((s, x) => s + x.pct, 0) / members.length),
          hours: round1(sts.reduce((s, x) => s + x.h, 0)),
        };
      })
      .filter(Boolean)
      .sort((a, b) => b!.pts - a!.pts || a!.group.localeCompare(b!.group)) as Array<{
      group: string;
      members: number;
      pts: number;
      tasks: number;
      done: number;
      attPct: number;
      hours: number;
    }>;

    // Properly ordered task details: Overdue -> In Progress -> Completed, then Due Date asc, then High -> Medium -> Low
    const statusOrder = (t: TaskDoc) => (isTaskOverdue(t) ? 0 : !isTaskClosed(t) ? 1 : 2);
    const priorityOrder: Record<string, number> = { High: 0, Medium: 1, Low: 2 };
    const orderedTasks = [...tk].sort(
      (a, b) =>
        statusOrder(a) - statusOrder(b) ||
        a.dueAt.localeCompare(b.dueAt) ||
        (priorityOrder[a.priority] ?? 2) - (priorityOrder[b.priority] ?? 2) ||
        a.title.localeCompare(b.title)
    );

    // Strictly filtered & properly ordered daily attendance records (Date desc, Employee A-Z)
    const orderedAttendance = attendance
      .filter(
        (rec) =>
          rec.date >= fromDate &&
          rec.date <= toDate &&
          visibleEmpSet.has(rec.employeeName)
      )
      .sort(
        (a, b) =>
          b.date.localeCompare(a.date) || a.employeeName.localeCompare(b.employeeName)
      );

    // Strictly filtered & properly ordered score history (Date desc, Employee A-Z)
    const orderedScores = [...filteredScores].sort(
      (a, b) =>
        b.date.localeCompare(a.date) ||
        (b.at?.toMillis() || 0) - (a.at?.toMillis() || 0) ||
        a.employeeName.localeCompare(b.employeeName)
    );

    // Location summary for Excel Sheet 1
    const locSummary = Array.from(new Set(employeeDetails.map((e) => e.emp.location)))
      .map((loc) => {
        const emps = employeeDetails.filter((e) => e.emp.location === loc);
        const pts = round1(emps.reduce((s, e) => s + e.pts, 0));
        const avgAtt = emps.length
          ? Math.round(emps.reduce((s, e) => s + e.stats.pct, 0) / emps.length)
          : 0;
        const hrs = round1(emps.reduce((s, e) => s + e.stats.h, 0));
        return { location: loc, employees: emps.length, pts, avgAtt, hours: hrs };
      })
      .sort((a, b) => b.pts - a.pts || a.location.localeCompare(b.location));

    const scoreVals = empRows.map((r) => r[1]).sort((a, b) => a - b);
    const medianScore = scoreVals.length
      ? scoreVals.length % 2 === 1
        ? scoreVals[Math.floor(scoreVals.length / 2)]
        : round1((scoreVals[scoreVals.length / 2 - 1] + scoreVals[scoreVals.length / 2]) / 2)
      : 0;

    return {
      totalPts,
      completionRate: tk.length ? Math.round((doneCount / tk.length) * 100) : 0,
      overdueCount,
      inProgCount,
      doneCount,
      topPerformer: empRows[0]?.[0] || '-',
      medianScore,
      empRows,
      locRows,
      trendVals,
      trendLabels,
      branchRows,
      branchDetails,
      locSummary,
      attRows,
      breakdownRows,
      tk,
      employeeDetails,
      orderedTasks,
      orderedAttendance,
      orderedScores,
    };
  }, [
    scoreEvents,
    canSeeAll,
    me.name,
    locFilter,
    empFilter,
    locByName,
    branchByName,
    taskById,
    viewBy,
    selectVal,
    fromDate,
    toDate,
    myTasks,
    branchFilter,
    td,
    branches,
    directory,
    attByEmp,
    attendance,
    settings,
    holidays,
    roleByName,
  ]);

  const renderDonut = (slices: Array<[string, number, string]>, unitLabel = 'TOTAL') => {
    const total = slices.reduce((s, p) => s + p[1], 0);
    const denom = total || 1;
    let offset = 25;
    return (
      <div className="rep-donut-wrap">
        <div className="rep-donut-ring">
          <svg viewBox="0 0 42 42" className="rep-donut-svg" aria-hidden="true">
            <circle
              cx="21"
              cy="21"
              r="15.9155"
              fill="none"
              stroke="rgba(148,163,184,.2)"
              strokeWidth="5"
            />
            {slices.map(([label, val, color]) => {
              const pct = (val / denom) * 100;
              if (pct <= 0) return null;
              const el = (
                <circle
                  key={label}
                  cx="21"
                  cy="21"
                  r="15.9155"
                  fill="none"
                  stroke={color}
                  strokeWidth="5"
                  strokeDasharray={`${pct} ${100 - pct}`}
                  strokeDashoffset={offset}
                />
              );
              offset -= pct;
              return el;
            })}
          </svg>
          <div className="rep-donut-center-txt">
            <span className="rep-donut-val">{total}</span>
            <span className="rep-donut-lbl">{unitLabel}</span>
          </div>
        </div>
        <div className="rep-donut-lgd">
          {slices.map(([label, val, color]) => (
            <div key={label} className="rep-donut-row">
              <span className="rep-donut-dot" style={{ background: color }} />
              <span className="rep-donut-name">{label}</span>
              <b className="rep-donut-num">{val}</b>
            </div>
          ))}
        </div>
      </div>
    );
  };

  const renderTrendLine = (vals: number[], labels: string[]) => {
    const w = 580;
    const h = 136;
    const padL = 32;
    const padR = 24;
    const padT = 26;
    const padB = 24;
    const maxVal = Math.max(...vals, 5);
    const ticks = [0, Math.round(maxVal * 0.33), Math.round(maxVal * 0.66), Math.ceil(maxVal)];
    const x = (i: number) =>
      padL + (i * (w - padL - padR)) / Math.max(1, vals.length - 1);
    const y = (q: number) =>
      h - padB - (Math.max(0, q) / maxVal) * (h - padT - padB);
    const pts = vals.map((q, i) => `${x(i)},${y(q)}`).join(' ');
    const areaPts = `${padL},${h - padB} ${pts} ${x(Math.max(0, vals.length - 1))},${h - padB}`;
    const peakIdx = vals.reduce((best, val, idx) => (val >= vals[best] ? idx : best), 0);
    return (
      <svg viewBox={`0 0 ${w} ${h}`} width="100%" className="rep-trend-svg">
        <defs>
          <linearGradient id="repAreaGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#2563EB" stopOpacity="0.22" />
            <stop offset="100%" stopColor="#2563EB" stopOpacity="0.01" />
          </linearGradient>
        </defs>
        {ticks.map((tkVal, idx) => {
          const yy = y(tkVal);
          return (
            <g key={idx}>
              <line
                x1={padL}
                y1={yy}
                x2={w - padR}
                y2={yy}
                stroke="rgba(148,163,184,.25)"
                strokeDasharray={idx === 0 ? undefined : '3 3'}
              />
              <text x={padL - 8} y={yy + 3} textAnchor="end" className="rep-axis-txt">
                {tkVal}
              </text>
            </g>
          );
        })}
        <polygon points={areaPts} fill="url(#repAreaGrad)" />
        <polyline
          className="rep-trend-line"
          points={pts}
          fill="none"
          stroke="#2563EB"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {vals.map((q, i) => {
          const cx = x(i);
          const cy = y(q);
          const isPeak = i === peakIdx && q > 0;
          return (
            <g key={labels[i]}>
              <circle
                className={`rep-trend-dot${isPeak ? ' is-peak' : ''}`}
                cx={cx}
                cy={cy}
                r={isPeak ? 5 : 3.5}
                fill={isPeak ? '#2563EB' : '#FFFFFF'}
                stroke="#2563EB"
                strokeWidth="2.2"
              />
              {isPeak && (
                <g transform={`translate(${Math.min(w - 46, Math.max(26, cx - 20))}, ${Math.max(4, cy - 26)})`}>
                  <rect className="rep-peak-box" width="40" height="19" rx="5" fill="#0F296D" />
                  <text
                    x="20"
                    y="13"
                    textAnchor="middle"
                    className="rep-peak-val"
                  >
                    {q}
                  </text>
                </g>
              )}
              <text x={cx} y={h - 8} textAnchor="middle" className="rep-axis-txt">
                {labels[i]}
              </text>
            </g>
          );
        })}
      </svg>
    );
  };

  const defaultFrom = useMemo(() => dayOffset(90), []);
  const defaultTo = useMemo(() => dayOffset(0), []);
  const monthStart = useMemo(() => `${td.slice(0, 7)}-01`, [td]);
  const yearStart = useMemo(() => `${td.slice(0, 4)}-01-01`, [td]);

  const activePreset = useMemo(() => {
    if (toDate !== td) return '';
    if (fromDate === dayOffset(7)) return '7d';
    if (fromDate === dayOffset(30)) return '30d';
    if (fromDate === dayOffset(90)) return '90d';
    if (fromDate === monthStart) return 'mtd';
    if (fromDate === yearStart) return 'ytd';
    return '';
  }, [fromDate, toDate, td, monthStart, yearStart]);

  const applyPreset = (preset: '7d' | '30d' | '90d' | 'mtd' | 'ytd') => {
    setToDate(td);
    if (preset === '7d') setFromDate(dayOffset(7));
    else if (preset === '30d') setFromDate(dayOffset(30));
    else if (preset === '90d') setFromDate(dayOffset(90));
    else if (preset === 'mtd') setFromDate(monthStart);
    else setFromDate(yearStart);
  };

  const hasCustomFilters =
    fromDate !== defaultFrom ||
    toDate !== defaultTo ||
    branchFilter !== 'All' ||
    locFilter !== 'All' ||
    empFilter !== 'All' ||
    viewBy !== 'Overall' ||
    selectVal !== 'All';

  const handleResetFilters = () => {
    setFromDate(defaultFrom);
    setToDate(defaultTo);
    setBranchFilter('All');
    setLocFilter('All');
    setEmpFilter('All');
    setViewBy('Overall');
    setSelectVal('All');
  };

  const selectLabel =
    viewBy === 'Employee wise'
      ? 'Select employee'
      : viewBy === 'Team wise'
        ? 'Select location'
        : viewBy === 'Role wise'
          ? 'Select role'
          : 'Detail filter';

  const handleExport = async () => {
    if (!canExportReports) return;
    const XLSX = await import('xlsx');
    const wb = XLSX.utils.book_new();
    const generatedAt = `${td} ${nowTimeStr()}`;
    const filterSummary = [
      `Date: ${fromDate} to ${toDate}`,
      `Branch: ${branchFilter}`,
      `Location: ${locFilter}`,
      `Employee: ${empFilter}`,
      `View: ${viewBy}${viewBy !== 'Overall' ? ` (${selectVal})` : ''}`,
    ].join('  |  ');

    const autoSizeSheet = (ws: WorkSheet, aoa: Array<Array<string | number>>, maxColWidth = 48) => {
      const colWidths: number[] = [];
      aoa.forEach((row, rIdx) => {
        if (rIdx <= 2) return;
        row.forEach((cell, cIdx) => {
          const len = String(cell ?? '').length;
          colWidths[cIdx] = Math.max(colWidths[cIdx] || 12, Math.min(len + 4, maxColWidth));
        });
      });
      ws['!cols'] = colWidths.map((wch) => ({ wch }));
      ws['!views'] = [{ showGridLines: true }];
    };

    const buildDataSheet = (
      bannerTitle: string,
      headers: string[],
      dataRows: Array<Array<string | number>>,
      totalRow?: Array<string | number>
    ) => {
      const aoa: Array<Array<string | number>> = [
        [bannerTitle],
        [`Generated On: ${generatedAt}  |  Generated By: ${me.name} (${me.role})`],
        [`Filters Applied: ${filterSummary}`],
        [],
        headers,
        ...(dataRows.length ? dataRows : [['No matching records for the selected filters']]),
        ...(totalRow && dataRows.length ? [totalRow] : []),
      ];
      const ws = XLSX.utils.aoa_to_sheet(aoa);
      autoSizeSheet(ws, aoa);

      const numRows = aoa.length;
      for (let R = 0; R < numRows; ++R) {
        for (let C = 0; C < headers.length; ++C) {
          const cellRef = XLSX.utils.encode_cell({ r: R, c: C });
          if (!ws[cellRef]) continue;
          if (!ws[cellRef].s) ws[cellRef].s = {};

          if (R === 0) {
            ws[cellRef].s = {
              font: { name: 'Arial', sz: 14, bold: true, color: { rgb: '1E3A8A' } },
              alignment: { horizontal: 'left', vertical: 'center' },
            };
          } else if (R === 1 || R === 2) {
            ws[cellRef].s = {
              font: { name: 'Arial', sz: 10, italic: true, color: { rgb: '556987' } },
              alignment: { horizontal: 'left', vertical: 'center' },
            };
          } else if (R === 4) {
            ws[cellRef].s = {
              font: { name: 'Arial', sz: 11, bold: true, color: { rgb: 'FFFFFF' } },
              fill: { fgColor: { rgb: '1E3A8A' } },
              alignment: { horizontal: C === 0 ? 'center' : 'left', vertical: 'center' },
              border: {
                top: { style: 'medium', color: { rgb: '172554' } },
                bottom: { style: 'medium', color: { rgb: '172554' } },
                left: { style: 'thin', color: { rgb: 'CBD5E1' } },
                right: { style: 'thin', color: { rgb: 'CBD5E1' } },
              },
            };
          } else if (totalRow && dataRows.length && R === numRows - 1) {
            ws[cellRef].s = {
              font: { name: 'Arial', sz: 11, bold: true, color: { rgb: '0F172A' } },
              fill: { fgColor: { rgb: 'EFF6FF' } },
              alignment: { horizontal: C === 0 || C === 1 ? 'left' : 'right', vertical: 'center' },
              border: {
                top: { style: 'thin', color: { rgb: '93C5FD' } },
                bottom: { style: 'medium', color: { rgb: '1E3A8A' } },
                left: { style: 'thin', color: { rgb: 'CBD5E1' } },
                right: { style: 'thin', color: { rgb: 'CBD5E1' } },
              },
            };
          } else {
            const isEven = R % 2 === 0;
            ws[cellRef].s = {
              font: { name: 'Arial', sz: 10.5, color: { rgb: '1E293B' } },
              fill: { fgColor: { rgb: isEven ? 'F8FAFC' : 'FFFFFF' } },
              alignment: { horizontal: C === 0 ? 'center' : typeof aoa[R][C] === 'number' ? 'right' : 'left', vertical: 'center' },
              border: {
                bottom: { style: 'thin', color: { rgb: 'E2E8F0' } },
                left: { style: 'thin', color: { rgb: 'E2E8F0' } },
                right: { style: 'thin', color: { rgb: 'E2E8F0' } },
              },
            };
          }
        }
      }

      if (dataRows.length) {
        const lastCol = XLSX.utils.encode_col(headers.length - 1);
        const lastDataRow = 5 + dataRows.length;
        ws['!autofilter'] = { ref: `A5:${lastCol}${lastDataRow}` };
      }
      return ws;
    };

    // ===== 1. Report Summary (Executive Overview + Filter Selection + Branch & Location Summaries) =====
    const empCount = reportData.employeeDetails.length;
    const avgAttPct = empCount
      ? Math.round(
          reportData.employeeDetails.reduce((s, r) => s + r.stats.pct, 0) / empCount
        )
      : 0;
    const totalHours = round1(
      reportData.employeeDetails.reduce((s, r) => s + r.stats.h, 0)
    );
    const totalOvertime = round1(
      reportData.employeeDetails.reduce((s, r) => s + r.stats.ot, 0)
    );

    const summaryAoa: Array<Array<string | number>> = [
      ['KEJMIN OPS — REPORTS & ANALYTICS SUMMARY'],
      [`Generated On: ${generatedAt}  |  Generated By: ${me.name} (${me.role})`],
      [],
      ['1. APPLIED FILTER SELECTION', 'SELECTED VALUE'],
      ['From Date', fromDate],
      ['To Date', toDate],
      ['Branch', branchFilter],
      ['Location', locFilter],
      ['Employee', empFilter],
      ['View By', viewBy],
      ['Detail Filter', viewBy === 'Overall' ? 'All' : selectVal],
      [],
      ['2. KEY PERFORMANCE METRICS', 'VALUE'],
      ['Employees Included', empCount],
      ['Total Points Earned', reportData.totalPts],
      ['Top Performer', reportData.topPerformer],
      ['Total Tasks', reportData.tk.length],
      ['Completed Tasks', reportData.doneCount],
      ['In Progress Tasks', reportData.inProgCount],
      ['Overdue Tasks', reportData.overdueCount],
      ['Task Completion Rate', `${reportData.completionRate}%`],
      ['Average Attendance Rate', `${avgAttPct}%`],
      ['Total Hours Worked', totalHours],
      ['Total Overtime Hours', totalOvertime],
      [],
      ['3. BRANCH COMPLETION SUMMARY', 'Total Tasks', 'Completed', 'In Progress', 'Overdue', 'Completion %'],
      ...(reportData.branchDetails.length
        ? reportData.branchDetails.map((b) => [
            b.branch,
            b.total,
            b.done,
            b.inProg,
            b.overdue,
            `${b.pct}%`,
          ])
        : [['No branch tasks in selected filters', 0, 0, 0, 0, '0%']]),
      [],
      ['4. LOCATION PERFORMANCE SUMMARY', 'Employees', 'Total Points', 'Avg Attendance %', 'Hours Worked'],
      ...(reportData.locSummary.length
        ? reportData.locSummary.map((l) => [
            l.location,
            l.employees,
            l.pts,
            `${l.avgAtt}%`,
            l.hours,
          ])
        : [['No location records in selected filters', 0, 0, '0%', 0]]),
    ];
    const summarySheet = XLSX.utils.aoa_to_sheet(summaryAoa);
    summarySheet['!cols'] = [
      { wch: 34 },
      { wch: 24 },
      { wch: 15 },
      { wch: 18 },
      { wch: 15 },
      { wch: 15 },
    ];
    XLSX.utils.book_append_sheet(wb, summarySheet, '1. Report Summary');

    // ===== 2. Employee Report (Ordered by Points desc, Attendance % desc, Name A-Z) =====
    const empHeaders = [
      'Sr. No.',
      'Employee Name',
      'User ID',
      'Role',
      'Branch',
      'Location',
      'Joined Date',
      'Points Earned',
      'Tasks Assigned',
      'Tasks Completed',
      'Tasks Open',
      'Tasks Overdue',
      'Working Days',
      'Present Days',
      'Late Days',
      'Absent Days',
      'Attendance %',
      'Hours Worked',
      'Overtime Hours',
    ];
    const empDataRows = reportData.employeeDetails.map((r, idx) => [
      idx + 1,
      r.emp.name,
      `@${r.emp.empId}`,
      r.emp.role,
      r.emp.branch || '-',
      r.emp.location,
      r.emp.joinedAt || '-',
      r.pts,
      r.tasksAssigned,
      r.tasksDone,
      r.tasksOpen,
      r.tasksOverdue,
      r.stats.w,
      r.stats.p,
      r.stats.l,
      r.stats.ab,
      `${r.stats.pct}%`,
      r.stats.h,
      r.stats.ot,
    ]);
    const empTotalRow = [
      '',
      'TOTAL / AVERAGE',
      '',
      '',
      '',
      '',
      '',
      round1(reportData.employeeDetails.reduce((s, r) => s + r.pts, 0)),
      reportData.employeeDetails.reduce((s, r) => s + r.tasksAssigned, 0),
      reportData.employeeDetails.reduce((s, r) => s + r.tasksDone, 0),
      reportData.employeeDetails.reduce((s, r) => s + r.tasksOpen, 0),
      reportData.employeeDetails.reduce((s, r) => s + r.tasksOverdue, 0),
      reportData.employeeDetails.reduce((s, r) => s + r.stats.w, 0),
      round1(reportData.employeeDetails.reduce((s, r) => s + r.stats.p, 0)),
      reportData.employeeDetails.reduce((s, r) => s + r.stats.l, 0),
      reportData.employeeDetails.reduce((s, r) => s + r.stats.ab, 0),
      `${avgAttPct}%`,
      totalHours,
      totalOvertime,
    ];
    XLSX.utils.book_append_sheet(
      wb,
      buildDataSheet('KEJMIN OPS — EMPLOYEE PERFORMANCE & ATTENDANCE REPORT', empHeaders, empDataRows, empTotalRow),
      '2. Employee Report'
    );

    // ===== 3. Task Details (Ordered: Overdue -> In Progress -> Completed, Due Date asc, Importance High -> Low) =====
    const taskHeaders = [
      'Sr. No.',
      'Task Title',
      'Status',
      'Importance',
      'Branch',
      'Location',
      'Due Date',
      'Due Time',
      'Schedule Type',
      'Stage Progress',
      'Current Assignee',
      'Approval Path',
      'Proofs Attached',
      'Created By',
      'Last Send-Back Reason',
    ];
    const taskDataRows = reportData.orderedTasks.map((t, idx) => {
      const closed = t.stage >= t.path.length || t.status === 'closed';
      const status = closed ? 'Completed' : t.dueAt < td ? 'Overdue' : 'In Progress';
      const assignee = closed ? 'Completed' : t.path[t.stage] || '-';
      return [
        idx + 1,
        t.title,
        status,
        t.priority,
        t.branch,
        t.location,
        t.dueAt,
        t.dueTime || '-',
        t.repeatMode === 'daily' ? 'Daily (excl. Sun & holidays)' : 'One-time',
        `${Math.min(t.stage + (closed ? 0 : 1), t.path.length)}/${t.path.length}`,
        assignee,
        t.path.join(' > '),
        t.proofs?.length || 0,
        t.createdBy || '-',
        t.lastSendBackReason || '-',
      ];
    });
    XLSX.utils.book_append_sheet(
      wb,
      buildDataSheet('KEJMIN OPS — TASK DETAILS REPORT', taskHeaders, taskDataRows),
      '3. Task Details'
    );

    // ===== 4. Attendance Log (Ordered: Date desc, Employee Name A-Z) =====
    const attHeaders = [
      'Sr. No.',
      'Date',
      'Employee Name',
      'Role',
      'Branch',
      'Location',
      'Day Status',
      'Clock In',
      'Clock Out',
      'Break (mins)',
      'Hours Worked',
      'Corrected By',
      'Notes',
    ];
    const attDataRows = reportData.orderedAttendance.map((rec, idx) => {
      const emp = dirByName[rec.employeeName];
      const dayStatus = calcDayStatus(
        rec,
        rec.date,
        emp?.joinedAt || '',
        rec.location || emp?.location || '',
        settings,
        holidays
      );
      return [
        idx + 1,
        rec.date,
        rec.employeeName,
        emp?.role || '-',
        emp?.branch || '-',
        rec.location || emp?.location || '-',
        dayStatus || '-',
        rec.in || '-',
        rec.out || '-',
        calcBreakMins(rec.breaks || []),
        round1(calcWorkedHours(rec)),
        rec.correctedBy || '-',
        rec.note || '-',
      ];
    });
    XLSX.utils.book_append_sheet(
      wb,
      buildDataSheet('KEJMIN OPS — DAILY ATTENDANCE LOG', attHeaders, attDataRows),
      '4. Attendance Log'
    );

    // ===== 5. Score History (Ordered: Date desc, Employee Name A-Z) =====
    const scoreHeaders = [
      'Sr. No.',
      'Date',
      'Employee Name',
      'Role',
      'Branch',
      'Location',
      'Task',
      'Points',
      'Reason',
    ];
    const scoreDataRows = reportData.orderedScores.map((ev, idx) => {
      const emp = dirByName[ev.employeeName];
      const linkedTask = ev.taskId ? taskById[ev.taskId] : undefined;
      return [
        idx + 1,
        ev.date,
        ev.employeeName,
        emp?.role || '-',
        linkedTask?.branch || emp?.branch || '-',
        emp?.location || '-',
        linkedTask?.title || ev.taskId || '-',
        round1(ev.points),
        ev.reason,
      ];
    });
    const scoreTotalRow = [
      '',
      '',
      'TOTAL POINTS',
      '',
      '',
      '',
      '',
      reportData.totalPts,
      '',
    ];
    XLSX.utils.book_append_sheet(
      wb,
      buildDataSheet('KEJMIN OPS — KPI SCORE LEDGER', scoreHeaders, scoreDataRows, scoreTotalRow),
      '5. Score History'
    );

    // ===== 6. Grouped Breakdown Sheet (included when View by != Overall) =====
    let bdHeaders: string[] = [];
    let bdRows: (string | number)[][] = [];
    let bdTotalRow: (string | number)[] = [];
    if (viewBy !== 'Overall') {
      const groupLabel = viewBy.replace(' wise', '');
      bdHeaders = [
        'Sr. No.',
        groupLabel,
        'Members',
        'Points Earned',
        'Total Tasks',
        'Completed Tasks',
        'Completion %',
        'Avg Attendance %',
        'Hours Worked',
      ];
      bdRows = reportData.breakdownRows.map((row, idx) => [
        idx + 1,
        row.group,
        row.members,
        row.pts,
        row.tasks,
        row.done,
        `${row.tasks ? Math.round((row.done / row.tasks) * 100) : 0}%`,
        `${row.attPct}%`,
        row.hours,
      ]);
      bdTotalRow = [
        '',
        'TOTAL / AVERAGE',
        reportData.breakdownRows.reduce((s, r) => s + r.members, 0),
        round1(reportData.breakdownRows.reduce((s, r) => s + r.pts, 0)),
        reportData.breakdownRows.reduce((s, r) => s + r.tasks, 0),
        reportData.breakdownRows.reduce((s, r) => s + r.done, 0),
        `${reportData.completionRate}%`,
        `${avgAttPct}%`,
        round1(reportData.breakdownRows.reduce((s, r) => s + r.hours, 0)),
      ];
    }

    // Build descriptive filename matching active filter selection
    const slug = (s: string) => s.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 24);
    const fileParts = [`KEJMIN_Report`, `${fromDate}_to_${toDate}`];
    if (branchFilter !== 'All') fileParts.push(slug(branchFilter));
    if (locFilter !== 'All') fileParts.push(slug(locFilter));
    if (empFilter !== 'All') fileParts.push(slug(empFilter));
    if (viewBy !== 'Overall') {
      fileParts.push(slug(viewBy));
      if (selectVal !== 'All') fileParts.push(slug(selectVal));
    }

    const filterSub = `Generated On: ${generatedAt}  |  Generated By: ${me.name} (${me.role})`;
    const filterList = `Filters: From ${fromDate} to ${toDate} | Branch: ${branchFilter} | Location: ${locFilter} | Employee: ${empFilter} | View By: ${viewBy}${viewBy !== 'Overall' ? ` (${selectVal})` : ''}`;

    const styledSheets = [
      {
        name: '1. Report Summary',
        title: 'KEJMIN OPS — REPORTS & ANALYTICS SUMMARY',
        subtitle: filterSub,
        filters: filterList,
        headers: ['METRIC / DIMENSION', 'VALUE', '', '', '', ''],
        rows: summaryAoa,
        hasTotalRow: false,
      },
      {
        name: '2. Employee Report',
        title: 'KEJMIN OPS — EMPLOYEE PERFORMANCE & ATTENDANCE REPORT',
        subtitle: filterSub,
        filters: filterList,
        headers: empHeaders,
        rows: [...empDataRows, empTotalRow],
        hasTotalRow: true,
      },
      {
        name: '3. Task Details',
        title: 'KEJMIN OPS — TASK DETAILS REPORT',
        subtitle: filterSub,
        filters: filterList,
        headers: taskHeaders,
        rows: taskDataRows,
        hasTotalRow: false,
      },
      {
        name: '4. Attendance Log',
        title: 'KEJMIN OPS — DAILY ATTENDANCE LOG',
        subtitle: filterSub,
        filters: filterList,
        headers: attHeaders,
        rows: attDataRows,
        hasTotalRow: false,
      },
      {
        name: '5. Score History',
        title: 'KEJMIN OPS — KPI SCORE LEDGER',
        subtitle: filterSub,
        filters: filterList,
        headers: scoreHeaders,
        rows: [...scoreDataRows, scoreTotalRow],
        hasTotalRow: true,
      },
      ...(viewBy !== 'Overall' && bdHeaders.length > 0 ? [{
        name: `6. ${viewBy}`,
        title: `KEJMIN OPS — ${viewBy.toUpperCase()} BREAKDOWN`,
        subtitle: filterSub,
        filters: filterList,
        headers: bdHeaders,
        rows: [...bdRows, bdTotalRow],
        hasTotalRow: true,
      }] : []),
    ];

    await exportStyledKejminReport(styledSheets, `${fileParts.join('_')}.xlsx`);

    onExportCsv(
      `${fromDate} to ${toDate} · branch ${branchFilter} · location ${locFilter} · employee ${empFilter} · ${viewBy}${viewBy !== 'Overall' ? ` (${selectVal})` : ''}`
    );
  };

  const peakTrend = useMemo(() => {
    const maxVal = Math.max(...reportData.trendVals, 0);
    const idx = reportData.trendVals.lastIndexOf(maxVal);
    return {
      val: maxVal,
      label: idx >= 0 ? reportData.trendLabels[idx] : '',
    };
  }, [reportData.trendVals, reportData.trendLabels]);

  const avgOrgPace = useMemo(() => {
    if (!reportData.branchDetails.length) return 0;
    const sum = reportData.branchDetails.reduce((acc, b) => acc + b.pct, 0);
    return Math.round(sum / reportData.branchDetails.length);
  }, [reportData.branchDetails]);

  const highPriCount = useMemo(
    () => reportData.tk.filter((t) => t.priority === 'High' && t.status !== 'closed').length,
    [reportData.tk]
  );

  const topLocShare = useMemo(() => {
    const top = reportData.locRows[0];
    if (!top || reportData.totalPts <= 0) return null;
    return {
      name: top[0],
      pts: top[1],
      pct: Math.round((top[1] / reportData.totalPts) * 1000) / 10,
    };
  }, [reportData.locRows, reportData.totalPts]);

  const topEmpEntry = reportData.topPerformer !== '-' ? dirByName[reportData.topPerformer] : undefined;

  return (
    <div className="view on" id="v-rep">
      {/* Executive Page Header */}
      <div className="rep-page-hd">
        <div>
          <div className="rep-title-row">
            <h2>Reports &amp; Analytics</h2>
          </div>
          <p className="rep-sub">
            Operational velocity, task throughput &amp; attendance compliance · {fromDate} to {toDate}
          </p>
        </div>

        <div className="rep-head-r">
          <div className="rep-seg" role="group" aria-label="Quick date range">
            {(
              [
                ['7d', '7D'],
                ['30d', '30D'],
                ['90d', '90D'],
                ['mtd', 'MTD'],
                ['ytd', 'YTD'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={activePreset === key ? 'on' : ''}
                onClick={() => applyPreset(key)}
              >
                {label}
              </button>
            ))}
          </div>

          {canExportReports && (
            <div className="rep-actions">
              <button
                className="rep-btn rep-btn-secondary"
                type="button"
                onClick={() => {
                  onPrint();
                  try {
                    window.print();
                  } catch {
                    // ignore
                  }
                }}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M6 9V4h12v5" />
                  <rect x="6" y="14" width="12" height="6" rx="1" />
                  <path d="M6 18H4a2 2 0 01-2-2v-5a2 2 0 012-2h16a2 2 0 012 2v5a2 2 0 01-2 2h-2" />
                </svg>
                Print Report
              </button>
              <button
                className="rep-btn rep-btn-primary"
                id="ex"
                type="button"
                onClick={handleExport}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M12 3v12m0 0l-4-4m4 4l4-4" />
                  <path d="M4 17v2a2 2 0 002 2h12a2 2 0 002-2v-2" />
                </svg>
                Export Excel
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Report Parameters Card */}
      <section className="rep-panel" aria-label="Reports and analytics filters">
        <div className="rep-hd">
          <div className="rep-param-title">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 6h16M7 12h10M10 18h4" />
            </svg>
            <span>Report Parameters</span>
          </div>
          <div className="rep-param-acts">
            <span className="rep-param-meta">
              {reportData.employeeDetails.length} personnel · {reportData.tk.length} tasks matched
            </span>
            <button
              className={`rep-btn rep-btn-ghost${hasCustomFilters ? ' is-active' : ''}`}
              type="button"
              disabled={!hasCustomFilters}
              onClick={handleResetFilters}
            >
              Reset
            </button>
          </div>
        </div>

        <div className="rep-body">
          <div className={`rep-filters${viewBy !== 'Overall' ? ' has-detail' : ''}`}>
            <div className="rep-field">
              <label htmlFor="r1">Date From</label>
              <input
                type="date"
                id="r1"
                value={fromDate}
                onChange={(e) => setFromDate(e.target.value)}
              />
            </div>

            <div className="rep-field">
              <label htmlFor="r2">Date To</label>
              <input
                type="date"
                id="r2"
                value={toDate}
                onChange={(e) => setToDate(e.target.value)}
              />
            </div>

            <div className="rep-field">
              <label htmlFor="rb">Branch</label>
              <select
                id="rb"
                value={branchFilter}
                onChange={(e) => setBranchFilter(e.target.value)}
              >
                <option value="All">All Branches</option>
                {branches.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
            </div>

            <div className="rep-field">
              <label htmlFor="rl">Location</label>
              <select
                id="rl"
                value={locFilter}
                onChange={(e) => setLocFilter(e.target.value)}
              >
                <option value="All">All Locations</option>
                {locations.map((l) => (
                  <option key={l} value={l}>
                    {l}
                  </option>
                ))}
              </select>
            </div>

            <div className="rep-field">
              <label htmlFor="re">Employee</label>
              <select
                id="re"
                value={empFilter}
                onChange={(e) => setEmpFilter(e.target.value)}
              >
                <option value="All">All Personnel</option>
                {empNames.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </div>

            <div className="rep-field">
              <label htmlFor="rv">View Mode</label>
              <select
                id="rv"
                value={viewBy}
                onChange={(e) => {
                  setViewBy(e.target.value as typeof viewBy);
                  setSelectVal('All');
                }}
              >
                <option value="Overall">Comprehensive</option>
                <option value="Employee wise">Employee wise</option>
                <option value="Team wise">Team wise</option>
                <option value="Role wise">Role wise</option>
              </select>
            </div>

            {viewBy !== 'Overall' && (
              <div className="rep-field">
                <label htmlFor="rs">{selectLabel}</label>
                <select
                  id="rs"
                  value={selectVal}
                  onChange={(e) => setSelectVal(e.target.value)}
                >
                  {selectOptions.map((o) => (
                    <option key={o} value={o}>
                      {o}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* 4 KPI Metric Cards */}
      <div className="rep-kpis" id="rk">
        <div className="rep-kpi">
          <div className="rep-kpi-top">
            <div>
              <span className="rep-kpi-lbl">Total Points</span>
              <div className="rep-kpi-num-row">
                <b>{reportData.totalPts}</b>
                <small>pts aggregate</small>
              </div>
            </div>
            <div className="rep-kpi-ic blue" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <path d="M12 2l2.9 6.2L22 9.2l-5 4.8 1.2 7L12 17.7 5.8 21 7 14 2 9.2l7.1-1z" />
              </svg>
            </div>
          </div>
          <div className="rep-kpi-foot">
            <div className="rep-kpi-meta">
              <span className="rep-kpi-status blue">{reportData.orderedScores.length} score events</span>
              <span>in selected range</span>
            </div>
            <div className="rep-kpi-bar">
              <i style={{ width: reportData.totalPts > 0 ? '82%' : '0%' }} />
            </div>
          </div>
        </div>

        <div className="rep-kpi">
          <div className="rep-kpi-top">
            <div>
              <span className="rep-kpi-lbl">Completion Rate</span>
              <div className="rep-kpi-num-row">
                <b>{reportData.completionRate}%</b>
                <small>yield velocity</small>
              </div>
            </div>
            <div className="rep-kpi-ic indigo" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <circle cx="12" cy="12" r="9" />
                <path d="M9 12l2 2 4-4" />
              </svg>
            </div>
          </div>
          <div className="rep-kpi-foot">
            <div className="rep-kpi-meta">
              <span className="rep-kpi-status blue">
                {reportData.doneCount} of {reportData.tk.length}
              </span>
              <span>tasks resolved</span>
            </div>
            <div className="rep-kpi-bar">
              <i style={{ width: `${reportData.completionRate}%` }} />
            </div>
          </div>
        </div>

        <div className="rep-kpi">
          <div className="rep-kpi-top">
            <div>
              <span className="rep-kpi-lbl">Overdue Tasks</span>
              <div className="rep-kpi-num-row">
                <b style={reportData.overdueCount > 0 ? { color: 'var(--red)' } : undefined}>
                  {reportData.overdueCount}
                </b>
                <small>impediments</small>
              </div>
            </div>
            <div className="rep-kpi-ic slate" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <circle cx="12" cy="12" r="9" />
                <path d="M12 7v5l3 2" />
              </svg>
            </div>
          </div>
          <div className="rep-kpi-foot">
            <div className="rep-kpi-meta">
              <span className={`rep-kpi-status ${reportData.overdueCount === 0 ? 'ok' : 'warn'}`}>
                {reportData.overdueCount === 0 ? 'On cadence' : 'Needs review'}
              </span>
              <span>{reportData.inProgCount} in progress</span>
            </div>
            <div className="rep-kpi-bar">
              <i
                style={{
                  width: `${reportData.tk.length ? Math.round((reportData.overdueCount / reportData.tk.length) * 100) : 0}%`,
                  background: reportData.overdueCount > 0 ? 'var(--red)' : 'var(--blue)',
                }}
              />
            </div>
          </div>
        </div>

        <div className="rep-kpi">
          <div className="rep-kpi-top">
            <div style={{ minWidth: 0, flex: 1 }}>
              <span className="rep-kpi-lbl">Top Performer</span>
              <div className="rep-top-emp">
                <span className="rep-top-av">
                  {topEmpEntry?.photoUrl ? (
                    <img src={topEmpEntry.photoUrl} alt={reportData.topPerformer} />
                  ) : reportData.topPerformer !== '-' ? (
                    initialsOf(reportData.topPerformer)
                  ) : (
                    '–'
                  )}
                </span>
                <div className="rep-top-txt">
                  <b className="rep-top-name">{reportData.topPerformer}</b>
                  <span className="rep-top-role">
                    {topEmpEntry?.designation || topEmpEntry?.role || 'No scored officer'}
                  </span>
                </div>
              </div>
            </div>
            <div className="rep-kpi-ic amber" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <path d="M6 9H4a2 2 0 01-2-2V5h4M18 9h2a2 2 0 002-2V5h-4M6 4h12v6a6 6 0 01-12 0V4z" />
              </svg>
            </div>
          </div>
          <div className="rep-kpi-foot">
            <div className="rep-kpi-meta rep-kpi-meta-split">
              <span>Window leader</span>
              <b className="rep-kpi-score">
                {reportData.empRows[0] ? `${reportData.empRows[0][1]} pts` : '0 pts'}
              </b>
            </div>
            <div className="rep-kpi-bar">
              <i style={{ width: reportData.empRows[0]?.[1] ? '100%' : '0%' }} />
            </div>
          </div>
        </div>
      </div>

      {/* 3-Column Analytical Row */}
      <div className="rep-mid-grid" id="rcx">
        <div className="rep-chart-card">
          <div className="rep-card-hd">
            <div>
              <h3>Employee Scores</h3>
              <p>Points scored in selected dates</p>
            </div>
            <span className="rep-card-ic" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <path d="M5 20V10M12 20V4M19 20v-7" />
              </svg>
            </span>
          </div>
          <div className="rep-card-body">
            {reportData.empRows.length === 0 ? (
              <div className="sub">No points logged in selected date range.</div>
            ) : (
              reportData.empRows.slice(0, 5).map(([name, val], idx) => {
                const maxV = Math.max(1, reportData.empRows[0]?.[1] || 1);
                return (
                  <div key={name} className="rep-rank-row">
                    <div className="rep-rank-top">
                      <span className="rep-rank-num">{idx + 1}</span>
                      <span className="rep-rank-name">{name}</span>
                      {name === me.name && <span className="rep-you-tag">You</span>}
                      <b className="rep-rank-val">{val}</b>
                    </div>
                    <div className="rep-hbar-track">
                      <i style={{ width: `${Math.min(100, (val / maxV) * 100)}%` }} />
                    </div>
                  </div>
                );
              })
            )}
          </div>
          <div className="rep-card-foot">
            <span>Median score: {reportData.medianScore} pts</span>
            {onNavigate && (
              <button type="button" className="rep-link-btn" onClick={() => onNavigate('kpi')}>
                View full scoreboard →
              </button>
            )}
          </div>
        </div>

        <div className="rep-chart-card">
          <div className="rep-card-hd">
            <div>
              <h3>Task Status</h3>
              <p>Lifecycle completion balance</p>
            </div>
            <span className="rep-card-ic" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <circle cx="12" cy="12" r="9" />
                <path d="M12 3v9l6.4 6.4" />
              </svg>
            </span>
          </div>
          <div className="rep-card-body rep-donut-center">
            {renderDonut(
              [
                ['Completed', reportData.doneCount, '#0B2E8A'],
                ['In Progress', reportData.inProgCount, '#D97706'],
                ['Overdue', reportData.overdueCount, '#DC2626'],
              ],
              'TOTAL'
            )}
          </div>
          <div className="rep-card-foot">
            <span>Efficiency rating</span>
            <b className="rep-foot-strong">
              {reportData.tk.length
                ? `${Math.round(((reportData.tk.length - reportData.overdueCount) / reportData.tk.length) * 100)}% on schedule`
                : 'No tasks'}
            </b>
          </div>
        </div>

        <div className="rep-chart-card">
          <div className="rep-card-hd">
            <div>
              <h3>Importance Mix</h3>
              <p>Priority distribution index</p>
            </div>
            <span className="rep-card-ic" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <circle cx="12" cy="12" r="8" strokeDasharray="34 16" />
              </svg>
            </span>
          </div>
          <div className="rep-card-body rep-donut-center">
            {renderDonut(
              [
                ['Low Priority', reportData.tk.filter((t) => t.priority === 'Low').length, '#2563EB'],
                ['Medium', reportData.tk.filter((t) => t.priority === 'Medium').length, '#D97706'],
                ['High Impact', reportData.tk.filter((t) => t.priority === 'High').length, '#0B2E8A'],
              ],
              'UNITS'
            )}
          </div>
          <div className="rep-card-foot">
            <span>Risk Index</span>
            <b style={{ color: highPriCount > 0 ? '#B45309' : 'var(--blue)' }}>
              {highPriCount === 0 ? 'Stable (0 Critical)' : `${highPriCount} High Priority Open`}
            </b>
          </div>
        </div>
      </div>

      {/* 2-Column Velocity & Branch Row */}
      <div className="rep-two-grid rep-velocity-row">
        <div className="rep-chart-card">
          <div className="rep-card-hd">
            <div>
              <h3>Points Trend Velocity</h3>
              <p>Monthly aggregate performance across past 6 monitoring cycles</p>
            </div>
            {peakTrend.val > 0 && (
              <span className="rep-peak-badge">
                Peak: {peakTrend.val} in {peakTrend.label}
              </span>
            )}
          </div>
          <div className="rep-card-body">
            {renderTrendLine(reportData.trendVals, reportData.trendLabels)}
          </div>
          <div className="rep-card-foot">
            <span>
              {peakTrend.val > 0
                ? `Peak velocity recorded in ${peakTrend.label} (${peakTrend.val} pts)`
                : 'Completed stages automatically plot monthly velocity'}
            </span>
            <b>{reportData.orderedScores.length} events</b>
          </div>
        </div>

        <div className="rep-chart-card">
          <div className="rep-card-hd">
            <div>
              <h3>Branch Completion</h3>
              <p>Regional fulfillment levels</p>
            </div>
            <span className="rep-card-ic" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <path d="M4 21V5a2 2 0 012-2h6a2 2 0 012 2v16M14 11h4a2 2 0 012 2v8M8 7h2M8 11h2M8 15h2" />
              </svg>
            </span>
          </div>
          <div className="rep-card-body rep-branch-list">
            {reportData.branchDetails.length === 0 ? (
              <div className="sub">No branch tasks in selected filter window.</div>
            ) : (
              reportData.branchDetails.map((b) => (
                <div key={b.branch} className="rep-branch-box">
                  <div className="rep-branch-top">
                    <b>{b.branch}</b>
                    <strong>{b.pct}%</strong>
                  </div>
                  <div className="rep-hbar-track">
                    <i style={{ width: `${b.pct}%` }} />
                  </div>
                  <div className="rep-branch-sub">
                    {b.done} of {b.total} workflows cleared
                    {b.overdue > 0 ? ` · ${b.overdue} overdue` : ''}
                  </div>
                </div>
              ))
            )}
          </div>
          <div className="rep-card-foot">
            <span>Overall Org Pace</span>
            <b className="rep-foot-strong">{avgOrgPace}% avg</b>
          </div>
        </div>
      </div>

      {/* 2-Column Location & Attendance Engagement Row */}
      <div className="rep-two-grid">
        <div className="rep-chart-card">
          <div className="rep-card-hd">
            <div>
              <h3>Team Score by Location</h3>
              <p>Regional output breakdown</p>
            </div>
            <span className="rep-card-ic" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <path d="M12 21s-6-5.3-6-10a6 6 0 1112 0c0 4.7-6 10-6 10z" />
                <circle cx="12" cy="11" r="2.2" />
              </svg>
            </span>
          </div>
          <div className="rep-card-body rep-loc-body">
            {reportData.locRows.length === 0 ? (
              <div className="sub">No location scores in selected range.</div>
            ) : (
              <div className="rep-loc-list">
                {reportData.locRows.map(([locName, pts]) => {
                  const maxLocPts = Math.max(1, reportData.locRows[0]?.[1] || 1);
                  const summary = reportData.locSummary.find((l) => l.location === locName);
                  return (
                    <div key={locName} className="rep-loc-row">
                      <div className="rep-loc-top">
                        <b>{locName}</b>
                        <strong>{pts} pts</strong>
                      </div>
                      <div className="rep-hbar-track">
                        <i style={{ width: `${Math.min(100, (pts / maxLocPts) * 100)}%` }} />
                      </div>
                      {summary && (
                        <div className="rep-loc-sub">
                          {summary.employees} member{summary.employees === 1 ? '' : 's'} · {summary.avgAtt}% avg attendance · {summary.hours}h logged
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            {topLocShare && (
              <div className="rep-loc-callout">
                <b>Leading Hub: {topLocShare.name}</b>
                <span>
                  Accounts for {topLocShare.pct}% of logged points ({topLocShare.pts} pts)
                </span>
              </div>
            )}
          </div>
        </div>

        <div className="rep-chart-card">
          <div className="rep-card-hd">
            <div>
              <h3>Attendance &amp; Field Engagement Rate</h3>
              <p>Shift compliance across active roster</p>
            </div>
            <span className="rep-roster-badge">
              Active Roster: {reportData.employeeDetails.length} Member
              {reportData.employeeDetails.length === 1 ? '' : 's'}
            </span>
          </div>
          <div className="rep-card-body">
            {reportData.employeeDetails.length === 0 ? (
              <div className="sub">No active employees match selected filters.</div>
            ) : (
              <div className="rep-att-grid">
                {reportData.employeeDetails.slice(0, 6).map((item) => (
                  <div key={item.emp.docId} className="rep-att-card">
                    <div className="rep-att-av">
                      {item.emp.photoUrl ? (
                        <img src={item.emp.photoUrl} alt={item.emp.name} />
                      ) : (
                        initialsOf(item.emp.name)
                      )}
                    </div>
                    <div className="rep-att-info">
                      <div className="rep-att-name">{item.emp.name}</div>
                      <div className="rep-att-role">{item.emp.designation || item.emp.role}</div>
                    </div>
                    <div className="rep-att-right">
                      <div className="rep-att-bar">
                        <i style={{ width: `${Math.min(100, item.stats.pct)}%` }} />
                      </div>
                      <b>{item.stats.pct}%</b>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="rep-card-foot">
            <span>{reportData.orderedAttendance.length} attendance records in range</span>
            {onNavigate && (
              <button type="button" className="rep-link-btn" onClick={() => onNavigate('att')}>
                Detailed Shift Log →
              </button>
            )}
          </div>
        </div>
      </div>

      {viewBy !== 'Overall' && (
        <div className="rep-chart-card rep-breakdown-card">
          <div className="rep-card-hd">
            <div>
              <h3>{viewBy} Breakdown</h3>
              <p>Comparative performance across {reportData.breakdownRows.length} group{reportData.breakdownRows.length === 1 ? '' : 's'}</p>
            </div>
          </div>
          <div className="tbl m-card-tbl">
            <table>
              <thead>
                <tr>
                  <th>{viewBy.replace(' wise', '')}</th>
                  <th className="rep-th-num">Members</th>
                  <th className="rep-th-num">Points</th>
                  <th className="rep-th-num">Tasks</th>
                  <th className="rep-th-num">Done</th>
                  <th className="rep-th-num">Attendance</th>
                  <th className="rep-th-num">Hours</th>
                </tr>
              </thead>
              <tbody>
                {reportData.breakdownRows.map((row) => (
                  <tr key={row.group}>
                    <td data-label={viewBy.replace(' wise', '')}>
                      <b>{row.group}</b>
                    </td>
                    <td data-label="Members" className="rep-td-num">{row.members}</td>
                    <td data-label="Points" className="rep-td-num">{row.pts}</td>
                    <td data-label="Tasks" className="rep-td-num">{row.tasks}</td>
                    <td data-label="Done" className="rep-td-num">{row.done}</td>
                    <td data-label="Attendance" className="rep-td-num">{row.attPct}%</td>
                    <td data-label="Hours" className="rep-td-num">{row.hours}h</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
