import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { useOnlineStatus, usePWAInstall } from '../hooks/usePWAInstall';

interface PWAInstallButtonProps {
  variant?: 'header' | 'drawer' | 'login';
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({ variant = 'header' }) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);

  if (isInstalled) return null;

  const handleClick = async () => {
    if (isInstallable) {
      await install();
      return;
    }
    setShowGuide(true);
  };

  // Show native install button whenever Chrome fires beforeinstallprompt, on iOS, or inside mobile drawer/header
  const shouldRender = isInstallable || isIOS || variant === 'drawer' || variant === 'header';
  if (!shouldRender) return null;

  const cls =
    variant === 'drawer'
      ? 'pwa-install-drawer-btn'
      : variant === 'login'
      ? 'pwa-install-login-btn'
      : 'pwa-install-hdr-btn';

  return (
    <>
      <button
        type="button"
        className={cls}
        onClick={() => void handleClick()}
        aria-label="Install KEJMIN OPS app"
        title="Install KEJMIN OPS app"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M12 3v12m0 0l-4-4m4 4l4-4" />
          <path d="M4 17v2a2 2 0 002 2h12a2 2 0 002-2v-2" />
        </svg>
        <span>{variant === 'drawer' ? 'Install App' : 'Install App'}</span>
      </button>

      {showGuide &&
        createPortal(
          <div
            className="ov pwa-guide-ov"
            role="dialog"
            aria-modal="true"
            aria-labelledby="pwa-guide-title"
            onClick={(e) => {
              if (e.target === e.currentTarget) setShowGuide(false);
            }}
          >
            <div className="md pwa-guide-md">
              <div className="pwa-guide-hd">
                <img src="/pwa-192x192.png" alt="KEJMIN OPS" className="pwa-guide-ic" />
                <div>
                  <h3 id="pwa-guide-title">Install KEJMIN OPS</h3>
                  <p>Launch like a native app from your home screen.</p>
                </div>
              </div>

              {isIOS ? (
                <ol className="pwa-guide-steps">
                  <li>
                    Tap the <b>Share</b> button in Safari&apos;s bottom toolbar.
                  </li>
                  <li>
                    Scroll down and tap <b>Add to Home Screen</b>.
                  </li>
                  <li>
                    Tap <b>Add</b> in the top right corner.
                  </li>
                </ol>
              ) : (
                <ol className="pwa-guide-steps">
                  <li>
                    Open this page directly in <b>Chrome</b> on your phone.
                  </li>
                  <li>
                    Tap the <b>⋮ Menu</b> button in Chrome&apos;s top right corner.
                  </li>
                  <li>
                    Tap <b>Install app</b> or <b>Add to Home screen</b>.
                  </li>
                </ol>
              )}

              <button
                type="button"
                className="btn full pwa-guide-close"
                onClick={() => setShowGuide(false)}
              >
                Got it
              </button>
            </div>
          </div>,
          document.body
        )}
    </>
  );
};

export const OfflineIndicator: React.FC = () => {
  const isOnline = useOnlineStatus();
  if (isOnline) return null;

  return (
    <div className="pwa-offline-bar" role="status" aria-live="polite">
      <span className="pwa-offline-dot" aria-hidden="true" />
      <span>Offline mode — showing cached workspace data</span>
    </div>
  );
};
