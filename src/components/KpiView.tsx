import React, { useMemo, useState } from 'react';
import { DirectoryEntry, ScoreEvent } from '../types';
import { logAuditEvent } from '../services/firestoreService';
import { initialsOf, localDateStr, round1, todayStr } from '../utils/crypto';

interface KpiViewProps {
  me: DirectoryEntry;
  canSeeAll: boolean;
  scoreEvents: ScoreEvent[];
  directory?: DirectoryEntry[];
  onToast?: (msg: string) => void;
}

type KpiPreset = 'm' | 'p' | 'q' | 'f';
type SortMode = 'score' | 'name' | 'stages';

function shiftIsoDate(iso: string, days: number): string {
  const dt = new Date(`${iso}T00:00:00`);
  dt.setDate(dt.getDate() + days);
  return localDateStr(dt);
}

function getQuarterFrom(): string {
  const now = new Date();
  const qMonth = Math.floor(now.getMonth() / 3) * 3;
  return `${now.getFullYear()}-${String(qMonth + 1).padStart(2, '0')}-01`;
}

function kpiFrom(k: KpiPreset): string {
  const now = new Date();
  if (k === 'm') {
    return localDateStr(new Date(now.getFullYear(), now.getMonth(), 1));
  }
  if (k === 'p') {
    return localDateStr(new Date(now.getFullYear(), now.getMonth() - 1, 1));
  }
  if (k === 'q') {
    return getQuarterFrom();
  }
  // Financial year starts Apr 1 in India (or current/previous year depending on month)
  const fyYear = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  return `${fyYear}-04-01`;
}

function kpiTo(k: KpiPreset): string {
  const now = new Date();
  if (k === 'p') {
    return localDateStr(new Date(now.getFullYear(), now.getMonth(), 0));
  }
  return todayStr();
}

function isOnTimeReason(reason: string): boolean {
  const lower = (reason || '').toLowerCase();
  return lower.includes('on time') || lower.includes('bonus') || lower.includes('1.5');
}

export const KpiView: React.FC<KpiViewProps> = ({
  me,
  canSeeAll,
  scoreEvents,
  directory = [],
  onToast,
}) => {
  const [preset, setPreset] = useState<KpiPreset>('m');
  const [from, setFrom] = useState(() => kpiFrom('m'));
  const [to, setTo] = useState(() => kpiTo('m'));
  const [sortBy, setSortBy] = useState<SortMode>('score');
  const [expandedUser, setExpandedUser] = useState<string | null>(null);

  const selectPreset = (k: KpiPreset) => {
    setPreset(k);
    setFrom(kpiFrom(k));
    setTo(kpiTo(k));
  };

  const dirByName = useMemo(() => {
    const m: Record<string, DirectoryEntry> = {};
    directory.forEach((d) => {
      m[d.name] = d;
    });
    return m;
  }, [directory]);

  const filteredEvents = useMemo(
    () =>
      scoreEvents.filter((s) => {
        if (!canSeeAll && s.employeeName !== me.name) return false;
        if (from && s.date < from) return false;
        if (to && s.date > to) return false;
        return true;
      }),
    [scoreEvents, canSeeAll, me.name, from, to]
  );

  const priorPointsTotal = useMemo(() => {
    if (!from || !to) return 0;
    const d1 = new Date(`${from}T00:00:00`).getTime();
    const d2 = new Date(`${to}T00:00:00`).getTime();
    const spanDays = Math.max(1, Math.round((d2 - d1) / 86_400_000) + 1);
    const prevTo = shiftIsoDate(from, -1);
    const prevFrom = shiftIsoDate(prevTo, -(spanDays - 1));
    return scoreEvents
      .filter((s) => {
        if (!canSeeAll && s.employeeName !== me.name) return false;
        return s.date >= prevFrom && s.date <= prevTo;
      })
      .reduce((acc, s) => acc + s.points, 0);
  }, [scoreEvents, canSeeAll, me.name, from, to]);

  const leaderboard = useMemo(() => {
    const byUser: Record<
      string,
      {
        name: string;
        pts: number;
        positiveEvents: number;
        reversals: number;
        onTimeEvents: number;
        events: ScoreEvent[];
      }
    > = {};

    filteredEvents.forEach((s) => {
      if (!byUser[s.employeeName]) {
        byUser[s.employeeName] = {
          name: s.employeeName,
          pts: 0,
          positiveEvents: 0,
          reversals: 0,
          onTimeEvents: 0,
          events: [],
        };
      }
      const row = byUser[s.employeeName];
      row.pts += s.points;
      if (s.points > 0) {
        row.positiveEvents += 1;
        if (isOnTimeReason(s.reason)) row.onTimeEvents += 1;
      } else if (s.points < 0) {
        row.reversals += 1;
      }
      row.events.push(s);
    });

    const list = Object.values(byUser);
    list.sort((a, b) => {
      if (sortBy === 'name') return a.name.localeCompare(b.name);
      if (sortBy === 'stages') return b.positiveEvents - a.positiveEvents || b.pts - a.pts;
      return b.pts - a.pts || b.onTimeEvents - a.onTimeEvents || a.name.localeCompare(b.name);
    });
    return list;
  }, [filteredEvents, sortBy]);

  const totalPts = useMemo(
    () => round1(filteredEvents.reduce((acc, s) => acc + s.points, 0)),
    [filteredEvents]
  );
  const positiveEvents = useMemo(
    () => filteredEvents.filter((s) => s.points > 0),
    [filteredEvents]
  );
  const onTimeCount = useMemo(
    () => positiveEvents.filter((s) => isOnTimeReason(s.reason)).length,
    [positiveEvents]
  );
  const onTimePct = positiveEvents.length
    ? Math.round((onTimeCount / positiveEvents.length) * 100)
    : 0;

  const avgScore = leaderboard.length ? round1(totalPts / leaderboard.length) : 0;

  const topPerformer = useMemo(() => {
    if (!leaderboard.length) return null;
    return [...leaderboard].sort((a, b) => b.pts - a.pts)[0];
  }, [leaderboard]);

  const maxPts = Math.max(1, topPerformer?.pts || 1);

  const deltaLabel = useMemo(() => {
    if (priorPointsTotal <= 0) {
      return positiveEvents.length
        ? `${positiveEvents.length} stage event${positiveEvents.length === 1 ? '' : 's'} logged`
        : 'No prior baseline';
    }
    const pct = round1(((totalPts - priorPointsTotal) / priorPointsTotal) * 100);
    return `${pct >= 0 ? '+' : ''}${pct}% vs prior cycle`;
  }, [priorPointsTotal, totalPts, positiveEvents.length]);

  const handleExportScorecard = async () => {
    const XLSX = await import('xlsx');
    const wb = XLSX.utils.book_new();
    const standingsRows: (string | number)[][] = [
      ['KEJMIN OPS — KPI & Merit Scorecard'],
      ['Range', `${from || 'Start'} to ${to || 'Present'}`],
      ['Scope', canSeeAll ? 'Company-wide' : me.name],
      [],
      ['Rank', 'Employee', 'Role', 'Branch', 'Location', 'Net Points', 'Stages Scored', 'On-Time Events', 'Reversals'],
      ...leaderboard.map((r, i) => {
        const d = dirByName[r.name];
        return [
          i + 1,
          r.name,
          d?.role || '',
          d?.branch || '',
          d?.location || '',
          round1(r.pts),
          r.positiveEvents,
          r.onTimeEvents,
          r.reversals,
        ];
      }),
    ];

    const eventRows: (string | number)[][] = [
      ['Date', 'Employee', 'Task ID', 'Reason', 'Points'],
      ...filteredEvents
        .slice()
        .sort((a, b) => b.date.localeCompare(a.date))
        .map((s) => [s.date, s.employeeName, s.taskId, s.reason, s.points]),
    ];

    const ws1 = XLSX.utils.aoa_to_sheet(standingsRows);
    ws1['!cols'] = [8, 22, 20, 16, 18, 12, 14, 15, 11].map((wch) => ({ wch }));
    XLSX.utils.book_append_sheet(wb, ws1, 'Standings');

    const ws2 = XLSX.utils.aoa_to_sheet(eventRows);
    ws2['!cols'] = [12, 22, 24, 40, 10].map((wch) => ({ wch }));
    XLSX.utils.book_append_sheet(wb, ws2, 'Score Events');

    const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    const blob = new Blob([out], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `KEJMIN-KPI-Scorecard-${from || 'all'}-to-${to || 'now'}.xlsx`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
    void logAuditEvent({
      actor: me.name,
      actorUserId: me.empId,
      category: 'Export',
      action: `exported KPI Scorecard Excel (${from || 'Start'} to ${to || 'Present'}, ${filteredEvents.length} events)`,
      target: 'kpi',
    });
    onToast?.('KPI scorecard Excel downloaded');
  };

  return (
    <div id="v-kpi" className="view on">
      <div className="kpi-head">
        <div>
          <div className="kpi-title-row">
            <h2>Performance KPI &amp; Merit Scoring Engine</h2>
            <span className="kpi-live-pill">LIVE SCORING</span>
          </div>
          <p className="kpi-sub">
            Weighted operational scoring across completed workflow stages, priority tiers, and on-time delivery
          </p>
        </div>

        <div className="kpi-head-acts">
          <div className="kpi-seg" role="tablist" aria-label="KPI timeframe">
            {(
              [
                ['m', 'This month'],
                ['p', 'Last month'],
                ['q', 'Quarter'],
                ['f', 'Financial yr'],
              ] as Array<[KpiPreset, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={preset === key}
                className={preset === key ? 'on' : ''}
                onClick={() => selectPreset(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            className="kpi-exp-btn"
            onClick={handleExportScorecard}
            disabled={filteredEvents.length === 0}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
            </svg>
            Export Scorecard
          </button>
        </div>
      </div>

      <div className="kpi-date-bar glass">
        <div className="kpi-date-field">
          <label htmlFor="kf">FROM DATE</label>
          <input
            type="date"
            id="kf"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
        </div>
        <div className="kpi-date-field">
          <label htmlFor="kt">TO DATE</label>
          <input
            type="date"
            id="kt"
            value={to}
            onChange={(e) => setTo(e.target.value)}
          />
        </div>
        <div className="kpi-date-summary">
          <span>Active scope</span>
          <b>
            {canSeeAll ? 'All Operations Personnel' : me.name} · {filteredEvents.length} event
            {filteredEvents.length === 1 ? '' : 's'}
          </b>
        </div>
      </div>

      <div className="kpi-cards">
        <div className="kpi-card">
          <div className="kpi-card-top">
            <div>
              <span className="kpi-card-lbl">TOTAL MERIT POINTS</span>
              <div className="kpi-card-val">{totalPts.toLocaleString('en-IN')}</div>
            </div>
            <div className="kpi-card-ic blue" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <path d="M12 2l2.9 6.2L22 9.2l-5 4.8 1.2 7L12 17.7 5.8 21 7 14 2 9.2l7.1-1z" />
              </svg>
            </div>
          </div>
          <div className="kpi-card-foot">
            <span className="kpi-pill-soft">{deltaLabel}</span>
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-card-top">
            <div>
              <span className="kpi-card-lbl">AVERAGE TEAM SCORE</span>
              <div className="kpi-card-val">{avgScore.toLocaleString('en-IN')}</div>
            </div>
            <div className="kpi-card-ic indigo" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <path d="M5 20V11M12 20V4M19 20v-6" />
              </svg>
            </div>
          </div>
          <div className="kpi-card-foot">
            <span className="kpi-foot-mut">
              Across {leaderboard.length} scored officer{leaderboard.length === 1 ? '' : 's'}
            </span>
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-card-top">
            <div>
              <span className="kpi-card-lbl">ON-TIME COMPLETIONS</span>
              <div className="kpi-card-val">{onTimeCount}</div>
            </div>
            <div className="kpi-card-ic emerald" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <circle cx="12" cy="12" r="9" />
                <path d="M9 12l2 2 4-4" />
              </svg>
            </div>
          </div>
          <div className="kpi-card-foot">
            <span className="kpi-pill-green">{onTimePct}% stages on schedule</span>
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-card-top">
            <div>
              <span className="kpi-card-lbl">TOP PERFORMING OFFICER</span>
              <div className="kpi-card-val kpi-top-name">
                {topPerformer ? topPerformer.name : 'No data'}
              </div>
            </div>
            <div className="kpi-card-ic amber" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <path d="M6 9H4a2 2 0 01-2-2V5h4M18 9h2a2 2 0 002-2V5h-4M6 4h12v6a6 6 0 01-12 0V4zM12 16v5M8 21h8" />
              </svg>
            </div>
          </div>
          <div className="kpi-card-foot">
            <span className="kpi-foot-mut">
              {topPerformer
                ? `${round1(topPerformer.pts)} pts · ${topPerformer.positiveEvents} stages`
                : 'Complete stages to earn merit'}
            </span>
          </div>
        </div>
      </div>

      <div className="kpi-formula">
        <div className="kpi-formula-l">
          <div className="kpi-formula-ic" aria-hidden="true">
            <svg viewBox="0 0 24 24">
              <path d="M9 3h6l1 4H8zM7 7h10l-1 13H8z" />
            </svg>
          </div>
          <div>
            <div className="kpi-formula-k">STAGE POINT ATTRIBUTION FORMULA</div>
            <div className="kpi-formula-v">
              Low Priority = <b>1 pt</b> &nbsp;·&nbsp; Medium Priority = <b>3 pts</b> &nbsp;·&nbsp; High
              Priority = <b>5 pts</b>
            </div>
          </div>
        </div>
        <div className="kpi-formula-badge">1.5× On-Time Completion Multiplier</div>
      </div>

      <div className="kpi-board glass">
        <div className="kpi-board-hd">
          <div>
            <h3>Ranked Personnel Merit Standings</h3>
            <p>Click any officer row to inspect exact stage completions and score ledger</p>
          </div>
          <div className="kpi-board-ctrl">
            <label htmlFor="kpi-sort">Sort by</label>
            <select
              id="kpi-sort"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SortMode)}
            >
              <option value="score">Highest Score</option>
              <option value="stages">Stages Completed</option>
              <option value="name">Name (A–Z)</option>
            </select>
          </div>
        </div>

        <div className="tbl m-card-tbl">
          <table className="kpi-tbl">
            <thead>
              <tr>
                <th style={{ width: 64 }}>Rank</th>
                <th>Personnel</th>
                <th>Stages</th>
                <th>On-Time</th>
                <th style={{ width: 110 }}>Points</th>
                <th style={{ width: '24%' }}>Relative Pace</th>
              </tr>
            </thead>
            <tbody>
              {leaderboard.length === 0 ? (
                <tr>
                  <td colSpan={6} style={{ textAlign: 'center', color: 'var(--mut)', padding: 28 }}>
                    No completed stages recorded in this date window yet.
                  </td>
                </tr>
              ) : (
                leaderboard.map((row, idx) => {
                  const dir = dirByName[row.name];
                  const pct = Math.max(0, Math.min(100, Math.round((row.pts / maxPts) * 100)));
                  const isOpen = expandedUser === row.name;
                  const onTimeRate = row.positiveEvents
                    ? Math.round((row.onTimeEvents / row.positiveEvents) * 100)
                    : 0;
                  return (
                    <React.Fragment key={row.name}>
                      <tr
                        className={`kpi-row${isOpen ? ' open' : ''}`}
                        onClick={() => setExpandedUser(isOpen ? null : row.name)}
                      >
                        <td data-label="Rank">
                          <span className={`kpi-rank r${idx + 1 <= 3 ? idx + 1 : 'n'}`}>
                            #{idx + 1}
                          </span>
                        </td>
                        <td data-label="Personnel" className="m-card-head">
                          <div className="kpi-person">
                            <span className="kpi-av">{initialsOf(row.name)}</span>
                            <div>
                              <div className="kpi-pname">
                                <b>{row.name}</b>
                                {row.name === me.name && <span className="kpi-you">You</span>}
                              </div>
                              <div className="kpi-pmeta">
                                {dir
                                  ? `${dir.role} · ${dir.branch} · ${dir.location}`
                                  : `${row.positiveEvents} completed stage${row.positiveEvents === 1 ? '' : 's'}`}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td data-label="Stages">
                          <div className="kpi-mix">
                            <span className="kpi-m-chip hi">{row.positiveEvents} scored</span>
                            {row.reversals > 0 && (
                              <span className="kpi-m-chip rev">{row.reversals} reversed</span>
                            )}
                          </div>
                        </td>
                        <td data-label="On-Time">
                          <span className="kpi-ontime">
                            {row.onTimeEvents}/{row.positiveEvents} ({onTimeRate}%)
                          </span>
                        </td>
                        <td data-label="Points">
                          <span className="kpi-pts-pill">{round1(row.pts)} pts</span>
                        </td>
                        <td data-label="Pace">
                          <div className="kpi-bar-wrap">
                            <div className="kpi-bar-track">
                              <i style={{ width: `${pct}%` }} />
                            </div>
                            <span>{pct}%</span>
                          </div>
                        </td>
                      </tr>
                      {isOpen && (
                        <tr className="kpi-detail-row">
                          <td colSpan={6}>
                            <div className="kpi-events-drawer">
                              <div className="kpi-events-hd">
                                <b>Score Attribution Ledger — {row.name}</b>
                                <span>{row.events.length} total event(s) in window</span>
                              </div>
                              <div className="kpi-events-list">
                                {row.events
                                  .slice()
                                  .sort((a, b) => b.date.localeCompare(a.date))
                                  .slice(0, 12)
                                  .map((ev) => (
                                    <div key={ev.eventId} className="kpi-ev-item">
                                      <span className="kpi-ev-date">{ev.date}</span>
                                      <span className="kpi-ev-task">
                                        <b>{ev.reason}</b>
                                      </span>
                                      <span className={`kpi-ev-pts${ev.points < 0 ? ' neg' : ''}`}>
                                        {ev.points >= 0 ? `+${ev.points}` : ev.points} pts
                                      </span>
                                    </div>
                                  ))}
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
