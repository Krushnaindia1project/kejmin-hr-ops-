import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import type { WASocket } from '@whiskeysockets/baileys';
import pino from 'pino';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATA_DIR = path.resolve(__dirname, '..', '.data');
const WA_AUTH_DIR = path.join(DATA_DIR, 'whatsapp-auth');
const WA_META_FILE = path.join(DATA_DIR, 'whatsapp-meta.json');

const FALLBACK_WA_VERSION: [number, number, number] = [2, 3000, 1056491763];
const VERSION_TTL_MS = 6 * 60 * 60 * 1000;
const QR_FRESH_MS = 45_000;

export interface ServerWhatsAppState {
  status: 'connected' | 'disconnected' | 'connecting' | 'initializing';
  qr: string | null;
  phone: string | null;
  connectedNumber: string | null;
  name: string | null;
  updatedAt: number;
  error: string | null;
}

interface PersistedWaMeta {
  manuallyDisconnected: boolean;
  phone: string | null;
  name: string | null;
}

const silentLogger = pino({ level: 'silent' });

let cachedVersion: [number, number, number] = FALLBACK_WA_VERSION;
let cachedVersionAt = 0;
let versionFetchPromise: Promise<[number, number, number]> | null = null;

let activeSock: WASocket | null = null;
let socketGeneration = 0;
let startPromise: Promise<void> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempts = 0;
let qrReceivedAt = 0;
let manuallyDisconnected = false;

let currentState: ServerWhatsAppState = {
  status: 'disconnected',
  qr: null,
  phone: null,
  connectedNumber: null,
  name: null,
  updatedAt: Date.now(),
  error: null,
};

type StateWaiter = {
  resolve: (state: ServerWhatsAppState) => void;
  timer: ReturnType<typeof setTimeout>;
};

const qrWaiters = new Set<StateWaiter>();

function loadWaMeta(): PersistedWaMeta {
  try {
    if (!fs.existsSync(WA_META_FILE)) {
      return { manuallyDisconnected: false, phone: null, name: null };
    }
    const raw = JSON.parse(fs.readFileSync(WA_META_FILE, 'utf8')) as Partial<PersistedWaMeta>;
    return {
      manuallyDisconnected: Boolean(raw.manuallyDisconnected),
      phone: typeof raw.phone === 'string' && raw.phone.trim() ? raw.phone.trim() : null,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : null,
    };
  } catch {
    return { manuallyDisconnected: false, phone: null, name: null };
  }
}

function saveWaMeta(meta: PersistedWaMeta): void {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(WA_META_FILE, JSON.stringify(meta), { mode: 0o600 });
  } catch {
    // Non-fatal on read-only FS
  }
}

function hasSavedRegisteredCreds(): boolean {
  try {
    const credsPath = path.join(WA_AUTH_DIR, 'creds.json');
    if (!fs.existsSync(credsPath)) return false;
    const raw = JSON.parse(fs.readFileSync(credsPath, 'utf8')) as {
      registered?: boolean;
      me?: { id?: string };
    };
    return Boolean(raw.registered || raw.me?.id);
  } catch {
    return false;
  }
}

function clearAuthDirectory(): void {
  try {
    if (fs.existsSync(WA_AUTH_DIR)) {
      fs.rmSync(WA_AUTH_DIR, { recursive: true, force: true });
    }
  } catch {
    // ignore cleanup errors
  }
}

function extractPhoneFromJid(jid?: string | null): string | null {
  if (!jid) return null;
  const userPart = jid.split('@')[0]?.split(':')[0] || '';
  const digits = userPart.replace(/\D/g, '');
  return digits.length >= 10 ? digits : null;
}

export function normalizeServerWhatsAppDigits(rawPhone: string): string | null {
  let digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length === 10) digits = `91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) digits = `91${digits.slice(1)}`;
  if (digits.length < 10 || digits.length > 15) return null;
  return digits;
}

function notifyQrWaitersIfReady(): void {
  if (currentState.qr || currentState.status === 'connected' || currentState.error) {
    for (const w of Array.from(qrWaiters)) {
      clearTimeout(w.timer);
      qrWaiters.delete(w);
      w.resolve({ ...currentState });
    }
  }
}

function updateState(patch: Partial<ServerWhatsAppState>): void {
  currentState = {
    ...currentState,
    ...patch,
    updatedAt: Date.now(),
  };
  notifyQrWaitersIfReady();
}

function warmWaVersionInBackground(): Promise<[number, number, number]> {
  const now = Date.now();
  if (cachedVersionAt > 0 && now - cachedVersionAt < VERSION_TTL_MS) {
    return Promise.resolve(cachedVersion);
  }
  if (versionFetchPromise) return versionFetchPromise;

  versionFetchPromise = Promise.race([
    fetchLatestBaileysVersion().then((res) => {
      if (Array.isArray(res.version) && res.version.length === 3) {
        cachedVersion = res.version;
        cachedVersionAt = Date.now();
      }
      return cachedVersion;
    }),
    new Promise<[number, number, number]>((resolve) =>
      setTimeout(() => resolve(cachedVersion), 1200)
    ),
  ])
    .catch(() => cachedVersion)
    .finally(() => {
      versionFetchPromise = null;
    });

  return versionFetchPromise;
}

function closeActiveSocket(): void {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (activeSock) {
    const old = activeSock;
    activeSock = null;
    try {
      old.ev.removeAllListeners('connection.update');
      old.ev.removeAllListeners('creds.update');
      old.end(undefined);
    } catch {
      // ignore close errors
    }
  }
}

async function startSocket(forceResetAuth = false): Promise<void> {
  if (startPromise && !forceResetAuth) {
    return startPromise;
  }

  const run = async () => {
    closeActiveSocket();
    const myGen = ++socketGeneration;

    if (forceResetAuth) {
      clearAuthDirectory();
      qrReceivedAt = 0;
    }

    fs.mkdirSync(WA_AUTH_DIR, { recursive: true, mode: 0o700 });

    // Use pre-cached WA version immediately if available; otherwise cap wait to 800ms
    const version =
      cachedVersionAt > 0
        ? cachedVersion
        : await Promise.race([
            warmWaVersionInBackground(),
            new Promise<[number, number, number]>((resolve) =>
              setTimeout(() => resolve(FALLBACK_WA_VERSION), 800)
            ),
          ]);

    const { state, saveCreds } = await useMultiFileAuthState(WA_AUTH_DIR);

    if (myGen !== socketGeneration) return;

    manuallyDisconnected = false;
    updateState({
      status: 'connecting',
      error: null,
      ...(forceResetAuth ? { qr: null, phone: null, connectedNumber: null, name: null } : {}),
    });

    const sock = makeWASocket({
      version,
      auth: state,
      logger: silentLogger,
      browser: ['KEJMIN OPS', 'Chrome', '120.0.0'],
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 15_000,
      defaultQueryTimeoutMs: 20_000,
    });

    activeSock = sock;

    sock.ev.on('creds.update', () => {
      if (myGen !== socketGeneration) return;
      void saveCreds().catch(() => {});
    });

    sock.ev.on('connection.update', (update) => {
      if (myGen !== socketGeneration) return;

      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        qrReceivedAt = Date.now();
        reconnectAttempts = 0;
        updateState({
          status: 'connecting',
          qr,
          error: null,
        });
      }

      if (connection === 'open') {
        qrReceivedAt = 0;
        reconnectAttempts = 0;
        const phone = extractPhoneFromJid(sock.user?.id);
        const name = sock.user?.name || null;
        manuallyDisconnected = false;
        saveWaMeta({ manuallyDisconnected: false, phone, name });
        updateState({
          status: 'connected',
          qr: null,
          phone,
          connectedNumber: phone,
          name,
          error: null,
        });
      }

      if (connection === 'close') {
        const statusCode = (
          lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
        )?.output?.statusCode;

        activeSock = null;

        if (manuallyDisconnected || statusCode === DisconnectReason.loggedOut) {
          clearAuthDirectory();
          qrReceivedAt = 0;
          saveWaMeta({ manuallyDisconnected: true, phone: null, name: null });
          updateState({
            status: 'disconnected',
            qr: null,
            phone: null,
            connectedNumber: null,
            name: null,
            error: null,
          });
          return;
        }

        // 515 restartRequired ALWAYS happens immediately after scanning QR to finalize pairing
        if (statusCode === DisconnectReason.restartRequired) {
          updateState({ status: 'connecting', qr: null, error: null });
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            void startSocket(false);
          }, 150);
          return;
        }

        // If we already paired creds, auto-reconnect to keep the sender session alive
        if (hasSavedRegisteredCreds() && reconnectAttempts < 8) {
          reconnectAttempts += 1;
          const delay = Math.min(1000 * reconnectAttempts, 8000);
          updateState({ status: 'connecting', qr: null, error: null });
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            void startSocket(false);
          }, delay);
          return;
        }

        // QR expired without being scanned or transient unlinked disconnect
        qrReceivedAt = 0;
        updateState({
          status: 'disconnected',
          qr: null,
          phone: null,
          connectedNumber: null,
          name: null,
          error:
            statusCode && statusCode !== DisconnectReason.timedOut && statusCode !== 408
              ? 'WhatsApp pairing session closed. Click Reload QR Code to try again.'
              : null,
        });
      }
    });
  };

  startPromise = run().finally(() => {
    startPromise = null;
  });

  return startPromise;
}

export function getServerWhatsAppState(): ServerWhatsAppState {
  return { ...currentState };
}

/**
 * Ensures WhatsApp is either connected or has a fresh QR ready.
 * Resolves in <5ms when already warm, or ~700ms on a cold connection.
 */
export async function ensureWhatsAppConnect(options?: {
  forceRefresh?: boolean;
  waitMs?: number;
}): Promise<ServerWhatsAppState> {
  const forceRefresh = Boolean(options?.forceRefresh);
  const waitMs = typeof options?.waitMs === 'number' ? options.waitMs : 4500;

  if (currentState.status === 'connected' && activeSock) {
    return { ...currentState };
  }

  const hasFreshQr =
    !forceRefresh &&
    Boolean(currentState.qr) &&
    Date.now() - qrReceivedAt < QR_FRESH_MS &&
    Boolean(activeSock);

  if (hasFreshQr) {
    return { ...currentState };
  }

  // If force-refreshing while not linked, clear stale half-paired creds so a brand-new QR is emitted immediately
  const shouldClearStaleAuth = forceRefresh && !hasSavedRegisteredCreds();

  if (forceRefresh || !activeSock) {
    void startSocket(shouldClearStaleAuth);
  }

  if (waitMs <= 0) {
    return { ...currentState };
  }

  if (currentState.qr && !forceRefresh) {
    return { ...currentState };
  }

  return new Promise<ServerWhatsAppState>((resolve) => {
    const waiter: StateWaiter = {
      resolve,
      timer: setTimeout(() => {
        qrWaiters.delete(waiter);
        resolve({ ...currentState });
      }, waitMs),
    };
    qrWaiters.add(waiter);
    // In case state flipped synchronously before waiter registration
    if (
      currentState.status === 'connected' ||
      (currentState.qr && !forceRefresh) ||
      currentState.error
    ) {
      clearTimeout(waiter.timer);
      qrWaiters.delete(waiter);
      resolve({ ...currentState });
    }
  });
}

export async function disconnectWhatsAppSession(): Promise<ServerWhatsAppState> {
  manuallyDisconnected = true;
  socketGeneration += 1;
  qrReceivedAt = 0;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const sock = activeSock;
  activeSock = null;

  if (sock) {
    try {
      sock.ev.removeAllListeners('connection.update');
      sock.ev.removeAllListeners('creds.update');
      await Promise.race([
        sock.logout().catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 2500)),
      ]);
    } catch {
      // ignore logout errors
    }
    try {
      sock.end(undefined);
    } catch {
      // ignore
    }
  }

  clearAuthDirectory();
  saveWaMeta({ manuallyDisconnected: true, phone: null, name: null });

  updateState({
    status: 'disconnected',
    qr: null,
    phone: null,
    connectedNumber: null,
    name: null,
    error: null,
  });

  return { ...currentState };
}

export async function sendServerWhatsAppMessage(
  rawPhone: string,
  message: string
): Promise<{ resolvedPhone: string; sentAt: number }> {
  // If the bridge is momentarily reconnecting from saved creds, wait briefly before failing
  if (currentState.status === 'connecting' && hasSavedRegisteredCreds()) {
    await new Promise<void>((resolve) => {
      const waiter: StateWaiter = {
        resolve: () => resolve(),
        timer: setTimeout(() => {
          qrWaiters.delete(waiter);
          resolve();
        }, 3000),
      };
      qrWaiters.add(waiter);
      if (currentState.status === 'connected') {
        clearTimeout(waiter.timer);
        qrWaiters.delete(waiter);
        resolve();
      }
    });
  }

  if (currentState.status !== 'connected' || !activeSock) {
    throw new Error('WhatsApp is not connected. Link WhatsApp in Workflow Builder first.');
  }

  const digits = normalizeServerWhatsAppDigits(rawPhone);
  if (!digits) {
    throw new Error('Missing or invalid mobile number in user profile.');
  }

  const trimmedMsg = String(message || '').trim();
  if (!trimmedMsg || trimmedMsg.length > 2500) {
    throw new Error('Message text is empty or exceeds 2500 characters.');
  }

  let targetJid = `${digits}@s.whatsapp.net`;
  try {
    const lookup = await Promise.race([
      activeSock.onWhatsApp(digits),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 3000)),
    ]);
    if (Array.isArray(lookup) && lookup.length > 0) {
      const entry = lookup[0];
      if (entry && entry.exists === false) {
        throw new Error(`Number +${digits} is not registered on WhatsApp.`);
      }
      if (entry?.jid) {
        targetJid = entry.jid;
      }
    }
  } catch (err: unknown) {
    if (err instanceof Error && err.message.includes('not registered on WhatsApp')) {
      throw err;
    }
    // Fall back cleanly to standard JID if onWhatsApp lookup is temporarily unavailable
  }

  await activeSock.sendMessage(targetJid, { text: trimmedMsg });

  return {
    resolvedPhone: digits,
    sentAt: Date.now(),
  };
}

/**
 * Call once during Express server boot:
 * 1) Pre-warms latest WhatsApp Web protocol version in background (saves ~350ms on first QR).
 * 2) Auto-reconnects any previously linked WhatsApp account so it stays remembered until disconnected.
 */
export function initWhatsAppBridge(): void {
  void warmWaVersionInBackground();
  const meta = loadWaMeta();
  manuallyDisconnected = meta.manuallyDisconnected;

  if (!manuallyDisconnected && hasSavedRegisteredCreds()) {
    updateState({
      status: 'connecting',
      phone: meta.phone,
      connectedNumber: meta.phone,
      name: meta.name,
      qr: null,
      error: null,
    });
    void startSocket(false);
  }
}
