import React, { useRef, useState } from 'react';
import { PWAInstallButton } from './PWAInstallButton';

interface LoginViewProps {
  busy: boolean;
  onSignIn: (empId: string, password: string) => Promise<string | null>;
}

export const LoginView: React.FC<LoginViewProps> = ({ busy, onSignIn }) => {
  const [rememberMe, setRememberMe] = useState(() => {
    try {
      return localStorage.getItem('kj_remember') === '1';
    } catch {
      return false;
    }
  });
  const [empId, setEmpId] = useState(() => {
    try {
      return localStorage.getItem('kj_remember') === '1' ? localStorage.getItem('kj_rem_user') || '' : '';
    } catch {
      return '';
    }
  });
  const [password, setPassword] = useState(() => {
    try {
      return localStorage.getItem('kj_remember') === '1' ? localStorage.getItem('kj_rem_pass') || '' : '';
    } catch {
      return '';
    }
  });
  const [showPw, setShowPw] = useState(false);
  const [err, setErr] = useState('');
  const [emblemKey, setEmblemKey] = useState(0);

  const cardRef = useRef<HTMLDivElement>(null);

  const shakeCard = () => {
    cardRef.current?.animate(
      [
        { transform: 'translateX(-8px)' },
        { transform: 'translateX(8px)' },
        { transform: 'none' },
      ],
      { duration: 250 }
    );
  };

  const handleSignIn = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    setErr('');
    try {
      if (rememberMe) {
        localStorage.setItem('kj_remember', '1');
        localStorage.setItem('kj_rem_user', empId);
        localStorage.setItem('kj_rem_pass', password);
      } else {
        localStorage.setItem('kj_remember', '0');
        localStorage.removeItem('kj_rem_user');
        localStorage.removeItem('kj_rem_pass');
      }
    } catch {
      // ignore storage errors
    }
    const errorMsg = await onSignIn(empId, password);
    if (errorMsg) {
      setErr(errorMsg);
      shakeCard();
    }
  };

  return (
    <section id="login" className="km-login-page">
      <main className="km-login-main">
        <section className="km-hero" id="km-hero">
          <div className="km-scene" aria-hidden="true" />

          <svg
            className="km-trails"
            viewBox="0 0 1000 800"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <g className="km-contour" fill="none" stroke="#6ca6ff" opacity=".19">
              <path d="M350 -50 Q500 140 680 65 T1100 120" />
              <path d="M359 -50 Q512 148 691 74 T1100 131" />
              <path d="M368 -50 Q524 156 702 83 T1100 142" />
              <path d="M377 -50 Q536 164 713 92 T1100 153" />
              <path d="M386 -50 Q548 172 724 101 T1100 164" />
              <path d="M395 -50 Q560 180 735 110 T1100 175" />
              <path d="M404 -50 Q572 188 746 119 T1100 186" />
              <path d="M413 -50 Q584 196 757 128 T1100 197" />
              <path d="M422 -50 Q596 204 768 137 T1100 208" />
              <path d="M431 -50 Q608 212 779 146 T1100 219" />
              <path d="M440 -50 Q620 220 790 155 T1100 230" />
              <path d="M449 -50 Q632 228 801 164 T1100 241" />
              <path d="M458 -50 Q644 236 812 173 T1100 252" />
              <path d="M467 -50 Q656 244 823 182 T1100 263" />
              <path d="M476 -50 Q668 252 834 191 T1100 274" />
              <path d="M485 -50 Q680 260 845 200 T1100 285" />
            </g>
            <g fill="none" stroke="#75c8ff" strokeWidth="1.4">
              <path opacity=".35" d="M-40 730Q190 590 380 685T1040 420" />
              <path className="km-beam" d="M-40 730Q190 590 380 685T1040 420" />
              <path opacity=".3" d="M-20 790Q260 690 490 760T1040 540" />
              <path className="km-beam km-beam2" d="M-20 790Q260 690 490 760T1040 540" />
            </g>
          </svg>

          <div className="km-fiber-sweep" aria-hidden="true" />

          <svg
            className="km-optical-fiber"
            viewBox="0 0 1000 800"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <g className="km-fiber-1">
              <path
                className="km-fiber-base"
                d="M-80 758 C145 678 250 770 438 693 S785 572 1080 466"
                pathLength={100}
              />
              <path
                className="km-fiber-halo"
                d="M-80 758 C145 678 250 770 438 693 S785 572 1080 466"
                pathLength={100}
              />
              <path
                className="km-fiber-tail"
                d="M-80 758 C145 678 250 770 438 693 S785 572 1080 466"
                pathLength={100}
              />
              <path
                className="km-fiber-core"
                d="M-80 758 C145 678 250 770 438 693 S785 572 1080 466"
                pathLength={100}
              />
            </g>
            <g className="km-fiber-2">
              <path
                className="km-fiber-base"
                d="M-60 680 C120 620 265 713 420 650 S750 505 1060 455"
                pathLength={100}
              />
              <path
                className="km-fiber-halo"
                d="M-60 680 C120 620 265 713 420 650 S750 505 1060 455"
                pathLength={100}
              />
              <path
                className="km-fiber-tail"
                d="M-60 680 C120 620 265 713 420 650 S750 505 1060 455"
                pathLength={100}
              />
              <path
                className="km-fiber-core"
                d="M-60 680 C120 620 265 713 420 650 S750 505 1060 455"
                pathLength={100}
              />
            </g>
            <g className="km-fiber-3">
              <path
                className="km-fiber-base"
                d="M-70 820 C180 706 300 850 530 744 S830 638 1060 560"
                pathLength={100}
              />
              <path
                className="km-fiber-halo"
                d="M-70 820 C180 706 300 850 530 744 S830 638 1060 560"
                pathLength={100}
              />
              <path
                className="km-fiber-tail"
                d="M-70 820 C180 706 300 850 530 744 S830 638 1060 560"
                pathLength={100}
              />
              <path
                className="km-fiber-core"
                d="M-70 820 C180 706 300 850 530 744 S830 638 1060 560"
                pathLength={100}
              />
            </g>
            <g className="km-fiber-4">
              <path
                className="km-fiber-base"
                d="M-40 595 C130 550 250 634 410 585 S780 470 1050 360"
                pathLength={100}
              />
              <path
                className="km-fiber-halo"
                d="M-40 595 C130 550 250 634 410 585 S780 470 1050 360"
                pathLength={100}
              />
              <path
                className="km-fiber-tail"
                d="M-40 595 C130 550 250 634 410 585 S780 470 1050 360"
                pathLength={100}
              />
              <path
                className="km-fiber-core"
                d="M-40 595 C130 550 250 634 410 585 S780 470 1050 360"
                pathLength={100}
              />
            </g>
            <g className="km-fiber-5">
              <path
                className="km-fiber-base"
                d="M460 790 Q690 640 780 680 T1060 610"
                pathLength={100}
              />
              <path
                className="km-fiber-halo"
                d="M460 790 Q690 640 780 680 T1060 610"
                pathLength={100}
              />
              <path
                className="km-fiber-tail"
                d="M460 790 Q690 640 780 680 T1060 610"
                pathLength={100}
              />
              <path
                className="km-fiber-core"
                d="M460 790 Q690 640 780 680 T1060 610"
                pathLength={100}
              />
            </g>
            <g className="km-fiber-6">
              <path
                className="km-fiber-base"
                d="M-30 710 Q200 580 370 680 T1040 420"
                pathLength={100}
              />
              <path
                className="km-fiber-halo"
                d="M-30 710 Q200 580 370 680 T1040 420"
                pathLength={100}
              />
              <path
                className="km-fiber-tail"
                d="M-30 710 Q200 580 370 680 T1040 420"
                pathLength={100}
              />
              <path
                className="km-fiber-core"
                d="M-30 710 Q200 580 370 680 T1040 420"
                pathLength={100}
              />
            </g>
          </svg>

          <header className="km-brand">
            <img src="/assets/kmpl-logo.png" alt="KMPL logo" />
            <div>
              <strong>
                KEJMIN <span className="km-red">OPS</span>
              </strong>
              <small>KEJ Minerals Private Limited</small>
            </div>
          </header>

          <div className="km-copy">
            <div className="km-tag">Connected enterprise workspace</div>
            <h1>
              Minerals in motion.
              <br />
              <em>Operations in control.</em>
            </h1>
            <p>
              Mining, beneficiation, approvals, attendance and end-to-end workflows in one
              connected workspace.
            </p>
          </div>

          <div className="km-flow" aria-label="Mineral processing illustration">
            <div className="km-stage">
              <span>
                <svg viewBox="0 0 24 24">
                  <path d="M2 19 9 6l5 8 3-5 5 10H2zM7 10l2 2 2-2" />
                </svg>
              </span>
              Ore extraction
            </div>
            <div className="km-stage">
              <span>
                <svg viewBox="0 0 24 24">
                  <rect x="2" y="13" width="20" height="7" rx="3" />
                  <path d="m5 10 3-5 4 5m2 0 3-4 3 4" />
                  <circle cx="6" cy="16.5" r="1" />
                  <circle cx="12" cy="16.5" r="1" />
                  <circle cx="18" cy="16.5" r="1" />
                </svg>
              </span>
              Crushing &amp; screening
            </div>
            <div className="km-stage">
              <span>
                <svg viewBox="0 0 24 24">
                  <path d="M12 2C9 7 5 11 5 15a7 7 0 0 0 14 0c0-4-4-8-7-13zM9 16a3 3 0 0 0 3 3" />
                </svg>
              </span>
              Beneficiation
            </div>
            <div className="km-stage">
              <span>
                <svg viewBox="0 0 24 24">
                  <path d="m8 4-3 6h14l-3-6H8zM3 13l-2 6h10l-2-6H3zm12 0-2 6h10l-2-6h-6z" />
                </svg>
              </span>
              Quality &amp; dispatch
            </div>
          </div>

          <div className="km-bottom">
            <span>
              <i />
              Bengaluru HQ
            </span>
            <span>
              <i />
              Plant 1
            </span>
            <span>
              <i />
              Plant 2
            </span>
          </div>
        </section>

        <section className="km-right">
          <div className="km-card" ref={cardRef}>
            <div className="km-card-top">
              <div className="km-wordmark">
                <span className="km-km">KM</span>
                <span>
                  KEJMIN <span className="km-red">OPS</span>
                </span>
              </div>

              <div
                key={emblemKey}
                className="ganesha-login-emblem is-animated"
                onClick={() => setEmblemKey((n) => n + 1)}
                role="img"
                aria-label="Lord Ganesha Golden Emblem"
              >
                <svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">
                  <defs>
                    <linearGradient id="kejminGoldRich" x1="10%" y1="5%" x2="90%" y2="95%">
                      <stop offset="0%" stopColor="#B45309" />
                      <stop offset="35%" stopColor="#D97706" />
                      <stop offset="68%" stopColor="#F59E0B" />
                      <stop offset="100%" stopColor="#B45309" />
                    </linearGradient>
                    <linearGradient id="kejminGoldAccent" x1="0%" y1="0%" x2="100%" y2="100%">
                      <stop offset="0%" stopColor="#D97706" />
                      <stop offset="50%" stopColor="#F59E0B" />
                      <stop offset="100%" stopColor="#92400E" />
                    </linearGradient>
                  </defs>

                  <path
                    className="g-icon-stroke draw-crown"
                    pathLength={100}
                    d="M 23 19.5 C 27 16, 37 16, 41 19.5"
                    stroke="url(#kejminGoldRich)"
                    strokeWidth="2.5"
                  />
                  <path
                    className="g-icon-stroke draw-crown"
                    pathLength={100}
                    d="M 26 14.5 C 29 11.5, 35 11.5, 38 14.5"
                    stroke="url(#kejminGoldAccent)"
                    strokeWidth="2.3"
                  />
                  <path
                    className="g-icon-stroke draw-crown"
                    pathLength={100}
                    d="M 29.5 10 L 32 7 L 34.5 10"
                    stroke="url(#kejminGoldRich)"
                    strokeWidth="2.2"
                  />

                  <path
                    className="g-icon-stroke draw-tilak"
                    pathLength={100}
                    d="M 32 21.5 L 32 25.5"
                    stroke="url(#kejminGoldAccent)"
                    strokeWidth="2.2"
                  />
                  <circle
                    className="g-icon-tilak draw-tilak"
                    cx="32"
                    cy="27.8"
                    r="1.35"
                    fill="#B45309"
                  />

                  <path
                    className="g-icon-stroke draw-ears"
                    pathLength={100}
                    d="M 22.5 23 C 12.5 20.5, 8 28.5, 10.5 37.5 C 12.5 44, 19.5 45.5, 23 41"
                    stroke="url(#kejminGoldRich)"
                    strokeWidth="2.6"
                  />
                  <path
                    className="g-icon-stroke draw-ears"
                    pathLength={100}
                    d="M 41.5 23 C 51.5 20.5, 56 28.5, 53.5 37.5 C 51.5 44, 44.5 45.5, 41 41"
                    stroke="url(#kejminGoldRich)"
                    strokeWidth="2.6"
                  />

                  <path
                    className="g-icon-stroke draw-trunk"
                    pathLength={100}
                    d="M 26.5 26 C 28 33.5, 29.5 41.5, 26 48.5 C 23 54, 15.5 55.5, 13.5 50.5 C 12 46.8, 15.8 43.8, 19 45.8"
                    stroke="url(#kejminGoldRich)"
                    strokeWidth="2.8"
                  />
                  <path
                    className="g-icon-stroke draw-trunk"
                    pathLength={100}
                    d="M 37.5 26 C 36.5 34.5, 36.5 43, 32 50.5 C 27.5 57.5, 16.5 59.5, 11.5 53.5"
                    stroke="url(#kejminGoldAccent)"
                    strokeWidth="2.4"
                  />

                  <path
                    className="g-icon-stroke draw-tusk"
                    pathLength={100}
                    d="M 39 36.5 C 43 38.5, 45.5 41.5, 45.5 44.5"
                    stroke="url(#kejminGoldRich)"
                    strokeWidth="2.4"
                  />
                </svg>
              </div>
            </div>

            <div className="km-access">
              <span aria-hidden="true">&#128274;</span> AUTHORIZED ACCESS
            </div>

            <h2>Sign in</h2>
            <p className="km-intro">
              Enter your assigned User ID and password to continue to KEJMIN OPS.
            </p>

            <form id="fs" onSubmit={handleSignIn} noValidate>
              <div className="km-field">
                <label htmlFor="em">User ID</label>
                <div className="km-input">
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <circle cx="12" cy="8" r="4" />
                    <path d="M4 21v-2a8 8 0 0 1 16 0v2" />
                  </svg>
                  <input
                    id="em"
                    name="userid"
                    placeholder="Enter your user ID"
                    value={empId}
                    onChange={(e) => setEmpId(e.target.value)}
                    autoComplete="username"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    required
                  />
                </div>
              </div>

              <div className="km-field">
                <label htmlFor="pw">Password</label>
                <div className="km-input">
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <rect x="5" y="10" width="14" height="11" rx="2" />
                    <path d="M8 10V6a4 4 0 0 1 8 0v4m-4 4v3" />
                  </svg>
                  <input
                    id="pw"
                    name="password"
                    type={showPw ? 'text' : 'password'}
                    placeholder="Enter your password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="current-password"
                    required
                  />
                  <button
                    type="button"
                    className="km-show"
                    id="eye"
                    aria-pressed={showPw}
                    onClick={() => setShowPw((v) => !v)}
                  >
                    {showPw ? 'Hide' : 'Show'}
                  </button>
                </div>
              </div>

              <div className="km-remember" style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '14px 0 16px', fontSize: '13px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  id="rememberMe"
                  checked={rememberMe}
                  onChange={(e) => setRememberMe(e.target.checked)}
                  style={{ width: 'auto', cursor: 'pointer', height: '16px' }}
                />
                <label htmlFor="rememberMe" style={{ margin: 0, cursor: 'pointer', fontWeight: 500, color: 'var(--tx)' }}>
                  Remember me
                </label>
              </div>

              <button className="km-submit" id="go" type="submit" disabled={busy}>
                {busy ? 'Signing in...' : 'Sign in'}
                <span aria-hidden="true">→</span>
              </button>

              <p className={`km-feedback${err ? ' is-error' : ''}`} id="lerr" role="status">
                {err}
              </p>
            </form>

            <footer className="km-foot">
              © 2026 KEJ Minerals Private Limited. All Rights Reserved.
              <br />
              Designed and developed by <b>Krushna M.</b> &nbsp;|&nbsp; Version 4.0.1.2
            </footer>
          </div>
          <div className="km-mobile-install">
            <PWAInstallButton variant="login" />
          </div>
        </section>
      </main>
    </section>
  );
};
