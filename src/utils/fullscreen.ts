import { useCallback, useEffect, useState } from 'react';

const FS_EVENT = 'kejmin:fullscreen-sync';
const FS_FALLBACK_CLASS = 'km-fs-mode';

type FullscreenDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
};

type FullscreenElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
};

function readFullscreenState(): boolean {
  if (typeof document === 'undefined') return false;
  const doc = document as FullscreenDocument;
  return Boolean(
    doc.fullscreenElement ||
      doc.webkitFullscreenElement ||
      document.body.classList.contains(FS_FALLBACK_CLASS)
  );
}

function broadcastFullscreenState(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(FS_EVENT));
  }
}

export async function toggleAppFullscreen(): Promise<boolean> {
  if (typeof document === 'undefined') return false;
  const doc = document as FullscreenDocument;
  const root = document.documentElement as FullscreenElement;
  const nativeFs = Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);

  if (nativeFs) {
    try {
      if (doc.exitFullscreen) await doc.exitFullscreen();
      else if (doc.webkitExitFullscreen) await doc.webkitExitFullscreen();
    } catch {
      // ignore exit errors
    }
    document.body.classList.remove(FS_FALLBACK_CLASS);
    broadcastFullscreenState();
    return false;
  }

  if (document.body.classList.contains(FS_FALLBACK_CLASS)) {
    document.body.classList.remove(FS_FALLBACK_CLASS);
    broadcastFullscreenState();
    return false;
  }

  try {
    if (root.requestFullscreen) {
      await root.requestFullscreen();
      document.body.classList.remove(FS_FALLBACK_CLASS);
      broadcastFullscreenState();
      return true;
    }
    if (root.webkitRequestFullscreen) {
      await root.webkitRequestFullscreen();
      document.body.classList.remove(FS_FALLBACK_CLASS);
      broadcastFullscreenState();
      return true;
    }
  } catch {
    // Fallback to full-width workspace mode when embedded frame blocks native Fullscreen API
  }

  document.body.classList.add(FS_FALLBACK_CLASS);
  broadcastFullscreenState();
  return true;
}

export function useFullscreenMode(): {
  isFullscreen: boolean;
  toggleFullscreen: () => Promise<void>;
} {
  const [isFullscreen, setIsFullscreen] = useState<boolean>(() => readFullscreenState());

  useEffect(() => {
    const sync = () => {
      const doc = document as FullscreenDocument;
      const nativeFs = Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
      if (nativeFs) {
        document.body.classList.remove(FS_FALLBACK_CLASS);
      }
      setIsFullscreen(nativeFs || document.body.classList.contains(FS_FALLBACK_CLASS));
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && document.body.classList.contains(FS_FALLBACK_CLASS)) {
        document.body.classList.remove(FS_FALLBACK_CLASS);
        broadcastFullscreenState();
      }
    };

    document.addEventListener('fullscreenchange', sync);
    document.addEventListener('webkitfullscreenchange', sync);
    window.addEventListener(FS_EVENT, sync);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('fullscreenchange', sync);
      document.removeEventListener('webkitfullscreenchange', sync);
      window.removeEventListener(FS_EVENT, sync);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  const toggleFullscreen = useCallback(async () => {
    await toggleAppFullscreen();
  }, []);

  return { isFullscreen, toggleFullscreen };
}
