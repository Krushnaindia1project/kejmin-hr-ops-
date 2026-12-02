import React, { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, LogOut, MessageSquare, QrCode, Smartphone } from 'lucide-react';
import {
  DirectoryEntry,
  Holiday,
  Priority,
  RepeatMode,
  WhatsAppSystemState,
  WorkflowPath,
} from '../types';
import {
  disconnectServerWhatsApp,
  getConnectedPhoneFromState,
  requestWhatsAppConnect,
} from '../services/whatsappService';
import {
  dayOffset,
  findHoliday,
  initialsOf,
  isSundayDate,
  nextDailyRunDate,
  todayStr,
  upcomingDailyRunDates,
} from '../utils/crypto';

interface WorkflowBuilderViewProps {
  directory: DirectoryEntry[];
  branches: string[];
  locations: string[];
  holidays: Holiday[];
  paths: WorkflowPath[];
  canCreateTasks: boolean;
  canDesignPaths: boolean;
  whatsappStatus?: WhatsAppSystemState;
  onWhatsAppStateChange?: (next: WhatsAppSystemState) => void;
  onOpenWhatsApp?: () => void;
  onToast?: (msg: string) => void;
  onCreateTask: (params: {
    title: string;
    branch: string;
    location: string;
    priority: Priority;
    dueAt: string;
    dueTime: string;
    repeatMode: RepeatMode;
    path: string[];
    pathId: string;
  }) => Promise<void>;
  onSaveTemplate: (name: string, stages: string[]) => Promise<void>;
}

const PRIORITY_POINTS: Record<Priority, { pts: number; hint: string }> = {
  Low: { pts: 1, hint: 'Standard tracking' },
  Medium: { pts: 3, hint: 'Elevated priority' },
  High: { pts: 5, hint: 'Critical escalation' },
};

export const WorkflowBuilderView: React.FC<WorkflowBuilderViewProps> = ({
  directory,
  branches,
  locations,
  holidays,
  paths,
  canCreateTasks,
  canDesignPaths,
  whatsappStatus,
  onWhatsAppStateChange,
  onOpenWhatsApp,
  onToast,
  onCreateTask,
  onSaveTemplate,
}) => {
  const [title, setTitle] = useState('');
  const [branch, setBranch] = useState(branches[0] || 'MIS');
  const [location, setLocation] = useState(locations[0] || 'Bengaluru Office');
  const [priority, setPriority] = useState<Priority>('Medium');
  const [dueAt, setDueAt] = useState(() => dayOffset(-5));
  const [repeatMode, setRepeatMode] = useState<RepeatMode>('none');
  const [dueTime, setDueTime] = useState('18:00');
  const [selectedTemplate, setSelectedTemplate] = useState('Blank');
  const [stages, setStages] = useState<string[]>(['', '']);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const [showSaveTpl, setShowSaveTpl] = useState(false);
  const [tplName, setTplName] = useState('');
  const [waDisconnecting, setWaDisconnecting] = useState(false);

  const waConnected = whatsappStatus?.status === 'connected';
  const waConnectedPhone = getConnectedPhoneFromState(whatsappStatus || null);

  // Silently pre-warm the WhatsApp QR socket when opening Workflow Builder while unlinked
  // so clicking "WhatsApp Connection" displays the QR instantaneously (~0ms wait)
  useEffect(() => {
    if (!onOpenWhatsApp || waConnected || whatsappStatus?.qr) return;
    requestWhatsAppConnect({ prewarm: true })
      .then((next) => {
        if (next.qr || next.status === 'connected') {
          onWhatsAppStateChange?.(next);
        }
      })
      .catch(() => {});
  }, [onOpenWhatsApp, waConnected, whatsappStatus?.qr, onWhatsAppStateChange]);

  const handleDisconnectWhatsApp = async () => {
    setWaDisconnecting(true);
    try {
      const next = await disconnectServerWhatsApp();
      onWhatsAppStateChange?.(next);
      onToast?.('WhatsApp disconnected');
    } catch (e: unknown) {
      onToast?.(e instanceof Error ? e.message : 'Unable to disconnect WhatsApp');
    } finally {
      setWaDisconnecting(false);
    }
  };

  const activeDir = useMemo(
    () => directory.filter((d) => d.active),
    [directory]
  );

  const employeeNames = useMemo(
    () => Array.from(new Set(activeDir.map((d) => d.name))).sort((a, b) => a.localeCompare(b)),
    [activeDir]
  );

  const dirByName = useMemo(() => {
    const map: Record<string, DirectoryEntry> = {};
    activeDir.forEach((d) => {
      map[d.name] = d;
    });
    return map;
  }, [activeDir]);

  const dailySchedulePreview = useMemo(() => {
    if (repeatMode !== 'daily' || !dueAt) return null;
    const isSun = isSundayDate(dueAt);
    const hol = findHoliday(dueAt, location, holidays);
    const firstRun = nextDailyRunDate(dueAt, location, holidays, true);
    const upcoming = upcomingDailyRunDates(firstRun, location, holidays, 3);
    let skippedNotice = '';
    if (isSun) {
      skippedNotice = `${dueAt} is a Sunday — automatically moved to ${firstRun}.`;
    } else if (hol) {
      skippedNotice = `${dueAt} is a holiday (${hol.name}) — automatically moved to ${firstRun}.`;
    }
    return { firstRun, upcoming, skippedNotice };
  }, [repeatMode, dueAt, location, holidays]);

  const handleTemplateChange = (val: string) => {
    setSelectedTemplate(val);
    setErr('');
    if (val === 'Blank') {
      setStages(['', '']);
      return;
    }
    const found = paths.find((p) => p.pathId === val);
    if (found && found.stages.length) {
      setStages([...found.stages]);
    } else {
      setStages(['', '']);
    }
  };

  const handleMoveStage = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= stages.length) return;
    const next = [...stages];
    const tmp = next[idx];
    next[idx] = next[target];
    next[target] = tmp;
    setStages(next);
  };

  const handleRemoveStage = (idx: number) => {
    if (stages.length <= 1) return;
    setStages(stages.filter((_, i) => i !== idx));
  };

  const handleReset = () => {
    setTitle('');
    setBranch(branches[0] || 'MIS');
    setLocation(locations[0] || 'Bengaluru Office');
    setPriority('Medium');
    setDueAt(dayOffset(-5));
    setRepeatMode('none');
    setDueTime('18:00');
    setSelectedTemplate('Blank');
    setStages(['', '']);
    setErr('');
  };

  const handleSubmit = async () => {
    if (!canCreateTasks) {
      setErr('Your role does not have permission to create tasks.');
      return;
    }
    setErr('');
    const cleanStages = stages.filter(Boolean);
    if (!title.trim() || !cleanStages.length) {
      setErr('Add a title and assign at least one stage owner.');
      return;
    }
    if (!dueAt) {
      setErr('Choose an initial target due date.');
      return;
    }
    if (repeatMode === 'daily' && !dueTime) {
      setErr('Set a due time cutoff for daily repeated workflows.');
      return;
    }
    setBusy(true);
    try {
      await onCreateTask({
        title: title.trim(),
        branch,
        location,
        priority,
        dueAt,
        dueTime: repeatMode === 'daily' ? dueTime : dueTime || '',
        repeatMode,
        path: cleanStages,
        pathId: selectedTemplate === 'Blank' ? '' : selectedTemplate,
      });
      handleReset();
    } finally {
      setBusy(false);
    }
  };

  const handleSaveTemplate = async () => {
    if (!canDesignPaths) {
      setErr('Your role does not have permission to design workflow paths.');
      return;
    }
    const cleanStages = stages.filter(Boolean);
    if (!tplName.trim() || !cleanStages.length) {
      setErr('Enter a template name and select at least one stage owner.');
      return;
    }
    setBusy(true);
    try {
      await onSaveTemplate(tplName.trim(), cleanStages);
      setTplName('');
      setShowSaveTpl(false);
    } finally {
      setBusy(false);
    }
  };

  const filledStages = stages.filter(Boolean);

  if (!canCreateTasks && !canDesignPaths) {
    return (
      <div className="view on" id="v-flow">
        <div className="glass sec" style={{ marginTop: 0 }}>
          <h3>Workflow builder</h3>
          <div className="sub">
            Your current role does not have permission to create tasks or design workflow paths.
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="view on" id="v-flow">
      {/* Executive Header */}
      <div className="wf-head">
        <div>
          <div className="wf-title-row">
            <h2>{canCreateTasks ? 'Workflow Builder & Protocol Dispatch' : 'Design Workflow Path Templates'}</h2>
            <span className="wf-badge">PROCESS ENGINE</span>
          </div>
          <p className="wf-sub">
            Configure multi-stage operational pipelines, handover ownership, and target SLA schedules
          </p>
        </div>

        <div className="wf-head-acts">
          <button
            type="button"
            className="wf-btn-sec"
            onClick={handleReset}
            disabled={busy}
          >
            Reset Form
          </button>
          {canDesignPaths && (
            <button
              type="button"
              className="wf-btn-dark"
              onClick={() => setShowSaveTpl((v) => !v)}
              disabled={busy}
            >
              {showSaveTpl ? 'Close Template Save' : 'Save Path as Template'}
            </button>
          )}
        </div>
      </div>

      {/* Template Loader Strip */}
      <div className="wf-tpl-bar glass">
        <div className="wf-tpl-left">
          <label htmlFor="tp">START FROM PRESET SOP</label>
          <select
            id="tp"
            value={selectedTemplate}
            onChange={(e) => handleTemplateChange(e.target.value)}
          >
            <option value="Blank">Blank Workflow (Custom Stages)</option>
            {paths.map((p) => (
              <option key={p.pathId} value={p.pathId}>
                {p.name} ({p.stages.length} stages)
              </option>
            ))}
          </select>
        </div>
        {paths.length > 0 && (
          <div className="wf-tpl-chips">
            <span className="wf-tpl-chips-lbl">Quick Presets:</span>
            {paths.slice(0, 4).map((p) => (
              <button
                key={p.pathId}
                type="button"
                className={`wf-tpl-chip${selectedTemplate === p.pathId ? ' on' : ''}`}
                onClick={() => handleTemplateChange(p.pathId)}
              >
                {p.name}
              </button>
            ))}
          </div>
        )}
      </div>

      {canDesignPaths && (!canCreateTasks || showSaveTpl) && (
        <div className="wf-save-tpl-box glass">
          <div>
            <h4>Save Current Handover Chain as Reusable SOP Template</h4>
            <p>Templates save all currently assigned stages ({filledStages.length} filled) for one-click reuse.</p>
          </div>
          <div className="wf-save-tpl-row">
            <input
              placeholder="e.g. Monthly Dispatch Audit SOP"
              value={tplName}
              onChange={(e) => setTplName(e.target.value)}
            />
            <button
              className="wf-btn-primary"
              type="button"
              disabled={busy}
              onClick={() => void handleSaveTemplate()}
            >
              Save Template
            </button>
          </div>
        </div>
      )}

      {/* Main 2-Column Builder Grid */}
      <div className="wf-grid">
        {/* Left Main Builder Column */}
        <div className="wf-main">
          {canCreateTasks && (
            <section className="wf-card glass">
              <div className="wf-step-hd">
                <span className="wf-step-num">1</span>
                <div>
                  <h3>Task Definition &amp; Parameters</h3>
                  <p>Set task title, branch scope, location, priority tier, and repeat schedule</p>
                </div>
              </div>

              <div className="wf-fields">
                <div className="wf-field wf-span-2">
                  <label htmlFor="ft">Task / Report Title *</label>
                  <input
                    id="ft"
                    placeholder="e.g. Dispatch reconciliation report – Plant 1"
                    value={title}
                    onChange={(e) => {
                      setTitle(e.target.value);
                      setErr('');
                    }}
                  />
                </div>

                <div className="wf-field">
                  <label htmlFor="fp">Importance / Priority</label>
                  <select
                    id="fp"
                    value={priority}
                    onChange={(e) => setPriority(e.target.value as Priority)}
                  >
                    <option value="Low">Low (1 pt / stage)</option>
                    <option value="Medium">Medium (3 pts / stage)</option>
                    <option value="High">High (5 pts / stage)</option>
                  </select>
                </div>

                <div className="wf-field">
                  <label htmlFor="fb">Branch / Department</label>
                  <select id="fb" value={branch} onChange={(e) => setBranch(e.target.value)}>
                    {branches.map((b) => (
                      <option key={b} value={b}>
                        {b}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="wf-field">
                  <label htmlFor="fl">Location / Mining Site</label>
                  <select id="fl" value={location} onChange={(e) => setLocation(e.target.value)}>
                    {locations.map((l) => (
                      <option key={l} value={l}>
                        {l}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="wf-field">
                  <label htmlFor="fdue">Target Due Date *</label>
                  <input
                    id="fdue"
                    type="date"
                    value={dueAt}
                    onChange={(e) => setDueAt(e.target.value)}
                  />
                </div>

                <div className="wf-field">
                  <label htmlFor="frep">Execution Cadence</label>
                  <select
                    id="frep"
                    value={repeatMode}
                    onChange={(e) => {
                      const mode = e.target.value as RepeatMode;
                      setRepeatMode(mode);
                      if (mode === 'daily') {
                        setDueAt(nextDailyRunDate(todayStr(), location, holidays, true));
                        if (!dueTime) setDueTime('18:00');
                      }
                      setErr('');
                    }}
                  >
                    <option value="none">One-time (does not repeat)</option>
                    <option value="daily">Daily (skips Sundays &amp; holidays)</option>
                  </select>
                </div>

                <div className="wf-field">
                  <label htmlFor="ftime">
                    Due Time Cutoff{repeatMode === 'daily' ? ' *' : ' (optional)'}
                  </label>
                  <input
                    id="ftime"
                    type="time"
                    value={dueTime}
                    onChange={(e) => {
                      setDueTime(e.target.value);
                      setErr('');
                    }}
                  />
                </div>
              </div>

              {dailySchedulePreview && (
                <div className="wf-daily-note">
                  <div>
                    <b>Daily schedule active:</b> Runs every working day at{' '}
                    <b>{dueTime || '18:00'}</b>, automatically skipping <b>Sundays</b> and dates on the{' '}
                    <b>Holiday calendar</b> for {location}.
                  </div>
                  {dailySchedulePreview.skippedNotice && (
                    <div className="wf-daily-warn">{dailySchedulePreview.skippedNotice}</div>
                  )}
                  <div className="wf-daily-next">
                    Upcoming runs: <b>{dailySchedulePreview.upcoming.join(' · ')}</b>
                  </div>
                </div>
              )}
            </section>
          )}

          <section className="wf-card glass">
            <div className="wf-step-hd">
              <span className="wf-step-num">2</span>
              <div style={{ flex: 1 }}>
                <h3>Process Path &amp; Multi-Tier Handover Hierarchy</h3>
                <p>Each stage advances sequentially to the next assigned owner when marked done</p>
              </div>
              <button
                className="wf-btn-sec"
                id="as"
                type="button"
                disabled={stages.length >= 12}
                onClick={() => setStages([...stages, ''])}
              >
                + Add Stage
              </button>
            </div>

            <div className="wf-stages" id="stg">
              {stages.map((st, idx) => {
                const owner = st ? dirByName[st] : undefined;
                return (
                  <React.Fragment key={idx}>
                    <div className={`wf-stage-card${st ? ' filled' : ''}`}>
                      <div className="wf-stage-badge">LEVEL {idx + 1}</div>
                      <div className="wf-stage-body">
                        <label htmlFor={`stg-sel-${idx}`}>Stage {idx + 1} Owner</label>
                        <select
                          id={`stg-sel-${idx}`}
                          value={st}
                          onChange={(e) => {
                            const next = [...stages];
                            next[idx] = e.target.value;
                            setStages(next);
                            setErr('');
                          }}
                        >
                          <option value="">Select personnel…</option>
                          {employeeNames.map((n) => (
                            <option key={n} value={n}>
                              {n}
                            </option>
                          ))}
                        </select>
                        {owner && (
                          <div className="wf-stage-owner-meta">
                            {owner.role} · {owner.branch} · {owner.location}
                          </div>
                        )}
                      </div>
                      <div className="wf-stage-acts">
                        <button
                          type="button"
                          className="wf-ic-btn"
                          title="Move stage up"
                          aria-label={`Move stage ${idx + 1} up`}
                          disabled={idx === 0}
                          onClick={() => handleMoveStage(idx, -1)}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="wf-ic-btn"
                          title="Move stage down"
                          aria-label={`Move stage ${idx + 1} down`}
                          disabled={idx === stages.length - 1}
                          onClick={() => handleMoveStage(idx, 1)}
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          className="wf-ic-btn danger"
                          title="Remove stage"
                          aria-label={`Remove stage ${idx + 1}`}
                          disabled={stages.length <= 1}
                          onClick={() => handleRemoveStage(idx)}
                        >
                          ×
                        </button>
                      </div>
                    </div>
                    {idx < stages.length - 1 && (
                      <div className="wf-stage-conn" aria-hidden="true">
                        <span>↓ Handover to Level {idx + 2}</span>
                      </div>
                    )}
                  </React.Fragment>
                );
              })}
            </div>

            {err && <div className="er" style={{ marginTop: 14 }}>{err}</div>}

            <div className="wf-footer-bar">
              <button
                type="button"
                className="wf-btn-sec"
                onClick={() => setStages([...stages, ''])}
                disabled={stages.length >= 12}
              >
                + Add Level Stage
              </button>
              <div className="wf-footer-r">
                <button
                  type="button"
                  className="wf-btn-sec"
                  onClick={handleReset}
                  disabled={busy}
                >
                  Discard
                </button>
                {canCreateTasks && (
                  <button
                    className="wf-btn-primary"
                    id="ct"
                    type="button"
                    disabled={busy}
                    onClick={() => void handleSubmit()}
                  >
                    {busy ? 'Dispatching…' : 'Create Task & Dispatch'}
                  </button>
                )}
              </div>
            </div>
          </section>
        </div>

        {/* Right Preview Column (uses <section> to avoid fixed-sidebar collision) */}
        <section className="wf-aside" aria-label="Pipeline schema preview">
          <div className="wf-side-card glass">
            <div className="wf-side-hd">
              <h4>Pipeline Schema Preview</h4>
              <span className="wf-side-cnt">
                {filledStages.length}/{stages.length} Ready
              </span>
            </div>

            {filledStages.length === 0 ? (
              <div className="wf-side-empty">
                Select stage owners on the left to preview the live handover sequence.
              </div>
            ) : (
              <div className="wf-flow-list">
                {stages.map((st, idx) => {
                  const owner = st ? dirByName[st] : undefined;
                  return (
                    <div key={idx} className={`wf-flow-node${st ? '' : ' pending'}`}>
                      <span className="wf-flow-av">{st ? initialsOf(st) : idx + 1}</span>
                      <div className="wf-flow-copy">
                        <b>{st || `Unassigned Level ${idx + 1}`}</b>
                        <span>
                          {owner ? `${owner.role} · ${owner.location}` : `Stage ${idx + 1} of ${stages.length}`}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="wf-side-card glass">
            <h4>Stage &amp; Merit Summary</h4>
            <div className="wf-sum-list">
              <div>
                <span>Target Title</span>
                <b>{title.trim() || 'Untitled'}</b>
              </div>
              <div>
                <span>Scope</span>
                <b>
                  {branch} · {location}
                </b>
              </div>
              <div>
                <span>Priority Value</span>
                <b>
                  {priority} ({PRIORITY_POINTS[priority].pts} pts/stage)
                </b>
              </div>
              <div>
                <span>Max Possible Merit</span>
                <b>
                  {filledStages.length * PRIORITY_POINTS[priority].pts} base ·{' '}
                  {filledStages.length * PRIORITY_POINTS[priority].pts * 1.5} on-time
                </b>
              </div>
              <div>
                <span>Target Schedule</span>
                <b>
                  {dueAt || 'Unset'}
                  {dueTime ? ` · ${dueTime}` : ''} ({repeatMode === 'daily' ? 'Daily' : 'One-time'})
                </b>
              </div>
            </div>
          </div>

          <div className="wf-tip-card">
            <b>Automatic Handover Protocol</b>
            <p>
              Each assigned officer receives an instant notification alert as soon as the previous stage completes or sends back work with a reason.
            </p>
          </div>

          {onOpenWhatsApp && (
            <div className={`wf-side-card glass wf-wa-card${waConnected ? ' is-connected' : ''}`}>
              <div className="wf-wa-hd">
                <div className="wf-wa-title">
                  <span className={`wf-wa-ic${waConnected ? ' is-connected' : ''}`} aria-hidden="true">
                    <MessageSquare size={15} />
                  </span>
                  <h4>WhatsApp Connection</h4>
                </div>
                <span className={`wa-pill ${waConnected ? 'wa-pill-ok' : 'wa-pill-warn'}`}>
                  <span className={`wa-dot ${waConnected ? 'is-ok' : 'is-off'}`} aria-hidden="true" />
                  {waConnected
                    ? 'WA Connected'
                    : whatsappStatus?.status === 'connecting' ||
                      whatsappStatus?.status === 'initializing'
                    ? 'Connecting...'
                    : 'Not Linked'}
                </span>
              </div>

              {waConnected ? (
                <div className="wf-wa-body">
                  <div className="wf-wa-linked-box">
                    <div className="wf-wa-linked-top">
                      <CheckCircle2 size={14} />
                      <span>Linked Sender Account</span>
                    </div>
                    <div className="wf-wa-linked-num">
                      <Smartphone size={14} />
                      <span>{waConnectedPhone || 'Linked WhatsApp Account'}</span>
                    </div>
                    {whatsappStatus?.name && (
                      <div className="wf-wa-linked-name">{whatsappStatus.name}</div>
                    )}
                  </div>
                  <p className="wf-wa-desc">
                    Messages dispatch from this WhatsApp account and stay remembered automatically until disconnected.
                  </p>
                  <div className="wf-wa-acts">
                    <button
                      type="button"
                      className="wf-wa-manage-btn"
                      onClick={onOpenWhatsApp}
                    >
                      WhatsApp Connection
                    </button>
                    <button
                      type="button"
                      className="wf-wa-disconnect-btn"
                      disabled={waDisconnecting}
                      onClick={() => void handleDisconnectWhatsApp()}
                    >
                      <LogOut size={13} />
                      <span>{waDisconnecting ? 'Disconnecting…' : 'Disconnect'}</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="wf-wa-body">
                  <p className="wf-wa-desc">
                    Link the WhatsApp account from which task reminder messages will be sent. Once scanned, it stays connected until someone disconnects it.
                  </p>
                  <button
                    type="button"
                    className="wf-wa-connect-btn"
                    onClick={onOpenWhatsApp}
                  >
                    <QrCode size={15} />
                    <span>WhatsApp Connection</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
