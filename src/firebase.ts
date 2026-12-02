import { getApps, initializeApp } from 'firebase/app';
import {
  createUserWithEmailAndPassword,
  EmailAuthProvider,
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  reauthenticateWithCredential,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updatePassword,
  User,
} from 'firebase/auth';
import { getDatabase } from 'firebase/database';
import {
  doc,
  Firestore,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
} from 'firebase/firestore';
import { getStorage } from 'firebase/storage';
import firebaseConfig from '../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
const PROVISIONER_APP_NAME = 'kejmin-provisioner';
const DRIVE_OAUTH_APP_NAME = 'kejmin-drive-oauth';

const firestoreDatabaseId =
  (firebaseConfig as { firestoreDatabaseId?: string }).firestoreDatabaseId ||
  'ai-studio-864da643-fbf0-4e48-b140-7c8b27d53828';

export const RTDB_URL = 'https://gen-lang-client-0706998063-default-rtdb.firebaseio.com';

function createOptimizedFirestore(): Firestore {
  try {
    return initializeFirestore(
      app,
      {
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      },
      firestoreDatabaseId
    );
  } catch {
    return getFirestore(app, firestoreDatabaseId);
  }
}

export const db = createOptimizedFirestore();
export const rtdb = getDatabase(app, RTDB_URL);
export const storage = getStorage(app);
storage.maxOperationRetryTime = 8000;
storage.maxUploadRetryTime = 60000;
export const auth = getAuth(app);

export const SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/gmail.modify',
];

export const googleProvider = new GoogleAuthProvider();
SCOPES.forEach((scope) => googleProvider.addScope(scope));
googleProvider.setCustomParameters({ prompt: 'select_account' });

export function buildEmployeeAuthEmail(empId: string, version = 1): string {
  const clean = empId.trim().toLowerCase();
  const v = Number.isInteger(version) && version > 1 ? version : 1;
  return v === 1 ? `${clean}@kejmin.in` : `${clean}.v${v}@kejmin.in`;
}

function getProvisionerAuth() {
  const existing = getApps().find((a) => a.name === PROVISIONER_APP_NAME);
  const provApp = existing || initializeApp(firebaseConfig, PROVISIONER_APP_NAME);
  return getAuth(provApp);
}

function getDriveOAuthAuth() {
  const existing = getApps().find((a) => a.name === DRIVE_OAUTH_APP_NAME);
  const driveApp = existing || initializeApp(firebaseConfig, DRIVE_OAUTH_APP_NAME);
  return getAuth(driveApp);
}

/**
 * Provisions a Firebase Email/Password account for an employee using an isolated
 * secondary Firebase App instance so the Admin's own session is never disturbed.
 */
export async function provisionEmployeeAuthAccount(
  empId: string,
  password: string,
  startVersion = 1
): Promise<{ uid: string; email: string; loginVersion: number }> {
  const provAuth = getProvisionerAuth();
  const baseVersion = Math.max(1, Math.floor(startVersion));
  let lastError: unknown = null;

  for (let offset = 0; offset < 15; offset++) {
    const version = baseVersion + offset;
    const email = buildEmployeeAuthEmail(empId, version);
    try {
      const cred = await createUserWithEmailAndPassword(provAuth, email, password);
      const uid = cred.user.uid;
      await signOut(provAuth).catch(() => {});
      return { uid, email, loginVersion: version };
    } catch (err: unknown) {
      lastError = err;
      const code = (err as { code?: string })?.code || '';
      if (code === 'auth/email-already-in-use') {
        continue;
      }
      await signOut(provAuth).catch(() => {});
      if (code === 'auth/operation-not-allowed') {
        throw new Error(
          'Email/Password sign-in is not enabled in Firebase Authentication yet. Enable the Email/Password provider in Firebase Console (Authentication -> Sign-in method) and try again.'
        );
      }
      if (code === 'auth/weak-password') {
        throw new Error('Password must be at least 6 characters long.');
      }
      throw err;
    }
  }

  await signOut(provAuth).catch(() => {});
  throw lastError instanceof Error
    ? lastError
    : new Error('Unable to provision login credentials for this user ID.');
}

/**
 * Signs an employee directly into Firebase Auth with their User ID & password
 * (no Google popup or AI Studio tester whitelist required).
 */
export async function signInEmployeeWithPassword(
  empId: string,
  password: string,
  version = 1
): Promise<User> {
  const email = buildEmployeeAuthEmail(empId, version);
  const cred = await signInWithEmailAndPassword(auth, email, password);
  return cred.user;
}

/**
 * Keeps Firebase Email/Password credentials in sync when an employee changes their own password.
 */
export async function updateOwnFirebasePassword(
  currentPassword: string,
  newPassword: string
): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.email) return;
  const usesPasswordProvider = user.providerData.some((p) => p.providerId === 'password');
  if (!usesPasswordProvider) return;

  const credential = EmailAuthProvider.credential(user.email, currentPassword);
  await reauthenticateWithCredential(user, credential);
  await updatePassword(user, newPassword);
}

// In-memory Google Drive OAuth access token cache (never persisted to localStorage/sessionStorage)
let cachedDriveAccessToken: string | null = null;
let cachedDriveAccountEmail: string | null = null;
let isDriveSigningIn = false;
const driveTokenListeners = new Set<() => void>();

function notifyDriveTokenListeners() {
  driveTokenListeners.forEach((fn) => fn());
}

export function subscribeDriveTokenState(listener: () => void): () => void {
  driveTokenListeners.add(listener);
  return () => {
    driveTokenListeners.delete(listener);
  };
}

export function setDriveAccessToken(token: string | null, email?: string | null) {
  cachedDriveAccessToken = token;
  cachedDriveAccountEmail = token ? (email ?? auth.currentUser?.email ?? null) : null;
  notifyDriveTokenListeners();
}

export function getDriveAccessToken(): string | null {
  return cachedDriveAccessToken;
}

export function getDriveAccountEmail(): string | null {
  return cachedDriveAccountEmail;
}

export function clearDriveAccessToken() {
  cachedDriveAccessToken = null;
  cachedDriveAccountEmail = null;
  notifyDriveTokenListeners();
}

// Clear cached access token automatically when Firebase Auth user signs out
onAuthStateChanged(auth, (user) => {
  if (!user && !isDriveSigningIn) {
    clearDriveAccessToken();
  }
});

interface GisTokenResponse {
  access_token?: string;
  error?: string;
}

interface GisGlobal {
  accounts?: {
    oauth2?: {
      initTokenClient: (cfg: {
        client_id: string;
        scope: string;
        prompt?: string;
        hint?: string;
        callback: (res: GisTokenResponse) => void;
        error_callback?: (err: { type?: string }) => void;
      }) => {
        requestAccessToken: (overrideConfig?: { prompt?: string; hint?: string }) => void;
      };
    };
  };
}

let gsiLoadPromise: Promise<boolean> | null = null;

function ensureGisScript(): Promise<boolean> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.resolve(false);
  }
  if ((window as unknown as { google?: GisGlobal }).google?.accounts?.oauth2) {
    return Promise.resolve(true);
  }
  if (gsiLoadPromise) return gsiLoadPromise;

  gsiLoadPromise = new Promise<boolean>((resolve) => {
    const existing = document.querySelector<HTMLScriptElement>(
      'script[src="https://accounts.google.com/gsi/client"]'
    );
    if (existing) {
      window.setTimeout(
        () => resolve(Boolean((window as unknown as { google?: GisGlobal }).google?.accounts?.oauth2)),
        1200
      );
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = () =>
      resolve(Boolean((window as unknown as { google?: GisGlobal }).google?.accounts?.oauth2));
    script.onerror = () => resolve(false);
    document.head.appendChild(script);
  });

  return gsiLoadPromise;
}

const WORKSPACE_OAUTH_CLIENT_ID =
  '304631281890-99531gf4tolgie98fj8jh1fe13109sde.apps.googleusercontent.com';

function getWorkspaceOAuthClientId(): string {
  const fromConfig = (firebaseConfig as { oAuthClientId?: string }).oAuthClientId?.trim();
  return WORKSPACE_OAUTH_CLIENT_ID || fromConfig || '';
}

/**
 * Attempts a zero-popup silent Google Workspace token renewal when the user has already consented
 * in this browser. Always resolves cleanly to `null` if user interaction is required.
 */
export async function trySilentDriveTokenRefresh(
  loginHint?: string | null
): Promise<string | null> {
  const clientId = getWorkspaceOAuthClientId();
  if (!clientId) return null;

  const loaded = await ensureGisScript();
  const oauth2 = (window as unknown as { google?: GisGlobal }).google?.accounts?.oauth2;
  if (!loaded || !oauth2) return null;

  const rawHint = (loginHint || cachedDriveAccountEmail || '').trim();
  const cleanHint = rawHint && !rawHint.toLowerCase().endsWith('@kejmin.in') ? rawHint : '';

  return new Promise<string | null>((resolve) => {
    let settled = false;
    const finish = (token: string | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      if (token) {
        setDriveAccessToken(token, cleanHint || cachedDriveAccountEmail);
        void fetchGoogleAccountEmail(token).then((resolvedEmail) => {
          if (resolvedEmail && resolvedEmail !== cachedDriveAccountEmail) {
            setDriveAccessToken(token, resolvedEmail);
          }
        });
      }
      resolve(token);
    };

    const timer = window.setTimeout(() => finish(null), 6000);

    try {
      const client = oauth2.initTokenClient({
        client_id: clientId,
        scope: SCOPES.join(' '),
        prompt: '',
        ...(cleanHint ? { hint: cleanHint } : {}),
        callback: (resp) => {
          if (resp?.access_token && !resp.error) {
            finish(resp.access_token);
          } else {
            finish(null);
          }
        },
        error_callback: () => finish(null),
      });
      client.requestAccessToken({
        prompt: '',
        ...(cleanHint ? { hint: cleanHint } : {}),
      });
    } catch {
      finish(null);
    }
  });
}

async function fetchGoogleAccountEmail(accessToken: string): Promise<string | null> {
  try {
    const resp = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as { email?: string };
    return data.email?.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Prompts Google Sign-In with Drive + Gmail scopes without disturbing the primary
 * Employee ID/Password session in `auth.currentUser`.
 * Must be called directly from a user interaction (button click).
 */
export async function connectGoogleDrive(
  loginHint?: string | null
): Promise<{ user: { email: string | null }; accessToken: string }> {
  const clientId = getWorkspaceOAuthClientId();
  const gisLoaded = await ensureGisScript();
  const oauth2 = (window as unknown as { google?: GisGlobal }).google?.accounts?.oauth2;

  if (gisLoaded && oauth2 && clientId) {
    const cleanHint = (loginHint || '').trim();
    const token = await new Promise<string>((resolve, reject) => {
      let settled = false;
      const timer = window.setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('Google sign-in timed out. Please try again.'));
        }
      }, 120_000);

      try {
        isDriveSigningIn = true;
        const client = oauth2.initTokenClient({
          client_id: clientId,
          scope: SCOPES.join(' '),
          prompt: 'consent select_account',
          ...(cleanHint ? { hint: cleanHint } : {}),
          callback: (resp) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            isDriveSigningIn = false;
            if (resp?.access_token && !resp.error) {
              resolve(resp.access_token);
            } else {
              reject(
                new Error(
                  resp?.error ||
                    'Could not obtain Google Workspace access permission. Please try again.'
                )
              );
            }
          },
          error_callback: (err) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            isDriveSigningIn = false;
            if (err?.type === 'popup_failed_to_open') {
              reject(
                new Error(
                  'Browser blocked the Google sign-in popup. Please allow popups for this site and try again.'
                )
              );
            } else {
              reject(
                new Error(
                  'Google sign-in did not complete. If Google showed "Error 403: access_denied" (app unverified / tester required), connect instantly using Gmail App Password or add the email under Google Cloud Console -> Audience -> Test users.'
                )
              );
            }
          },
        });
        client.requestAccessToken({
          prompt: 'consent select_account',
          ...(cleanHint ? { hint: cleanHint } : {}),
        });
      } catch (err) {
        if (!settled) {
          settled = true;
          window.clearTimeout(timer);
          isDriveSigningIn = false;
          reject(err instanceof Error ? err : new Error('Failed to start Google sign-in.'));
        }
      }
    });

    const email = await fetchGoogleAccountEmail(token);
    setDriveAccessToken(token, email);
    return { user: { email }, accessToken: token };
  }

  const driveAuth = getDriveOAuthAuth();
  try {
    isDriveSigningIn = true;
    const provider = new GoogleAuthProvider();
    SCOPES.forEach((scope) => provider.addScope(scope));
    const customParams: Record<string, string> = {
      prompt: 'consent select_account',
    };
    const cleanHint = (loginHint || '').trim();
    if (cleanHint) {
      customParams.login_hint = cleanHint;
    }
    provider.setCustomParameters(customParams);

    const result = await signInWithPopup(driveAuth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Could not obtain Google Workspace access permission. Please try again.');
    }
    setDriveAccessToken(credential.accessToken, result.user.email);
    return { user: { email: result.user.email }, accessToken: credential.accessToken };
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code || '';
    if (code === 'auth/popup-blocked') {
      throw new Error(
        'Browser blocked the Google sign-in popup. Please allow popups for this site and try again.'
      );
    }
    throw err;
  } finally {
    isDriveSigningIn = false;
    await signOut(driveAuth).catch(() => {});
  }
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

testConnection();
