import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AttendanceRecord,
  AttendanceSettings,
  DirectoryEntry,
  Holiday,
  ScoreEvent,
  UserPrivate,
} from '../types';
import { calcAttendanceStats, round1, todayStr } from '../utils/crypto';
import { useFullscreenMode } from '../utils/fullscreen';
import {
  formatWhatsAppPhoneDisplay,
  isValidIndianWhatsAppPhone,
  normalizeIndianPhone,
} from '../services/whatsappService';

interface ProfileViewProps {
  me: DirectoryEntry;
  myPrivate: UserPrivate | null;
  directory: DirectoryEntry[];
  scoreEvents: ScoreEvent[];
  attendance: AttendanceRecord[];
  holidays: Holiday[];
  settings: AttendanceSettings;
  activityFeed: Array<{ date: string; text: string }>;
  onSaveProfile: (name: string, phone: string, designation: string) => Promise<void>;
  onUploadPhoto: (dataUrl: string) => Promise<void>;
  onRemovePhoto: () => Promise<void>;
  onChangePassword: (currentPw: string, newPw: string) => Promise<{ ok: boolean; error?: string }>;
  onToast: (m: string) => void;
}

export const ProfileView: React.FC<ProfileViewProps> = ({
  me,
  myPrivate,
  directory,
  scoreEvents,
  attendance,
  holidays,
  settings,
  activityFeed,
  onSaveProfile,
  onUploadPhoto,
  onRemovePhoto,
  onChangePassword,
  onToast,
}) => {
  const [tab, setTab] = useState<'d' | 's' | 'a'>('d');
  const [name, setName] = useState(me.name);
  const [phone, setPhone] = useState(myPrivate?.phone || '');
  const [designation, setDesignation] = useState(me.designation || '');
  const [busy, setBusy] = useState(false);

  const [curPw, setCurPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [confPw, setConfPw] = useState('');
  const [pwErr, setPwErr] = useState('');

  const fileRef = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const loadedImgRef = useRef<HTMLImageElement | null>(null);
  const dragRef = useRef<{ x: number; y: number; startPanX: number; startPanY: number } | null>(null);

  // Interactive photo adjust / fit-complete modal state
  const [photoSrc, setPhotoSrc] = useState<string | null>(null);
  const [photoImgReady, setPhotoImgReady] = useState(false);
  const [photoMode, setPhotoMode] = useState<'fit' | 'crop'>('fit');
  const [photoZoom, setPhotoZoom] = useState(1);
  const [photoPan, setPhotoPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [photoRot, setPhotoRot] = useState<number>(0);
  const [photoBackdrop, setPhotoBackdrop] = useState<'blur' | 'light' | 'dark'>('blur');
  const [savingPhoto, setSavingPhoto] = useState(false);

  useEffect(() => {
    setName(me.name);
    setDesignation(me.designation || '');
  }, [me.name, me.designation]);

  useEffect(() => {
    setPhone(myPrivate?.whatsappPhone || myPrivate?.phone || '');
  }, [myPrivate?.whatsappPhone, myPrivate?.phone]);

  // Fullscreen / Normal mode toggle synced across PC & Tablet screens
  const { isFullscreen, toggleFullscreen: handleToggleFullscreen } = useFullscreenMode();

  const myScores = useMemo(
    () => scoreEvents.filter((ev) => ev.employeeName === me.name),
    [scoreEvents, me.name]
  );

  const totalPoints = useMemo(
    () => round1(myScores.reduce((s, e) => s + e.points, 0)),
    [myScores]
  );

  const stagesCompleted = useMemo(
    () => myScores.filter((e) => e.points > 0).length,
    [myScores]
  );

  const myAttStats = useMemo(() => {
    const td = todayStr();
    const map: Record<string, AttendanceRecord> = {};
    attendance
      .filter((r) => r.employeeName === me.name)
      .forEach((r) => {
        map[r.date] = r;
      });
    return calcAttendanceStats(
      map,
      me.joinedAt,
      me.location,
      `${td.slice(0, 7)}-01`,
      td,
      settings,
      holidays
    );
  }, [attendance, me, settings, holidays]);

  const recentItems = useMemo(() => {
    const items: Array<[string, string]> = [
      ...activityFeed
        .filter((a) => a.text.includes(me.name))
        .map((a): [string, string] => [a.date, a.text]),
      ...myScores.map((ev): [string, string] => [
        ev.date,
        ev.points >= 0 ? `Earned ${ev.points} pts · ${ev.reason}` : `Reversed ${ev.points} pts · ${ev.reason}`,
      ]),
    ];
    return items.sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, 12);
  }, [activityFeed, myScores, me.name]);

  const pwStrength =
    Number(newPw.length >= 6) +
    Number(newPw.length >= 10) +
    Number(/[a-z]/.test(newPw) && /[A-Z]/.test(newPw)) +
    Number(/\d/.test(newPw) && /[^\w]/.test(newPw));

  const pwBarColor =
    pwStrength < 2 ? 'var(--red)' : pwStrength < 3 ? 'var(--org)' : 'var(--blue)';

  const handleSaveDetails = async () => {
    const clean = name.trim();
    const taken = directory.some(
      (d) => d.name.toLowerCase() === clean.toLowerCase() && d.empId !== me.empId
    );
    if (!clean || taken) {
      onToast('Enter a unique name');
      return;
    }
    const normalizedPhone = normalizeIndianPhone(phone);
    if (phone.trim() && !isValidIndianWhatsAppPhone(normalizedPhone)) {
      onToast('Enter a valid 10-digit Indian mobile number');
      return;
    }
    setBusy(true);
    try {
      await onSaveProfile(clean, normalizedPhone, designation);
      setPhone(normalizedPhone);
      onToast(
        normalizedPhone
          ? `Profile saved · WhatsApp ready (${formatWhatsAppPhoneDisplay(normalizedPhone)})`
          : 'Profile saved'
      );
    } finally {
      setBusy(false);
    }
  };

  const drawAdjustedPhoto = useCallback(
    (
      ctx: CanvasRenderingContext2D,
      img: HTMLImageElement,
      size: number,
      mode: 'fit' | 'crop',
      zoom: number,
      pan: { x: number; y: number },
      rotDeg: number,
      backdrop: 'blur' | 'light' | 'dark'
    ) => {
      const iw = img.naturalWidth || img.width;
      const ih = img.naturalHeight || img.height;
      if (!iw || !ih) return;

      const rad = ((rotDeg % 360) * Math.PI) / 180;
      const swapped = Math.abs(rotDeg % 180) === 90;
      const effW = swapped ? ih : iw;
      const effH = swapped ? iw : ih;

      ctx.clearRect(0, 0, size, size);

      if (mode === 'fit') {
        if (backdrop === 'dark') {
          ctx.fillStyle = '#0F172A';
          ctx.fillRect(0, 0, size, size);
        } else {
          ctx.fillStyle = '#F1F5F9';
          ctx.fillRect(0, 0, size, size);
        }
        if (backdrop === 'blur') {
          const coverScale = Math.max(size / effW, size / effH);
          ctx.save();
          ctx.translate(size / 2, size / 2);
          ctx.rotate(rad);
          ctx.filter = 'blur(16px) brightness(0.92)';
          ctx.drawImage(img, (-iw * coverScale) / 2, (-ih * coverScale) / 2, iw * coverScale, ih * coverScale);
          ctx.restore();
          ctx.filter = 'none';
          ctx.fillStyle = 'rgba(15, 23, 42, 0.14)';
          ctx.fillRect(0, 0, size, size);
        }

        const containScale = Math.min(size / effW, size / effH);
        ctx.save();
        ctx.translate(size / 2, size / 2);
        ctx.rotate(rad);
        ctx.drawImage(
          img,
          (-iw * containScale) / 2,
          (-ih * containScale) / 2,
          iw * containScale,
          ih * containScale
        );
        ctx.restore();
        return;
      }

      // Zoom & pan crop mode
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, size, size);
      const baseCover = Math.max(size / effW, size / effH);
      const s = baseCover * zoom;
      const drawnW = effW * s;
      const drawnH = effH * s;
      const maxPanX = Math.max(0, (drawnW - size) / 2);
      const maxPanY = Math.max(0, (drawnH - size) / 2);
      const clampedX = Math.max(-maxPanX, Math.min(maxPanX, pan.x * (size / 280)));
      const clampedY = Math.max(-maxPanY, Math.min(maxPanY, pan.y * (size / 280)));

      ctx.save();
      ctx.translate(size / 2 + clampedX, size / 2 + clampedY);
      ctx.rotate(rad);
      ctx.drawImage(img, (-iw * s) / 2, (-ih * s) / 2, iw * s, ih * s);
      ctx.restore();
    },
    []
  );

  useEffect(() => {
    if (!photoSrc) {
      loadedImgRef.current = null;
      setPhotoImgReady(false);
      return;
    }
    setPhotoImgReady(false);
    const im = new Image();
    if (!photoSrc.startsWith('data:')) {
      im.crossOrigin = 'anonymous';
    }
    im.onload = () => {
      loadedImgRef.current = im;
      setPhotoImgReady(true);
    };
    im.onerror = () => {
      setPhotoSrc(null);
      onToast('That image could not be read');
    };
    im.src = photoSrc;
  }, [photoSrc, onToast]);

  useEffect(() => {
    if (!photoImgReady || !canvasRef.current || !loadedImgRef.current) return;
    const ctx = canvasRef.current.getContext('2d');
    if (!ctx) return;
    drawAdjustedPhoto(ctx, loadedImgRef.current, 280, photoMode, photoZoom, photoPan, photoRot, photoBackdrop);
  }, [photoImgReady, photoMode, photoZoom, photoPan, photoRot, photoBackdrop, drawAdjustedPhoto]);

  useEffect(() => {
    if (!photoSrc) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !savingPhoto) setPhotoSrc(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [photoSrc, savingPhoto]);

  const openPhotoAdjuster = (src: string, defaultMode: 'fit' | 'crop' = 'fit') => {
    setPhotoMode(defaultMode);
    setPhotoZoom(1);
    setPhotoPan({ x: 0, y: 0 });
    setPhotoRot(0);
    setPhotoBackdrop('blur');
    setPhotoSrc(src);
  };

  const handlePhotoFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    if (!/^image\//.test(f.type)) {
      onToast('Please choose an image file');
      return;
    }
    if (f.size > 5 * 1048576) {
      onToast('That image is larger than 5 MB');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      openPhotoAdjuster(String(reader.result || ''), 'fit');
    };
    reader.onerror = () => onToast('That image could not be read');
    reader.readAsDataURL(f);
  };

  const handleSaveAdjustedPhoto = async () => {
    const img = loadedImgRef.current;
    if (!img) return;
    setSavingPhoto(true);
    try {
      const S = 400;
      const out = document.createElement('canvas');
      out.width = S;
      out.height = S;
      const ctx = out.getContext('2d');
      if (!ctx) return;
      drawAdjustedPhoto(ctx, img, S, photoMode, photoZoom, photoPan, photoRot, photoBackdrop);
      let dataUrl = out.toDataURL('image/jpeg', 0.88);
      if (dataUrl.length > 260000) dataUrl = out.toDataURL('image/jpeg', 0.78);
      if (dataUrl.length > 260000) dataUrl = out.toDataURL('image/jpeg', 0.66);
      await onUploadPhoto(dataUrl);
      setPhotoSrc(null);
      onToast('Profile picture updated');
    } catch {
      onToast('Could not export adjusted photo. Try uploading a local image.');
    } finally {
      setSavingPhoto(false);
    }
  };

  const handlePasswordSubmit = async () => {
    setPwErr('');
    if (newPw.length < 6) return setPwErr('New password needs 6 or more characters.');
    if (newPw !== confPw) return setPwErr('New passwords do not match.');
    setBusy(true);
    try {
      const res = await onChangePassword(curPw, newPw);
      if (!res.ok) {
        setPwErr(res.error || 'Could not update password.');
        return;
      }
      setCurPw('');
      setNewPw('');
      setConfPw('');
      onToast('Password updated');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="view on" id="v-prof">
      {/* Identity Banner Card */}
      <div className="pban">
        <div className="pcov pcov-optical">
          <div className="pcov-scene" aria-hidden="true" />

          <svg
            className="pcov-trails"
            viewBox="0 0 1000 300"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <g className="km-contour" fill="none" stroke="#6ca6ff" opacity=".2">
              <path d="M320 -30 Q520 90 710 35 T1080 70" />
              <path d="M332 -30 Q534 98 722 44 T1080 82" />
              <path d="M344 -30 Q548 106 734 53 T1080 94" />
              <path d="M356 -30 Q562 114 746 62 T1080 106" />
              <path d="M368 -30 Q576 122 758 71 T1080 118" />
              <path d="M380 -30 Q590 130 770 80 T1080 130" />
              <path d="M392 -30 Q604 138 782 89 T1080 142" />
              <path d="M404 -30 Q618 146 794 98 T1080 154" />
              <path d="M416 -30 Q632 154 806 107 T1080 166" />
              <path d="M428 -30 Q646 162 818 116 T1080 178" />
            </g>
            <g fill="none" stroke="#75c8ff" strokeWidth="1.4">
              <path opacity=".35" d="M-40 245 Q210 155 410 215 T1040 70" />
              <path className="km-beam" d="M-40 245 Q210 155 410 215 T1040 70" />
              <path opacity=".3" d="M-20 285 Q280 215 510 265 T1040 140" />
              <path className="km-beam km-beam2" d="M-20 285 Q280 215 510 265 T1040 140" />
            </g>
          </svg>

          <div className="pcov-sweep" aria-hidden="true" />

          <svg
            className="pcov-optical-fiber"
            viewBox="0 0 1000 300"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <g className="km-fiber-1">
              <path
                className="km-fiber-base"
                d="M-80 255 C155 190 270 268 455 208 S795 112 1080 42"
                pathLength={100}
              />
              <path
                className="km-fiber-halo"
                d="M-80 255 C155 190 270 268 455 208 S795 112 1080 42"
                pathLength={100}
              />
              <path
                className="km-fiber-tail"
                d="M-80 255 C155 190 270 268 455 208 S795 112 1080 42"
                pathLength={100}
              />
              <path
                className="km-fiber-core"
                d="M-80 255 C155 190 270 268 455 208 S795 112 1080 42"
                pathLength={100}
              />
            </g>
            <g className="km-fiber-2">
              <path
                className="km-fiber-base"
                d="M-60 198 C135 148 275 222 435 170 S765 72 1060 36"
                pathLength={100}
              />
              <path
                className="km-fiber-halo"
                d="M-60 198 C135 148 275 222 435 170 S765 72 1060 36"
                pathLength={100}
              />
              <path
                className="km-fiber-tail"
                d="M-60 198 C135 148 275 222 435 170 S765 72 1060 36"
                pathLength={100}
              />
              <path
                className="km-fiber-core"
                d="M-60 198 C135 148 275 222 435 170 S765 72 1060 36"
                pathLength={100}
              />
            </g>
            <g className="km-fiber-3">
              <path
                className="km-fiber-base"
                d="M-70 292 C190 218 320 295 545 232 S835 162 1060 110"
                pathLength={100}
              />
              <path
                className="km-fiber-halo"
                d="M-70 292 C190 218 320 295 545 232 S835 162 1060 110"
                pathLength={100}
              />
              <path
                className="km-fiber-tail"
                d="M-70 292 C190 218 320 295 545 232 S835 162 1060 110"
                pathLength={100}
              />
              <path
                className="km-fiber-core"
                d="M-70 292 C190 218 320 295 545 232 S835 162 1060 110"
                pathLength={100}
              />
            </g>
            <g className="km-fiber-4">
              <path
                className="km-fiber-base"
                d="M-40 132 C145 96 270 162 430 120 S790 52 1050 -6"
                pathLength={100}
              />
              <path
                className="km-fiber-halo"
                d="M-40 132 C145 96 270 162 430 120 S790 52 1050 -6"
                pathLength={100}
              />
              <path
                className="km-fiber-tail"
                d="M-40 132 C145 96 270 162 430 120 S790 52 1050 -6"
                pathLength={100}
              />
              <path
                className="km-fiber-core"
                d="M-40 132 C145 96 270 162 430 120 S790 52 1050 -6"
                pathLength={100}
              />
            </g>
            <g className="km-fiber-5">
              <path
                className="km-fiber-base"
                d="M440 286 Q685 182 785 210 T1060 162"
                pathLength={100}
              />
              <path
                className="km-fiber-halo"
                d="M440 286 Q685 182 785 210 T1060 162"
                pathLength={100}
              />
              <path
                className="km-fiber-tail"
                d="M440 286 Q685 182 785 210 T1060 162"
                pathLength={100}
              />
              <path
                className="km-fiber-core"
                d="M440 286 Q685 182 785 210 T1060 162"
                pathLength={100}
              />
            </g>
            <g className="km-fiber-6">
              <path
                className="km-fiber-base"
                d="M-30 225 Q220 135 390 202 T1040 52"
                pathLength={100}
              />
              <path
                className="km-fiber-halo"
                d="M-30 225 Q220 135 390 202 T1040 52"
                pathLength={100}
              />
              <path
                className="km-fiber-tail"
                d="M-30 225 Q220 135 390 202 T1040 52"
                pathLength={100}
              />
              <path
                className="km-fiber-core"
                d="M-30 225 Q220 135 390 202 T1040 52"
                pathLength={100}
              />
            </g>
          </svg>

          <div className="pcov-top-right">
            <div className="pcov-badge">KEJMIN OPS IDENTITY</div>
            <button
              type="button"
              className={`pcov-fs-btn${isFullscreen ? ' is-fs' : ''}`}
              aria-pressed={isFullscreen}
              aria-label={isFullscreen ? 'Exit full screen' : 'Enter full screen'}
              title={isFullscreen ? 'Return to normal screen' : 'Full screen mode'}
              onClick={() => void handleToggleFullscreen()}
            >
              {isFullscreen ? (
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3" />
                </svg>
              ) : (
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3" />
                </svg>
              )}
              <span>{isFullscreen ? 'Normal' : 'Full Screen'}</span>
            </button>
          </div>
        </div>
        <div className="phd">
          <div className="pav-wrap">
            <button
              type="button"
              className={`av pav2${me.photoUrl ? ' has-photo' : ''}`}
              id="pav"
              title={me.photoUrl ? 'Click to view or adjust photo' : 'Click to upload photo'}
              onClick={() => {
                if (me.photoUrl) openPhotoAdjuster(me.photoUrl, 'fit');
                else fileRef.current?.click();
              }}
            >
              {me.photoUrl ? (
                <img src={me.photoUrl} alt={me.name} className="pav2-img" />
              ) : (
                me.name[0]
              )}
            </button>
            <button
              type="button"
              className="pav-cam"
              aria-label="Upload profile photo"
              title="Upload photo"
              onClick={() => fileRef.current?.click()}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z" />
                <circle cx="12" cy="13" r="4" />
              </svg>
            </button>
          </div>

          <div className="phd-main">
            <div className="phd-info">
              <div className="phd-name-row">
                <div className="pnm" id="pnm">
                  {me.name}
                </div>
                <span className="prof-role-pill">{me.role}</span>
                {isValidIndianWhatsAppPhone(myPrivate?.whatsappPhone || myPrivate?.phone) ? (
                  <span
                    className="wa-badge-ready"
                    title={formatWhatsAppPhoneDisplay(myPrivate?.whatsappPhone || myPrivate?.phone)}
                  >
                    WA Ready
                  </span>
                ) : (
                  <span className="wa-badge-nophone">No Phone</span>
                )}
              </div>
              <div className="sub" id="prl">
                @{me.empId} · {me.location}
                {me.branch && me.branch !== 'All' ? ` · ${me.branch}` : ''}
                {me.designation ? ` · ${me.designation}` : ''}
              </div>
            </div>

            <div className="phd-right">
              <div className="pph-act">
                <button
                  className="prof-btn-soft"
                  id="pphb"
                  type="button"
                  onClick={() => fileRef.current?.click()}
                >
                  Upload photo
                </button>
                {me.photoUrl && (
                  <button
                    className="prof-btn-neutral"
                    type="button"
                    onClick={() => openPhotoAdjuster(me.photoUrl, 'fit')}
                  >
                    Adjust
                  </button>
                )}
                <button
                  className="prof-btn-danger"
                  id="pphr"
                  type="button"
                  disabled={!me.photoUrl}
                  onClick={async () => {
                    await onRemovePhoto();
                    onToast('Profile picture removed');
                  }}
                >
                  Remove
                </button>
              </div>
              <div className="prof-hint">JPG or PNG up to 5 MB · Complete photo fit or custom crop</div>
            </div>
            <input
              ref={fileRef}
              type="file"
              id="pphf"
              accept="image/*"
              style={{ display: 'none' }}
              onChange={handlePhotoFile}
            />
          </div>
        </div>
      </div>

      {/* 4 KPI Summary Cards */}
      <div className="prof-kpis" id="pst">
        <div className="prof-kpi">
          <div className="prof-kpi-top">
            <span>Stages completed</span>
            <b>{stagesCompleted}</b>
          </div>
          <div className="prof-kpi-sub">Total workflow stages closed</div>
        </div>

        <div className="prof-kpi">
          <div className="prof-kpi-top">
            <span>Total points</span>
            <b>{totalPoints}</b>
          </div>
          <div className="prof-kpi-sub">Cumulative KPI merit score</div>
        </div>

        <div className="prof-kpi">
          <div className="prof-kpi-top">
            <span>Attendance this month</span>
            <b>{myAttStats.pct}%</b>
          </div>
          <div className="prof-kpi-bar">
            <i style={{ width: `${Math.min(100, myAttStats.pct)}%` }} />
          </div>
          <div className="prof-kpi-sub">
            {myAttStats.p}/{myAttStats.w} working days present
          </div>
        </div>

        <div className="prof-kpi">
          <div className="prof-kpi-top">
            <span>Member since</span>
            <b style={{ fontSize: 20 }}>{me.joinedAt || '—'}</b>
          </div>
          <div className="prof-kpi-sub">Active KEJMIN OPS directory member</div>
        </div>
      </div>

      {/* Underline Navigation Tabs */}
      <div className="tabs prof-tabs" id="ptabs">
        <span className={tab === 'd' ? 'on' : ''} onClick={() => setTab('d')}>
          Details
        </span>
        <span className={tab === 's' ? 'on' : ''} onClick={() => setTab('s')}>
          Security
        </span>
        <span className={tab === 'a' ? 'on' : ''} onClick={() => setTab('a')}>
          Activity ({recentItems.length})
        </span>
      </div>

      {/* Two-Column Content Grid */}
      <div className="prof-grid">
        <div className="prof-main">
          {tab === 'd' && (
            <div className="glass sec" id="pt-d">
              <h3>Personal details</h3>
              <div className="fg">
                <div>
                  <label htmlFor="pid">User ID (locked)</label>
                  <input id="pid" disabled value={me.empId} />
                </div>
                <div>
                  <label htmlFor="pn">Full name</label>
                  <input id="pn" value={name} onChange={(e) => setName(e.target.value)} />
                </div>
                <div>
                  <div className="wa-field-label-row">
                    <label htmlFor="pph">Phone (WhatsApp)</label>
                    {phone.trim() ? (
                      isValidIndianWhatsAppPhone(phone) ? (
                        <span className="wa-badge-ready">
                          WA Ready · {normalizeIndianPhone(phone)}
                        </span>
                      ) : (
                        <span className="wa-badge-nophone">Enter 10-digit Indian mobile</span>
                      )
                    ) : (
                      <span className="wa-badge-nophone">No Phone</span>
                    )}
                  </div>
                  <input
                    id="pph"
                    type="tel"
                    placeholder="e.g. 98765 43210 or +91-9876543210"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="pds">Designation</label>
                  <input
                    id="pds"
                    placeholder="e.g. Operations Lead"
                    value={designation}
                    onChange={(e) => setDesignation(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="pbr">Branch (set by admin)</label>
                  <input id="pbr" disabled value={me.branch || 'All'} />
                </div>
                <div>
                  <label htmlFor="plo">Location (set by admin)</label>
                  <input id="plo" disabled value={me.location} />
                </div>
              </div>
              <div style={{ marginTop: 18 }}>
                <button
                  className="btn"
                  id="psv"
                  type="button"
                  disabled={busy}
                  onClick={() => void handleSaveDetails()}
                >
                  {busy ? 'Saving...' : 'Save changes'}
                </button>
              </div>
            </div>
          )}

          {tab === 's' && (
            <div className="glass sec" id="pt-s">
              <h3>Change password</h3>
              <div className="sub" style={{ marginBottom: 10 }}>
                Use at least 6 characters. Mix upper and lower case, numbers and symbols for a stronger password.
              </div>
              <label htmlFor="pc0">Current password</label>
              <input
                type="password"
                id="pc0"
                value={curPw}
                onChange={(e) => setCurPw(e.target.value)}
              />
              <label htmlFor="pc1">New password</label>
              <input
                type="password"
                id="pc1"
                value={newPw}
                onChange={(e) => setNewPw(e.target.value)}
              />
              <div className="bar" style={{ marginTop: 8 }}>
                <i
                  style={{
                    animation: 'none',
                    width: `${pwStrength * 25}%`,
                    background: pwBarColor,
                  }}
                />
              </div>
              <label htmlFor="pc2">Confirm new password</label>
              <input
                type="password"
                id="pc2"
                value={confPw}
                onChange={(e) => setConfPw(e.target.value)}
              />
              <div id="pmsg">{pwErr && <div className="er">{pwErr}</div>}</div>
              <div style={{ marginTop: 16 }}>
                <button
                  className="btn"
                  id="ppw"
                  type="button"
                  disabled={busy}
                  onClick={() => void handlePasswordSubmit()}
                >
                  {busy ? 'Updating...' : 'Update password'}
                </button>
              </div>
            </div>
          )}

          {tab === 'a' && (
            <div className="glass sec" id="pt-a">
              <h3>Recent activity</h3>
              <div id="pact">
                {recentItems.length ? (
                  <div className="tl">
                    {recentItems.map(([d, text], idx) => (
                      <div key={idx} className="d">
                        <b>{text}</b>
                        <div className="sub">{d}</div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="sub">No activity recorded yet.</div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Right Info Cards Column (<section> avoids global fixed aside rule) */}
        <section className="prof-aside" aria-label="Account summary">
          <div className="glass sec prof-side-card">
            <h3>Compliance &amp; Role</h3>
            <div className="prof-kv">
              <div>
                <span>Assigned Role</span>
                <b>{me.role}</b>
              </div>
              <div>
                <span>Directory Status</span>
                <b style={{ color: me.active ? '#059669' : 'var(--red)' }}>
                  {me.active ? 'Active' : 'Inactive'}
                </b>
              </div>
              <div>
                <span>Monthly Hours Logged</span>
                <b>{myAttStats.h}h (OT {myAttStats.ot}h)</b>
              </div>
              <div>
                <span>Shift Window</span>
                <b>
                  {settings.st} – {settings.en}
                </b>
              </div>
            </div>
          </div>

          <div className="glass sec prof-side-card">
            <h3>Assigned Center</h3>
            <div className="prof-kv">
              <div>
                <span>Location</span>
                <b>{me.location || 'All'}</b>
              </div>
              <div>
                <span>Branch</span>
                <b>{me.branch || 'All'}</b>
              </div>
              <div>
                <span>User ID</span>
                <code>@{me.empId}</code>
              </div>
              <div>
                <span>Late / Absent (Month)</span>
                <b>
                  {myAttStats.l} late · {myAttStats.ab} absent
                </b>
              </div>
            </div>
          </div>
        </section>
      </div>

      {/* Interactive Photo Adjust & Fit Complete Modal */}
      {photoSrc &&
        createPortal(
          <div
            className="ov"
            role="dialog"
            aria-modal="true"
            aria-label="Adjust profile photo"
            onClick={(e) => {
              if (e.target === e.currentTarget && !savingPhoto) setPhotoSrc(null);
            }}
          >
            <div className="md prof-crop-md">
              <div className="prof-crop-hd">
                <div>
                  <h3>Adjust Profile Photo</h3>
                  <div className="sub">Show the complete photo or zoom and drag to reframe.</div>
                </div>
                <button
                  type="button"
                  className="usr-md-close"
                  aria-label="Close photo adjuster"
                  disabled={savingPhoto}
                  onClick={() => setPhotoSrc(null)}
                >
                  ×
                </button>
              </div>

              <div className="prof-crop-modes" role="tablist" aria-label="Photo framing mode">
                <button
                  type="button"
                  role="tab"
                  aria-selected={photoMode === 'fit'}
                  className={photoMode === 'fit' ? 'on' : ''}
                  onClick={() => {
                    setPhotoMode('fit');
                    setPhotoZoom(1);
                    setPhotoPan({ x: 0, y: 0 });
                  }}
                >
                  Fit Complete Photo
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={photoMode === 'crop'}
                  className={photoMode === 'crop' ? 'on' : ''}
                  onClick={() => setPhotoMode('crop')}
                >
                  Zoom &amp; Reposition
                </button>
              </div>

              <div className="prof-crop-body">
                <div
                  className={`prof-crop-stage${photoMode === 'crop' ? ' draggable' : ''}`}
                  onPointerDown={(e) => {
                    if (photoMode !== 'crop') return;
                    e.currentTarget.setPointerCapture(e.pointerId);
                    dragRef.current = {
                      x: e.clientX,
                      y: e.clientY,
                      startPanX: photoPan.x,
                      startPanY: photoPan.y,
                    };
                  }}
                  onPointerMove={(e) => {
                    if (!dragRef.current || photoMode !== 'crop') return;
                    const dx = e.clientX - dragRef.current.x;
                    const dy = e.clientY - dragRef.current.y;
                    setPhotoPan({
                      x: dragRef.current.startPanX + dx,
                      y: dragRef.current.startPanY + dy,
                    });
                  }}
                  onPointerUp={() => {
                    dragRef.current = null;
                  }}
                  onPointerCancel={() => {
                    dragRef.current = null;
                  }}
                >
                  <canvas ref={canvasRef} width={280} height={280} />
                  {photoMode === 'crop' && (
                    <span className="prof-crop-hint">Drag photo to frame</span>
                  )}
                </div>

                <div className="prof-crop-ctrls">
                  {photoMode === 'fit' ? (
                    <div className="prof-crop-grp">
                      <label>Frame Background</label>
                      <div className="prof-bg-picks">
                        <button
                          type="button"
                          className={photoBackdrop === 'blur' ? 'on' : ''}
                          onClick={() => setPhotoBackdrop('blur')}
                        >
                          Soft Blur
                        </button>
                        <button
                          type="button"
                          className={photoBackdrop === 'light' ? 'on' : ''}
                          onClick={() => setPhotoBackdrop('light')}
                        >
                          Light
                        </button>
                        <button
                          type="button"
                          className={photoBackdrop === 'dark' ? 'on' : ''}
                          onClick={() => setPhotoBackdrop('dark')}
                        >
                          Dark
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="prof-crop-grp">
                      <div className="prof-zoom-hd">
                        <label htmlFor="prof-zoom-range">Zoom</label>
                        <span>{photoZoom.toFixed(1)}×</span>
                      </div>
                      <input
                        id="prof-zoom-range"
                        type="range"
                        min={1}
                        max={3}
                        step={0.05}
                        value={photoZoom}
                        onChange={(e) => setPhotoZoom(Number(e.target.value))}
                      />
                    </div>
                  )}

                  <div className="prof-crop-tools">
                    <button
                      type="button"
                      className="btn g"
                      onClick={() => setPhotoRot((r) => (r + 90) % 360)}
                    >
                      Rotate 90°
                    </button>
                    <button
                      type="button"
                      className="btn g"
                      onClick={() => {
                        setPhotoZoom(1);
                        setPhotoPan({ x: 0, y: 0 });
                        setPhotoRot(0);
                      }}
                    >
                      Reset
                    </button>
                    <button
                      type="button"
                      className="btn g"
                      onClick={() => fileRef.current?.click()}
                    >
                      Choose Another
                    </button>
                  </div>
                </div>
              </div>

              <div className="prof-crop-foot">
                <button
                  type="button"
                  className="btn g"
                  disabled={savingPhoto}
                  onClick={() => setPhotoSrc(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={savingPhoto || !photoImgReady}
                  onClick={() => void handleSaveAdjustedPhoto()}
                >
                  {savingPhoto ? 'Saving...' : 'Save photo'}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};
