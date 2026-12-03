import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  connectGoogleDrive,
  trySilentDriveTokenRefresh,
} from '../firebase';
import { logAuditEvent } from '../services/firestoreService';
import {
  askKejminMailAi,
  buildMailBriefing,
  buildShareableBriefingText,
  CompanyMailStatus,
  connectCompanyMailAppPasswordOnServer,
  connectCompanyMailOnServer,
  deleteMailDraft,
  deleteMailRecord,
  deleteOfficialGmailDraftOnServer,
  disconnectCompanyMailOnServer,
  downloadUrlAttachmentViaTicket,
  fetchCompanyMailStatus,
  fetchDailyMailUpdates,
  fetchGmailAttachmentBlob,
  fetchGmailMessageDetail,
  fetchServerGmailDrafts,
  fetchServerMailMeta,
  fetchServerSentMails,
  formatIstDateHeading,
  generateQuickPeekAiBrief,
  getCurrentIstClock,
  getSenderInitials,
  getTodayIstDateStr,
  getVisibleMailItems,
  GmailScopeUpgradeError,
  HydratedGmailMessageDetail,
  loadLocalDeletedMailIds,
  loadRecentMailSearches,
  MailConnectionRequiredError,
  MailTokenExpiredError,
  OFFICIAL_COMPANY_GMAIL,
  OutgoingMailAttachmentPayload,
  persistRecentMailSearches,
  removeAttachmentFromMailRecord,
  resolveAttachmentToOutgoingPayload,
  runIntelligentSearch,
  sanitizeEmailHtml,
  saveMailDraft,
  saveOfficialGmailDraftOnServer,
  sendOfficialGmailMailOnServer,
  splitHighlightSegments,
  subscribeDailyMailUpdates,
  uploadAttachmentToMailRecord,
} from '../services/mailUpdatesService';
import {
  ClassifiedMailItem,
  DirectoryEntry,
  isDeveloperRole,
  MailAiChatResponse,
  MailAiQuickPeekResponse,
  MailAttachmentItem,
  MailDepartment,
  MailFolderId,
  MailUpdateRecord,
} from '../types';

interface MailUpdateViewProps {
  me: DirectoryEntry;
  isAdmin?: boolean;
  onToast: (msg: string) => void;
}

interface PopoutMailWindow {
  id: string;
  item: ClassifiedMailItem;
  left: number;
  top: number;
  width: number;
  height: number;
  minimized: boolean;
  maximized: boolean;
  zIndex: number;
}

interface KejminChatMessage {
  id: string;
  role: 'user' | 'ai' | 'error';
  text: string;
  aiData?: MailAiChatResponse;
  timestampIst: string;
}

const FOLDER_NAMES: Record<MailFolderId, string> = {
  all: 'All Mail',
  important: 'Important Executive',
  finance: 'Finance Vault (All)',
  sent: 'Sent Items',
  drafts: 'Drafts',
  Operations: 'Operations',
  Dispatch: 'Dispatch',
  'Lab/Quality': 'Lab / Quality',
  Finance: 'Finance, Invoices & Banking',
  HR: 'HR & Admin',
  General: 'General & Tenders',
  spam: 'Junk / AI Spam',
};

const QUICK_AI_PROMPTS: { label: string; prompt: string }[] = [
  { label: "Today's MD Update", prompt: "Give me today's complete executive update for MD" },
  { label: 'Kirloskar Status', prompt: 'What is the Kirloskar invoice, PO & dispatch status?' },
  { label: 'Finance & Bank', prompt: 'Summarize all Finance, Bank alerts & pending payments' },
  { label: 'Urgent Actions', prompt: 'What urgent actions or approvals need immediate attention?' },
  { label: 'Sent Mails', prompt: 'Show what mails were sent by KMPL today' },
  { label: 'Draft Mails', prompt: 'Summarize all draft mails and pending replies' },
];

function getViewportZoom(): number {
  if (typeof window === 'undefined') return 1;
  try {
    const z = Number.parseFloat(window.getComputedStyle(document.documentElement).zoom || '1');
    return Number.isFinite(z) && z > 0 ? z : 1;
  } catch {
    return 1;
  }
}

const HighlightedText: React.FC<{ text: string; query: string }> = ({ text, query }) => {
  const segments = useMemo(() => splitHighlightSegments(text, query), [text, query]);
  if (segments.length === 1 && !segments[0].highlight) {
    return <>{segments[0].text}</>;
  }
  return (
    <>
      {segments.map((seg, idx) =>
        seg.highlight ? (
          <mark key={idx} className="outlook-search-mark">
            {seg.text}
          </mark>
        ) : (
          <React.Fragment key={idx}>{seg.text}</React.Fragment>
        )
      )}
    </>
  );
};

type MailConfirmAction =
  | {
      kind: 'send';
      to: string;
      cc?: string;
      subject: string;
      body: string;
      gmailDraftId?: string;
      attachments?: OutgoingMailAttachmentPayload[];
    }
  | {
      kind: 'update_draft';
      to: string;
      cc?: string;
      subject: string;
      body: string;
      gmailDraftId: string;
      attachments?: OutgoingMailAttachmentPayload[];
    }
  | {
      kind: 'delete_draft';
      item: ClassifiedMailItem;
    }
  | {
      kind: 'delete_mail';
      item: ClassifiedMailItem;
    }
  | {
      kind: 'disconnect_mail';
    };

interface AttachmentPreviewModalState {
  filename: string;
  mimeType: string;
  srcUrl: string;
  att?: MailAttachmentItem;
}

function formatMailFileSize(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getFileTypeBadgeLabel(filename: string, mimeType?: string): { code: string; tone: string } {
  const m = (mimeType || '').toLowerCase();
  const f = (filename || '').toLowerCase();
  if (m.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp)$/.test(f)) return { code: 'IMG', tone: 'img' };
  if (m === 'application/pdf' || f.endsWith('.pdf')) return { code: 'PDF', tone: 'pdf' };
  if (m.includes('sheet') || m.includes('excel') || /\.(xlsx|xls|csv)$/.test(f)) return { code: 'XLS', tone: 'xls' };
  if (m.includes('word') || /\.(docx?|rtf)$/.test(f)) return { code: 'DOC', tone: 'doc' };
  if (m.includes('zip') || /\.(zip|rar|7z)$/.test(f)) return { code: 'ZIP', tone: 'zip' };
  if (m.startsWith('video/') || /\.(mp4|mov|webm)$/.test(f)) return { code: 'VID', tone: 'vid' };
  if (m.startsWith('audio/') || /\.(mp3|wav|m4a)$/.test(f)) return { code: 'AUD', tone: 'aud' };
  return { code: 'FILE', tone: 'std' };
}

function fileToBase64Payload(file: File): Promise<OutgoingMailAttachmentPayload> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = res.indexOf(',');
      const base64 = commaIdx !== -1 ? res.slice(commaIdx + 1) : res;
      resolve({
        filename: file.name,
        mimeType: file.type || 'application/octet-stream',
        dataBase64: base64,
        sizeBytes: file.size,
      });
    };
    reader.onerror = () => reject(new Error(`Unable to read "${file.name}"`));
    reader.readAsDataURL(file);
  });
}

const EMPTY_MAIL_STATUS: CompanyMailStatus = {
  connected: false,
  mode: 'none',
  permanentConfigured: false,
  liveTokenActive: false,
  needsSilentRefresh: false,
  canComposeLive: false,
  hasComposeScope: false,
  accountEmail: null,
  configuredEmail: OFFICIAL_COMPANY_GMAIL,
  matchesConfiguredEmail: false,
  hintEmail: OFFICIAL_COMPANY_GMAIL,
  connectedBy: null,
  connectedAt: null,
  lastSyncAt: null,
  cachedDraftCount: 0,
  manuallyDisconnected: false,
};

export const MailUpdateView: React.FC<MailUpdateViewProps> = ({ me, isAdmin, onToast }) => {
  const canManageOfficialMail = Boolean(
    isAdmin || isDeveloperRole(me.role) || me.role === 'Company Owner'
  );
  const [todayIst, setTodayIst] = useState<string>(() => getTodayIstDateStr());
  const [selectedDate, setSelectedDate] = useState<string>(() => getTodayIstDateStr());
  const [istClock, setIstClock] = useState<string>(() => getCurrentIstClock());

  const [records, setRecords] = useState<MailUpdateRecord[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [spamOverrides, setSpamOverrides] = useState<Record<string, boolean>>({});

  // Outlook Workspace Navigation & Filter State
  const [showFolderPane, setShowFolderPane] = useState<boolean>(true);
  const [activeFolder, setActiveFolder] = useState<MailFolderId>('important');
  const [onlyUrgent, setOnlyUrgent] = useState<boolean>(false);
  const [showKpiCards, setShowKpiCards] = useState<boolean>(false);
  const [showHighlightCards, setShowHighlightCards] = useState<boolean>(false);
  const [mobileReadingOpen, setMobileReadingOpen] = useState<boolean>(false);

  // Global Smart Search State
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [searchDropdownOpen, setSearchDropdownOpen] = useState<boolean>(false);
  const [recentSearches, setRecentSearches] = useState<string[]>(() => loadRecentMailSearches());
  const searchWrapperRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Selection & Multi-Window Pop-Out State
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [openWindows, setOpenWindows] = useState<PopoutMailWindow[]>([]);
  const topZRef = useRef<number>(100);

  // MD Quick Peek Modal State
  const [quickPeekOpen, setQuickPeekOpen] = useState<boolean>(false);
  const [quickPeekAiBrief, setQuickPeekAiBrief] = useState<MailAiQuickPeekResponse | null>(null);
  const [quickPeekAiLoading, setQuickPeekAiLoading] = useState<boolean>(false);
  const [quickPeekAiError, setQuickPeekAiError] = useState<string | null>(null);

  // KEJMIN AI Drawer State
  const [aiDrawerOpen, setAiDrawerOpen] = useState<boolean>(false);
  const [aiMode, setAiMode] = useState<'ask' | 'analyze'>('ask');
  const [aiInput, setAiInput] = useState<string>('');
  const [aiLoading, setAiLoading] = useState<boolean>(false);
  const [chatHistory, setChatHistory] = useState<KejminChatMessage[]>([]);
  const chatFeedRef = useRef<HTMLDivElement>(null);

  // Draft & Direct Send Composer Modal State
  const [draftModalOpen, setDraftModalOpen] = useState<boolean>(false);
  const [draftEditId, setDraftEditId] = useState<string | undefined>(undefined);
  const [draftTo, setDraftTo] = useState<string>('');
  const [draftCc, setDraftCc] = useState<string>('');
  const [draftSubject, setDraftSubject] = useState<string>('');
  const [draftBody, setDraftBody] = useState<string>('');
  const [draftDept, setDraftDept] = useState<MailDepartment>('General');
  const [draftAttachments, setDraftAttachments] = useState<OutgoingMailAttachmentPayload[]>([]);
  const [existingDraftAttachments, setExistingDraftAttachments] = useState<MailAttachmentItem[]>([]);
  const [existingDraftMsgId, setExistingDraftMsgId] = useState<string | undefined>(undefined);
  const [composerDropActive, setComposerDropActive] = useState<boolean>(false);
  const [draftSaving, setDraftSaving] = useState<boolean>(false);
  const [draftSending, setDraftSending] = useState<boolean>(false);
  const [draftAiGenerating, setDraftAiGenerating] = useState<boolean>(false);
  const [pendingMailConfirm, setPendingMailConfirm] = useState<MailConfirmAction | null>(null);
  const [confirmBusy, setConfirmBusy] = useState<boolean>(false);
  const composerFileInputRef = useRef<HTMLInputElement>(null);
  const rpFileInputRef = useRef<HTMLInputElement>(null);

  // Reading Pane Upload & Server Deletion/Attachment Meta State
  const [serverDeletedIds, setServerDeletedIds] = useState<string[]>([]);
  const [extraAttachmentsMap, setExtraAttachmentsMap] = useState<Record<string, MailAttachmentItem[]>>({});
  const [removedAttachmentKeysMap, setRemovedAttachmentKeysMap] = useState<Record<string, string[]>>({});
  const [uploadingMailAtt, setUploadingMailAtt] = useState<boolean>(false);
  const [rpDropActive, setRpDropActive] = useState<boolean>(false);

  // Rich Mail Body Hydration & Attachment Preview State
  const [hydratedMap, setHydratedMap] = useState<Record<string, HydratedGmailMessageDetail>>({});
  const [hydratingIds, setHydratingIds] = useState<Record<string, boolean>>({});
  const [attBlobUrlMap, setAttBlobUrlMap] = useState<Record<string, string>>({});
  const [attLoadingMap, setAttLoadingMap] = useState<Record<string, boolean>>({});
  const [previewAttachment, setPreviewAttachment] = useState<AttachmentPreviewModalState | null>(null);

  // Persistent Server-Backed Official Gmail Connection State (connects ONCE, never asks repeatedly)
  const [mailStatus, setMailStatus] = useState<CompanyMailStatus>(EMPTY_MAIL_STATUS);
  const [gmailDrafts, setGmailDrafts] = useState<MailUpdateRecord[]>([]);
  const [gmailSentMails, setGmailSentMails] = useState<MailUpdateRecord[]>([]);
  const [gmailDraftsLive, setGmailDraftsLive] = useState<boolean>(false);
  const [gmailLoading, setGmailLoading] = useState<boolean>(false);
  const [gmailConnecting, setGmailConnecting] = useState<boolean>(false);
  const [gmailError, setGmailError] = useState<string | null>(null);
  const [gmailNeedsScopeUpgrade, setGmailNeedsScopeUpgrade] = useState<boolean>(false);
  const [appPassOpen, setAppPassOpen] = useState<boolean>(false);
  const [appPassEmail, setAppPassEmail] = useState<string>(OFFICIAL_COMPANY_GMAIL);
  const [appPassSecret, setAppPassSecret] = useState<string>('');
  const [appPassConnecting, setAppPassConnecting] = useState<boolean>(false);
  const silentMailRefreshRef = useRef<boolean>(false);

  // Keep IST date and clock updated cleanly
  useEffect(() => {
    const id = window.setInterval(() => {
      const nextIst = getTodayIstDateStr();
      setTodayIst((prev) => {
        if (prev !== nextIst) {
          setSelectedDate((cur) => (cur === prev ? nextIst : cur));
        }
        return nextIst;
      });
      setIstClock(getCurrentIstClock());
    }, 30_000);
    return () => window.clearInterval(id);
  }, []);

  // Close Smart Search dropdown on outside click
  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (searchWrapperRef.current && !searchWrapperRef.current.contains(e.target as Node)) {
        setSearchDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  // Scroll chat feed to bottom when messages update
  useEffect(() => {
    if (chatFeedRef.current) {
      chatFeedRef.current.scrollTop = chatFeedRef.current.scrollHeight;
    }
  }, [chatHistory, aiLoading, aiDrawerOpen]);

  // Subscribe live to /daily_mail_updates/{YYYY-MM-DD} + REST fallback
  useEffect(() => {
    let active = true;
    setLoading(true);
    setErrorMsg(null);
    setQuickPeekAiBrief(null);
    setQuickPeekAiError(null);

    const unsubscribe = subscribeDailyMailUpdates(
      selectedDate,
      (rows) => {
        if (!active) return;
        setRecords(rows);
        setLoading(false);
        setErrorMsg(null);
      },
      async () => {
        try {
          const fallbackRows = await fetchDailyMailUpdates(selectedDate);
          if (!active) return;
          setRecords(fallbackRows);
          setErrorMsg(null);
        } catch (err) {
          if (!active) return;
          setErrorMsg(
            err instanceof Error
              ? err.message
              : 'Could not load mail updates for the selected IST date.'
          );
        } finally {
          if (active) setLoading(false);
        }
      }
    );

    return () => {
      active = false;
      unsubscribe();
    };
  }, [selectedDate]);

  const refreshMailStatus = useCallback(async (): Promise<CompanyMailStatus | null> => {
    try {
      const status = await fetchCompanyMailStatus();
      setMailStatus(status);
      if (status.connected && status.hasComposeScope) {
        setGmailNeedsScopeUpgrade(false);
      }
      return status;
    } catch {
      return null;
    }
  }, []);

  // Zero-popup background token renewal for Admin/Developer browsers
  const attemptSilentMailReconnect = useCallback(
    async (hintEmail?: string | null): Promise<boolean> => {
      if (!canManageOfficialMail || silentMailRefreshRef.current) return false;
      silentMailRefreshRef.current = true;
      try {
        const freshToken = await trySilentDriveTokenRefresh(hintEmail);
        if (!freshToken) return false;
        const updatedStatus = await connectCompanyMailOnServer(freshToken, me.name);
        setMailStatus(updatedStatus);
        setGmailError(null);
        if (updatedStatus.hasComposeScope) {
          setGmailNeedsScopeUpgrade(false);
        }
        return true;
      } catch {
        return false;
      } finally {
        silentMailRefreshRef.current = false;
      }
    },
    [canManageOfficialMail, me.name]
  );

  // Sync live Gmail drafts via persistent server Official Mail connection (never drops offline between refreshes)
  const syncGmailDrafts = useCallback(
    async (silent = false) => {
      setGmailLoading(true);
      if (!silent) setGmailError(null);
      try {
        let res = await fetchServerGmailDrafts();
        if (res.connected && res.needsSilentRefresh && canManageOfficialMail) {
          const refreshed = await attemptSilentMailReconnect(res.hintEmail || res.accountEmail);
          if (refreshed) {
            res = await fetchServerGmailDrafts();
          }
        }
        setGmailDrafts(res.drafts);
        setGmailDraftsLive(res.live);
        setGmailError(null);
        await refreshMailStatus();
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Unable to fetch drafts from Official Gmail.';
        if (!silent) {
          setGmailError(msg);
          onToast(msg);
        }
      } finally {
        setGmailLoading(false);
      }
    },
    [attemptSilentMailReconnect, canManageOfficialMail, onToast, refreshMailStatus]
  );

  const targetMailEmail = mailStatus.configuredEmail || OFFICIAL_COMPANY_GMAIL;
  const isDifferentMailConnected = Boolean(
    mailStatus.connected &&
      mailStatus.accountEmail &&
      mailStatus.accountEmail.includes('@') &&
      mailStatus.accountEmail.trim().toLowerCase() !== targetMailEmail.toLowerCase()
  );

  // One-time Official Gmail Connect / Switch (persisted encrypted on server for all logins & sessions)
  const handleConnectGmail = useCallback(
    async (preferredEmail?: string) => {
      if (gmailConnecting) return;
      setGmailConnecting(true);
      setGmailError(null);
      try {
        const candidateHint =
          preferredEmail ||
          (!mailStatus.connected
            ? targetMailEmail
            : mailStatus.hintEmail ||
              (mailStatus.accountEmail && !mailStatus.accountEmail.toLowerCase().endsWith('@kejmin.in')
                ? mailStatus.accountEmail
                : targetMailEmail));
        const hint =
          candidateHint && !candidateHint.toLowerCase().endsWith('@kejmin.in')
            ? candidateHint
            : targetMailEmail;
        const result = await connectGoogleDrive(hint);
        const updated = await connectCompanyMailOnServer(result.accessToken, me.name);
        setMailStatus(updated);
        setGmailNeedsScopeUpgrade(false);
        await Promise.all([
          syncGmailDrafts(true),
          fetchServerSentMails()
            .then((r) => {
              if (Array.isArray(r.sentMails)) setGmailSentMails(r.sentMails);
            })
            .catch(() => {}),
        ]);
        const connectedEmail = updated.accountEmail || result.user.email || '';
        void logAuditEvent({
          actor: me.name,
          actorUserId: me.empId,
          category: 'Mail',
          action: `connected Official Gmail via OAuth (${connectedEmail || targetMailEmail})`,
          target: connectedEmail || targetMailEmail,
        });
        if (
          connectedEmail &&
          connectedEmail.includes('@') &&
          connectedEmail.trim().toLowerCase() !== targetMailEmail.toLowerCase()
        ) {
          onToast(
            `Connected ${connectedEmail} (if you intended ${targetMailEmail}, click "Switch to ${targetMailEmail}")`
          );
        } else {
          onToast(
            `Official Gmail connected once (${connectedEmail || targetMailEmail}) — ready to send directly`
          );
        }
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : 'Google sign-in was cancelled or failed.';
        setGmailError(msg);
        onToast(msg);
      } finally {
        setGmailConnecting(false);
      }
    },
    [
      gmailConnecting,
      mailStatus.connected,
      mailStatus.hintEmail,
      mailStatus.accountEmail,
      targetMailEmail,
      me.name,
      me.empId,
      syncGmailDrafts,
      onToast,
    ]
  );

  const handleConnectGmailAppPassword = useCallback(async () => {
    if (appPassConnecting) return;
    const cleanEmail = (appPassEmail || targetMailEmail).trim().toLowerCase();
    const cleanPass = appPassSecret.replace(/\s+/g, '').trim();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      setGmailError(`Enter a valid Gmail address (e.g. ${targetMailEmail}).`);
      return;
    }
    if (!cleanPass || cleanPass.length < 8) {
      setGmailError('Paste the 16-character Gmail App Password from myaccount.google.com/apppasswords.');
      return;
    }

    setAppPassConnecting(true);
    setGmailError(null);
    try {
      const updated = await connectCompanyMailAppPasswordOnServer(cleanEmail, cleanPass, me.name);
      setMailStatus(updated);
      setAppPassSecret('');
      setAppPassOpen(false);
      setGmailNeedsScopeUpgrade(false);
      await Promise.all([
        syncGmailDrafts(true),
        fetchServerSentMails()
          .then((r) => {
            if (Array.isArray(r.sentMails)) setGmailSentMails(r.sentMails);
          })
          .catch(() => {}),
      ]);
      void logAuditEvent({
        actor: me.name,
        actorUserId: me.empId,
        category: 'Mail',
        action: `connected Official Gmail via App Password (${updated.accountEmail || cleanEmail})`,
        target: updated.accountEmail || cleanEmail,
      });
      onToast(`Connected ${updated.accountEmail || cleanEmail} permanently via Gmail App Password`);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Could not verify Gmail App Password credentials.';
      setGmailError(msg);
      onToast(msg);
    } finally {
      setAppPassConnecting(false);
    }
  }, [appPassConnecting, appPassEmail, appPassSecret, targetMailEmail, me.name, me.empId, syncGmailDrafts, onToast]);

  const handleDisconnectOfficialMail = useCallback(async () => {
    setConfirmBusy(true);
    const prevEmail = mailStatus.accountEmail || targetMailEmail;
    try {
      const updated = await disconnectCompanyMailOnServer();
      setMailStatus(updated);
      setGmailDrafts([]);
      setGmailSentMails([]);
      setHydratedMap({});
      setGmailDraftsLive(false);
      setGmailNeedsScopeUpgrade(false);
      setPendingMailConfirm(null);
      void logAuditEvent({
        actor: me.name,
        actorUserId: me.empId,
        category: 'Mail',
        action: `disconnected Official Company Gmail (${prevEmail})`,
        target: prevEmail,
        before: 'connected',
        after: 'disconnected',
      });
      onToast('Official Company Gmail disconnected');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not disconnect Official Mail.');
    } finally {
      setConfirmBusy(false);
    }
  }, [mailStatus.accountEmail, targetMailEmail, me.name, me.empId, onToast]);

  const syncServerMailMeta = useCallback(async () => {
    try {
      const meta = await fetchServerMailMeta();
      setServerDeletedIds(Array.isArray(meta.deletedIds) ? meta.deletedIds : []);
      setExtraAttachmentsMap(meta.extraAttachments || {});
      setRemovedAttachmentKeysMap(meta.removedAttachmentKeys || {});
    } catch {
      // Non-fatal
    }
  }, []);

  // Initial load & silent background keep-alive (never re-prompts user once connected)
  useEffect(() => {
    let active = true;
    void (async () => {
      const [status] = await Promise.all([refreshMailStatus(), syncServerMailMeta()]);
      if (!active) return;
      if (status?.connected) {
        await Promise.all([
          syncGmailDrafts(true),
          fetchServerSentMails()
            .then((r) => {
              if (active && Array.isArray(r.sentMails)) setGmailSentMails(r.sentMails);
            })
            .catch(() => {}),
        ]);
      }
    })();

    const statusInterval = window.setInterval(() => {
      void refreshMailStatus();
    }, 60_000);

    return () => {
      active = false;
      window.clearInterval(statusInterval);
    };
  }, [refreshMailStatus, syncGmailDrafts, syncServerMailMeta]);

  useEffect(() => {
    if (!canManageOfficialMail || !mailStatus.connected || mailStatus.manuallyDisconnected) return;
    if (mailStatus.needsSilentRefresh || !mailStatus.liveTokenActive) {
      void attemptSilentMailReconnect(mailStatus.hintEmail || mailStatus.accountEmail).then(
        (ok) => {
          if (ok) void syncGmailDrafts(true);
        }
      );
    }
    const renewTimer = window.setInterval(() => {
      void attemptSilentMailReconnect(mailStatus.hintEmail || mailStatus.accountEmail);
    }, 35 * 60_000);
    return () => window.clearInterval(renewTimer);
  }, [
    canManageOfficialMail,
    mailStatus.connected,
    mailStatus.needsSilentRefresh,
    mailStatus.liveTokenActive,
    mailStatus.manuallyDisconnected,
    mailStatus.hintEmail,
    mailStatus.accountEmail,
    attemptSilentMailReconnect,
    syncGmailDrafts,
  ]);

  const deletedIdSet = useMemo(() => {
    const localDeleted = loadLocalDeletedMailIds(selectedDate);
    return new Set([...serverDeletedIds, ...localDeleted]);
  }, [serverDeletedIds, selectedDate]);

  // Merge live RTDB mail records with real Gmail drafts, direct-sent mails, deleted tombstones, and portal attachments
  const mergedRecords = useMemo(() => {
    const map = new Map<string, MailUpdateRecord>();
    for (const r of records) map.set(r.id, r);
    for (const g of gmailDrafts) {
      if (!map.has(g.id)) map.set(g.id, g);
    }
    for (const s of gmailSentMails) {
      if (!map.has(s.id)) map.set(s.id, s);
    }
    const filtered: MailUpdateRecord[] = [];
    for (const rec of map.values()) {
      const rawKey = rec.id.replace(/^draft_/, '');
      if (
        deletedIdSet.has(rec.id) ||
        deletedIdSet.has(rawKey) ||
        (rec.gmailMessageId && deletedIdSet.has(rec.gmailMessageId))
      ) {
        continue;
      }
      const extras = extraAttachmentsMap[rec.id] || [];
      const removed = new Set(removedAttachmentKeysMap[rec.id] || []);
      if (extras.length === 0 && removed.size === 0) {
        filtered.push(rec);
        continue;
      }
      const baseDetails = Array.isArray(rec.attachmentDetails) ? rec.attachmentDetails : [];
      const combinedDetails = [...baseDetails, ...extras.filter((e) => !baseDetails.some((b) => b.id === e.id))]
        .filter((d) => !removed.has(d.id || '') && !removed.has(d.filename));
      const combinedNames = Array.from(
        new Set(
          [
            ...(Array.isArray(rec.attachments) ? rec.attachments : []).filter((n) => !removed.has(n)),
            ...combinedDetails.map((d) => d.filename),
          ].filter(Boolean)
        )
      );
      filtered.push({
        ...rec,
        attachments: combinedNames.length > 0 ? combinedNames : undefined,
        attachmentDetails: combinedDetails.length > 0 ? combinedDetails : undefined,
      });
    }
    return filtered;
  }, [records, gmailDrafts, gmailSentMails, deletedIdSet, extraAttachmentsMap, removedAttachmentKeysMap]);

  // Classified briefing derived from merged RTDB records + real Gmail drafts
  const briefing = useMemo(
    () => buildMailBriefing(mergedRecords, selectedDate, spamOverrides),
    [mergedRecords, selectedDate, spamOverrides]
  );

  const allItems = useMemo(
    () =>
      [...briefing.companyItems, ...briefing.draftItems, ...briefing.ignoredItems].sort(
        (a, b) => b.sortMillis - a.sortMillis
      ),
    [briefing.companyItems, briefing.draftItems, briefing.ignoredItems]
  );

  const visibleItems = useMemo(
    () => getVisibleMailItems(allItems, activeFolder, searchQuery, onlyUrgent),
    [allItems, activeFolder, searchQuery, onlyUrgent]
  );

  // Keep selected item synced with visible items
  useEffect(() => {
    if (visibleItems.length === 0) {
      setSelectedItemId(null);
      return;
    }
    if (!selectedItemId || !visibleItems.some((i) => i.id === selectedItemId)) {
      setSelectedItemId(visibleItems[0].id);
    }
  }, [visibleItems, selectedItemId]);

  const selectedItem = useMemo(
    () => allItems.find((i) => i.id === selectedItemId) || null,
    [allItems, selectedItemId]
  );

  // Refs keep hydration & blob loaders stable (prevents cascading effect loops) and allow clean Blob URL revocation on unmount
  const hydratedMapRef = useRef(hydratedMap);
  hydratedMapRef.current = hydratedMap;
  const hydratingIdsRef = useRef(hydratingIds);
  hydratingIdsRef.current = hydratingIds;
  const attBlobUrlMapRef = useRef(attBlobUrlMap);
  attBlobUrlMapRef.current = attBlobUrlMap;
  const attLoadingMapRef = useRef(attLoadingMap);
  attLoadingMapRef.current = attLoadingMap;

  useEffect(() => {
    return () => {
      Object.values(attBlobUrlMapRef.current).forEach((url) => {
        if (url && url.startsWith('blob:')) {
          try {
            URL.revokeObjectURL(url);
          } catch {
            // ignore
          }
        }
      });
    };
  }, []);

  // Hydrate full rich HTML body, inline images, and downloadable attachments for selected / popped-out emails when Official Gmail is connected
  const hydrateMailRichContent = useCallback(
    async (item: ClassifiedMailItem) => {
      if (!mailStatus.connected || hydratedMapRef.current[item.id] || hydratingIdsRef.current[item.id]) return;
      const alreadyHasRich =
        Boolean(item.bodyHtml) &&
        (item.attachmentDetails.length === 0 ||
          item.attachmentDetails.every((a) => a.dataUrl || a.url || (a.messageId && a.attachmentId)));
      if (alreadyHasRich) return;

      hydratingIdsRef.current = { ...hydratingIdsRef.current, [item.id]: true };
      setHydratingIds((prev) => ({ ...prev, [item.id]: true }));
      try {
        const tryFetch = () =>
          fetchGmailMessageDetail({
            messageId: item.gmailMessageId,
            subject: item.subject,
            senderEmail: item.senderEmail,
          });
        let detail: HydratedGmailMessageDetail;
        try {
          detail = await tryFetch();
        } catch (err) {
          if (err instanceof MailTokenExpiredError && canManageOfficialMail) {
            const ok = await attemptSilentMailReconnect(
              err.hintEmail || mailStatus.hintEmail || mailStatus.accountEmail
            );
            if (ok) {
              detail = await tryFetch();
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }
        setHydratedMap((prev) => ({ ...prev, [item.id]: detail }));
      } catch {
        setHydratedMap((prev) => ({ ...prev, [item.id]: { found: false } }));
      } finally {
        const nextHydrating = { ...hydratingIdsRef.current };
        delete nextHydrating[item.id];
        hydratingIdsRef.current = nextHydrating;
        setHydratingIds((prev) => {
          const copy = { ...prev };
          delete copy[item.id];
          return copy;
        });
      }
    },
    [
      mailStatus.connected,
      mailStatus.hintEmail,
      mailStatus.accountEmail,
      canManageOfficialMail,
      attemptSilentMailReconnect,
    ]
  );

  useEffect(() => {
    if (selectedItem) {
      void hydrateMailRichContent(selectedItem);
    }
  }, [selectedItem, hydrateMailRichContent]);

  useEffect(() => {
    for (const w of openWindows) {
      if (!w.minimized) {
        void hydrateMailRichContent(w.item);
      }
    }
  }, [openWindows, hydrateMailRichContent]);

  // Helper to resolve effective rich body + structured attachments for any mail item
  const getEffectiveMailContent = useCallback(
    (item: ClassifiedMailItem) => {
      const hydrated = hydratedMap[item.id];
      const hasHydrated = Boolean(hydrated && hydrated.found);
      const bodyHtml = (hasHydrated && hydrated?.bodyHtml) || item.bodyHtml || '';
      const rawBody =
        (hasHydrated && hydrated?.bodyText && hydrated.bodyText.length > (item.rawBody || '').length
          ? hydrated.bodyText
          : item.rawBody) || '';
      const baseDetails: MailAttachmentItem[] =
        hasHydrated && hydrated?.attachmentDetails && hydrated.attachmentDetails.length > 0
          ? hydrated.attachmentDetails
          : item.attachmentDetails || [];
      const extras = extraAttachmentsMap[item.id] || [];
      const removed = new Set(removedAttachmentKeysMap[item.id] || []);
      const combined: MailAttachmentItem[] = [...baseDetails];
      for (const ext of extras) {
        if (!combined.some((b) => (b.id && ext.id && b.id === ext.id) || (b.url && ext.url && b.url === ext.url))) {
          combined.push(ext);
        }
      }
      const attachmentDetails = combined.filter(
        (d) => !removed.has(d.id || '') && !removed.has(d.filename)
      );
      return {
        bodyHtml,
        rawBody,
        attachmentDetails,
        gmailMessageId: hydrated?.gmailMessageId || item.gmailMessageId,
      };
    },
    [hydratedMap, extraAttachmentsMap, removedAttachmentKeysMap]
  );

  // Lazily fetch authenticated image blobs for Gmail attachments so they render directly inside the mail body
  useEffect(() => {
    if (!mailStatus.connected) return;
    let cancelled = false;
    const targets: ClassifiedMailItem[] = [];
    if (selectedItem) targets.push(selectedItem);
    for (const w of openWindows) {
      if (!w.minimized && w.item.id !== selectedItem?.id) targets.push(w.item);
    }

    for (const item of targets) {
      const { attachmentDetails, gmailMessageId } = getEffectiveMailContent(item);
      for (const att of attachmentDetails) {
        const mime = (att.mimeType || '').toLowerCase();
        const isImg = mime.startsWith('image/') && mime !== 'image/svg+xml';
        const msgId = att.messageId || gmailMessageId;
        if (!isImg || !msgId || !att.attachmentId || att.dataUrl || att.url) continue;
        const key = `${msgId}::${att.attachmentId}`;
        if (attBlobUrlMapRef.current[key] || attLoadingMapRef.current[key]) continue;

        attLoadingMapRef.current = { ...attLoadingMapRef.current, [key]: true };
        setAttLoadingMap((prev) => ({ ...prev, [key]: true }));
        void fetchGmailAttachmentBlob({
          messageId: msgId,
          attachmentId: att.attachmentId,
          filename: att.filename,
          mimeType: mime,
          disposition: 'inline',
        })
          .then((blob) => {
            if (cancelled) return;
            const blobUrl = URL.createObjectURL(blob);
            attBlobUrlMapRef.current = { ...attBlobUrlMapRef.current, [key]: blobUrl };
            setAttBlobUrlMap((prev) => ({ ...prev, [key]: blobUrl }));
          })
          .catch(() => {})
          .finally(() => {
            const nextLoading = { ...attLoadingMapRef.current };
            delete nextLoading[key];
            attLoadingMapRef.current = nextLoading;
            if (!cancelled) {
              setAttLoadingMap((prev) => {
                const copy = { ...prev };
                delete copy[key];
                return copy;
              });
            }
          });
      }
    }
    return () => {
      cancelled = true;
    };
  }, [
    mailStatus.connected,
    selectedItem,
    openWindows,
    getEffectiveMailContent,
  ]);

  const handleOpenOrDownloadAttachment = useCallback(
    async (att: MailAttachmentItem, mode: 'view' | 'download', fallbackMsgId?: string) => {
      const mime = (att.mimeType || 'application/octet-stream').toLowerCase();
      const msgId = att.messageId || fallbackMsgId;
      const key = msgId && att.attachmentId ? `${msgId}::${att.attachmentId}` : '';
      let resolvedUrl = att.dataUrl || att.url || (key ? attBlobUrlMap[key] : undefined);

      if (!resolvedUrl && msgId && att.attachmentId) {
        try {
          setAttLoadingMap((prev) => ({ ...prev, [key]: true }));
          const blob = await fetchGmailAttachmentBlob({
            messageId: msgId,
            attachmentId: att.attachmentId,
            filename: att.filename,
            mimeType: mime,
            disposition: mode === 'view' ? 'inline' : 'attachment',
          });
          resolvedUrl = URL.createObjectURL(blob);
          setAttBlobUrlMap((prev) => ({ ...prev, [key]: resolvedUrl! }));
        } catch (err) {
          onToast(err instanceof Error ? err.message : `Unable to load "${att.filename}".`);
          return;
        } finally {
          setAttLoadingMap((prev) => {
            const copy = { ...prev };
            delete copy[key];
            return copy;
          });
        }
      }

      if (!resolvedUrl) {
        onToast(
          mailStatus.connected
            ? `"${att.filename}" is metadata-only in RTDB and was not found in the connected mailbox.`
            : `Connect Official Gmail to download or preview "${att.filename}".`
        );
        return;
      }

      if (mode === 'view') {
        setPreviewAttachment({
          filename: att.filename,
          mimeType: mime,
          srcUrl: resolvedUrl,
          att,
        });
        void logAuditEvent({
          actor: me.name,
          actorUserId: me.empId,
          category: 'Mail',
          action: `previewed mail attachment "${att.filename}"`,
          target: msgId || att.filename,
        });
        return;
      }

      if (resolvedUrl.startsWith('https://')) {
        await downloadUrlAttachmentViaTicket({
          url: resolvedUrl,
          filename: att.filename || 'attachment',
          mimeType: mime,
        });
        void logAuditEvent({
          actor: me.name,
          actorUserId: me.empId,
          category: 'Export',
          action: `downloaded mail attachment "${att.filename}"`,
          target: msgId || att.filename,
        });
        onToast(`Downloading ${att.filename}`);
        return;
      }

      const a = document.createElement('a');
      a.href = resolvedUrl;
      a.download = att.filename || 'attachment';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      void logAuditEvent({
        actor: me.name,
        actorUserId: me.empId,
        category: 'Export',
        action: `downloaded mail attachment "${att.filename}"`,
        target: msgId || att.filename,
      });
      onToast(`Downloading ${att.filename}`);
    },
    [attBlobUrlMap, mailStatus.connected, me.name, me.empId, onToast]
  );

  const handleDownloadAllAttachments = useCallback(
    async (atts: MailAttachmentItem[], fallbackMsgId?: string) => {
      if (atts.length === 0) return;
      onToast(`Starting download of ${atts.length} attachment(s)...`);
      for (const att of atts) {
        await handleOpenOrDownloadAttachment(att, 'download', fallbackMsgId);
        await new Promise((r) => window.setTimeout(r, 180));
      }
    },
    [handleOpenOrDownloadAttachment, onToast]
  );

  const handleUploadAttachmentsToMail = useCallback(
    async (item: ClassifiedMailItem, fileList: FileList | null) => {
      if (!fileList || fileList.length === 0 || uploadingMailAtt) return;
      const incoming = Array.from(fileList).slice(0, 10);
      const oversized = incoming.find((f) => f.size > 50 * 1024 * 1024);
      if (oversized) {
        onToast(`"${oversized.name}" exceeds 50 MB single attachment limit.`);
        return;
      }
      setUploadingMailAtt(true);
      let uploadedCount = 0;
      try {
        for (const file of incoming) {
          const res = await uploadAttachmentToMailRecord({
            dateStr: selectedDate,
            item,
            file,
            uploadedBy: me.name || 'KMPL User',
          });
          setExtraAttachmentsMap((prev) => ({
            ...prev,
            [item.id]: res.attachments,
          }));
          uploadedCount += 1;
        }
        if (uploadedCount > 0) {
          void logAuditEvent({
            actor: me.name,
            actorUserId: me.empId,
            category: 'Upload',
            action:
              uploadedCount === 1
                ? `attached file "${incoming[0].name}" to email "${item.subject}"`
                : `attached ${uploadedCount} files to email "${item.subject}"`,
            target: item.id,
          });
          onToast(
            uploadedCount === 1
              ? `Attached "${incoming[0].name}" to email`
              : `Attached ${uploadedCount} files to email`
          );
        }
      } catch (err) {
        onToast(err instanceof Error ? err.message : 'Unable to upload attachment to email.');
      } finally {
        setUploadingMailAtt(false);
      }
    },
    [uploadingMailAtt, selectedDate, me.name, me.empId, onToast]
  );

  const handleRemoveUploadedAttachment = useCallback(
    async (item: ClassifiedMailItem, att: MailAttachmentItem) => {
      try {
        const res = await removeAttachmentFromMailRecord({
          dateStr: selectedDate,
          item,
          att,
        });
        setExtraAttachmentsMap((prev) => ({
          ...prev,
          [item.id]: res.extraAttachments,
        }));
        setRemovedAttachmentKeysMap((prev) => ({
          ...prev,
          [item.id]: res.removedKeys,
        }));
        void logAuditEvent({
          actor: me.name,
          actorUserId: me.empId,
          category: 'Delete',
          action: `removed attachment "${att.filename}" from email "${item.subject}"`,
          target: item.id,
        });
        onToast(`Removed attachment "${att.filename}"`);
      } catch (err) {
        onToast(err instanceof Error ? err.message : 'Unable to remove attachment.');
      }
    },
    [selectedDate, me.name, me.empId, onToast]
  );

  // KPI & Highlight Card Aggregates
  const urgentItems = useMemo(
    () => briefing.companyItems.filter((i) => i.urgent),
    [briefing.companyItems]
  );
  const financeItems = useMemo(
    () => allItems.filter((i) => !i.isDraft && i.department === 'Finance'),
    [allItems]
  );
  const sentItems = useMemo(
    () => allItems.filter((i) => i.direction === 'sent'),
    [allItems]
  );
  const draftItems = useMemo(
    () => briefing.draftItems,
    [briefing.draftItems]
  );
  const dealItems = useMemo(
    () =>
      briefing.companyItems
        .filter((i) => /rfp|tender|invoice|nmdc|jai raj|dispatch|po-wise|kirloskar|kfil/i.test(`${i.subject} ${i.summary}`))
        .slice(0, 3),
    [briefing.companyItems]
  );

  const searchPreviewItems = useMemo(() => {
    const q = searchQuery.trim();
    if (!q) return [];
    return runIntelligentSearch(allItems, q, onlyUrgent);
  }, [allItems, searchQuery, onlyUrgent]);

  const saveRecentSearch = useCallback((term: string) => {
    const clean = term.trim();
    if (clean.length < 2) return;
    setRecentSearches((prev) => {
      const next = [clean, ...prev.filter((t) => t.toLowerCase() !== clean.toLowerCase())].slice(0, 6);
      persistRecentMailSearches(next);
      return next;
    });
  }, []);

  const removeRecentSearch = useCallback((term: string) => {
    setRecentSearches((prev) => {
      const next = prev.filter((t) => t !== term);
      persistRecentMailSearches(next);
      return next;
    });
  }, []);

  const clearAllRecent = useCallback(() => {
    setRecentSearches([]);
    persistRecentMailSearches([]);
  }, []);

  const copyTextToClipboard = useCallback(
    async (text: string, label = 'Copied to clipboard') => {
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          onToast(label);
          return true;
        }
      } catch {
        // fallback below
      }
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        onToast(label);
        return true;
      } catch {
        onToast('Unable to copy text automatically');
        return false;
      }
    },
    [onToast]
  );

  const handleManualRefresh = useCallback(
    async (targetDate = selectedDate, silent = false) => {
      setRefreshing(true);
      try {
        const [fresh] = await Promise.all([
          fetchDailyMailUpdates(targetDate),
          syncServerMailMeta(),
          mailStatus.connected ? syncGmailDrafts(true) : Promise.resolve(),
          mailStatus.connected
            ? fetchServerSentMails()
                .then((r) => {
                  if (Array.isArray(r.sentMails)) setGmailSentMails(r.sentMails);
                })
                .catch(() => {})
            : Promise.resolve(),
        ]);
        setRecords(fresh);
        setErrorMsg(null);
        if (!silent) {
          void logAuditEvent({
            actor: me.name,
            actorUserId: me.empId,
            category: 'Mail',
            action: `refreshed daily mail updates for ${targetDate} (IST)`,
            target: targetDate,
          });
          onToast(`Mail updates refreshed for ${targetDate} (IST)`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to refresh daily mail updates.';
        setErrorMsg(msg);
        if (!silent) onToast(msg);
      } finally {
        setRefreshing(false);
      }
    },
    [selectedDate, me.name, me.empId, onToast, mailStatus.connected, syncGmailDrafts, syncServerMailMeta]
  );

  const handleShareTodaysUpdate = useCallback(async () => {
    const shareText = quickPeekAiBrief?.executiveShareText || buildShareableBriefingText(briefing);
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({
          title: `KMPL Daily Mail Briefing · ${selectedDate} (IST)`,
          text: shareText,
        });
        void logAuditEvent({
          actor: me.name,
          actorUserId: me.empId,
          category: 'Export',
          action: `shared executive daily mail briefing for ${selectedDate} (IST)`,
          target: selectedDate,
        });
        onToast("Shared today's operational briefing");
        return;
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
      }
    }
    await copyTextToClipboard(shareText, 'Executive briefing copied to clipboard');
    void logAuditEvent({
      actor: me.name,
      actorUserId: me.empId,
      category: 'Export',
      action: `copied executive daily mail briefing for ${selectedDate} (IST)`,
      target: selectedDate,
    });
  }, [quickPeekAiBrief, briefing, selectedDate, me.name, me.empId, onToast, copyTextToClipboard]);

  const handleToggleSpam = useCallback(
    (item: ClassifiedMailItem) => {
      if (item.department === 'Finance') return;
      const nextSpam = !item.spam;
      setSpamOverrides((prev) => ({ ...prev, [item.id]: nextSpam }));
      void logAuditEvent({
        actor: me.name,
        actorUserId: me.empId,
        category: 'Mail',
        action: nextSpam
          ? `moved email "${item.subject}" to Junk / AI Spam`
          : `restored email "${item.subject}" to Executive Inbox`,
        target: item.id,
        before: item.spam ? 'spam' : 'inbox',
        after: nextSpam ? 'spam' : 'inbox',
      });
      onToast(nextSpam ? 'Moved to Junk / AI Spam' : 'Restored to Executive Inbox');
    },
    [me.name, me.empId, onToast]
  );

  // Pop-Out Multi-Window Operations
  const openMailWindow = useCallback((item: ClassifiedMailItem) => {
    void logAuditEvent({
      actor: me.name,
      actorUserId: me.empId,
      category: 'Mail',
      action: `opened email "${item.subject}" (${item.senderName || item.senderEmail || 'unknown sender'})`,
      target: item.id,
    });
    setOpenWindows((prev) => {
      const existing = prev.find((w) => w.item.id === item.id);
      const nextZ = ++topZRef.current;
      if (existing) {
        return prev.map((w) =>
          w.id === existing.id ? { ...w, minimized: false, zIndex: nextZ } : w
        );
      }
      const zoom = getViewportZoom();
      const vpW = Math.round(window.innerWidth / zoom);
      const vpH = Math.round(window.innerHeight / zoom);
      const winW = Math.min(720, Math.max(400, Math.round(vpW * 0.56)));
      const winH = Math.min(540, Math.max(340, Math.round(vpH * 0.66)));
      const offset = (prev.length % 5) * 26;
      const maxLeft = Math.max(16, vpW - winW - 16);
      const maxTop = Math.max(16, vpH - winH - 52);
      const centerLeft = Math.round((vpW - winW) / 2) + offset - 26;
      const centerTop = Math.round((vpH - winH - 44) / 2) + offset - 26;
      return [
        ...prev,
        {
          id: `win-${item.id}`,
          item,
          left: Math.max(16, Math.min(maxLeft, centerLeft)),
          top: Math.max(16, Math.min(maxTop, centerTop)),
          width: winW,
          height: winH,
          minimized: false,
          maximized: false,
          zIndex: nextZ,
        },
      ];
    });
  }, []);

  const focusWindow = useCallback((winId: string) => {
    const nextZ = ++topZRef.current;
    setOpenWindows((prev) => prev.map((w) => (w.id === winId ? { ...w, zIndex: nextZ } : w)));
  }, []);

  const minimizeWindow = useCallback((winId: string) => {
    setOpenWindows((prev) => prev.map((w) => (w.id === winId ? { ...w, minimized: true } : w)));
  }, []);

  const toggleMaximizeWindow = useCallback((winId: string) => {
    const nextZ = ++topZRef.current;
    setOpenWindows((prev) =>
      prev.map((w) =>
        w.id === winId
          ? { ...w, maximized: !w.maximized, minimized: false, zIndex: nextZ }
          : w
      )
    );
  }, []);

  const closeWindow = useCallback((winId: string) => {
    setOpenWindows((prev) => prev.filter((w) => w.id !== winId));
  }, []);

  const realignOpenWindows = useCallback(() => {
    const zoom = getViewportZoom();
    const vpW = Math.round(window.innerWidth / zoom);
    const vpH = Math.round(window.innerHeight / zoom);
    const winW = Math.min(720, Math.max(400, Math.round(vpW * 0.56)));
    const winH = Math.min(540, Math.max(340, Math.round(vpH * 0.66)));
    setOpenWindows((prev) => {
      let openIdx = 0;
      return prev.map((w) => {
        if (w.minimized) return w;
        const offset = (openIdx % 5) * 24;
        openIdx += 1;
        const left = Math.max(16, Math.min(Math.max(16, vpW - winW - 16), Math.round((vpW - winW) / 2) + offset));
        const top = Math.max(16, Math.min(Math.max(16, vpH - winH - 52), Math.round((vpH - winH - 44) / 2) + offset));
        return {
          ...w,
          maximized: false,
          left,
          top,
          width: winW,
          height: winH,
        };
      });
    });
  }, []);

  const tileOpenWindows = useCallback(() => {
    const zoom = getViewportZoom();
    const vpW = Math.round(window.innerWidth / zoom);
    const vpH = Math.round(window.innerHeight / zoom);
    setOpenWindows((prev) => {
      const activeIds = prev.filter((w) => !w.minimized).map((w) => w.id);
      if (activeIds.length === 0) return prev;
      const cols = Math.min(activeIds.length, 2);
      const rows = Math.ceil(activeIds.length / cols);
      const tileW = Math.floor((vpW - 24) / cols);
      const tileH = Math.floor((vpH - 64) / rows);
      return prev.map((w) => {
        const idx = activeIds.indexOf(w.id);
        if (idx === -1) return w;
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        return {
          ...w,
          maximized: false,
          left: 12 + col * tileW,
          top: 12 + row * tileH,
          width: Math.max(360, tileW - 8),
          height: Math.max(280, tileH - 8),
        };
      });
    });
  }, []);

  const minimizeAllWindows = useCallback(() => {
    setOpenWindows((prev) => prev.map((w) => ({ ...w, minimized: true })));
  }, []);

  const startWindowDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, win: PopoutMailWindow) => {
      if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
      e.preventDefault();
      focusWindow(win.id);
      const zoom = getViewportZoom();
      let startX = e.clientX;
      let startY = e.clientY;
      let origLeft = win.left;
      let origTop = win.top;
      let restoredFromMax = !win.maximized;

      const onMove = (ev: PointerEvent) => {
        const rawDx = ev.clientX - startX;
        const rawDy = ev.clientY - startY;
        const vpW = window.innerWidth / zoom;
        const vpH = window.innerHeight / zoom;

        if (!restoredFromMax) {
          if (Math.hypot(rawDx, rawDy) < 5) return;
          restoredFromMax = true;
          const pointerX = ev.clientX / zoom;
          const pointerY = ev.clientY / zoom;
          origLeft = Math.max(8, Math.min(vpW - win.width - 8, pointerX - win.width * 0.5));
          origTop = Math.max(8, Math.min(vpH - 80, pointerY - 16));
          startX = ev.clientX;
          startY = ev.clientY;
          setOpenWindows((prev) =>
            prev.map((w) =>
              w.id === win.id ? { ...w, maximized: false, left: origLeft, top: origTop } : w
            )
          );
          return;
        }

        const dx = rawDx / zoom;
        const dy = rawDy / zoom;
        const nextLeft = Math.max(-(win.width - 120), Math.min(vpW - 120, origLeft + dx));
        const nextTop = Math.max(4, Math.min(vpH - 76, origTop + dy));
        setOpenWindows((prev) =>
          prev.map((w) => (w.id === win.id ? { ...w, left: nextLeft, top: nextTop } : w))
        );
      };

      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [focusWindow]
  );

  const startWindowResize = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, win: PopoutMailWindow, dir: string) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      focusWindow(win.id);
      const zoom = getViewportZoom();
      const startX = e.clientX;
      const startY = e.clientY;
      const { left, top, width, height } = win;

      const onMove = (ev: PointerEvent) => {
        const dx = (ev.clientX - startX) / zoom;
        const dy = (ev.clientY - startY) / zoom;
        const vpW = window.innerWidth / zoom;
        const vpH = window.innerHeight / zoom;
        let nextLeft = left;
        let nextTop = top;
        let nextWidth = width;
        let nextHeight = height;

        if (dir.includes('e')) {
          nextWidth = Math.max(360, Math.min(vpW - left - 8, width + dx));
        }
        if (dir.includes('s')) {
          nextHeight = Math.max(260, Math.min(vpH - top - 44, height + dy));
        }
        if (dir.includes('w')) {
          const clampedLeft = Math.max(8, Math.min(left + width - 360, left + dx));
          nextWidth = left + width - clampedLeft;
          nextLeft = clampedLeft;
        }
        if (dir.includes('n')) {
          const clampedTop = Math.max(4, Math.min(top + height - 260, top + dy));
          nextHeight = top + height - clampedTop;
          nextTop = clampedTop;
        }

        setOpenWindows((prev) =>
          prev.map((w) =>
            w.id === win.id
              ? { ...w, left: nextLeft, top: nextTop, width: nextWidth, height: nextHeight }
              : w
          )
        );
      };

      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [focusWindow]
  );

  // Server-Side Gemini AI Chat Invocation
  const askKejminIntelligence = useCallback(
    async (promptText: string, explicitMode?: 'ask' | 'analyze') => {
      const q = promptText.trim();
      if (!q || aiLoading) return;

      const resolvedMode: 'ask' | 'analyze' = explicitMode || aiMode;

      const userMsg: KejminChatMessage = {
        id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        role: 'user',
        text: q,
        timestampIst: getCurrentIstClock(),
      };
      setChatHistory((prev) => [...prev, userMsg]);
      setAiInput('');
      setAiLoading(true);

      try {
        void logAuditEvent({
          actor: me.name,
          actorUserId: me.empId,
          category: 'Mail',
          action: `queried KEJMIN Mail AI (${resolvedMode}): "${q.slice(0, 140)}"`,
          target: selectedDate,
        });
        const aiResult = await askKejminMailAi({
          question: q,
          mode: resolvedMode,
          dateStr: selectedDate,
          items: allItems,
        });
        setChatHistory((prev) => [
          ...prev,
          {
            id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            role: 'ai',
            text: aiResult.answer,
            aiData: aiResult,
            timestampIst: getCurrentIstClock(),
          },
        ]);
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Unable to reach KEJMIN AI service.';
        setChatHistory((prev) => [
          ...prev,
          {
            id: `e-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            role: 'error',
            text: message,
            timestampIst: getCurrentIstClock(),
          },
        ]);
      } finally {
        setAiLoading(false);
      }
    },
    [aiLoading, aiMode, selectedDate, allItems, me.name, me.empId]
  );

  // Server-Side Gemini AI Quick Peek Executive Synthesis
  const handleGenerateAiQuickPeek = useCallback(async () => {
    if (briefing.companyItems.length === 0 || quickPeekAiLoading) return;
    setQuickPeekAiLoading(true);
    setQuickPeekAiError(null);
    try {
      const result = await generateQuickPeekAiBrief({
        dateStr: selectedDate,
        items: briefing.companyItems,
      });
      setQuickPeekAiBrief(result);
      void logAuditEvent({
        actor: me.name,
        actorUserId: me.empId,
        category: 'Mail',
        action: `generated AI Quick Peek executive brief for ${selectedDate} (${briefing.companyItems.length} mails)`,
        target: selectedDate,
      });
      onToast('KEJMIN AI executive brief synthesized');
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Unable to synthesize AI executive brief.';
      setQuickPeekAiError(msg);
    } finally {
      setQuickPeekAiLoading(false);
    }
  }, [briefing.companyItems, quickPeekAiLoading, selectedDate, me.name, me.empId, onToast]);

  const selectAndScrollMail = useCallback((item: ClassifiedMailItem) => {
    setSearchDropdownOpen(false);
    setActiveFolder(item.spam ? 'spam' : item.isDraft ? 'drafts' : 'all');
    setSearchQuery('');
    setSelectedItemId(item.id);
    setMobileReadingOpen(true);
  }, []);

  const openNewDraft = useCallback(() => {
    setDraftEditId(undefined);
    setDraftTo('');
    setDraftCc('');
    setDraftSubject('');
    setDraftBody('');
    setDraftDept('General');
    setDraftAttachments([]);
    setExistingDraftAttachments([]);
    setExistingDraftMsgId(undefined);
    setDraftModalOpen(true);
  }, []);

  const openReplyDraft = useCallback((item: ClassifiedMailItem) => {
    setDraftEditId(undefined);
    setDraftTo(item.senderEmail || item.senderName);
    setDraftCc(item.cc || '');
    setDraftSubject(item.subject.startsWith('Re:') ? item.subject : `Re: ${item.subject}`);
    setDraftBody(
      `Dear ${item.senderName},\n\nThank you for your update regarding "${item.subject}".\n\n\n\nRegards,\n${me.name}\nKEJ Minerals Private Limited`
    );
    setDraftDept(item.department);
    setDraftAttachments([]);
    setExistingDraftAttachments([]);
    setExistingDraftMsgId(undefined);
    setDraftModalOpen(true);
  }, [me.name]);

  const openEditDraft = useCallback(
    (item: ClassifiedMailItem) => {
      const content = getEffectiveMailContent(item);
      setDraftEditId(item.id);
      setDraftTo(item.recipient || item.to || '');
      setDraftCc(item.cc || '');
      setDraftSubject(
        item.subject === '(No Subject)' || item.subject === '(no subject)' ? '' : item.subject
      );
      setDraftBody(
        content.rawBody === '(No message content)'
          ? ''
          : content.rawBody || item.bodySnippet || ''
      );
      setDraftDept(item.department);
      setDraftAttachments([]);
      setExistingDraftAttachments(content.attachmentDetails);
      setExistingDraftMsgId(content.gmailMessageId);
      setDraftModalOpen(true);
      void hydrateMailRichContent(item);
    },
    [getEffectiveMailContent, hydrateMailRichContent]
  );

  const handleComposerFilesSelected = useCallback(
    async (fileList: FileList | null) => {
      if (!fileList || fileList.length === 0) return;
      const incoming = Array.from(fileList);
      if (existingDraftAttachments.length + draftAttachments.length + incoming.length > 10) {
        onToast('Maximum 10 attachments allowed per email.');
        return;
      }
      try {
        const encoded = await Promise.all(incoming.map(fileToBase64Payload));
        setDraftAttachments((prev) => {
          const next = [...prev, ...encoded].slice(0, 10);
          const existingBytes = existingDraftAttachments.reduce((acc, f) => acc + (f.sizeBytes || 0), 0);
          const totalBytes = next.reduce((acc, f) => acc + (f.sizeBytes || 0), existingBytes);
          if (totalBytes > 18 * 1024 * 1024) {
            onToast('Total attachments cannot exceed 18 MB.');
            return prev;
          }
          return next;
        });
      } catch (err) {
        onToast(err instanceof Error ? err.message : 'Unable to attach file.');
      }
    },
    [existingDraftAttachments, draftAttachments.length, onToast]
  );

  const buildCombinedOutgoingAttachments = useCallback(async () => {
    const resolvedExisting: OutgoingMailAttachmentPayload[] = [];
    for (const att of existingDraftAttachments) {
      const payload = await resolveAttachmentToOutgoingPayload(att, existingDraftMsgId);
      if (payload) resolvedExisting.push(payload);
    }
    return [...resolvedExisting, ...draftAttachments].slice(0, 10);
  }, [existingDraftAttachments, existingDraftMsgId, draftAttachments]);

  const executeSaveOfficialGmailDraft = useCallback(
    async (params: {
      gmailDraftId?: string;
      to: string;
      cc?: string;
      subject: string;
      body: string;
      attachments?: OutgoingMailAttachmentPayload[];
    }) => {
      const trySave = () => saveOfficialGmailDraftOnServer(params);
      try {
        return await trySave();
      } catch (err) {
        if (err instanceof MailTokenExpiredError && canManageOfficialMail) {
          const ok = await attemptSilentMailReconnect(
            err.hintEmail || mailStatus.hintEmail || mailStatus.accountEmail
          );
          if (ok) {
            return await trySave();
          }
        }
        throw err;
      }
    },
    [attemptSilentMailReconnect, canManageOfficialMail, mailStatus.hintEmail, mailStatus.accountEmail]
  );

  const performSaveGmailDraftAndUpdateUi = useCallback(
    async (params: {
      gmailDraftId?: string;
      to: string;
      cc?: string;
      subject: string;
      body: string;
      attachments?: OutgoingMailAttachmentPayload[];
    }) => {
      const res = await executeSaveOfficialGmailDraft(params);
      setGmailDrafts(res.drafts);
      setGmailDraftsLive(true);
      setDraftModalOpen(false);
      setExistingDraftAttachments([]);
      setDraftAttachments([]);
      setPendingMailConfirm(null);
      setActiveFolder('drafts');
      setSelectedItemId(res.draft.id);
      setMobileReadingOpen(true);
      await refreshMailStatus();
      void logAuditEvent({
        actor: me.name,
        actorUserId: me.empId,
        category: 'Mail',
        action: params.gmailDraftId
          ? `updated Gmail draft "${params.subject || '(no subject)'}"${params.to ? ` to ${params.to}` : ''}`
          : `saved Gmail draft "${params.subject || '(no subject)'}"${params.to ? ` to ${params.to}` : ''}`,
        target: res.draft.id,
      });
      onToast(
        params.gmailDraftId
          ? `Gmail draft updated (${res.accountEmail})`
          : `Draft saved directly to Official Gmail (${res.accountEmail})`
      );
    },
    [executeSaveOfficialGmailDraft, refreshMailStatus, me.name, me.empId, onToast]
  );

  const handleSaveDraft = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (draftSaving || draftSending) return;
      if (
        !draftSubject.trim() &&
        !draftBody.trim() &&
        !draftTo.trim() &&
        draftAttachments.length === 0 &&
        existingDraftAttachments.length === 0
      ) {
        onToast('Enter a recipient, subject, or message body to save draft');
        return;
      }

      const isEditingGmailDraft = Boolean(draftEditId && draftEditId.startsWith('gmail_draft_'));
      if (mailStatus.connected && isEditingGmailDraft && draftEditId) {
        setDraftSaving(true);
        try {
          const combined = await buildCombinedOutgoingAttachments();
          setPendingMailConfirm({
            kind: 'update_draft',
            gmailDraftId: draftEditId,
            to: draftTo,
            cc: draftCc.trim() || undefined,
            subject: draftSubject,
            body: draftBody,
            attachments: combined.length > 0 ? combined : undefined,
          });
        } finally {
          setDraftSaving(false);
        }
        return;
      }

      setDraftSaving(true);
      try {
        if (mailStatus.connected) {
          const combined = await buildCombinedOutgoingAttachments();
          try {
            await performSaveGmailDraftAndUpdateUi({
              gmailDraftId: undefined,
              to: draftTo,
              cc: draftCc.trim() || undefined,
              subject: draftSubject,
              body: draftBody,
              attachments: combined.length > 0 ? combined : undefined,
            });
            return;
          } catch (err) {
            if (err instanceof GmailScopeUpgradeError) {
              setGmailNeedsScopeUpgrade(true);
              setGmailError(err.message);
              onToast(err.message);
              return;
            }
            if (!(err instanceof MailConnectionRequiredError)) {
              const msg =
                err instanceof Error ? err.message : 'Could not save draft to Official Gmail.';
              setGmailError(msg);
              onToast(msg);
              return;
            }
          }
        }

        const saved = await saveMailDraft({
          dateStr: selectedDate,
          draftId: draftEditId?.startsWith('gmail_draft_') ? undefined : draftEditId,
          senderName: me.name || 'KMPL Executive',
          recipient: draftTo,
          subject: draftSubject,
          body: draftBody,
          department: draftDept,
          attachments: draftAttachments.length > 0 ? draftAttachments : undefined,
          existingAttachments:
            existingDraftAttachments.length > 0 ? existingDraftAttachments : undefined,
        });
        setRecords((prev) => {
          const rest = prev.filter((r) => r.id !== saved.id && r.id !== draftEditId);
          return [saved, ...rest];
        });
        setDraftModalOpen(false);
        setDraftAttachments([]);
        setExistingDraftAttachments([]);
        setActiveFolder('drafts');
        setSelectedItemId(saved.id);
        setMobileReadingOpen(true);
        void logAuditEvent({
          actor: me.name,
          actorUserId: me.empId,
          category: 'Mail',
          action: `saved Portal draft "${draftSubject || '(no subject)'}"${draftTo ? ` to ${draftTo}` : ''}`,
          target: saved.id,
        });
        onToast('Draft saved to Portal Drafts');
      } finally {
        setDraftSaving(false);
      }
    },
    [
      draftSaving,
      draftSending,
      draftSubject,
      draftBody,
      draftTo,
      draftCc,
      draftAttachments,
      existingDraftAttachments,
      draftEditId,
      draftDept,
      mailStatus.connected,
      buildCombinedOutgoingAttachments,
      performSaveGmailDraftAndUpdateUi,
      selectedDate,
      me.name,
      me.empId,
      onToast,
    ]
  );

  const handleRequestSendFromComposer = useCallback(async () => {
    if (draftSending || draftSaving) return;
    if (!mailStatus.connected) {
      onToast(`Connect ${targetMailEmail} first to send directly from the official Gmail ID.`);
      return;
    }
    if (!draftTo.trim() || !draftTo.includes('@')) {
      onToast('Enter a valid recipient email address (To) before sending.');
      return;
    }
    setDraftSaving(true);
    try {
      const combined = await buildCombinedOutgoingAttachments();
      setPendingMailConfirm({
        kind: 'send',
        to: draftTo.trim(),
        cc: draftCc.trim() || undefined,
        subject: draftSubject.trim() || '(no subject)',
        body: draftBody,
        gmailDraftId: draftEditId?.startsWith('gmail_draft_') ? draftEditId : undefined,
        attachments: combined.length > 0 ? combined : undefined,
      });
    } finally {
      setDraftSaving(false);
    }
  }, [
    draftSending,
    draftSaving,
    mailStatus.connected,
    targetMailEmail,
    draftTo,
    draftCc,
    draftSubject,
    draftBody,
    draftEditId,
    buildCombinedOutgoingAttachments,
    onToast,
  ]);

  const executeConfirmedMailAction = useCallback(async () => {
    if (!pendingMailConfirm || confirmBusy) return;
    if (pendingMailConfirm.kind === 'disconnect_mail') {
      await handleDisconnectOfficialMail();
      return;
    }

    setConfirmBusy(true);
    try {
      if (pendingMailConfirm.kind === 'update_draft') {
        await performSaveGmailDraftAndUpdateUi({
          gmailDraftId: pendingMailConfirm.gmailDraftId,
          to: pendingMailConfirm.to,
          cc: pendingMailConfirm.cc,
          subject: pendingMailConfirm.subject,
          body: pendingMailConfirm.body,
          attachments: pendingMailConfirm.attachments,
        });
      } else if (pendingMailConfirm.kind === 'send') {
        setDraftSending(true);
        const trySend = () =>
          sendOfficialGmailMailOnServer({
            gmailDraftId: pendingMailConfirm.gmailDraftId,
            to: pendingMailConfirm.to,
            cc: pendingMailConfirm.cc,
            subject: pendingMailConfirm.subject,
            body: pendingMailConfirm.body,
            attachments: pendingMailConfirm.attachments,
          });

        let sendRes;
        try {
          sendRes = await trySend();
        } catch (err) {
          if (err instanceof MailTokenExpiredError && canManageOfficialMail) {
            const ok = await attemptSilentMailReconnect(
              err.hintEmail || mailStatus.hintEmail || mailStatus.accountEmail
            );
            if (ok) {
              sendRes = await trySend();
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }

        setGmailDrafts(sendRes.drafts);
        if (Array.isArray(sendRes.sentMails)) {
          setGmailSentMails(sendRes.sentMails);
        } else if (sendRes.sentRecord) {
          setGmailSentMails((prev) => [
            sendRes.sentRecord!,
            ...prev.filter((m) => m.id !== sendRes.sentRecord!.id),
          ]);
        }
        setDraftModalOpen(false);
        setDraftAttachments([]);
        setExistingDraftAttachments([]);
        setPendingMailConfirm(null);
        if (sendRes.sentRecord) {
          setActiveFolder('sent');
          setSelectedItemId(sendRes.sentRecord.id);
        }
        await refreshMailStatus();
        void logAuditEvent({
          actor: me.name,
          actorUserId: me.empId,
          category: 'Mail',
          action: `sent email "${pendingMailConfirm.subject || '(no subject)'}" to ${pendingMailConfirm.to} via ${sendRes.accountEmail}`,
          target: sendRes.sentRecord?.id || pendingMailConfirm.to,
        });
        onToast(`Email sent directly from ${sendRes.accountEmail}`);
      } else if (pendingMailConfirm.kind === 'delete_draft') {
        const target = pendingMailConfirm.item;
        if (target.id.startsWith('gmail_draft_')) {
          const tryDel = () => deleteOfficialGmailDraftOnServer(target.id);
          let delRes;
          try {
            delRes = await tryDel();
          } catch (err) {
            if (err instanceof MailTokenExpiredError && canManageOfficialMail) {
              const ok = await attemptSilentMailReconnect(
                err.hintEmail || mailStatus.hintEmail || mailStatus.accountEmail
              );
              if (ok) {
                delRes = await tryDel();
              } else {
                throw err;
              }
            } else {
              throw err;
            }
          }
          setGmailDrafts(delRes.drafts);
          await refreshMailStatus();
        } else {
          await deleteMailDraft(selectedDate, target.id);
          setRecords((prev) => prev.filter((r) => r.id !== target.id));
        }
        setOpenWindows((prev) => prev.filter((w) => w.item.id !== target.id));
        setPendingMailConfirm(null);
        void logAuditEvent({
          actor: me.name,
          actorUserId: me.empId,
          category: 'Delete',
          action: `deleted email draft "${target.subject || '(no subject)'}"`,
          target: target.id,
        });
        onToast('Draft deleted');
      } else if (pendingMailConfirm.kind === 'delete_mail') {
        const target = pendingMailConfirm.item;
        const delRes = await deleteMailRecord({ dateStr: selectedDate, item: target });
        if (Array.isArray(delRes.deletedIds)) {
          setServerDeletedIds(delRes.deletedIds);
        } else {
          setServerDeletedIds((prev) => [...prev, target.id]);
        }
        if (Array.isArray(delRes.sentMails)) {
          setGmailSentMails(delRes.sentMails);
        } else {
          setGmailSentMails((prev) => prev.filter((m) => m.id !== target.id));
        }
        setRecords((prev) => prev.filter((r) => r.id !== target.id));
        setOpenWindows((prev) => prev.filter((w) => w.item.id !== target.id));
        setPendingMailConfirm(null);
        void logAuditEvent({
          actor: me.name,
          actorUserId: me.empId,
          category: 'Delete',
          action: `deleted email "${target.subject || '(no subject)'}"${delRes.gmailTrashed ? ' (and trashed in Gmail)' : ''}`,
          target: target.id,
        });
        onToast(
          delRes.gmailTrashed
            ? 'Email deleted from KMPL Mail & Official Gmail'
            : 'Email deleted'
        );
      }
    } catch (err) {
      if (err instanceof GmailScopeUpgradeError) {
        setGmailNeedsScopeUpgrade(true);
        setGmailError(err.message);
      }
      onToast(err instanceof Error ? err.message : 'Unable to complete mail action.');
    } finally {
      setConfirmBusy(false);
      setDraftSending(false);
    }
  }, [
    pendingMailConfirm,
    confirmBusy,
    handleDisconnectOfficialMail,
    performSaveGmailDraftAndUpdateUi,
    canManageOfficialMail,
    attemptSilentMailReconnect,
    mailStatus.hintEmail,
    mailStatus.accountEmail,
    refreshMailStatus,
    selectedDate,
    me.name,
    me.empId,
    onToast,
  ]);

  const handleDeleteDraft = useCallback((item: ClassifiedMailItem) => {
    setPendingMailConfirm({ kind: 'delete_draft', item });
  }, []);

  const handleDeleteMail = useCallback((item: ClassifiedMailItem) => {
    setPendingMailConfirm({
      kind: item.isDraft ? 'delete_draft' : 'delete_mail',
      item,
    });
  }, []);

  const handleAiGenerateDraft = useCallback(async () => {
    if (draftAiGenerating) return;
    setDraftAiGenerating(true);
    try {
      const prompt = [
        `Write a crisp, professional corporate email draft from ${me.name} (KEJ Minerals Private Limited).`,
        draftTo.trim() ? `Recipient: ${draftTo.trim()}` : '',
        draftSubject.trim() ? `Subject: ${draftSubject.trim()}` : '',
        draftBody.trim() ? `Context / Points to include:\n${draftBody.trim()}` : 'Write an executive follow-up email based on today\'s operational context.',
        'Output the ready-to-send email body directly in the answer field.',
      ]
        .filter(Boolean)
        .join('\n');

      const aiRes = await askKejminMailAi({
        question: prompt,
        mode: 'ask',
        dateStr: selectedDate,
        items: allItems,
      });
      if (aiRes.answer.trim()) {
        setDraftBody(aiRes.answer.trim());
        void logAuditEvent({
          actor: me.name,
          actorUserId: me.empId,
          category: 'Mail',
          action: `generated AI email draft${draftSubject.trim() ? ` for "${draftSubject.trim()}"` : ''}`,
          target: draftTo.trim() || selectedDate,
        });
        onToast('KEJMIN AI drafted the email body');
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Unable to generate AI draft.');
    } finally {
      setDraftAiGenerating(false);
    }
  }, [draftAiGenerating, me.name, me.empId, draftTo, draftSubject, draftBody, selectedDate, allItems, onToast]);

  const headingDate = formatIstDateHeading(selectedDate);
  const myInitials = useMemo(() => getSenderInitials(me.name || 'KM'), [me.name]);

  const favoriteFolders: { id: MailFolderId; label: string; count: number; icon: string }[] = [
    { id: 'all', label: 'All Mail', count: allItems.length, icon: '✉' },
    { id: 'important', label: 'Important Executive', count: briefing.companyItems.length, icon: '★' },
    { id: 'finance', label: 'Finance Vault (All)', count: financeItems.length, icon: '₹' },
    { id: 'sent', label: 'Sent Items', count: sentItems.length, icon: '↗' },
    { id: 'drafts', label: 'Drafts', count: draftItems.length, icon: '✎' },
  ];

  const deptFolders: { id: MailFolderId; label: string; count: number; isSpam?: boolean }[] = [
    { id: 'Operations', label: 'Operations', count: briefing.companyItems.filter((i) => i.department === 'Operations').length },
    { id: 'Dispatch', label: 'Dispatch', count: briefing.companyItems.filter((i) => i.department === 'Dispatch').length },
    { id: 'Lab/Quality', label: 'Lab / Quality', count: briefing.companyItems.filter((i) => i.department === 'Lab/Quality').length },
    { id: 'HR', label: 'HR & Admin', count: briefing.companyItems.filter((i) => i.department === 'HR').length },
    { id: 'General', label: 'General & Tenders', count: briefing.companyItems.filter((i) => i.department === 'General').length },
    { id: 'spam', label: 'Junk / AI Spam', count: briefing.ignoredItems.length, isSpam: true },
  ];

  const quickPeekDeals = useMemo(
    () =>
      briefing.companyItems.filter(
        (i) => i.department === 'Dispatch' || i.department === 'Operations' || i.department === 'General'
      ),
    [briefing.companyItems]
  );

  return (
    <section id="v-mail" className="view on kmpl-outlook-shell">
      {/* 1. Microsoft Outlook Top Suite Header Bar */}
      <header className="outlook-suite-header">
        <div className="outlook-suite-left">
          <button
            type="button"
            className="outlook-waffle-btn"
            title="Toggle Folder Pane"
            onClick={() => setShowFolderPane((v) => !v)}
          >
            <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
              <path d="M1 2.5A1.5 1.5 0 0 1 2.5 1h3A1.5 1.5 0 0 1 7 2.5v3A1.5 1.5 0 0 1 5.5 7h-3A1.5 1.5 0 0 1 1 5.5v-3zm8 0A1.5 1.5 0 0 1 10.5 1h3A1.5 1.5 0 0 1 15 2.5v3A1.5 1.5 0 0 1 13.5 7h-3A1.5 1.5 0 0 1 9 5.5v-3zm-8 8A1.5 1.5 0 0 1 2.5 9h3A1.5 1.5 0 0 1 7 10.5v3A1.5 1.5 0 0 1 5.5 15h-3A1.5 1.5 0 0 1 1 13.5v-3zm8 0A1.5 1.5 0 0 1 10.5 9h3a1.5 1.5 0 0 1 1.5 1.5v3a1.5 1.5 0 0 1-1.5 1.5h-3A1.5 1.5 0 0 1 9 13.5v-3z" />
            </svg>
          </button>
          <span className="outlook-suite-title">KMPL Mail Intelligence</span>
        </div>

        {/* Center Global Smart Search Wrapper */}
        <div ref={searchWrapperRef} className="outlook-search-wrap">
          <div className="outlook-search-box">
            <svg className="outlook-search-ic" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-4.35-4.35m0 0A7.5 7.5 0 103.5 10.5a7.5 7.5 0 0013.15 6.15z" />
            </svg>
            <input
              ref={searchInputRef}
              type="text"
              autoComplete="off"
              className="outlook-search-input"
              placeholder="Search party, invoice, tonnage, or is:urgent..."
              value={searchQuery}
              onFocus={() => setSearchDropdownOpen(true)}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setSearchDropdownOpen(true);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && searchQuery.trim()) {
                  saveRecentSearch(searchQuery);
                  setSearchDropdownOpen(false);
                }
              }}
            />
            <span className="outlook-search-scope">
              {searchQuery.trim() ? 'Smart Match' : 'All Mails'}
            </span>
            {searchQuery && (
              <button
                type="button"
                className="outlook-search-clear"
                title="Clear search"
                onClick={() => {
                  setSearchQuery('');
                  searchInputRef.current?.focus();
                }}
              >
                ✕
              </button>
            )}
          </div>

          {searchDropdownOpen && (
            <div className="outlook-search-dropdown">
              <div className="outlook-search-tokens">
                <span className="outlook-tokens-lbl">Smart Filters:</span>
                {[
                  { token: 'is:urgent', cls: 'urgent', label: 'is:urgent' },
                  { token: 'has:attachment', cls: 'attach', label: 'has:attachment' },
                  { token: 'Kirloskar', cls: 'std', label: 'Kirloskar / KFIL' },
                  { token: 'Finance', cls: 'std', label: 'Finance & Bank' },
                  { token: 'Dispatch', cls: 'std', label: 'Dispatch / MT' },
                  { token: 'is:sent', cls: 'std', label: 'is:sent' },
                  { token: 'is:draft', cls: 'std', label: 'is:draft' },
                ].map((chip) => (
                  <button
                    key={chip.token}
                    type="button"
                    className={`outlook-token-btn ${chip.cls}`}
                    onClick={() => {
                      setSearchQuery(chip.token);
                      saveRecentSearch(chip.token);
                      searchInputRef.current?.focus();
                    }}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>

              {searchQuery.trim() ? (
                <>
                  <div className="outlook-instant-summary">
                    <span>
                      Found <b>{searchPreviewItems.length}</b> intelligent match(es) for{' '}
                      <b>&ldquo;{searchQuery.trim()}&rdquo;</b>
                    </span>
                    <button
                      type="button"
                      className="outlook-ask-from-search"
                      onClick={() => {
                        const q = searchQuery.trim();
                        setSearchDropdownOpen(false);
                        setAiMode('ask');
                        setAiDrawerOpen(true);
                        void askKejminIntelligence(q, 'ask');
                      }}
                    >
                      Ask KEJMIN AI ↗
                    </button>
                  </div>
                  <div className="outlook-search-results">
                    {searchPreviewItems.length === 0 ? (
                      <div className="outlook-search-empty">No matching emails found.</div>
                    ) : (
                      searchPreviewItems.slice(0, 5).map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          className="outlook-search-hit"
                          onClick={() => {
                            saveRecentSearch(searchQuery);
                            selectAndScrollMail(item);
                          }}
                        >
                          <div className="hit-top">
                            <span className="hit-sender">
                              <HighlightedText text={item.senderName} query={searchQuery} />
                            </span>
                            <span className="hit-metric">{item.refMetric}</span>
                          </div>
                          <div className="hit-subj">
                            <HighlightedText text={item.subject} query={searchQuery} />
                          </div>
                        </button>
                      ))
                    )}
                  </div>
                </>
              ) : (
                <div className="outlook-search-results">
                  {recentSearches.length === 0 ? (
                    <div className="outlook-search-empty">
                      No recent searches yet. Type a party, invoice, or keyword above and press Enter.
                    </div>
                  ) : (
                    <>
                      <div className="outlook-recent-hd">
                        <span>Recent Searches</span>
                        <button type="button" onClick={clearAllRecent}>
                          Clear all
                        </button>
                      </div>
                      {recentSearches.map((term) => (
                        <div key={term} className="outlook-recent-row">
                          <button
                            type="button"
                            className="recent-select-btn"
                            onClick={() => {
                              setSearchQuery(term);
                              saveRecentSearch(term);
                              setSearchDropdownOpen(false);
                            }}
                          >
                            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24" aria-hidden="true">
                              <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                            </svg>
                            <span>{term}</span>
                          </button>
                          <button
                            type="button"
                            className="recent-remove-btn"
                            title="Remove from history"
                            onClick={(e) => {
                              e.stopPropagation();
                              removeRecentSearch(term);
                            }}
                          >
                            ✕
                          </button>
                        </div>
                      ))}
                    </>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Right Suite Controls */}
        <div className="outlook-suite-right">
          <label className="outlook-ist-picker" title="Select IST Date (YYYY-MM-DD)">
            <span>IST</span>
            <input
              type="date"
              value={selectedDate}
              max={todayIst}
              onChange={(e) => {
                if (e.target.value) setSelectedDate(e.target.value);
              }}
            />
          </label>

          <button
            type="button"
            className="outlook-suite-refresh"
            disabled={refreshing}
            title="Refresh daily mail updates from Firebase RTDB"
            onClick={() => void handleManualRefresh(selectedDate, false)}
          >
            {refreshing ? 'Syncing...' : 'Sync'}
          </button>

          <span className="outlook-status-pill" title={`Connected to RTDB /daily_mail_updates/${selectedDate}`}>
            <span className={`outlook-status-dot ${allItems.length > 0 ? 'live' : 'idle'}`} />
            <span>
              {loading
                ? 'Connecting...'
                : allItems.length > 0
                ? `Live RTDB (${allItems.length})`
                : 'No Logs Yet'}
            </span>
          </span>

          <div
            className="outlook-user-avatar"
            title={`${me.name} · Kej Minerals Private Limited`}
          >
            {myInitials}
          </div>
        </div>
      </header>

      {/* 2. Command Ribbon Bar */}
      <div className="outlook-ribbon-bar">
        <div className="outlook-ribbon-left">
          <button
            type="button"
            className="outlook-ribbon-btn strong"
            onClick={() => setQuickPeekOpen(true)}
          >
            <svg fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
            </svg>
            <span>Quick Peek Report</span>
          </button>

          <span className="outlook-ribbon-sep" />

          <button
            type="button"
            className="outlook-ribbon-btn strong"
            onClick={openNewDraft}
            title={
              mailStatus.connected
                ? `Compose & Send directly from ${mailStatus.accountEmail || 'Official Gmail'}`
                : 'Compose Email or Draft'
            }
          >
            <svg fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M22 2L11 13M22 2l-7 20-4-9-9-4 20-7z" />
            </svg>
            <span>Send / Compose Mail</span>
          </button>

          <span className="outlook-ribbon-sep" />

          <button
            type="button"
            className="outlook-ribbon-btn strong"
            onClick={() => void handleShareTodaysUpdate()}
          >
            <svg fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="18" cy="5" r="3" />
              <circle cx="6" cy="12" r="3" />
              <circle cx="18" cy="19" r="3" />
              <path d="M8.59 13.51l6.83 3.98M15.41 6.51l-6.82 3.98" />
            </svg>
            <span>Share Update</span>
          </button>

          <span className="outlook-ribbon-sep" />

          <button
            type="button"
            title="Show or collapse Executive Summary KPI Cards"
            className={`outlook-ribbon-btn ${showKpiCards ? 'active' : ''}`}
            onClick={() => setShowKpiCards((v) => !v)}
          >
            {showKpiCards ? (
              <svg fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                <path strokeLinecap="round" strokeLinejoin="round" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
              </svg>
            ) : (
              <svg fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
              </svg>
            )}
            <span className="hidden sm:inline">Summary Cards</span>
          </button>

          <button
            type="button"
            title="Show or collapse Executive Highlight Cards"
            className={`outlook-ribbon-btn ${showHighlightCards ? 'active' : ''}`}
            onClick={() => setShowHighlightCards((v) => !v)}
          >
            {showHighlightCards ? (
              <svg fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                <path strokeLinecap="round" strokeLinejoin="round" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
              </svg>
            ) : (
              <svg fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
              </svg>
            )}
            <span className="hidden sm:inline">Highlights</span>
          </button>
        </div>

        <div className="outlook-ribbon-right">
          <span>
            {headingDate} · {istClock}
          </span>
          <span className="outlook-vault-badge">Finance Vault: 100% Kept</span>
        </div>
      </div>

      {/* 3. Executive Briefing & Visual KPI Strip (Both Sections OFF by Default until Eye Clicked) */}
      {(showKpiCards || showHighlightCards) && (
        <section className="outlook-brief-strip">
          {showKpiCards && (
            <div className="outlook-kpi-grid">
          <div className="fluent-card kpi-card">
            <div className="kpi-head">
              <span className="kpi-title">
                <span className="kpi-dot blue" />
                <span>Important Executive Mails</span>
              </span>
              <span className="kpi-pill blue">MD &amp; HODs</span>
            </div>
            <div className="kpi-mid">
              <span className="kpi-val">{briefing.companyItems.length}</span>
              <span className="kpi-urgent-badge">{urgentItems.length} Urgent</span>
            </div>
            <div className="kpi-foot">Priority dispatch, plant &amp; approval items</div>
          </div>

          <div className="fluent-card kpi-card">
            <div className="kpi-head">
              <span className="kpi-title">
                <span className="kpi-dot sapphire" />
                <span>Finance Vault (All Kept)</span>
              </span>
              <span className="kpi-pill sky">Never Filtered</span>
            </div>
            <div className="kpi-mid">
              <span className="kpi-val accent-blue">{financeItems.length}</span>
              <span className="kpi-tag-soft">Inv • Tally • PO</span>
            </div>
            <div className="kpi-foot">All invoices, bank, PO &amp; Tally mails retained</div>
          </div>

          <div className="fluent-card kpi-card">
            <div className="kpi-head">
              <span className="kpi-title">
                <span className="kpi-dot green" />
                <span>Outward / Inward Tonnage</span>
              </span>
              <span className="kpi-pill green">
                {briefing.tonnage.totalMt.toLocaleString('en-IN')} MT
              </span>
            </div>
            <div className="kpi-mid">
              <span className="kpi-val sm">
                {briefing.tonnage.outwardMt.toLocaleString('en-IN')} Out /{' '}
                {briefing.tonnage.inwardMt.toLocaleString('en-IN')} In
              </span>
            </div>
            <div className="kpi-foot">{briefing.tonnage.detailLine}</div>
          </div>

          <div className="fluent-card kpi-card">
            <div className="kpi-head">
              <span className="kpi-title">
                <span className="kpi-dot amber" />
                <span>Junk / AI Filtered Spam</span>
              </span>
              <span className="kpi-pill amber">Auto-Isolated</span>
            </div>
            <div className="kpi-mid">
              <span className="kpi-val accent-amber">{briefing.ignoredItems.length}</span>
              <span className="kpi-sub-inline">Promo &amp; Noise</span>
            </div>
            <div className="kpi-foot">Login alerts, OTPs &amp; vendor pitches moved to Junk</div>
          </div>
            </div>
          )}

          {/* Collapsible High-Impact Executive Highlight Cards */}
          {showHighlightCards && (
            <div className="outlook-highlight-grid" style={showKpiCards ? undefined : { marginTop: 0 }}>
              <div className="fluent-card highlight-card">
                <div className="highlight-hd">
                  <div className="highlight-title">
                    <span className="highlight-ring green" />
                    <span>Key Deals, RFPs &amp; Purchase</span>
                  </div>
                  <span className="highlight-cnt green">{dealItems.length} Active</span>
                </div>
                <div className="highlight-list">
                  {dealItems.length === 0 ? (
                    <div className="highlight-empty">No deal or dispatch highlights on {selectedDate}.</div>
                  ) : (
                    dealItems.map((d) => (
                      <button
                        key={d.id}
                        type="button"
                        className="exec-item-row green"
                        onClick={() => {
                          selectAndScrollMail(d);
                          openMailWindow(d);
                        }}
                      >
                        <div className="exec-row-txt">
                          <div className="exec-row-sender">{d.senderName}</div>
                          <div className="exec-row-subj">{d.subject}</div>
                        </div>
                        <span className="exec-row-badge green">{d.refMetric}</span>
                      </button>
                    ))
                  )}
                </div>
              </div>

              <div className="fluent-card highlight-card">
                <div className="highlight-hd">
                  <div className="highlight-title">
                    <span className="highlight-ring blue" />
                    <span>Finance, Invoices &amp; Bank Advices</span>
                  </div>
                  <span className="highlight-cnt blue">{financeItems.length} Retained</span>
                </div>
                <div className="highlight-list">
                  {financeItems.length === 0 ? (
                    <div className="highlight-empty">No finance emails logged on {selectedDate}.</div>
                  ) : (
                    financeItems.slice(0, 3).map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        className="exec-item-row blue"
                        onClick={() => {
                          selectAndScrollMail(f);
                          openMailWindow(f);
                        }}
                      >
                        <div className="exec-row-txt">
                          <div className="exec-row-sender">{f.senderName}</div>
                          <div className="exec-row-subj">{f.subject}</div>
                        </div>
                        <span className="exec-row-badge blue">{f.refMetric}</span>
                      </button>
                    ))
                  )}
                </div>
              </div>

              <div className="fluent-card highlight-card">
                <div className="highlight-hd">
                  <div className="highlight-title">
                    <span className="highlight-ring red" />
                    <span>Critical Actions &amp; Tonnage</span>
                  </div>
                  <span className="highlight-cnt red">{urgentItems.length} Urgent</span>
                </div>
                <div className="highlight-list">
                  {urgentItems.length === 0 ? (
                    <div className="highlight-empty">No urgent management escalations on {selectedDate}.</div>
                  ) : (
                    urgentItems.slice(0, 3).map((u) => (
                      <button
                        key={u.id}
                        type="button"
                        className="exec-item-row red"
                        onClick={() => {
                          selectAndScrollMail(u);
                          openMailWindow(u);
                        }}
                      >
                        <div className="exec-row-txt">
                          <div className="exec-row-sender">{u.actionRequired}</div>
                          <div className="exec-row-subj">
                            {u.senderName} • {u.formattedTimeIst}
                          </div>
                        </div>
                        <span className="exec-row-badge red">{u.department}</span>
                      </button>
                    ))
                  )}
                </div>
              </div>
            </div>
          )}
        </section>
      )}

      {/* Error Alert if RTDB read failed */}
      {errorMsg && (
        <div className="outlook-err-banner" role="alert">
          <div>
            <strong>Unable to fetch daily mail updates:</strong> {errorMsg}
          </div>
          <button
            type="button"
            onClick={() => void handleManualRefresh(selectedDate, false)}
          >
            Retry
          </button>
        </div>
      )}

      {/* 4. Authentic 3-Pane Outlook Workspace */}
      <div className="outlook-workspace-3pane">
        {/* PANE A: Outlook Left Folder Navigation Pane */}
        {showFolderPane && (
          <div className="outlook-folder-pane" role="navigation" aria-label="Mail folders">
            <div className="outlook-folder-scroll">
              <div>
                <div className="outlook-nav-group-title">Favorites</div>
                <nav className="outlook-nav-list">
                  {favoriteFolders.map((f) => {
                    const isActive = activeFolder === f.id && !searchQuery.trim();
                    return (
                      <button
                        key={f.id}
                        type="button"
                        className={`outlook-nav-item ${isActive ? 'active' : ''}`}
                        onClick={() => {
                          setActiveFolder(f.id);
                          setSearchQuery('');
                          setMobileReadingOpen(false);
                        }}
                      >
                        <span className="nav-lbl">
                          <span className="nav-ic">{f.icon}</span>
                          <span className="nav-txt">{f.label}</span>
                        </span>
                        <span className="nav-cnt">{f.count}</span>
                      </button>
                    );
                  })}
                </nav>
              </div>

              <div>
                <div className="outlook-nav-group-title">KMPL Folders</div>
                <nav className="outlook-nav-list">
                  {deptFolders.map((df) => {
                    const isActive = activeFolder === df.id && !searchQuery.trim();
                    return (
                      <button
                        key={df.id}
                        type="button"
                        className={`outlook-nav-item ${isActive ? 'active' : ''}`}
                        onClick={() => {
                          setActiveFolder(df.id);
                          setSearchQuery('');
                          setMobileReadingOpen(false);
                        }}
                      >
                        <span className="nav-lbl">
                          <span className={`nav-dot ${df.isSpam ? 'spam' : 'std'}`} />
                          <span className="nav-txt">{df.label}</span>
                        </span>
                        <span className={`nav-cnt ${df.isSpam ? 'spam' : ''}`}>{df.count}</span>
                      </button>
                    );
                  })}
                </nav>
              </div>
            </div>

            <div className="outlook-folder-footer">
              <div className="company">Kej Minerals Pvt Ltd</div>
              <div className="rtdb-path">RTDB: /daily_mail_updates/{selectedDate}</div>
            </div>
          </div>
        )}

        {/* PANE B: Outlook Message List Pane */}
        <section className={`outlook-list-pane ${mobileReadingOpen ? 'mobile-hidden' : ''}`}>
          <div className="outlook-list-header">
            <div className="list-hd-top">
              <div className="list-hd-title">
                <h2>
                  {searchQuery.trim()
                    ? `Search: "${searchQuery.trim()}"`
                    : FOLDER_NAMES[activeFolder] || activeFolder}
                </h2>
                <span className="list-hd-cnt">{visibleItems.length}</span>
              </div>
              <div className="list-hd-filters">
                <button
                  type="button"
                  className={!onlyUrgent ? 'on' : ''}
                  onClick={() => setOnlyUrgent(false)}
                >
                  All
                </button>
                <button
                  type="button"
                  className={onlyUrgent ? 'on' : ''}
                  onClick={() => setOnlyUrgent(true)}
                >
                  Urgent Only
                </button>
              </div>
            </div>
            <p className="list-hd-desc">
              {activeFolder === 'spam'
                ? 'Auto-isolated login alerts, OTPs & vendor marketing promotions.'
                : activeFolder === 'drafts'
                ? 'All synced & saved draft mails for review, editing, or AI completion.'
                : 'AI-verified executive, operational & finance mails (spam isolated).'}
            </p>
          </div>

          <div className="outlook-msg-scroll">
            {(activeFolder === 'drafts' || !mailStatus.connected) && !searchQuery.trim() && (
              <div
                className={`gmail-sync-banner ${
                  !mailStatus.connected || gmailNeedsScopeUpgrade ? 'needs-auth' : 'connected'
                }`}
              >
                {!mailStatus.connected ? (
                  <>
                    <div className="gmail-sync-info" style={{ flex: '1 1 100%' }}>
                      <div className="gmail-sync-title">
                        Connect Official Gmail: {targetMailEmail} (One-Time Setup)
                      </div>
                      <p className="gmail-sync-sub">
                        {canManageOfficialMail
                          ? `Connect ${targetMailEmail} via 16-character Gmail App Password (works instantly, bypasses Google OAuth 403 testing restriction) or Google Sign-In.`
                          : `Ask an Administrator to connect ${targetMailEmail} once in Drafts so the team can view drafts and send mails directly.`}
                      </p>
                      {gmailError && <div className="gmail-sync-err">{gmailError}</div>}

                      {canManageOfficialMail && (
                        <div
                          style={{
                            marginTop: 10,
                            padding: '10px 12px',
                            borderRadius: 10,
                            background: 'var(--panel)',
                            border: '1px solid var(--bd-strong)',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 8,
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                            <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--tx)' }}>
                              Connect with Gmail App Password (Recommended · No 403 Block)
                            </span>
                            <a
                              href="https://myaccount.google.com/apppasswords"
                              target="_blank"
                              rel="noopener noreferrer"
                              style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--blue)', textDecoration: 'underline' }}
                            >
                              Get App Password ↗
                            </a>
                          </div>
                          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                            <input
                              type="email"
                              value={appPassEmail}
                              onChange={(e) => setAppPassEmail(e.target.value)}
                              placeholder={targetMailEmail}
                              aria-label="Official Gmail Address"
                              style={{
                                flex: '1 1 180px',
                                minWidth: 0,
                                padding: '7px 10px',
                                fontSize: 12.5,
                                borderRadius: 7,
                                border: '1px solid var(--bd-strong)',
                                background: 'var(--bg1)',
                                color: 'var(--tx)',
                              }}
                            />
                            <input
                              type="password"
                              value={appPassSecret}
                              onChange={(e) => setAppPassSecret(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  void handleConnectGmailAppPassword();
                                }
                              }}
                              placeholder="16-char App Password (e.g. abcd efgh ijkl mnop)"
                              aria-label="Gmail App Password"
                              style={{
                                flex: '1 1 210px',
                                minWidth: 0,
                                padding: '7px 10px',
                                fontSize: 12.5,
                                borderRadius: 7,
                                border: '1px solid var(--bd-strong)',
                                background: 'var(--panel)',
                                color: 'var(--tx)',
                              }}
                            />
                            <button
                              type="button"
                              className="outlook-btn-primary"
                              disabled={appPassConnecting || gmailConnecting}
                              onClick={() => void handleConnectGmailAppPassword()}
                            >
                              {appPassConnecting ? 'Verifying...' : `Connect ${appPassEmail || targetMailEmail}`}
                            </button>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', paddingTop: 2 }}>
                            <span style={{ fontSize: 11, color: 'var(--mut)' }}>
                              Enable 2-Step Verification on {targetMailEmail}, create an App Password, and paste it above.
                            </span>
                            <button
                              type="button"
                              className="gsi-material-button"
                              onClick={() => void handleConnectGmail(targetMailEmail)}
                              disabled={gmailConnecting || appPassConnecting}
                            >
                              <div className="gsi-material-button-state" />
                              <div className="gsi-material-button-content-wrapper">
                                <div className="gsi-material-button-icon">
                                  <svg
                                    version="1.1"
                                    xmlns="http://www.w3.org/2000/svg"
                                    viewBox="0 0 48 48"
                                    style={{ display: 'block' }}
                                  >
                                    <path
                                      fill="#EA4335"
                                      d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                                    />
                                    <path
                                      fill="#4285F4"
                                      d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                                    />
                                    <path
                                      fill="#FBBC05"
                                      d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                                    />
                                    <path
                                      fill="#34A853"
                                      d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                                    />
                                    <path fill="none" d="M0 0h48v48H0z" />
                                  </svg>
                                </div>
                                <span className="gsi-material-button-contents">
                                  {gmailConnecting ? 'Connecting...' : 'Or Sign in with Google'}
                                </span>
                                <span style={{ display: 'none' }}>Or Sign in with Google</span>
                              </div>
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="gmail-sync-info">
                      <div className="gmail-sync-title">
                        Official Mail Connected:{' '}
                        {mailStatus.accountEmail || targetMailEmail} · Auto-Synced
                      </div>
                      <p className="gmail-sync-sub">
                        {gmailLoading
                          ? `Syncing live drafts from ${mailStatus.accountEmail || targetMailEmail}...`
                          : gmailNeedsScopeUpgrade
                          ? 'One-time permission update needed to enable composing & sending drafts directly.'
                          : isDifferentMailConnected
                          ? `Currently signed in as ${mailStatus.accountEmail}. Configured Official Mail is ${targetMailEmail}.`
                          : `${gmailDrafts.length} Official Gmail draft(s) ready${
                              gmailDraftsLive ? ' (Live Sync)' : ' (Vault Synced)'
                            }. Direct sending from ${mailStatus.accountEmail || targetMailEmail} is active.`}
                      </p>
                      {gmailError && <div className="gmail-sync-err">{gmailError}</div>}
                    </div>
                    <div className="gmail-sync-actions">
                      <button
                        type="button"
                        className="outlook-btn-ghost"
                        onClick={openNewDraft}
                      >
                        + Compose Mail
                      </button>
                      <button
                        type="button"
                        className="outlook-btn-ghost"
                        onClick={() => void syncGmailDrafts(false)}
                        disabled={gmailLoading}
                      >
                        {gmailLoading ? 'Syncing...' : 'Refresh Gmail'}
                      </button>
                      {canManageOfficialMail && (
                        <>
                          <button
                            type="button"
                            className="outlook-btn-ghost"
                            onClick={() => void handleConnectGmail(targetMailEmail)}
                            disabled={gmailConnecting}
                          >
                            {gmailNeedsScopeUpgrade
                              ? 'Approve Compose Access'
                              : isDifferentMailConnected
                              ? `Switch to ${targetMailEmail}`
                              : 'Switch Official Mail'}
                          </button>
                          <button
                            type="button"
                            className="outlook-btn-ghost"
                            onClick={() => setPendingMailConfirm({ kind: 'disconnect_mail' })}
                          >
                            Disconnect
                          </button>
                        </>
                      )}
                    </div>
                  </>
                )}
              </div>
            )}

            {loading ? (
              <div className="outlook-empty-state">
                <div className="empty-title">Syncing IST mail updates...</div>
                <p>Reading /daily_mail_updates/{selectedDate} from Firebase RTDB.</p>
              </div>
            ) : allItems.length === 0 && activeFolder !== 'drafts' ? (
              <div className="outlook-empty-state">
                <div className="empty-title">
                  {selectedDate === todayIst
                    ? 'No company emails have been logged for today so far.'
                    : `No company emails have been logged for ${selectedDate} so far.`}
                </div>
                <p>
                  Checked Firebase RTDB path <code>/daily_mail_updates/{selectedDate}</code>. Once company mails arrive, they are grouped and summarized here automatically.
                </p>
                <div className="empty-actions">
                  <button
                    type="button"
                    className="outlook-btn-primary"
                    onClick={() => {
                      setAiMode('analyze');
                      setAiDrawerOpen(true);
                    }}
                  >
                    Analyze Pasted Mail in KEJMIN AI
                  </button>
                  <button
                    type="button"
                    className="outlook-btn-ghost"
                    onClick={() => void handleManualRefresh(selectedDate, false)}
                  >
                    Refresh RTDB
                  </button>
                </div>
              </div>
            ) : visibleItems.length === 0 ? (
              <div className="outlook-empty-state">
                <div className="empty-title">
                  {activeFolder === 'drafts'
                    ? gmailLoading
                      ? 'Extracting real draft mails from Official Gmail...'
                      : !mailStatus.connected
                      ? 'Connect Official Gmail once above to view & compose drafts'
                      : 'No draft mails found in Official Gmail or KMPL Portal.'
                    : 'No correspondence matches this view or filter.'}
                </div>
                <p>
                  {activeFolder === 'drafts'
                    ? 'Once connected, all Official Gmail drafts load automatically and you can compose, save, or send emails anytime.'
                    : 'Switch folders, clear the Urgent filter, or reset your search query.'}
                </p>
                {activeFolder === 'drafts' ? (
                  <button
                    type="button"
                    className="outlook-btn-primary"
                    onClick={openNewDraft}
                  >
                    + Compose New Mail / Draft
                  </button>
                ) : (
                  <button
                    type="button"
                    className="outlook-btn-ghost"
                    onClick={() => {
                      setActiveFolder('important');
                      setOnlyUrgent(false);
                      setSearchQuery('');
                    }}
                  >
                    Reset Filters
                  </button>
                )}
              </div>
            ) : (
              visibleItems.map((item) => {
                const isSelected = item.id === selectedItemId;
                const initials = getSenderInitials(item.senderName);
                const avTone =
                  item.department === 'Finance'
                    ? 'finance'
                    : item.urgent
                    ? 'urgent'
                    : 'normal';

                return (
                  <div
                    key={item.id}
                    className={`outlook-msg-item ${isSelected ? 'selected' : ''}`}
                    onClick={() => {
                      setSelectedItemId(item.id);
                      setMobileReadingOpen(true);
                    }}
                    onDoubleClick={() => openMailWindow(item)}
                  >
                    <div className="msg-row-wrap">
                      <div className={`msg-avatar ${avTone}`}>{initials}</div>
                      <div className="msg-body-col">
                        <div className="msg-top-line">
                          <span className="msg-sender">
                            <HighlightedText text={item.senderName} query={searchQuery} />
                          </span>
                          <span className="msg-time">{item.formattedTimeIst}</span>
                        </div>
                        <div className="msg-subj-line">
                          <span className="msg-subj">
                            <HighlightedText text={item.subject} query={searchQuery} />
                          </span>
                          {item.attachments.length > 0 && (
                            <span title="Has attachment" className="msg-clip">
                              📎
                            </span>
                          )}
                        </div>
                        <p className="msg-summary">
                          <HighlightedText text={item.summary} query={searchQuery} />
                        </p>
                        <div className="msg-meta-line">
                          <div className="msg-tags">
                            <span className="msg-dept-chip">{item.department}</span>
                            {item.urgent && <span className="msg-urgent-chip">Urgent</span>}
                            {item.direction === 'sent' && <span className="msg-sent-chip">Sent</span>}
                            {item.isDraft && <span className="msg-draft-chip">Draft</span>}
                          </div>
                          <div className="msg-row-actions">
                            <button
                              type="button"
                              className="msg-del-link"
                              title="Delete email"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleDeleteMail(item);
                              }}
                            >
                              Delete
                            </button>
                            <button
                              type="button"
                              className="msg-popout-link"
                              onClick={(e) => {
                                e.stopPropagation();
                                openMailWindow(item);
                              }}
                            >
                              Pop Out ↗
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* PANE C: Outlook Right Reading Pane */}
        <section className={`outlook-reading-pane ${mobileReadingOpen ? 'mobile-open' : ''}`}>
          {!selectedItem ? (
            <div className="outlook-rp-empty">
              <div className="rp-empty-title">Select an item to read</div>
              <p>
                Click any correspondence on the left or double-click to open it in a resizable pop-out window.
              </p>
            </div>
          ) : (
            <>
              <div className="outlook-rp-header">
                <div className="rp-mobile-back-row">
                  <button
                    type="button"
                    className="rp-mobile-back-btn"
                    onClick={() => setMobileReadingOpen(false)}
                  >
                    ← Back to Mail List
                  </button>
                </div>

                <div className="rp-title-row">
                  <h2>
                    <HighlightedText text={selectedItem.subject} query={searchQuery} />
                  </h2>
                  <div className="rp-actions">
                    {selectedItem.isDraft ? (
                      <>
                        <button
                          type="button"
                          className="rp-btn-secondary"
                          onClick={() => openEditDraft(selectedItem)}
                        >
                          Edit Draft
                        </button>
                        {mailStatus.connected && selectedItem.id.startsWith('gmail_draft_') && (
                          <button
                            type="button"
                            className="rp-btn-primary"
                            onClick={() => {
                              const toAddr = (selectedItem.recipient || selectedItem.to || '').trim();
                              if (toAddr && toAddr.includes('@')) {
                                setPendingMailConfirm({
                                  kind: 'send',
                                  to: toAddr,
                                  subject:
                                    selectedItem.subject === '(no subject)'
                                      ? '(no subject)'
                                      : selectedItem.subject,
                                  body:
                                    selectedItem.rawBody === '(No message content)'
                                      ? ''
                                      : selectedItem.rawBody || selectedItem.bodySnippet || '',
                                  gmailDraftId: selectedItem.id,
                                });
                              } else {
                                openEditDraft(selectedItem);
                                onToast('Add a recipient email address (To) before sending.');
                              }
                            }}
                          >
                            Send Mail
                          </button>
                        )}
                        <button
                          type="button"
                          className="rp-btn-danger"
                          onClick={() => handleDeleteDraft(selectedItem)}
                        >
                          Delete Draft
                        </button>
                      </>
                    ) : (
                      <>
                        {selectedItem.department !== 'Finance' && (
                          <button
                            type="button"
                            className="rp-btn-secondary"
                            onClick={() => handleToggleSpam(selectedItem)}
                          >
                            {selectedItem.spam ? 'Not Spam' : 'Move to Junk'}
                          </button>
                        )}
                        <button
                          type="button"
                          className="rp-btn-secondary"
                          onClick={() => openReplyDraft(selectedItem)}
                        >
                          Reply / Send
                        </button>
                        <button
                          type="button"
                          className="rp-btn-danger"
                          onClick={() => handleDeleteMail(selectedItem)}
                        >
                          Delete Mail
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="rp-btn-secondary"
                      onClick={() => {
                        setAiMode('ask');
                        setAiDrawerOpen(true);
                        void askKejminIntelligence(
                          `Summarize key points, metrics, and required action from the email "${selectedItem.subject}" from ${selectedItem.senderName}.`,
                          'ask'
                        );
                      }}
                    >
                      Ask AI
                    </button>
                    <button
                      type="button"
                      className="rp-btn-primary"
                      onClick={() => openMailWindow(selectedItem)}
                    >
                      Pop Out Window ↗
                    </button>
                  </div>
                </div>

                <div className="rp-sender-row">
                  <div className="rp-sender-left">
                    <div className="rp-sender-avatar">
                      {getSenderInitials(selectedItem.senderName)}
                    </div>
                    <div className="rp-sender-meta">
                      <div className="rp-sender-name">
                        {selectedItem.senderName}{' '}
                        {selectedItem.senderEmail && <span>&lt;{selectedItem.senderEmail}&gt;</span>}
                        {selectedItem.isDraft && <span className="msg-draft-chip" style={{ marginLeft: 8 }}>Draft</span>}
                      </div>
                      <div className="rp-sender-to">
                        To: {selectedItem.recipient || selectedItem.to || 'MD & Senior Management (KMPL)'}
                        {selectedItem.cc ? ` • Cc: ${selectedItem.cc}` : ''} • {selectedItem.formattedTimeIst}
                      </div>
                    </div>
                  </div>
                  <span className="rp-metric-badge">{selectedItem.refMetric}</span>
                </div>
              </div>

              <div className="outlook-rp-action-bar">
                <div>
                  <span className="rp-act-lbl">Action Required:</span>
                  <span className={`rp-act-val ${selectedItem.urgent ? 'urgent' : ''}`}>
                    {selectedItem.actionRequired}
                  </span>
                </div>
                <button
                  type="button"
                  className="rp-copy-link"
                  onClick={() =>
                    void copyTextToClipboard(
                      `From: ${selectedItem.senderName} <${selectedItem.senderEmail}>\nSubject: ${selectedItem.subject}\nTime: ${selectedItem.formattedTimeIst}\n\n${selectedItem.rawBody}`,
                      'Mail text copied to clipboard'
                    )
                  }
                >
                  Copy Mail Text
                </button>
              </div>

              {(() => {
                const { bodyHtml, rawBody, attachmentDetails, gmailMessageId } =
                  getEffectiveMailContent(selectedItem);
                const resolvedCidMap: Record<string, string> = {};
                const imageAttachments: { att: MailAttachmentItem; resolvedSrc?: string }[] = [];
                const fileAttachments: MailAttachmentItem[] = [];

                for (const att of attachmentDetails) {
                  const msgId = att.messageId || gmailMessageId;
                  const blobKey = msgId && att.attachmentId ? `${msgId}::${att.attachmentId}` : '';
                  const resolved = att.dataUrl || att.url || (blobKey ? attBlobUrlMap[blobKey] : undefined);
                  if (att.id && resolved) resolvedCidMap[att.id] = resolved;
                  if (att.contentId && resolved) resolvedCidMap[`cid:${att.contentId}`] = resolved;

                  const mime = (att.mimeType || '').toLowerCase();
                  const isImg =
                    mime.startsWith('image/') ||
                    /\.(png|jpe?g|gif|webp|bmp)$/i.test(att.filename || '');
                  if (isImg) {
                    imageAttachments.push({ att, resolvedSrc: resolved });
                  }
                  if (!att.inline || !isImg) {
                    fileAttachments.push(att);
                  }
                }

                const sanitizedHtml = bodyHtml
                  ? sanitizeEmailHtml(bodyHtml, attachmentDetails, resolvedCidMap)
                  : '';

                return (
                  <>
                    <div
                      className={`outlook-rp-attachments ${rpDropActive ? 'drop-active' : ''}`}
                      onDragOver={(e) => {
                        e.preventDefault();
                        setRpDropActive(true);
                      }}
                      onDragLeave={() => setRpDropActive(false)}
                      onDrop={(e) => {
                        e.preventDefault();
                        setRpDropActive(false);
                        void handleUploadAttachmentsToMail(selectedItem, e.dataTransfer.files);
                      }}
                    >
                      <input
                        ref={rpFileInputRef}
                        type="file"
                        multiple
                        className="hidden"
                        onChange={(e) => {
                          void handleUploadAttachmentsToMail(selectedItem, e.target.files);
                          e.currentTarget.value = '';
                        }}
                      />
                      <span className="att-lbl">
                        Attachments ({attachmentDetails.length}):
                      </span>
                      {attachmentDetails.map((att, idx) => {
                        const isUploaded = Boolean(att.storagePath || att.uploadedBy);
                        return (
                          <div key={`${att.filename}-${idx}`} className="att-chip-wrap">
                            <button
                              type="button"
                              className="att-chip interactive"
                              title={`Click to view or download ${att.filename}`}
                              onClick={() =>
                                void handleOpenOrDownloadAttachment(
                                  att,
                                  (att.mimeType || '').startsWith('image/') ||
                                    att.mimeType === 'application/pdf'
                                    ? 'view'
                                    : 'download',
                                  gmailMessageId
                                )
                              }
                            >
                              <span>📎</span>
                              <span>{att.filename}</span>
                              {att.sizeBytes ? (
                                <span className="att-size">({formatMailFileSize(att.sizeBytes)})</span>
                              ) : null}
                            </button>
                            <button
                              type="button"
                              className="att-chip-dl"
                              title={`Download ${att.filename}`}
                              onClick={() =>
                                void handleOpenOrDownloadAttachment(att, 'download', gmailMessageId)
                              }
                            >
                              ⬇
                            </button>
                            {isUploaded && (
                              <button
                                type="button"
                                className="att-chip-del"
                                title={`Remove ${att.filename}`}
                                onClick={() => void handleRemoveUploadedAttachment(selectedItem, att)}
                              >
                                ✕
                              </button>
                            )}
                          </div>
                        );
                      })}
                      <div className="rp-att-toolbar">
                        <button
                          type="button"
                          className="rp-upload-att-btn"
                          disabled={uploadingMailAtt}
                          onClick={() => rpFileInputRef.current?.click()}
                          title="Upload files or images to this mail"
                        >
                          {uploadingMailAtt ? 'Uploading...' : '+ Upload Attachment'}
                        </button>
                        {attachmentDetails.length > 1 && (
                          <button
                            type="button"
                            className="rp-btn-secondary"
                            onClick={() =>
                              void handleDownloadAllAttachments(attachmentDetails, gmailMessageId)
                            }
                          >
                            ⬇ Download All ({attachmentDetails.length})
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="outlook-rp-body">
                      {hydratingIds[selectedItem.id] && (
                        <div className="mail-hydrating-note">
                          Loading rich email body, inline images &amp; attachments...
                        </div>
                      )}

                      {sanitizedHtml ? (
                        <div
                          className="rp-body-html mail-rich-html"
                          dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
                        />
                      ) : (
                        <div className="rp-body-content">
                          <HighlightedText text={rawBody} query={searchQuery} />
                        </div>
                      )}

                      {imageAttachments.length > 0 && (
                        <div className="mail-body-media-section">
                          <div className="mail-body-section-hd">
                            Images in Mail ({imageAttachments.length})
                          </div>
                          <div className="mail-body-images-grid">
                            {imageAttachments.map(({ att, resolvedSrc }, idx) => (
                              <div key={`${att.filename}-img-${idx}`} className="mail-body-img-card">
                                {resolvedSrc ? (
                                  <button
                                    type="button"
                                    className="mail-body-img-thumb-btn"
                                    onClick={() =>
                                      void handleOpenOrDownloadAttachment(att, 'view', gmailMessageId)
                                    }
                                    title={`Preview ${att.filename}`}
                                  >
                                    <img
                                      src={resolvedSrc}
                                      alt={att.filename}
                                      loading="lazy"
                                      referrerPolicy="no-referrer"
                                    />
                                  </button>
                                ) : (
                                  <div className="mail-body-img-placeholder">
                                    <span>🖼 {att.filename}</span>
                                    <button
                                      type="button"
                                      className="rp-btn-secondary"
                                      onClick={() =>
                                        void handleOpenOrDownloadAttachment(
                                          att,
                                          'view',
                                          gmailMessageId
                                        )
                                      }
                                    >
                                      Load Image
                                    </button>
                                  </div>
                                )}
                                <div className="mail-body-img-cap">
                                  <span title={att.filename}>{att.filename}</span>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void handleOpenOrDownloadAttachment(
                                        att,
                                        'download',
                                        gmailMessageId
                                      )
                                    }
                                  >
                                    Download
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {fileAttachments.length > 0 && (
                        <div className="mail-body-media-section">
                          <div className="mail-body-section-hd">
                            All Attached Files ({fileAttachments.length})
                          </div>
                          <div className="mail-body-files-list">
                            {fileAttachments.map((att, idx) => {
                              const badge = getFileTypeBadgeLabel(att.filename, att.mimeType);
                              const sizeStr = formatMailFileSize(att.sizeBytes);
                              const isUploaded = Boolean(att.storagePath || att.uploadedBy);
                              const canFetch = Boolean(
                                att.dataUrl ||
                                  att.url ||
                                  ((att.messageId || gmailMessageId) && att.attachmentId)
                              );
                              return (
                                <div key={`${att.filename}-file-${idx}`} className="mail-body-file-card">
                                  <span className={`mail-file-badge ${badge.tone}`}>{badge.code}</span>
                                  <div className="mail-file-meta">
                                    <div className="mail-file-name" title={att.filename}>
                                      {att.filename}
                                    </div>
                                    <div className="mail-file-sub">
                                      {sizeStr || att.mimeType || 'Attachment'}
                                      {att.uploadedBy
                                        ? ` · Uploaded by ${att.uploadedBy}`
                                        : !canFetch
                                        ? ' · Logged in RTDB'
                                        : ''}
                                    </div>
                                  </div>
                                  <div className="mail-file-actions">
                                    <button
                                      type="button"
                                      className="rp-btn-secondary"
                                      onClick={() =>
                                        void handleOpenOrDownloadAttachment(
                                          att,
                                          'view',
                                          gmailMessageId
                                        )
                                      }
                                    >
                                      View
                                    </button>
                                    <button
                                      type="button"
                                      className="rp-btn-primary"
                                      onClick={() =>
                                        void handleOpenOrDownloadAttachment(
                                          att,
                                          'download',
                                          gmailMessageId
                                        )
                                      }
                                    >
                                      Download
                                    </button>
                                    {isUploaded && (
                                      <button
                                        type="button"
                                        className="rp-btn-danger"
                                        onClick={() =>
                                          void handleRemoveUploadedAttachment(selectedItem, att)
                                        }
                                      >
                                        Remove
                                      </button>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  </>
                );
              })()}
            </>
          )}
        </section>
      </div>

      {/* PORTAL: Floating Glassmorphism KEJMIN AI FAB, Pop-Out Windows, Taskbar Dock, Quick Peek Modal & KEJMIN AI Drawer */}
      {typeof document !== 'undefined' &&
        createPortal(
          <div className="kmpl-mail-portals">
            {/* Floating Glassmorphism KEJMIN AI Emblem */}
            <button
              type="button"
              title="Open KEJMIN AI Personal Intelligence"
              className="kejmin-glass-fab"
              onClick={() => setAiDrawerOpen(true)}
            >
              <span className="fab-orb">
                <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M12 2L14.8 8.8L22 12L14.8 15.2L12 22L9.2 15.2L2 12L9.2 8.8L12 2Z" />
                </svg>
                <span className="fab-live-dot" />
              </span>
              <span className="fab-labels">
                <span className="fab-top">
                  <span className="fab-brand">KEJMIN</span>
                  <span className="fab-ai-pill">AI</span>
                </span>
                <span className="fab-sub">Ask Intelligence</span>
              </span>
            </button>

            {/* Popped-out Resizable Mail Reader Windows */}
            {openWindows
              .filter((w) => !w.minimized)
              .map((w) => {
                const winStyle: React.CSSProperties = w.maximized
                  ? {
                      left: 0,
                      top: 0,
                      right: 0,
                      bottom: 40,
                      width: 'auto',
                      height: 'auto',
                      zIndex: w.zIndex,
                    }
                  : {
                      left: `${w.left}px`,
                      top: `${w.top}px`,
                      width: `${w.width}px`,
                      height: `${w.height}px`,
                      zIndex: w.zIndex,
                    };

                return (
                  <div
                    key={w.id}
                    style={winStyle}
                    className={`mail-window focused ${w.maximized ? 'maximized' : ''}`}
                    onPointerDown={() => focusWindow(w.id)}
                  >
                    <div
                      className="mail-win-titlebar"
                      title="Drag to move · Double-click to Maximize / Restore"
                      onDoubleClick={() => toggleMaximizeWindow(w.id)}
                      onPointerDown={(e) => startWindowDrag(e, w)}
                    >
                      <div className="win-title-left">
                        <span className="win-dept-tag">{w.item.department}</span>
                        <span className="win-subj-text">{w.item.subject}</span>
                      </div>
                      <div className="win-ctrl-group">
                        <button
                          type="button"
                          title="Minimize"
                          className="win-ctrl-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            minimizeWindow(w.id);
                          }}
                        >
                          —
                        </button>
                        <button
                          type="button"
                          title={w.maximized ? 'Restore' : 'Maximize'}
                          className="win-ctrl-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleMaximizeWindow(w.id);
                          }}
                        >
                          ❐
                        </button>
                        <button
                          type="button"
                          title="Close"
                          className="win-ctrl-btn close-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            closeWindow(w.id);
                          }}
                        >
                          ✕
                        </button>
                      </div>
                    </div>

                    <div className="mail-win-subbar">
                      <span className="win-metric">{w.item.refMetric}</span>
                      <div className="win-subbar-actions">
                        <button
                          type="button"
                          className="rp-btn-danger"
                          onClick={() => handleDeleteMail(w.item)}
                        >
                          Delete Mail
                        </button>
                        <button
                          type="button"
                          className="outlook-ribbon-btn win-copy-btn"
                          onClick={() =>
                            void copyTextToClipboard(
                              `${w.item.subject}\nFrom: ${w.item.senderName} <${w.item.senderEmail}>\n\n${w.item.rawBody}`,
                              'Mail copied to clipboard'
                            )
                          }
                        >
                          Copy Mail
                        </button>
                      </div>
                    </div>

                    <div className="mail-win-sender">
                      <div className="win-sender-av">{getSenderInitials(w.item.senderName)}</div>
                      <div className="win-sender-info">
                        <div className="win-sender-line">
                          {w.item.senderName} &lt;{w.item.senderEmail}&gt;
                        </div>
                        <div className="win-meta-line">
                          Sent: {w.item.formattedTimeIst} • Action: {w.item.actionRequired}
                        </div>
                      </div>
                    </div>

                    <div className="mail-window-body">
                      {(() => {
                        const { bodyHtml, rawBody, attachmentDetails, gmailMessageId } =
                          getEffectiveMailContent(w.item);
                        const resolvedCidMap: Record<string, string> = {};
                        const imageAttachments: { att: MailAttachmentItem; resolvedSrc?: string }[] = [];
                        const fileAttachments: MailAttachmentItem[] = [];

                        for (const att of attachmentDetails) {
                          const msgId = att.messageId || gmailMessageId;
                          const blobKey =
                            msgId && att.attachmentId ? `${msgId}::${att.attachmentId}` : '';
                          const resolved =
                            att.dataUrl || att.url || (blobKey ? attBlobUrlMap[blobKey] : undefined);
                          if (att.id && resolved) resolvedCidMap[att.id] = resolved;
                          if (att.contentId && resolved) resolvedCidMap[`cid:${att.contentId}`] = resolved;
                          const mime = (att.mimeType || '').toLowerCase();
                          const isImg =
                            mime.startsWith('image/') ||
                            /\.(png|jpe?g|gif|webp|bmp)$/i.test(att.filename || '');
                          if (isImg) imageAttachments.push({ att, resolvedSrc: resolved });
                          if (!att.inline || !isImg) fileAttachments.push(att);
                        }

                        const sanitizedHtml = bodyHtml
                          ? sanitizeEmailHtml(bodyHtml, attachmentDetails, resolvedCidMap)
                          : '';

                        return (
                          <>
                            {sanitizedHtml ? (
                              <div
                                className="mail-rich-html"
                                dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
                              />
                            ) : (
                              <div>{rawBody}</div>
                            )}

                            {imageAttachments.length > 0 && (
                              <div className="mail-body-media-section">
                                <div className="mail-body-section-hd">
                                  Images ({imageAttachments.length})
                                </div>
                                <div className="mail-body-images-grid">
                                  {imageAttachments.map(({ att, resolvedSrc }, idx) => (
                                    <div key={`${att.filename}-wimg-${idx}`} className="mail-body-img-card">
                                      {resolvedSrc ? (
                                        <button
                                          type="button"
                                          className="mail-body-img-thumb-btn"
                                          onClick={() =>
                                            void handleOpenOrDownloadAttachment(
                                              att,
                                              'view',
                                              gmailMessageId
                                            )
                                          }
                                        >
                                          <img
                                            src={resolvedSrc}
                                            alt={att.filename}
                                            loading="lazy"
                                            referrerPolicy="no-referrer"
                                          />
                                        </button>
                                      ) : null}
                                      <div className="mail-body-img-cap">
                                        <span>{att.filename}</span>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            void handleOpenOrDownloadAttachment(
                                              att,
                                              'download',
                                              gmailMessageId
                                            )
                                          }
                                        >
                                          Download
                                        </button>
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              </div>
                            )}

                            {fileAttachments.length > 0 && (
                              <div className="mail-body-media-section">
                                <div className="mail-body-section-hd">
                                  Attached Files ({fileAttachments.length})
                                </div>
                                <div className="mail-body-files-list">
                                  {fileAttachments.map((att, idx) => {
                                    const badge = getFileTypeBadgeLabel(att.filename, att.mimeType);
                                    return (
                                      <div
                                        key={`${att.filename}-wfile-${idx}`}
                                        className="mail-body-file-card"
                                      >
                                        <span className={`mail-file-badge ${badge.tone}`}>
                                          {badge.code}
                                        </span>
                                        <div className="mail-file-meta">
                                          <div className="mail-file-name">{att.filename}</div>
                                          <div className="mail-file-sub">
                                            {formatMailFileSize(att.sizeBytes) || att.mimeType || 'File'}
                                          </div>
                                        </div>
                                        <div className="mail-file-actions">
                                          <button
                                            type="button"
                                            className="rp-btn-secondary"
                                            onClick={() =>
                                              void handleOpenOrDownloadAttachment(
                                                att,
                                                'view',
                                                gmailMessageId
                                              )
                                            }
                                          >
                                            View
                                          </button>
                                          <button
                                            type="button"
                                            className="rp-btn-primary"
                                            onClick={() =>
                                              void handleOpenOrDownloadAttachment(
                                                att,
                                                'download',
                                                gmailMessageId
                                              )
                                            }
                                          >
                                            Download
                                          </button>
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>
                            )}
                          </>
                        );
                      })()}
                    </div>

                    {!w.maximized && (
                      <>
                        {(['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'] as const).map((dir) => (
                          <div
                            key={dir}
                            className={`resize-handle resize-${dir}`}
                            onPointerDown={(e) => startWindowResize(e, w, dir)}
                          />
                        ))}
                      </>
                    )}
                  </div>
                );
              })}

            {/* Windows-Style Bottom Taskbar Dock */}
            {openWindows.length > 0 && (
              <div className="outlook-window-taskbar">
                <div className="taskbar-tabs">
                  {openWindows.map((w) => (
                    <button
                      key={w.id}
                      type="button"
                      className={`taskbar-tab-btn ${!w.minimized ? 'active' : ''}`}
                      onClick={() => {
                        setOpenWindows((prev) =>
                          prev.map((item) =>
                            item.id === w.id
                              ? {
                                  ...item,
                                  minimized: !item.minimized,
                                  zIndex: item.minimized ? ++topZRef.current : item.zIndex,
                                }
                              : item
                          )
                        );
                      }}
                    >
                      {w.item.subject}
                    </button>
                  ))}
                </div>
                <div className="taskbar-controls">
                  <button type="button" onClick={realignOpenWindows}>
                    Realign Center
                  </button>
                  <button type="button" onClick={tileOpenWindows}>
                    Tile Windows
                  </button>
                  <button type="button" onClick={minimizeAllWindows}>
                    Minimize All
                  </button>
                </div>
              </div>
            )}

            {/* MD Quick Peek Executive Report Modal */}
            {quickPeekOpen && (
              <div
                className="outlook-modal-backdrop"
                onClick={() => setQuickPeekOpen(false)}
              >
                <div className="outlook-quick-peek-modal" onClick={(e) => e.stopPropagation()}>
                  <div className="qp-modal-header">
                    <div className="qp-title-wrap">
                      <span className="qp-logo">O</span>
                      <span>
                        KEJ MINERALS PRIVATE LIMITED — MD &amp; Senior Management Daily Brief
                      </span>
                    </div>
                    <button
                      type="button"
                      className="qp-close-btn"
                      aria-label="Close"
                      onClick={() => setQuickPeekOpen(false)}
                    >
                      ✕
                    </button>
                  </div>

                  <div className="qp-toolbar">
                    <span className="qp-meta">
                      {headingDate} ({selectedDate}) • Operational &amp; Financial Digest
                    </span>
                    <div className="qp-toolbar-btns">
                      {briefing.hasCompanyUpdates && (
                        <button
                          type="button"
                          className="qp-ai-synth-btn"
                          disabled={quickPeekAiLoading}
                          onClick={() => void handleGenerateAiQuickPeek()}
                        >
                          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                            <path d="M12 2L14.8 8.8L22 12L14.8 15.2L12 22L9.2 15.2L2 12L9.2 8.8L12 2Z" />
                          </svg>
                          <span>
                            {quickPeekAiLoading
                              ? 'Synthesizing...'
                              : quickPeekAiBrief
                              ? 'Refresh AI Synthesis'
                              : 'Synthesize with KEJMIN AI'}
                          </span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="qp-copy-btn"
                        onClick={() => void handleShareTodaysUpdate()}
                      >
                        <span>Copy Executive Summary</span>
                      </button>
                    </div>
                  </div>

                  <div className="qp-body">
                    {quickPeekAiError && (
                      <div className="qp-ai-err" role="alert">
                        {quickPeekAiError}
                      </div>
                    )}

                    {!briefing.hasCompanyUpdates ? (
                      <div className="qp-empty-box">
                        <h3>No company emails have been logged for {selectedDate} so far.</h3>
                        <p>
                          Executive metrics and department briefings will populate here once operational emails are received in RTDB.
                        </p>
                      </div>
                    ) : (
                      <>
                        {quickPeekAiBrief && (
                          <div className="qp-ai-headline-banner">
                            <span className="qp-ai-badge">KEJMIN AI MD Synthesis</span>
                            <p>{quickPeekAiBrief.headline}</p>
                          </div>
                        )}

                        <div className="qp-stat-grid">
                          <div className="qp-stat-card">
                            <div className="lbl">Actionable Mails</div>
                            <div className="val">{briefing.companyItems.length}</div>
                          </div>
                          <div className="qp-stat-card">
                            <div className="lbl">Urgent Decisions</div>
                            <div className="val red">{urgentItems.length}</div>
                          </div>
                          <div className="qp-stat-card">
                            <div className="lbl">Finance Vault</div>
                            <div className="val blue">{financeItems.length}</div>
                          </div>
                        </div>

                        <div className="qp-section">
                          <div className="qp-section-hd red">1. Urgent Management Decisions</div>
                          {quickPeekAiBrief ? (
                            <ul className="qp-list">
                              {quickPeekAiBrief.urgentDecisions.length === 0 ? (
                                <li>No urgent escalations reported in today&apos;s batch.</li>
                              ) : (
                                quickPeekAiBrief.urgentDecisions.map((u, idx) => (
                                  <li key={idx}>
                                    <b>[{u.department}]</b> {u.action} —{' '}
                                    <span className="muted">
                                      {u.source} ({u.metric})
                                    </span>
                                  </li>
                                ))
                              )}
                            </ul>
                          ) : (
                            <ul className="qp-list">
                              {urgentItems.length === 0 ? (
                                <li>No urgent management actions flagged for {selectedDate}.</li>
                              ) : (
                                urgentItems.map((u) => (
                                  <li key={u.id}>
                                    <b>[{u.department}]</b> {u.actionRequired} —{' '}
                                    <span className="muted">
                                      {u.senderName} ({u.refMetric})
                                    </span>
                                  </li>
                                ))
                              )}
                            </ul>
                          )}
                        </div>

                        <div className="qp-section">
                          <div className="qp-section-hd green">2. Dispatch, Mines &amp; Deals</div>
                          {quickPeekAiBrief ? (
                            <ul className="qp-list">
                              {quickPeekAiBrief.dispatchAndDeals.length === 0 ? (
                                <li>No dispatch, mine inward, or deal updates logged.</li>
                              ) : (
                                quickPeekAiBrief.dispatchAndDeals.map((d, idx) => (
                                  <li key={idx}>
                                    <b>
                                      {d.sender} ({d.metric}):
                                    </b>{' '}
                                    {d.summary}
                                  </li>
                                ))
                              )}
                            </ul>
                          ) : (
                            <ul className="qp-list">
                              {quickPeekDeals.length === 0 ? (
                                <li>No dispatch, mines, or tender mails logged on {selectedDate}.</li>
                              ) : (
                                quickPeekDeals.map((d) => (
                                  <li key={d.id}>
                                    <b>
                                      {d.senderName} ({d.refMetric}):
                                    </b>{' '}
                                    {d.summary}
                                  </li>
                                ))
                              )}
                            </ul>
                          )}
                        </div>

                        <div className="qp-section">
                          <div className="qp-section-hd blue">3. Finance &amp; Banking Updates</div>
                          {quickPeekAiBrief ? (
                            <ul className="qp-list">
                              {quickPeekAiBrief.financeUpdates.length === 0 ? (
                                <li>No finance or banking notices logged.</li>
                              ) : (
                                quickPeekAiBrief.financeUpdates.map((f, idx) => (
                                  <li key={idx}>
                                    <b>
                                      {f.sender} ({f.metric}):
                                    </b>{' '}
                                    {f.summary}
                                  </li>
                                ))
                              )}
                            </ul>
                          ) : (
                            <ul className="qp-list">
                              {financeItems.length === 0 ? (
                                <li>No finance, invoice, or Tally emails logged on {selectedDate}.</li>
                              ) : (
                                financeItems.map((f) => (
                                  <li key={f.id}>
                                    <b>
                                      {f.senderName} ({f.refMetric}):
                                    </b>{' '}
                                    {f.summary}
                                  </li>
                                ))
                              )}
                            </ul>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* KEJMIN Personal Intelligence Slide-over AI Drawer */}
            {aiDrawerOpen && (
              <div className="kejmin-ai-drawer" role="dialog" aria-label="KEJMIN AI Assistant">
                <div className="ai-drawer-top">
                  <div className="ai-drawer-brand">
                    <div className="ai-brand-icon">
                      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                        <path d="M12 2L14.8 8.8L22 12L14.8 15.2L12 22L9.2 15.2L2 12L9.2 8.8L12 2Z" />
                      </svg>
                    </div>
                    <div>
                      <div className="ai-brand-line">
                        <span className="name">KEJMIN AI</span>
                        <span className="badge">Personal Intelligence</span>
                      </div>
                      <div className="ai-brand-sub">
                        Ask any question across KMPL mails or paste text to extract updates
                      </div>
                    </div>
                  </div>
                  <div className="ai-drawer-ctrls">
                    <button
                      type="button"
                      className="ai-clear-btn"
                      onClick={() => setChatHistory([])}
                    >
                      Clear
                    </button>
                    <button
                      type="button"
                      className="ai-close-btn"
                      title="Close KEJMIN AI"
                      onClick={() => setAiDrawerOpen(false)}
                    >
                      ✕
                    </button>
                  </div>
                </div>

                <div className="ai-mode-bar">
                  <div className="ai-mode-tabs">
                    <button
                      type="button"
                      className={aiMode === 'ask' ? 'on' : ''}
                      onClick={() => setAiMode('ask')}
                    >
                      Ask Mail Intelligence
                    </button>
                    <button
                      type="button"
                      className={aiMode === 'analyze' ? 'on' : ''}
                      onClick={() => setAiMode('analyze')}
                    >
                      Analyze Pasted Mail / Text
                    </button>
                  </div>
                  <span className="ai-indexed-badge">{allItems.length} Mails Indexed</span>
                </div>

                <div className="ai-chips-bar">
                  {QUICK_AI_PROMPTS.map((chip) => (
                    <button
                      key={chip.label}
                      type="button"
                      className="ai-prompt-chip"
                      disabled={aiLoading}
                      onClick={() => {
                        setAiMode('ask');
                        void askKejminIntelligence(chip.prompt, 'ask');
                      }}
                    >
                      {chip.label}
                    </button>
                  ))}
                </div>

                <div ref={chatFeedRef} className="ai-chat-feed">
                  {chatHistory.length === 0 ? (
                    <div className="ai-welcome-card">
                      <div className="ai-welcome-title">
                        KEJMIN AI Ready for {selectedDate} (IST)
                      </div>
                      <p>
                        Ask questions about today&apos;s operations, dispatch tonnages, Kirloskar/NMDC status, Finance invoices, or switch to{' '}
                        <b>Analyze Pasted Mail / Text</b> to extract structured KMPL updates from raw text.
                      </p>
                    </div>
                  ) : (
                    chatHistory.map((msg, msgIdx) => {
                      if (msg.role === 'user') {
                        return (
                          <div key={msg.id} className="ai-bubble-row user">
                            <div className="ai-bubble user">{msg.text}</div>
                          </div>
                        );
                      }
                      if (msg.role === 'error') {
                        const prevUserMsg = [...chatHistory.slice(0, msgIdx)]
                          .reverse()
                          .find((m) => m.role === 'user');
                        return (
                          <div key={msg.id} className="ai-bubble-row ai">
                            <div className="ai-bubble error">
                              <strong>KEJMIN AI Error</strong>
                              <p>{msg.text}</p>
                              {prevUserMsg && (
                                <button
                                  type="button"
                                  className="outlook-btn-ghost"
                                  style={{ marginTop: 8, padding: '4px 10px', fontSize: 11 }}
                                  disabled={aiLoading}
                                  onClick={() => void askKejminIntelligence(prevUserMsg.text)}
                                >
                                  Retry Request
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      }
                      const data = msg.aiData;
                      const linkedItems = (data?.matchedIds || [])
                        .map((id) => allItems.find((i) => i.id === id))
                        .filter((x): x is ClassifiedMailItem => Boolean(x));

                      return (
                        <div key={msg.id} className="ai-bubble-row ai">
                          <div className="ai-bubble ai">
                            <div className="ai-res-title">
                              {data?.title || 'KEJMIN AI Intelligence'}
                            </div>
                            <div className="ai-res-answer">{msg.text}</div>

                            {data?.extracted && (
                              <div className="ai-extracted-grid">
                                <div>
                                  <span>Department:</span>{' '}
                                  <b>{data.extracted.department}</b>
                                </div>
                                <div>
                                  <span>Metric / Ref:</span>{' '}
                                  <b>{data.extracted.refMetric}</b>
                                </div>
                                <div className="col-span-2">
                                  <span>Action Required:</span>{' '}
                                  <b className={data.extracted.urgent ? 'urgent' : ''}>
                                    {data.extracted.actionRequired}
                                  </b>
                                </div>
                              </div>
                            )}

                            {data && data.highlights.length > 0 && (
                              <ul className="ai-res-list">
                                {data.highlights.map((h, idx) => (
                                  <li key={idx}>{h}</li>
                                ))}
                              </ul>
                            )}

                            {data && data.actionItems.length > 0 && (
                              <div className="ai-actions-box">
                                <div className="ai-actions-lbl">Action Items</div>
                                <ul>
                                  {data.actionItems.map((act, idx) => (
                                    <li key={idx}>{act}</li>
                                  ))}
                                </ul>
                              </div>
                            )}

                            {linkedItems.length > 0 && (
                              <div className="ai-matched-list">
                                {linkedItems.map((m) => (
                                  <button
                                    key={m.id}
                                    type="button"
                                    className="ai-matched-card"
                                    onClick={() => {
                                      selectAndScrollMail(m);
                                      setAiDrawerOpen(false);
                                    }}
                                  >
                                    <div className="mc-top">
                                      <span className="mc-sender">{m.senderName}</span>
                                      <span className="mc-metric">{m.refMetric}</span>
                                    </div>
                                    <div className="mc-subj">{m.subject}</div>
                                    <div className="mc-act">Action: {m.actionRequired}</div>
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}

                  {aiLoading && (
                    <div className="ai-bubble-row ai">
                      <div className="ai-bubble ai thinking">
                        KEJMIN AI is analyzing your {aiMode === 'analyze' ? 'pasted text' : 'KMPL mails'}...
                      </div>
                    </div>
                  )}
                </div>

                <form
                  className="ai-input-dock"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void askKejminIntelligence(aiInput);
                  }}
                >
                  <div className="ai-textarea-box">
                    <textarea
                      rows={3}
                      value={aiInput}
                      disabled={aiLoading}
                      onChange={(e) => setAiInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          void askKejminIntelligence(aiInput);
                        }
                      }}
                      placeholder={
                        aiMode === 'analyze'
                          ? 'Paste any raw email, dispatch log, weighbridge slip, or bank advice text here...'
                          : "Ask KEJMIN AI anything (e.g., 'Any update on Jai Raj Ispat or RNJP demurrage?') or paste text to extract..."
                      }
                    />
                    <div className="ai-textarea-bar">
                      <span>
                        {aiMode === 'analyze'
                          ? 'Extracts department, metric, urgency & action items'
                          : 'Searches all KMPL mails + extracts pasted text'}
                      </span>
                      <button
                        type="submit"
                        className="ai-send-btn"
                        disabled={aiLoading || !aiInput.trim()}
                      >
                        <span>{aiMode === 'analyze' ? 'Analyze Text' : 'Ask KEJMIN'}</span>
                        <svg fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24" aria-hidden="true">
                          <path strokeLinecap="round" strokeLinejoin="round" d="M14 5l7 7m0 0l-7 7m7-7H3" />
                        </svg>
                      </button>
                    </div>
                  </div>
                </form>
              </div>
            )}

            {/* Outlook Draft & Direct Gmail Sender Modal */}
            {draftModalOpen && (
              <div
                className="outlook-modal-backdrop"
                onClick={(e) => {
                  if (e.target === e.currentTarget) setDraftModalOpen(false);
                }}
              >
                <div className="outlook-quick-peek-modal outlook-draft-modal" role="dialog" aria-label="Compose & Send Mail">
                  <div className="qp-header">
                    <div>
                      <div className="qp-kicker">
                        {mailStatus.connected
                          ? `Sending From Original Gmail: ${mailStatus.accountEmail || 'Connected'}`
                          : 'KMPL Mail Composer & Sender'}
                      </div>
                      <h2>
                        {draftEditId?.startsWith('gmail_draft_')
                          ? 'Edit & Send Official Gmail Draft'
                          : draftEditId
                          ? 'Edit Draft Mail'
                          : 'Compose & Send Email'}
                      </h2>
                    </div>
                    <button
                      type="button"
                      className="qp-close-btn"
                      onClick={() => setDraftModalOpen(false)}
                    >
                      ✕
                    </button>
                  </div>

                  <form className="draft-composer-form" onSubmit={(e) => void handleSaveDraft(e)}>
                    {mailStatus.connected ? (
                      <div className="draft-from-verified" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <span>✓ Direct Send Active — From:</span>
                          <strong>{mailStatus.accountEmail || targetMailEmail}</strong>
                          {isDifferentMailConnected && (
                            <span style={{ fontSize: 11.5, color: '#92400e', fontWeight: 600 }}>
                              (Target: {targetMailEmail})
                            </span>
                          )}
                        </div>
                        {isDifferentMailConnected && canManageOfficialMail && (
                          <button
                            type="button"
                            className="outlook-btn-ghost"
                            style={{ padding: '4px 10px', fontSize: 12 }}
                            disabled={gmailConnecting}
                            onClick={() => void handleConnectGmail(targetMailEmail)}
                          >
                            {gmailConnecting ? 'Connecting...' : `Switch to ${targetMailEmail}`}
                          </button>
                        )}
                      </div>
                    ) : (
                      <div className="draft-connect-note" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div className="draft-connect-note-row">
                          <span>
                            Connect <strong>{targetMailEmail}</strong> once to send emails directly from{' '}
                            <strong>{targetMailEmail}</strong>.
                          </span>
                          {canManageOfficialMail && (
                            <div style={{ display: 'inline-flex', gap: 8, flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                className="outlook-btn-primary"
                                disabled={appPassConnecting || gmailConnecting}
                                onClick={() => setAppPassOpen((v) => !v)}
                              >
                                {appPassOpen ? 'Hide App Password Setup' : 'Connect via App Password (Instant)'}
                              </button>
                              <button
                                type="button"
                                className="outlook-btn-ghost"
                                disabled={gmailConnecting || appPassConnecting}
                                onClick={() => void handleConnectGmail(targetMailEmail)}
                              >
                                {gmailConnecting ? 'Connecting...' : 'Google Sign-In'}
                              </button>
                            </div>
                          )}
                        </div>
                        {canManageOfficialMail && appPassOpen && (
                          <div
                            style={{
                              display: 'flex',
                              gap: 8,
                              flexWrap: 'wrap',
                              alignItems: 'center',
                              paddingTop: 6,
                              borderTop: '1px solid var(--bd)',
                            }}
                          >
                            <input
                              type="email"
                              value={appPassEmail}
                              onChange={(e) => setAppPassEmail(e.target.value)}
                              placeholder={targetMailEmail}
                              style={{
                                flex: '1 1 170px',
                                padding: '6px 10px',
                                fontSize: 12.5,
                                borderRadius: 6,
                                border: '1px solid var(--bd-strong, #cbd5e1)',
                                background: 'var(--panel, #ffffff)',
                                color: 'var(--tx)',
                              }}
                            />
                            <input
                              type="password"
                              value={appPassSecret}
                              onChange={(e) => setAppPassSecret(e.target.value)}
                              placeholder="16-char Gmail App Password"
                              style={{
                                flex: '1 1 200px',
                                padding: '6px 10px',
                                fontSize: 12.5,
                                borderRadius: 6,
                                border: '1px solid var(--bd-strong, #cbd5e1)',
                                background: 'var(--panel, #ffffff)',
                                color: 'var(--tx)',
                              }}
                            />
                            <button
                              type="button"
                              className="outlook-btn-primary"
                              disabled={appPassConnecting}
                              onClick={() => void handleConnectGmailAppPassword()}
                            >
                              {appPassConnecting ? 'Verifying...' : `Verify & Connect ${appPassEmail || targetMailEmail}`}
                            </button>
                            <a
                              href="https://myaccount.google.com/apppasswords"
                              target="_blank"
                              rel="noopener noreferrer"
                              style={{ fontSize: 11.5, color: 'var(--blue, #2563eb)', textDecoration: 'underline' }}
                            >
                              Create App Password ↗
                            </a>
                          </div>
                        )}
                        {gmailError && (
                          <div style={{ fontSize: 12, color: '#b91c1c', fontWeight: 600 }}>{gmailError}</div>
                        )}
                      </div>
                    )}

                    <div className="draft-field-row">
                      <label>
                        <span>To (Recipient Email)</span>
                        <input
                          type="text"
                          value={draftTo}
                          onChange={(e) => setDraftTo(e.target.value)}
                          placeholder="e.g., accounts@kirloskar.com, manager@kejmin.in"
                        />
                      </label>
                      <label className="draft-dept-field">
                        <span>Department</span>
                        <select
                          value={draftDept}
                          onChange={(e) => setDraftDept(e.target.value as MailDepartment)}
                        >
                          <option value="General">General</option>
                          <option value="Operations">Operations</option>
                          <option value="Dispatch">Dispatch</option>
                          <option value="Lab/Quality">Lab/Quality</option>
                          <option value="Finance">Finance</option>
                          <option value="HR">HR</option>
                        </select>
                      </label>
                    </div>

                    <div className="draft-field-row single">
                      <label>
                        <span>Cc (Optional)</span>
                        <input
                          type="text"
                          value={draftCc}
                          onChange={(e) => setDraftCc(e.target.value)}
                          placeholder="Optional Cc email addresses..."
                        />
                      </label>
                    </div>

                    <label>
                      <span>Subject</span>
                      <input
                        type="text"
                        value={draftSubject}
                        onChange={(e) => setDraftSubject(e.target.value)}
                        placeholder="Enter email subject..."
                      />
                    </label>

                    <div className="draft-body-head">
                      <span>Message Body</span>
                      <div className="draft-body-tools">
                        <input
                          ref={composerFileInputRef}
                          type="file"
                          multiple
                          className="hidden"
                          onChange={(e) => {
                            void handleComposerFilesSelected(e.target.files);
                            e.currentTarget.value = '';
                          }}
                        />
                        <button
                          type="button"
                          className="outlook-btn-ghost"
                          onClick={() => composerFileInputRef.current?.click()}
                        >
                          📎 Attach Files / Images
                        </button>
                        <button
                          type="button"
                          className="qp-ai-btn"
                          disabled={draftAiGenerating}
                          onClick={() => void handleAiGenerateDraft()}
                        >
                          {draftAiGenerating ? 'Generating...' : '✨ AI Draft'}
                        </button>
                      </div>
                    </div>
                    <textarea
                      rows={7}
                      value={draftBody}
                      onChange={(e) => setDraftBody(e.target.value)}
                      placeholder="Write your email message here, or click 'AI Draft' to generate one..."
                    />

                    {/* Drag & Drop + Multi-File Attachment Uploader inside Composer */}
                    <div
                      className={`draft-att-dropzone ${composerDropActive ? 'drop-active' : ''}`}
                      onDragOver={(e) => {
                        e.preventDefault();
                        setComposerDropActive(true);
                      }}
                      onDragLeave={() => setComposerDropActive(false)}
                      onDrop={(e) => {
                        e.preventDefault();
                        setComposerDropActive(false);
                        void handleComposerFilesSelected(e.dataTransfer.files);
                      }}
                    >
                      <div className="draft-att-drop-top">
                        <span>
                          📎 Drag &amp; drop files/images here, or{' '}
                          <button
                            type="button"
                            className="draft-att-browse-link"
                            onClick={() => composerFileInputRef.current?.click()}
                          >
                            browse files
                          </button>
                        </span>
                        <span className="draft-att-meter">
                          {existingDraftAttachments.length + draftAttachments.length} / 10 files ·{' '}
                          {formatMailFileSize(
                            existingDraftAttachments.reduce((a, f) => a + (f.sizeBytes || 0), 0) +
                              draftAttachments.reduce((a, f) => a + (f.sizeBytes || 0), 0)
                          ) || '0 KB'}{' '}
                          / 18 MB
                        </span>
                      </div>

                      {(existingDraftAttachments.length > 0 || draftAttachments.length > 0) && (
                        <div className="draft-attachments-box">
                          {existingDraftAttachments.map((att, idx) => (
                            <div key={`ex-${att.filename}-${idx}`} className="draft-att-pill">
                              {(att.mimeType || '').startsWith('image/') && (att.dataUrl || att.url) ? (
                                <img
                                  src={att.dataUrl || att.url}
                                  alt={att.filename}
                                  className="draft-att-thumb"
                                />
                              ) : (
                                <span>📎</span>
                              )}
                              <span className="draft-att-name" title={att.filename}>
                                {att.filename}
                              </span>
                              {att.sizeBytes ? (
                                <span className="att-size">({formatMailFileSize(att.sizeBytes)})</span>
                              ) : null}
                              <div className="draft-att-actions">
                                <button
                                  type="button"
                                  title={`Preview ${att.filename}`}
                                  onClick={() =>
                                    void handleOpenOrDownloadAttachment(
                                      att,
                                      'view',
                                      existingDraftMsgId
                                    )
                                  }
                                >
                                  View
                                </button>
                                <button
                                  type="button"
                                  title={`Download ${att.filename}`}
                                  onClick={() =>
                                    void handleOpenOrDownloadAttachment(
                                      att,
                                      'download',
                                      existingDraftMsgId
                                    )
                                  }
                                >
                                  ⬇
                                </button>
                                <button
                                  type="button"
                                  aria-label={`Remove ${att.filename}`}
                                  onClick={() =>
                                    setExistingDraftAttachments((prev) =>
                                      prev.filter((_, i) => i !== idx)
                                    )
                                  }
                                >
                                  ✕
                                </button>
                              </div>
                            </div>
                          ))}

                          {draftAttachments.map((att, idx) => {
                            const localDataUrl = `data:${att.mimeType};base64,${att.dataBase64}`;
                            const syntheticAtt: MailAttachmentItem = {
                              filename: att.filename,
                              mimeType: att.mimeType,
                              sizeBytes: att.sizeBytes,
                              dataUrl: localDataUrl,
                            };
                            return (
                              <div key={`${att.filename}-${idx}`} className="draft-att-pill">
                                {att.mimeType.startsWith('image/') && att.dataBase64 ? (
                                  <img
                                    src={localDataUrl}
                                    alt={att.filename}
                                    className="draft-att-thumb"
                                  />
                                ) : (
                                  <span>📄</span>
                                )}
                                <span className="draft-att-name" title={att.filename}>
                                  {att.filename}
                                </span>
                                {att.sizeBytes ? (
                                  <span className="att-size">({formatMailFileSize(att.sizeBytes)})</span>
                                ) : null}
                                <div className="draft-att-actions">
                                  <button
                                    type="button"
                                    title={`Preview ${att.filename}`}
                                    onClick={() =>
                                      void handleOpenOrDownloadAttachment(syntheticAtt, 'view')
                                    }
                                  >
                                    View
                                  </button>
                                  <button
                                    type="button"
                                    title={`Download ${att.filename}`}
                                    onClick={() =>
                                      void handleOpenOrDownloadAttachment(syntheticAtt, 'download')
                                    }
                                  >
                                    ⬇
                                  </button>
                                  <button
                                    type="button"
                                    aria-label={`Remove ${att.filename}`}
                                    onClick={() =>
                                      setDraftAttachments((prev) => prev.filter((_, i) => i !== idx))
                                    }
                                  >
                                    ✕
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    <div className="draft-composer-actions">
                      <button
                        type="button"
                        className="outlook-btn-ghost"
                        onClick={() => setDraftModalOpen(false)}
                      >
                        Cancel
                      </button>
                      <div className="draft-actions-right">
                        <button
                          type="button"
                          className="outlook-btn-ghost"
                          onClick={() =>
                            void copyTextToClipboard(
                              `To: ${draftTo}\n${draftCc ? `Cc: ${draftCc}\n` : ''}Subject: ${draftSubject}\n\n${draftBody}`,
                              'Draft copied to clipboard'
                            )
                          }
                        >
                          Copy
                        </button>
                        <button
                          type="submit"
                          className={mailStatus.connected ? 'outlook-btn-ghost' : 'outlook-btn-primary'}
                          disabled={draftSaving || draftSending}
                        >
                          {draftSaving
                            ? 'Saving...'
                            : mailStatus.connected
                            ? draftEditId?.startsWith('gmail_draft_')
                              ? 'Update Draft'
                              : 'Save Draft'
                            : 'Save Draft'}
                        </button>
                        <button
                          type="button"
                          className="outlook-btn-primary"
                          disabled={draftSaving || draftSending || !mailStatus.connected}
                          title={
                            mailStatus.connected
                              ? `Send directly from ${mailStatus.accountEmail || 'Official Gmail'}`
                              : 'Connect Official Gmail above to enable sending'
                          }
                          onClick={handleRequestSendFromComposer}
                        >
                          {draftSending ? 'Sending...' : 'Send Mail Now ↗'}
                        </button>
                      </div>
                    </div>
                  </form>
                </div>
              </div>
            )}

            {/* In-App Lightbox Preview for Mail Images & Files */}
            {previewAttachment && (
              <div
                className="outlook-modal-backdrop"
                style={{ zIndex: 2450 }}
                onClick={() => setPreviewAttachment(null)}
              >
                <div
                  className="outlook-quick-peek-modal mail-att-preview-modal"
                  role="dialog"
                  aria-label={previewAttachment.filename}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="qp-header">
                    <div>
                      <div className="qp-kicker">Mail Attachment Preview</div>
                      <h2>{previewAttachment.filename}</h2>
                    </div>
                    <div className="mail-att-modal-btns">
                      {previewAttachment.att && (
                        <button
                          type="button"
                          className="outlook-btn-ghost"
                          onClick={() =>
                            void handleOpenOrDownloadAttachment(
                              previewAttachment.att!,
                              'download',
                              previewAttachment.att?.messageId
                            )
                          }
                        >
                          Download File
                        </button>
                      )}
                      <button
                        type="button"
                        className="qp-close-btn"
                        onClick={() => setPreviewAttachment(null)}
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                  <div className="mail-att-preview-body">
                    {previewAttachment.mimeType.startsWith('image/') ? (
                      <img
                        src={previewAttachment.srcUrl}
                        alt={previewAttachment.filename}
                        referrerPolicy="no-referrer"
                      />
                    ) : previewAttachment.mimeType === 'application/pdf' ? (
                      <iframe
                        src={previewAttachment.srcUrl}
                        title={previewAttachment.filename}
                        className="mail-att-preview-frame"
                      />
                    ) : (
                      <div className="mail-att-preview-fallback">
                        <p>
                          Preview not embedded for <strong>{previewAttachment.filename}</strong>.
                        </p>
                        {previewAttachment.att && (
                          <button
                            type="button"
                            className="outlook-btn-primary"
                            onClick={() =>
                              void handleOpenOrDownloadAttachment(
                                previewAttachment.att!,
                                'download',
                                previewAttachment.att?.messageId
                              )
                            }
                          >
                            Download File Now
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Mandatory Explicit Confirmation Modal for Sending / Updating / Deleting / Disconnecting Official Gmail */}
            {pendingMailConfirm && (
              <div
                className="outlook-modal-backdrop"
                style={{ zIndex: 2500 }}
                onClick={() => {
                  if (!confirmBusy) setPendingMailConfirm(null);
                }}
              >
                <div
                  className="outlook-quick-peek-modal mail-confirm-modal"
                  role="alertdialog"
                  aria-modal="true"
                  aria-label="Confirm Official Mail Action"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="qp-header">
                    <div>
                      <div className="qp-kicker">Official Gmail Confirmation</div>
                      <h2>
                        {pendingMailConfirm.kind === 'send'
                          ? 'Send Email via Official Gmail?'
                          : pendingMailConfirm.kind === 'update_draft'
                          ? 'Update Existing Gmail Draft?'
                          : pendingMailConfirm.kind === 'delete_draft'
                          ? 'Delete This Draft Permanently?'
                          : pendingMailConfirm.kind === 'delete_mail'
                          ? 'Delete This Email?'
                          : 'Disconnect Official Company Gmail?'}
                      </h2>
                    </div>
                    <button
                      type="button"
                      className="qp-close-btn"
                      disabled={confirmBusy}
                      onClick={() => setPendingMailConfirm(null)}
                    >
                      ✕
                    </button>
                  </div>

                  <div className="mail-confirm-body">
                    {pendingMailConfirm.kind === 'send' && (
                      <>
                        <p>
                          This will send a live email directly from your connected Official Gmail account{' '}
                          <strong>{mailStatus.accountEmail || 'Company Gmail'}</strong>.
                        </p>
                        <div className="mail-confirm-summary">
                          <div>
                            <span>From:</span> <strong>{mailStatus.accountEmail || 'Official Gmail'}</strong>
                          </div>
                          <div>
                            <span>To:</span> <strong>{pendingMailConfirm.to}</strong>
                          </div>
                          {pendingMailConfirm.cc && (
                            <div>
                              <span>Cc:</span> <strong>{pendingMailConfirm.cc}</strong>
                            </div>
                          )}
                          <div>
                            <span>Subject:</span> <strong>{pendingMailConfirm.subject}</strong>
                          </div>
                          {pendingMailConfirm.attachments && pendingMailConfirm.attachments.length > 0 && (
                            <div>
                              <span>Attachments:</span>{' '}
                              <strong>
                                {pendingMailConfirm.attachments.map((a) => a.filename).join(', ')}
                              </strong>
                            </div>
                          )}
                        </div>
                      </>
                    )}
                    {pendingMailConfirm.kind === 'update_draft' && (
                      <>
                        <p>
                          This will overwrite the existing draft stored in{' '}
                          <strong>{mailStatus.accountEmail || 'Official Gmail'}</strong>.
                        </p>
                        <div className="mail-confirm-summary">
                          <div>
                            <span>To:</span> <strong>{pendingMailConfirm.to || '(No recipient)'}</strong>
                          </div>
                          <div>
                            <span>Subject:</span>{' '}
                            <strong>{pendingMailConfirm.subject || '(no subject)'}</strong>
                          </div>
                          {pendingMailConfirm.attachments && pendingMailConfirm.attachments.length > 0 && (
                            <div>
                              <span>Attachments:</span>{' '}
                              <strong>
                                {pendingMailConfirm.attachments.map((a) => a.filename).join(', ')}
                              </strong>
                            </div>
                          )}
                        </div>
                      </>
                    )}
                    {pendingMailConfirm.kind === 'delete_draft' && (
                      <p>
                        Are you sure you want to permanently delete the draft{' '}
                        <strong>&ldquo;{pendingMailConfirm.item.subject}&rdquo;</strong>
                        {pendingMailConfirm.item.id.startsWith('gmail_draft_')
                          ? ` from ${mailStatus.accountEmail || 'Official Gmail'}`
                          : ' from KMPL Portal'}
                        ? This action cannot be undone.
                      </p>
                    )}
                    {pendingMailConfirm.kind === 'delete_mail' && (
                      <p>
                        Are you sure you want to delete{' '}
                        <strong>&ldquo;{pendingMailConfirm.item.subject}&rdquo;</strong> from{' '}
                        <strong>{pendingMailConfirm.item.senderName}</strong>?
                        {pendingMailConfirm.item.gmailMessageId && mailStatus.connected
                          ? ` If permitted by ${mailStatus.accountEmail || 'Official Gmail'}, it will also be moved to Trash in Gmail.`
                          : ''}
                      </p>
                    )}
                    {pendingMailConfirm.kind === 'disconnect_mail' && (
                      <p>
                        Disconnecting <strong>{mailStatus.accountEmail || 'Official Gmail'}</strong>{' '}
                        will clear synced Gmail drafts from the server until an Administrator reconnects an official mail account.
                      </p>
                    )}
                  </div>

                  <div className="mail-confirm-actions">
                    <button
                      type="button"
                      className="outlook-btn-ghost"
                      disabled={confirmBusy}
                      onClick={() => setPendingMailConfirm(null)}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className={
                        pendingMailConfirm.kind === 'delete_draft' ||
                        pendingMailConfirm.kind === 'delete_mail' ||
                        pendingMailConfirm.kind === 'disconnect_mail'
                          ? 'outlook-btn-danger'
                          : 'outlook-btn-primary'
                      }
                      disabled={confirmBusy}
                      onClick={() => void executeConfirmedMailAction()}
                    >
                      {confirmBusy
                        ? 'Processing...'
                        : pendingMailConfirm.kind === 'send'
                        ? 'Confirm & Send Email'
                        : pendingMailConfirm.kind === 'update_draft'
                        ? 'Confirm Update Draft'
                        : pendingMailConfirm.kind === 'delete_draft'
                        ? 'Confirm Delete Draft'
                        : pendingMailConfirm.kind === 'delete_mail'
                        ? 'Confirm Delete Mail'
                        : 'Confirm Disconnect'}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>,
          document.body
        )}
    </section>
  );
};
