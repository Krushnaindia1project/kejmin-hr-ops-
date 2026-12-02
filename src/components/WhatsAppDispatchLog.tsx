import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  MessageSquare,
  Search,
  XCircle,
} from 'lucide-react';
import { WhatsAppQueueItem, WhatsAppQueueStatus } from '../types';
import { formatWhatsAppPhoneDisplay } from '../services/whatsappService';
import { fmtTimestamp } from '../utils/crypto';

interface WhatsAppDispatchLogProps {
  items: WhatsAppQueueItem[];
  compact?: boolean;
}

type FilterStatus = 'all' | WhatsAppQueueStatus;

export const WhatsAppDispatchLog: React.FC<WhatsAppDispatchLogProps> = ({
  items,
  compact = false,
}) => {
  const [statusFilter, setStatusFilter] = useState<FilterStatus>('all');
  const [searchText, setSearchText] = useState('');

  const counts = useMemo(() => {
    let pending = 0;
    let sent = 0;
    let failed = 0;
    items.forEach((item) => {
      if (item.status === 'sent') sent++;
      else if (item.status === 'failed') failed++;
      else pending++;
    });
    return { all: items.length, pending, sent, failed };
  }, [items]);

  const filtered = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return items.filter((item) => {
      if (statusFilter !== 'all' && item.status !== statusFilter) return false;
      if (q) {
        const hay = `${item.employeeName} ${item.phone} ${item.taskTitle} ${item.department} ${item.error || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, statusFilter, searchText]);

  return (
    <section className={`wa-log-card${compact ? ' is-compact' : ''}`} aria-label="WhatsApp dispatch log">
      <div className="wa-log-hd">
        <div className="wa-log-title-wrap">
          <div className="wa-log-title-row">
            <span className="wa-log-ic">
              <MessageSquare size={16} />
            </span>
            <div>
              <h3>WhatsApp Dispatch Log</h3>
              <p className="wa-log-sub">
                Live queue &amp; delivery telemetry from Firebase RTDB (whatsapp_queue)
              </p>
            </div>
          </div>
        </div>

        <div className="wa-log-ctrls">
          <div className="wa-log-search">
            <Search size={14} />
            <input
              type="search"
              placeholder="Search employee, phone, task..."
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
            />
          </div>
          <div className="wa-log-seg" role="tablist" aria-label="Filter dispatch status">
            {(
              [
                ['all', `All (${counts.all})`],
                ['pending', `Pending (${counts.pending})`],
                ['sent', `Sent (${counts.sent})`],
                ['failed', `Failed (${counts.failed})`],
              ] as Array<[FilterStatus, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={statusFilter === key}
                className={statusFilter === key ? 'on' : ''}
                onClick={() => setStatusFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="wa-log-table-wrap">
        <table className="wa-log-table">
          <thead>
            <tr>
              <th>Employee Name</th>
              <th>Auto-Picked Phone</th>
              <th>Task Title</th>
              <th>Timestamp</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {filtered.length === 0 ? (
              <tr>
                <td colSpan={5} className="wa-log-empty">
                  {items.length === 0
                    ? 'No WhatsApp reminders dispatched yet. Click the Bell icon on any pending task to queue a reminder.'
                    : 'No dispatch log entries match the current filter.'}
                </td>
              </tr>
            ) : (
              filtered.map((item) => {
                const formattedPhone = formatWhatsAppPhoneDisplay(item.resolvedPhone || item.phone);
                const ts = item.sentAt || item.createdAt;
                return (
                  <tr key={item.id}>
                    <td>
                      <div className="wa-log-emp">{item.employeeName}</div>
                      {item.department && <div className="wa-log-meta">{item.department}</div>}
                    </td>
                    <td>
                      {formattedPhone ? (
                        <span className="wa-log-phone">{formattedPhone}</span>
                      ) : (
                        <span className="wa-badge-nophone">
                          <AlertTriangle size={12} />
                          No Phone
                        </span>
                      )}
                    </td>
                    <td>
                      <div className="wa-log-task">{item.taskTitle || '—'}</div>
                      {item.dueDate && <div className="wa-log-meta">Due {item.dueDate}</div>}
                    </td>
                    <td className="wa-log-time">
                      {ts ? fmtTimestamp(ts) : 'Just now'}
                    </td>
                    <td>
                      <div className="wa-log-st-cell">
                        {item.status === 'sent' ? (
                          <span className="wa-q-pill is-sent">
                            <CheckCircle2 size={12} />
                            Sent
                          </span>
                        ) : item.status === 'failed' ? (
                          <span
                            className="wa-q-pill is-failed"
                            title={item.error || 'Delivery failed'}
                          >
                            <XCircle size={12} />
                            Failed
                          </span>
                        ) : (
                          <span className="wa-q-pill is-pending">
                            <Clock size={12} />
                            Pending
                          </span>
                        )}
                        {item.status === 'failed' && item.error && (
                          <div className="wa-log-err" title={item.error}>
                            {item.error}
                          </div>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
};
