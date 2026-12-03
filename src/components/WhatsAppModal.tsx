import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { QRCodeSVG } from 'qrcode.react';
import {
  CheckCircle2,
  Loader2,
  LogOut,
  MessageSquare,
  QrCode,
  RefreshCw,
  Smartphone,
  X,
} from 'lucide-react';
import { DirectoryEntry, WhatsAppSystemState } from '../types';
import { logAuditEvent } from '../services/firestoreService';
import {
  disconnectServerWhatsApp,
  fetchServerWhatsAppStatus,
  getConnectedPhoneFromState,
  requestWhatsAppConnect,
} from '../services/whatsappService';

interface WhatsAppModalProps {
  open: boolean;
  me?: DirectoryEntry;
  state: WhatsAppSystemState;
  onStateChange?: (next: WhatsAppSystemState) => void;
  onClose: () => void;
  onToast?: (msg: string) => void;
}

export const WhatsAppModal: React.FC<WhatsAppModalProps> = ({
  open,
  me,
  state,
  onStateChange,
  onClose,
  onToast,
}) => {
  const [busyCmd, setBusyCmd] = useState<'start_qr' | 'logout' | null>(null);
  const [awaitingQr, setAwaitingQr] = useState(false);
  const [errMsg, setErrMsg] = useState('');
  const autoRequestedRef = useRef(false);
  const prevConnectedRef = useRef(state.status === 'connected');

  const isConnected = state.status === 'connected';
  const connectedPhone = getConnectedPhoneFromState(state);
  const hasQr = Boolean(state.qr && String(state.qr).trim().length > 0);

  useEffect(() => {
    if (isConnected && !prevConnectedRef.current && me) {
      const phone = getConnectedPhoneFromState(state);
      void logAuditEvent({
        actor: me.name,
        actorUserId: me.empId,
        category: 'WhatsApp',
        action: `linked WhatsApp sender account${phone ? ` (${phone})` : ''}`,
        target: phone || 'system/whatsapp',
        before: 'disconnected',
        after: 'connected',
      });
    }
    prevConnectedRef.current = isConnected;
  }, [isConnected, me, state]);

  useEffect(() => {
    if (!open) {
      autoRequestedRef.current = false;
      setAwaitingQr(false);
      return;
    }
    setErrMsg('');
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // Immediately fetch or reuse the live WhatsApp QR code on modal open (<5ms warm / ~700ms cold)
  useEffect(() => {
    if (!open) return;
    if (isConnected) {
      setAwaitingQr(false);
      return;
    }
    if (autoRequestedRef.current) return;
    autoRequestedRef.current = true;
    let cancelled = false;
    if (!hasQr) setAwaitingQr(true);
    setErrMsg('');
    requestWhatsAppConnect({ forceRefresh: false })
      .then((next) => {
        if (cancelled) return;
        onStateChange?.(next);
        if (next.qr || next.status === 'connected' || next.error) {
          setAwaitingQr(false);
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setAwaitingQr(false);
        setErrMsg(
          err instanceof Error
            ? err.message
            : 'Unable to load WhatsApp QR code.'
        );
      });
    return () => {
      cancelled = true;
    };
  }, [open, isConnected, hasQr, onStateChange]);

  // Fast 900ms live status sync while modal is open so scanning the QR updates to WA Connected immediately
  useEffect(() => {
    if (!open || isConnected) return;
    let active = true;
    const poll = () => {
      fetchServerWhatsAppStatus()
        .then((next) => {
          if (!active) return;
          onStateChange?.(next);
          if (next.qr || next.status === 'connected' || next.error) {
            setAwaitingQr(false);
          }
          if (next.status === 'connected') {
            onToast?.(
              `WhatsApp linked${next.phone ? ` (${getConnectedPhoneFromState(next)})` : ''}`
            );
          }
        })
        .catch(() => {});
    };
    const id = window.setInterval(poll, 900);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, [open, isConnected, onStateChange, onToast]);

  if (!open) return null;

  const handleStartQr = async () => {
    setBusyCmd('start_qr');
    setAwaitingQr(true);
    setErrMsg('');
    try {
      const next = await requestWhatsAppConnect({ forceRefresh: true });
      onStateChange?.(next);
      if (next.qr || next.status === 'connected') {
        setAwaitingQr(false);
      }
      if (me) {
        void logAuditEvent({
          actor: me.name,
          actorUserId: me.empId,
          category: 'WhatsApp',
          action: 'refreshed WhatsApp pairing QR code',
          target: 'system/whatsapp',
        });
      }
      onToast?.('Fresh WhatsApp QR code loaded');
    } catch (err: unknown) {
      setAwaitingQr(false);
      setErrMsg(
        err instanceof Error ? err.message : 'Unable to request QR code from WhatsApp bridge.'
      );
    } finally {
      setBusyCmd(null);
    }
  };

  const handleLogout = async () => {
    setBusyCmd('logout');
    setErrMsg('');
    const prevPhone = connectedPhone;
    try {
      const next = await disconnectServerWhatsApp();
      onStateChange?.(next);
      if (me) {
        void logAuditEvent({
          actor: me.name,
          actorUserId: me.empId,
          category: 'WhatsApp',
          action: `disconnected WhatsApp sender account${prevPhone ? ` (${prevPhone})` : ''}`,
          target: prevPhone || 'system/whatsapp',
          before: 'connected',
          after: 'disconnected',
        });
      }
      onToast?.('WhatsApp disconnected');
    } catch (err: unknown) {
      setErrMsg(
        err instanceof Error ? err.message : 'Unable to disconnect WhatsApp session.'
      );
    } finally {
      setBusyCmd(null);
    }
  };

  const isLoadingQr =
    !hasQr &&
    (awaitingQr ||
      busyCmd === 'start_qr' ||
      state.status === 'connecting' ||
      state.status === 'initializing');

  return createPortal(
    <div
      className="ov wa-ov"
      role="dialog"
      aria-modal="true"
      aria-labelledby="wa-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="md wa-modal">
        <div className="wa-md-hd">
          <div className="wa-md-title-wrap">
            <span className={`wa-md-icon${isConnected ? ' is-connected' : ''}`}>
              <MessageSquare size={18} />
            </span>
            <div>
              <h3 id="wa-modal-title">Link KEJMIN OPS WhatsApp</h3>
              <p className="wa-md-sub">
                Link the WhatsApp sender account for task reminders. Stays remembered until disconnected.
              </p>
            </div>
          </div>
          <button
            type="button"
            className="wa-md-close"
            aria-label="Close WhatsApp modal"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>

        <div className="wa-md-body">
          <div className="wa-status-banner">
            <span className="wa-status-label">Connection Status</span>
            <span className={`wa-pill ${isConnected ? 'wa-pill-ok' : 'wa-pill-warn'}`}>
              <span className={`wa-dot ${isConnected ? 'is-ok' : 'is-off'}`} />
              {isConnected
                ? 'WA Connected'
                : isLoadingQr
                ? 'Loading QR...'
                : 'Disconnected'}
            </span>
          </div>

          {isConnected ? (
            <div className="wa-connected-card">
              <div className="wa-connected-ic">
                <CheckCircle2 size={28} />
              </div>
              <div className="wa-connected-title">WhatsApp Sender Account Linked</div>
              <div className="wa-connected-num">
                <Smartphone size={15} />
                <span>{connectedPhone || 'Linked WhatsApp Account'}</span>
              </div>
              {state.name && <div className="wa-connected-name">{state.name}</div>}
              <p className="wa-connected-hint">
                All task reminders will be sent from this WhatsApp account. This connection is remembered automatically across sessions until someone clicks Disconnect WhatsApp.
              </p>
              <button
                type="button"
                className="wa-btn-danger"
                disabled={busyCmd !== null}
                onClick={() => void handleLogout()}
              >
                <LogOut size={15} />
                <span>{busyCmd === 'logout' ? 'Disconnecting...' : 'Disconnect WhatsApp'}</span>
              </button>
            </div>
          ) : (
            <div className="wa-qr-section">
              <div className="wa-qr-box">
                {hasQr ? (
                  <div className="wa-qr-frame">
                    <QRCodeSVG
                      value={String(state.qr)}
                      size={216}
                      level="M"
                      includeMargin
                      bgColor="#ffffff"
                      fgColor="#0f172a"
                    />
                  </div>
                ) : isLoadingQr ? (
                  <div className="wa-qr-empty">
                    <Loader2 size={38} className="wa-spin" />
                    <b>Loading WhatsApp QR Code…</b>
                    <span>
                      Waiting for the WhatsApp bridge to publish a live QR code. Keep this window open and scan once it appears.
                    </span>
                  </div>
                ) : (
                  <div className="wa-qr-empty">
                    <QrCode size={42} />
                    <b>Ready to link WhatsApp</b>
                    <span>
                      Click &ldquo;Refresh QR Code&rdquo; below to request a fresh link code from the WhatsApp worker.
                    </span>
                  </div>
                )}
              </div>

              <ol className="wa-steps">
                <li>Open <b>WhatsApp</b> on the phone you want messages sent from and tap <b>Linked Devices</b>.</li>
                <li>Tap <b>Link a Device</b> and scan the QR code above.</li>
                <li>Once linked, KEJMIN OPS remembers this WhatsApp session automatically until someone disconnects it.</li>
              </ol>

              <div className="wa-qr-acts">
                <button
                  type="button"
                  className="wa-btn-primary"
                  disabled={busyCmd !== null}
                  onClick={() => void handleStartQr()}
                >
                  <RefreshCw size={15} className={busyCmd === 'start_qr' ? 'wa-spin' : ''} />
                  <span>
                    {busyCmd === 'start_qr'
                      ? 'Requesting QR...'
                      : hasQr
                      ? 'Refresh QR Code'
                      : 'Reload QR Code'}
                  </span>
                </button>
              </div>
            </div>
          )}

          {(errMsg || state.error) && (
            <div className="er" style={{ marginTop: 12 }}>
              {errMsg || state.error}
            </div>
          )}
        </div>

        <div className="wa-md-foot">
          <span className="wa-md-foot-note">Persistent session · synced via system/whatsapp</span>
          <button type="button" className="wa-btn-ghost" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};
