import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  FileText,
  KeyRound,
  Link2,
  Plus,
  RotateCcw,
  Save,
  Search,
  Send,
  Trash2,
  Users,
} from 'lucide-react';
import { DirectoryEntry, ViewId, WhatsAppSystemState } from '../types';
import { logAuditEvent } from '../services/firestoreService';
import {
  DEFAULT_APP_ACCESS_URL,
  DEFAULT_EMPLOYEE_PASSWORD,
  DEFAULT_WHATSAPP_TEMPLATES,
  enqueueMissingPhoneTemplateLog,
  formatWhatsAppPhoneDisplay,
  getCachedWhatsAppTemplates,
  renderWhatsAppTemplate,
  resolveUserPhone,
  saveWhatsAppTemplates,
  sendDirectWhatsAppTemplateMessage,
  subscribeWhatsAppTemplates,
  UserPhoneLookupIndex,
  WhatsAppMessageTemplate,
} from '../services/whatsappService';

interface WhatsAppTemplatesViewProps {
  me?: DirectoryEntry;
  directory: DirectoryEntry[];
  branches: string[];
  whatsappStatus: WhatsAppSystemState;
  userPhoneLookup: UserPhoneLookupIndex;
  onNavigate: (v: ViewId) => void;
  onToast?: (msg: string) => void;
}

const PLACEHOLDER_CHIPS: Array<{ token: string; label: string }> = [
  { token: '{employeeName}', label: 'Employee Name' },
  { token: '{userId}', label: 'User ID' },
  { token: '{password}', label: 'Password' },
  { token: '{appUrl}', label: 'Access Link' },
  { token: '{department}', label: 'Department' },
  { token: '{role}', label: 'Role' },
  { token: '{location}', label: 'Location' },
];

const TEMPLATE_CATEGORIES: WhatsAppMessageTemplate['category'][] = [
  'Access & Onboarding',
  'Task Reminder',
  'Attendance',
  'Announcement',
];

function renderFormattedWhatsAppPreview(text: string): React.ReactNode {
  const lines = text.split('\n');
  return lines.map((line, lineIdx) => {
    // Parse *bold* and `monospace` tokens safely as React nodes (never raw HTML)
    const parts: React.ReactNode[] = [];
    const regex = /(\*[^*]+\*|`[^`]+`)/g;
    let lastIdx = 0;
    let match: RegExpExecArray | null = null;
    while ((match = regex.exec(line)) !== null) {
      if (match.index > lastIdx) {
        parts.push(line.slice(lastIdx, match.index));
      }
      const token = match[0];
      if (token.startsWith('*') && token.endsWith('*')) {
        parts.push(<strong key={`${lineIdx}-${match.index}`}>{token.slice(1, -1)}</strong>);
      } else if (token.startsWith('`') && token.endsWith('`')) {
        parts.push(<code key={`${lineIdx}-${match.index}`}>{token.slice(1, -1)}</code>);
      }
      lastIdx = match.index + token.length;
    }
    if (lastIdx < line.length) {
      parts.push(line.slice(lastIdx));
    }
    return (
      <React.Fragment key={lineIdx}>
        {parts.length > 0 ? parts : '\u00A0'}
        {lineIdx < lines.length - 1 && <br />}
      </React.Fragment>
    );
  });
}

export const WhatsAppTemplatesView: React.FC<WhatsAppTemplatesViewProps> = ({
  me,
  directory,
  branches,
  whatsappStatus,
  userPhoneLookup,
  onNavigate,
  onToast,
}) => {
  const [templates, setTemplates] = useState<WhatsAppMessageTemplate[]>(() =>
    getCachedWhatsAppTemplates()
  );
  const [selectedTplId, setSelectedTplId] = useState<string>('employee_access');
  const [draftName, setDraftName] = useState('');
  const [draftCategory, setDraftCategory] =
    useState<WhatsAppMessageTemplate['category']>('Access & Onboarding');
  const [draftDesc, setDraftDesc] = useState('');
  const [draftBody, setDraftBody] = useState('');
  const [savingTpl, setSavingTpl] = useState(false);
  const [creatingNew, setCreatingNew] = useState(false);

  // Credential & access link parameters
  const [appUrl, setAppUrl] = useState(DEFAULT_APP_ACCESS_URL);
  const [defaultPassword, setDefaultPassword] = useState(DEFAULT_EMPLOYEE_PASSWORD);
  const [showPassword, setShowPassword] = useState(true);

  // Employee selection & dispatch state
  const [empSearch, setEmpSearch] = useState('');
  const [deptFilter, setDeptFilter] = useState('All');
  const [selectedEmpIds, setSelectedEmpIds] = useState<Set<string>>(() => new Set());
  const [sentEmpIds, setSentEmpIds] = useState<Set<string>>(() => new Set());
  const [busyEmpId, setBusyEmpId] = useState<string | null>(null);
  const [bulkProgress, setBulkProgress] = useState<{
    current: number;
    total: number;
    label: string;
  } | null>(null);
  const [confirmMode, setConfirmMode] = useState<'all' | 'selected' | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isWaConnected = whatsappStatus.status === 'connected';

  useEffect(() => {
    const unsub = subscribeWhatsAppTemplates((loaded) => {
      setTemplates(loaded);
    });
    return () => unsub();
  }, []);

  const selectedTemplate = useMemo(
    () => templates.find((t) => t.id === selectedTplId) || templates[0],
    [templates, selectedTplId]
  );

  // Sync editor draft when switching templates
  useEffect(() => {
    if (creatingNew || !selectedTemplate) return;
    setDraftName(selectedTemplate.name);
    setDraftCategory(selectedTemplate.category);
    setDraftDesc(selectedTemplate.description);
    setDraftBody(selectedTemplate.body);
  }, [selectedTemplate, creatingNew]);

  const isDirty = useMemo(() => {
    if (creatingNew) return Boolean(draftName.trim() || draftBody.trim());
    if (!selectedTemplate) return false;
    return (
      draftName !== selectedTemplate.name ||
      draftCategory !== selectedTemplate.category ||
      draftDesc !== selectedTemplate.description ||
      draftBody !== selectedTemplate.body
    );
  }, [creatingNew, selectedTemplate, draftName, draftCategory, draftDesc, draftBody]);

  // Active employees enriched with auto-picked phone from User Management / RTDB
  const activeEmployees = useMemo(() => {
    return directory
      .filter((d) => d.active)
      .map((emp) => {
        const resolved =
          resolveUserPhone(emp.docId, userPhoneLookup).isReady
            ? resolveUserPhone(emp.docId, userPhoneLookup)
            : resolveUserPhone(emp.empId, userPhoneLookup).isReady
            ? resolveUserPhone(emp.empId, userPhoneLookup)
            : resolveUserPhone(emp.name, userPhoneLookup);
        return {
          emp,
          resolved,
          phoneDisplay: resolved.isReady ? formatWhatsAppPhoneDisplay(resolved.phone) : '',
        };
      })
      .sort((a, b) => a.emp.name.localeCompare(b.emp.name));
  }, [directory, userPhoneLookup]);

  const filteredEmployees = useMemo(() => {
    const q = empSearch.trim().toLowerCase();
    return activeEmployees.filter(({ emp, phoneDisplay }) => {
      if (deptFilter !== 'All' && emp.branch !== deptFilter) return false;
      if (!q) return true;
      return (
        emp.name.toLowerCase().includes(q) ||
        emp.empId.toLowerCase().includes(q) ||
        emp.role.toLowerCase().includes(q) ||
        emp.branch.toLowerCase().includes(q) ||
        emp.location.toLowerCase().includes(q) ||
        phoneDisplay.toLowerCase().includes(q)
      );
    });
  }, [activeEmployees, empSearch, deptFilter]);

  const readyAllEmployees = useMemo(
    () => activeEmployees.filter((item) => item.resolved.isReady),
    [activeEmployees]
  );

  const readyFilteredEmployees = useMemo(
    () => filteredEmployees.filter((item) => item.resolved.isReady),
    [filteredEmployees]
  );

  const selectedReadyEmployees = useMemo(
    () => activeEmployees.filter((item) => item.resolved.isReady && selectedEmpIds.has(item.emp.docId)),
    [activeEmployees, selectedEmpIds]
  );

  const allFilteredReadySelected =
    readyFilteredEmployees.length > 0 &&
    readyFilteredEmployees.every((item) => selectedEmpIds.has(item.emp.docId));

  // Employee used for live preview (first checked employee, or first WA-Ready employee, or first active)
  const previewEmployee = useMemo(() => {
    if (selectedReadyEmployees.length > 0) return selectedReadyEmployees[0].emp;
    if (readyAllEmployees.length > 0) return readyAllEmployees[0].emp;
    return activeEmployees[0]?.emp || null;
  }, [selectedReadyEmployees, readyAllEmployees, activeEmployees]);

  const buildMessageForEmployee = (emp: DirectoryEntry | null) =>
    renderWhatsAppTemplate(draftBody, {
      employeeName: emp?.name || 'Charan Koushik',
      userId: emp?.empId || 'charan',
      password: defaultPassword.trim() || DEFAULT_EMPLOYEE_PASSWORD,
      appUrl: appUrl.trim() || DEFAULT_APP_ACCESS_URL,
      department: emp?.branch || 'Operations',
      role: emp?.role || 'Employee',
      location: emp?.location || 'Head Office',
      taskTitle: 'Daily Operational Report',
      dueDate: 'Today 18:00',
    });

  const livePreviewText = useMemo(
    () => buildMessageForEmployee(previewEmployee),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [draftBody, previewEmployee, defaultPassword, appUrl]
  );

  const handleInsertPlaceholder = (token: string) => {
    const el = textareaRef.current;
    if (!el) {
      setDraftBody((prev) => `${prev}${token}`);
      return;
    }
    const start = el.selectionStart ?? draftBody.length;
    const end = el.selectionEnd ?? draftBody.length;
    const next = `${draftBody.slice(0, start)}${token}${draftBody.slice(end)}`;
    setDraftBody(next);
    window.requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + token.length, start + token.length);
    });
  };

  const handleSaveTemplate = async () => {
    if (!draftName.trim() || !draftBody.trim()) {
      onToast?.('Please enter both a template name and message content');
      return;
    }
    setSavingTpl(true);
    try {
      let nextList: WhatsAppMessageTemplate[];
      let targetId = selectedTplId;
      if (creatingNew) {
        targetId = `tpl_${Date.now()}`;
        const created: WhatsAppMessageTemplate = {
          id: targetId,
          name: draftName.trim(),
          category: draftCategory,
          description: draftDesc.trim() || 'Custom operational WhatsApp template',
          body: draftBody,
          builtIn: false,
          updatedAt: Date.now(),
        };
        nextList = [...templates, created];
      } else {
        nextList = templates.map((t) =>
          t.id === selectedTplId
            ? {
                ...t,
                name: draftName.trim(),
                category: draftCategory,
                description: draftDesc.trim(),
                body: draftBody,
                updatedAt: Date.now(),
              }
            : t
        );
      }
      await saveWhatsAppTemplates(nextList);
      setTemplates(nextList);
      setSelectedTplId(targetId);
      setCreatingNew(false);
      if (me) {
        void logAuditEvent({
          actor: me.name,
          actorUserId: me.empId,
          category: 'WhatsApp',
          action: creatingNew
            ? `created WhatsApp message template "${draftName.trim()}" (${draftCategory})`
            : `updated WhatsApp message template "${draftName.trim()}" (${draftCategory})`,
          target: targetId,
        });
      }
      onToast?.('Message template saved');
    } catch (err: unknown) {
      onToast?.(err instanceof Error ? err.message : 'Unable to save message template');
    } finally {
      setSavingTpl(false);
    }
  };

  const handleResetDefaultTemplate = async () => {
    const builtIn = DEFAULT_WHATSAPP_TEMPLATES.find((t) => t.id === selectedTplId);
    if (!builtIn) return;
    setDraftName(builtIn.name);
    setDraftCategory(builtIn.category);
    setDraftDesc(builtIn.description);
    setDraftBody(builtIn.body);
    const nextList = templates.map((t) => (t.id === builtIn.id ? { ...builtIn, updatedAt: Date.now() } : t));
    setTemplates(nextList);
    await saveWhatsAppTemplates(nextList).catch(() => {});
    if (me) {
      void logAuditEvent({
        actor: me.name,
        actorUserId: me.empId,
        category: 'WhatsApp',
        action: `restored default WhatsApp template "${builtIn.name}"`,
        target: builtIn.id,
      });
    }
    onToast?.('Template restored to default');
  };

  const handleDeleteCustomTemplate = async () => {
    if (!selectedTemplate || selectedTemplate.builtIn) return;
    const deletedName = selectedTemplate.name;
    const deletedId = selectedTemplate.id;
    const nextList = templates.filter((t) => t.id !== selectedTemplate.id);
    setTemplates(nextList);
    setSelectedTplId(nextList[0]?.id || 'employee_access');
    await saveWhatsAppTemplates(nextList).catch(() => {});
    if (me) {
      void logAuditEvent({
        actor: me.name,
        actorUserId: me.empId,
        category: 'Delete',
        action: `deleted custom WhatsApp template "${deletedName}"`,
        target: deletedId,
      });
    }
    onToast?.('Custom template deleted');
  };

  const handleStartNewTemplate = () => {
    setCreatingNew(true);
    setDraftName('');
    setDraftCategory('Announcement');
    setDraftDesc('');
    setDraftBody(
      `Dear *{employeeName}*,\n\n` +
        `Warm greetings from *KEJ Minerals Private Limited*.\n\n` +
        `Please sign in to *KEJMIN OPS* ({appUrl}) using your User ID \`{userId}\` for the latest update.\n\n` +
        `Warm regards,\n*KEJMIN OPS Administration*`
    );
  };

  const toggleSelectEmployee = (docId: string) => {
    setSelectedEmpIds((prev) => {
      const next = new Set(prev);
      if (next.has(docId)) next.delete(docId);
      else next.add(docId);
      return next;
    });
  };

  const toggleSelectAllFiltered = () => {
    setSelectedEmpIds((prev) => {
      const next = new Set(prev);
      if (allFilteredReadySelected) {
        readyFilteredEmployees.forEach((item) => next.delete(item.emp.docId));
      } else {
        readyFilteredEmployees.forEach((item) => next.add(item.emp.docId));
      }
      return next;
    });
  };

  const handleSendSingle = async (item: (typeof activeEmployees)[number]) => {
    if (!isWaConnected) {
      onToast?.('Connect WhatsApp in Workflow Builder first');
      return;
    }
    if (!item.resolved.isReady) {
      onToast?.(`No valid mobile number for ${item.emp.name} — add it in User management`);
      return;
    }
    if (!draftBody.trim()) {
      onToast?.('Message content cannot be empty');
      return;
    }

    setBusyEmpId(item.emp.docId);
    try {
      const msg = buildMessageForEmployee(item.emp);
      const tplLabel = draftName.trim() || selectedTemplate?.name || 'WhatsApp Message';
      await sendDirectWhatsAppTemplateMessage({
        employee: item.emp,
        resolved: item.resolved,
        message: msg,
        templateTitle: tplLabel,
      });
      setSentEmpIds((prev) => {
        const next = new Set(prev);
        next.add(item.emp.docId);
        return next;
      });
      if (me) {
        void logAuditEvent({
          actor: me.name,
          actorUserId: me.empId,
          category: 'WhatsApp',
          action: `sent WhatsApp template "${tplLabel}" to ${item.emp.name} (@${item.emp.empId}, ${formatWhatsAppPhoneDisplay(item.resolved.phone)})`,
          target: item.emp.empId,
        });
      }
      onToast?.(
        `Sent "${tplLabel}" to ${item.emp.name} (${formatWhatsAppPhoneDisplay(item.resolved.phone)})`
      );
    } catch (err: unknown) {
      onToast?.(err instanceof Error ? err.message : `Could not send message to ${item.emp.name}`);
    } finally {
      setBusyEmpId(null);
    }
  };

  const runBulkSend = async (mode: 'all' | 'selected') => {
    setConfirmMode(null);
    if (!isWaConnected) {
      onToast?.('Connect WhatsApp in Workflow Builder first');
      return;
    }
    if (!draftBody.trim()) {
      onToast?.('Message content cannot be empty');
      return;
    }

    const targets = mode === 'all' ? activeEmployees : activeEmployees.filter((i) => selectedEmpIds.has(i.emp.docId));
    if (targets.length === 0) {
      onToast?.('No employees selected to send');
      return;
    }

    const tplLabel = draftName.trim() || selectedTemplate?.name || 'WhatsApp Message';
    let sentCount = 0;
    let skippedNoPhone = 0;
    let failedCount = 0;
    const newlySent: string[] = [];

    for (let idx = 0; idx < targets.length; idx++) {
      const item = targets[idx];
      setBulkProgress({
        current: idx + 1,
        total: targets.length,
        label: `Sending to ${item.emp.name} (${idx + 1}/${targets.length})…`,
      });
      const msg = buildMessageForEmployee(item.emp);

      if (!item.resolved.isReady) {
        skippedNoPhone += 1;
        await enqueueMissingPhoneTemplateLog({
          employee: item.emp,
          templateTitle: tplLabel,
          message: msg,
        }).catch(() => {});
        continue;
      }

      try {
        await sendDirectWhatsAppTemplateMessage({
          employee: item.emp,
          resolved: item.resolved,
          message: msg,
          templateTitle: tplLabel,
        });
        sentCount += 1;
        newlySent.push(item.emp.docId);
      } catch {
        failedCount += 1;
      }

      // Gentle 550ms pacing between bulk WhatsApp sends to stay smooth & safe
      if (idx < targets.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, 550));
      }
    }

    if (newlySent.length > 0) {
      setSentEmpIds((prev) => {
        const next = new Set(prev);
        newlySent.forEach((id) => next.add(id));
        return next;
      });
    }

    setBulkProgress(null);

    const summaryParts: string[] = [];
    if (sentCount > 0) summaryParts.push(`Sent to ${sentCount} employee${sentCount === 1 ? '' : 's'}`);
    if (skippedNoPhone > 0) summaryParts.push(`${skippedNoPhone} skipped (no phone)`);
    if (failedCount > 0) summaryParts.push(`${failedCount} failed`);
    const summaryText = summaryParts.join(' · ') || 'No messages sent';
    if (me) {
      void logAuditEvent({
        actor: me.name,
        actorUserId: me.empId,
        category: 'WhatsApp',
        action: `dispatched bulk WhatsApp template "${tplLabel}" (${mode === 'all' ? 'All users' : 'Selected users'}): ${summaryText}`,
        target: selectedTemplate?.id || 'bulk-dispatch',
      });
    }
    onToast?.(summaryText);
  };

  return (
    <div className="wat-wrap">
      {/* Header strip */}
      <div className="wat-banner glass">
        <div className="wat-banner-l">
          <span className="wat-banner-ic" aria-hidden="true">
            <FileText size={18} />
          </span>
          <div>
            <h3>Message Templates &amp; Employee Access Dispatch</h3>
            <p>
              Customize polite WhatsApp templates and send personalized KEJMIN OPS User IDs, passwords, and portal links to all employees or selected staff.
            </p>
          </div>
        </div>
        <div className="wat-banner-r">
          {isWaConnected ? (
            <span className="wa-pill wa-pill-ok">
              <span className="wa-dot is-ok" aria-hidden="true" />
              WA Connected
            </span>
          ) : (
            <button
              type="button"
              className="wat-link-wa-btn"
              onClick={() => onNavigate('flow')}
            >
              <span className="wa-dot is-off" aria-hidden="true" />
              Connect WhatsApp in Workflow Builder
            </button>
          )}
        </div>
      </div>

      {/* Section 1: Template Library + Editor + Live Preview */}
      <div className="wat-grid">
        {/* Left: Template list */}
        <div className="wat-list-card glass">
          <div className="wat-card-hd">
            <div>
              <h4>All Message Templates</h4>
              <span>{templates.length} available</span>
            </div>
            <button
              type="button"
              className="wat-new-btn"
              onClick={handleStartNewTemplate}
            >
              <Plus size={14} />
              <span>New</span>
            </button>
          </div>

          <div className="wat-tpl-list">
            {templates.map((tpl) => {
              const active = !creatingNew && tpl.id === selectedTplId;
              return (
                <button
                  key={tpl.id}
                  type="button"
                  className={`wat-tpl-item${active ? ' on' : ''}`}
                  onClick={() => {
                    setCreatingNew(false);
                    setSelectedTplId(tpl.id);
                  }}
                >
                  <div className="wat-tpl-item-top">
                    <b>{tpl.name}</b>
                    <span className="wat-cat-pill">{tpl.category}</span>
                  </div>
                  <p>{tpl.description}</p>
                </button>
              );
            })}
          </div>
        </div>

        {/* Right: Editor & Live Preview */}
        <div className="wat-editor-card glass">
          <div className="wat-editor-hd">
            <div className="wat-editor-inputs">
              <input
                type="text"
                className="wat-name-inp"
                placeholder="Template name (e.g. Employee Login & Portal Access)"
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
              />
              <select
                className="wat-cat-sel"
                value={draftCategory}
                onChange={(e) =>
                  setDraftCategory(e.target.value as WhatsAppMessageTemplate['category'])
                }
              >
                {TEMPLATE_CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div className="wat-editor-acts">
              {!creatingNew && selectedTemplate?.builtIn && (
                <button
                  type="button"
                  className="wat-sec-btn"
                  title="Restore default polite template"
                  onClick={() => void handleResetDefaultTemplate()}
                >
                  <RotateCcw size={13} />
                  <span>Reset</span>
                </button>
              )}
              {!creatingNew && selectedTemplate && !selectedTemplate.builtIn && (
                <button
                  type="button"
                  className="wat-del-btn"
                  title="Delete custom template"
                  onClick={() => void handleDeleteCustomTemplate()}
                >
                  <Trash2 size={13} />
                </button>
              )}
              <button
                type="button"
                className="wat-save-btn"
                disabled={savingTpl || !isDirty}
                onClick={() => void handleSaveTemplate()}
              >
                <Save size={13} />
                <span>{savingTpl ? 'Saving…' : creatingNew ? 'Create Template' : 'Save Template'}</span>
              </button>
            </div>
          </div>

          <div className="wat-chips-row">
            <span className="wat-chips-lbl">Insert dynamic field:</span>
            {PLACEHOLDER_CHIPS.map((chip) => (
              <button
                key={chip.token}
                type="button"
                className="wat-var-chip"
                title={`Insert ${chip.token}`}
                onClick={() => handleInsertPlaceholder(chip.token)}
              >
                {chip.label}
              </button>
            ))}
          </div>

          <div className="wat-split-editor">
            <div className="wat-ta-wrap">
              <label htmlFor="wat-body-ta">Message Content</label>
              <textarea
                id="wat-body-ta"
                ref={textareaRef}
                rows={12}
                value={draftBody}
                onChange={(e) => setDraftBody(e.target.value)}
                placeholder="Write a polite WhatsApp message template..."
              />
            </div>

            <div className="wat-preview-wrap">
              <div className="wat-preview-hd">
                <span>Live WhatsApp Preview</span>
                {previewEmployee && (
                  <span className="wat-preview-emp">
                    Sample: {previewEmployee.name} (@{previewEmployee.empId})
                  </span>
                )}
              </div>
              <div className="wat-wa-bubble">
                {renderFormattedWhatsAppPreview(livePreviewText)}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Section 2: Send Employee Credentials & Access Link */}
      <div className="wat-dispatch-card glass">
        <div className="wat-dispatch-hd">
          <div>
            <h4>
              <Users size={16} />
              <span>Send Employee User ID, Password &amp; Access Link</span>
            </h4>
            <p>
              User IDs are automatically fetched from <b>User Management</b> and mobile numbers sync live from employee profiles. Send to everyone at once or pick individual employees below.
            </p>
          </div>
        </div>

        {/* Access Link + Shared Password Settings Row */}
        <div className="wat-cred-bar">
          <div className="wat-cred-field">
            <label htmlFor="wat-app-url">
              <Link2 size={13} />
              <span>Application Access Link</span>
            </label>
            <input
              id="wat-app-url"
              type="url"
              value={appUrl}
              onChange={(e) => setAppUrl(e.target.value)}
              placeholder="https://kejminerals.ai.studio/"
            />
          </div>

          <div className="wat-cred-field">
            <label htmlFor="wat-def-pass">
              <KeyRound size={13} />
              <span>Employee Password</span>
            </label>
            <div className="wat-pass-wrap">
              <input
                id="wat-def-pass"
                type={showPassword ? 'text' : 'password'}
                value={defaultPassword}
                onChange={(e) => setDefaultPassword(e.target.value)}
                placeholder="Enter shared password"
              />
              <button
                type="button"
                className="wat-pass-eye"
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                onClick={() => setShowPassword((v) => !v)}
              >
                {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
          </div>

          <div className="wat-cred-stat">
            <span className="wat-stat-pill ok">
              <CheckCircle2 size={13} />
              {readyAllEmployees.length} WA Ready
            </span>
            {activeEmployees.length - readyAllEmployees.length > 0 && (
              <span className="wat-stat-pill warn">
                <AlertTriangle size={13} />
                {activeEmployees.length - readyAllEmployees.length} No Phone
              </span>
            )}
          </div>
        </div>

        {/* Search, Department Filter, and Bulk Dispatch Buttons */}
        <div className="wat-toolbar">
          <div className="wat-toolbar-l">
            <div className="wa-log-search">
              <Search size={14} />
              <input
                type="text"
                placeholder="Search employee name, User ID, phone..."
                value={empSearch}
                onChange={(e) => setEmpSearch(e.target.value)}
              />
            </div>
            <select
              className="wat-dept-sel"
              value={deptFilter}
              onChange={(e) => setDeptFilter(e.target.value)}
            >
              <option value="All">All Departments</option>
              {branches.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
          </div>

          <div className="wat-toolbar-r">
            <button
              type="button"
              className="wat-send-sel-btn"
              disabled={
                !isWaConnected ||
                selectedReadyEmployees.length === 0 ||
                bulkProgress !== null
              }
              title={
                !isWaConnected
                  ? 'Connect WhatsApp in Workflow Builder first'
                  : selectedReadyEmployees.length === 0
                  ? 'Select one or more WA Ready employees below'
                  : `Send "${draftName || selectedTemplate?.name}" to ${selectedReadyEmployees.length} selected employees`
              }
              onClick={() => setConfirmMode('selected')}
            >
              <Send size={14} />
              <span>
                Send Selected{selectedReadyEmployees.length > 0 ? ` (${selectedReadyEmployees.length})` : ''}
              </span>
            </button>

            <button
              type="button"
              className="wa-notify-all-btn"
              disabled={
                !isWaConnected ||
                readyAllEmployees.length === 0 ||
                bulkProgress !== null
              }
              title={
                !isWaConnected
                  ? 'Connect WhatsApp in Workflow Builder first'
                  : `Send "${draftName || selectedTemplate?.name}" to all ${readyAllEmployees.length} WA Ready employees`
              }
              onClick={() => setConfirmMode('all')}
            >
              <Send size={14} />
              <span>Send to All Users ({readyAllEmployees.length} Ready)</span>
            </button>
          </div>
        </div>

        {/* Safe Confirmation Strip for Bulk Dispatch */}
        {confirmMode && !bulkProgress && (
          <div className="wat-confirm-bar">
            <div>
              <b>
                Confirm WhatsApp Dispatch — &ldquo;{draftName.trim() || selectedTemplate?.name}&rdquo;
              </b>
              <span>
                {confirmMode === 'all'
                  ? `This will send personalized WhatsApp messages (with each user's User ID, password, and access link) to all ${readyAllEmployees.length} WA-Ready employees${
                      activeEmployees.length - readyAllEmployees.length > 0
                        ? ` (${activeEmployees.length - readyAllEmployees.length} without phone numbers will be safely skipped)`
                        : ''
                    }.`
                  : `This will send personalized WhatsApp messages to ${selectedReadyEmployees.length} selected employee${
                      selectedReadyEmployees.length === 1 ? '' : 's'
                    }.`}
              </span>
            </div>
            <div className="wat-confirm-acts">
              <button
                type="button"
                className="wat-sec-btn"
                onClick={() => setConfirmMode(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="wa-notify-all-btn"
                onClick={() => void runBulkSend(confirmMode)}
              >
                <Send size={14} />
                <span>Confirm &amp; Send Now</span>
              </button>
            </div>
          </div>
        )}

        {/* Live Bulk Progress Bar */}
        {bulkProgress && (
          <div className="wat-progress-bar">
            <div className="wat-progress-copy">
              <b>{bulkProgress.label}</b>
              <span>
                {Math.round((bulkProgress.current / Math.max(1, bulkProgress.total)) * 100)}%
              </span>
            </div>
            <div className="wat-progress-track">
              <div
                className="wat-progress-fill"
                style={{
                  width: `${Math.round(
                    (bulkProgress.current / Math.max(1, bulkProgress.total)) * 100
                  )}%`,
                }}
              />
            </div>
          </div>
        )}

        {/* Employee Selection Table */}
        <div className="wa-log-table-wrap">
          <table className="wa-log-table wat-emp-table">
            <thead>
              <tr>
                <th style={{ width: 42 }}>
                  <input
                    type="checkbox"
                    aria-label="Select all WA Ready employees"
                    checked={allFilteredReadySelected}
                    disabled={readyFilteredEmployees.length === 0 || bulkProgress !== null}
                    onChange={toggleSelectAllFiltered}
                  />
                </th>
                <th>Employee</th>
                <th>User ID</th>
                <th>Department</th>
                <th>WhatsApp Phone</th>
                <th style={{ textAlign: 'right' }}>Action</th>
              </tr>
            </thead>
            <tbody>
              {filteredEmployees.length === 0 ? (
                <tr>
                  <td colSpan={6} className="wa-log-empty">
                    No employees match your current filter.
                  </td>
                </tr>
              ) : (
                filteredEmployees.map((item) => {
                  const { emp, resolved, phoneDisplay } = item;
                  const isChecked = selectedEmpIds.has(emp.docId);
                  const isSent = sentEmpIds.has(emp.docId);
                  const isBusy = busyEmpId === emp.docId || bulkProgress !== null;

                  return (
                    <tr key={emp.docId} className={isChecked ? 'wat-row-sel' : ''}>
                      <td>
                        <input
                          type="checkbox"
                          aria-label={`Select ${emp.name}`}
                          checked={isChecked}
                          disabled={!resolved.isReady || bulkProgress !== null}
                          onChange={() => toggleSelectEmployee(emp.docId)}
                        />
                      </td>
                      <td>
                        <div className="wa-log-emp">{emp.name}</div>
                        <div className="wa-log-meta">
                          {emp.role} · {emp.location}
                        </div>
                      </td>
                      <td>
                        <span className="wat-uid-chip">{emp.empId}</span>
                      </td>
                      <td>
                        <span className="wat-dept-txt">{emp.branch}</span>
                      </td>
                      <td>
                        {resolved.isReady ? (
                          <div className="wat-phone-cell">
                            <span className="wa-log-phone">{phoneDisplay}</span>
                            <span className="wa-badge-ready">WA Ready</span>
                          </div>
                        ) : (
                          <span
                            className="wa-badge-nophone"
                            title="Add mobile number in User management"
                          >
                            <AlertTriangle size={12} />
                            No Phone
                          </span>
                        )}
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        {!isWaConnected ? (
                          <button
                            type="button"
                            className="wa-bell-btn is-disabled"
                            disabled
                            title="Connect WhatsApp in Workflow Builder first"
                          >
                            <Send size={13} />
                            <span>Send</span>
                          </button>
                        ) : !resolved.isReady ? (
                          <span className="wat-muted-txt">Add phone in Users</span>
                        ) : isSent ? (
                          <button
                            type="button"
                            className="wa-bell-btn is-sent"
                            disabled={isBusy}
                            title={`Already sent to ${emp.name} (${phoneDisplay}) — click to resend`}
                            onClick={() => void handleSendSingle(item)}
                          >
                            <Check size={13} />
                            <span>{busyEmpId === emp.docId ? 'Sending…' : 'Sent'}</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="wa-bell-btn"
                            disabled={isBusy}
                            title={`Send "${draftName || selectedTemplate?.name}" to ${emp.name} (${phoneDisplay})`}
                            onClick={() => void handleSendSingle(item)}
                          >
                            <Send size={13} />
                            <span>{busyEmpId === emp.docId ? 'Sending…' : 'Send'}</span>
                          </button>
                        )}
                      </td>
                    </tr>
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
