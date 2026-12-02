import React from 'react';

export const StrataArt: React.FC = () => (
  <div className="art" aria-hidden="true">
    <svg
      viewBox="0 0 800 400"
      preserveAspectRatio="xMidYMax slice"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        className="b"
        style={{ ['--i' as string]: 0 }}
        d="M0 170C130 140 270 205 410 172S680 138 800 168V400H0Z"
        fill="#2563EB"
        fillOpacity="0.22"
      />
      <path
        className="b"
        style={{ ['--i' as string]: 1 }}
        d="M0 225C140 195 290 255 430 224S690 192 800 222V400H0Z"
        fill="#1D4ED8"
        fillOpacity="0.28"
      />
      <path
        className="b"
        style={{ ['--i' as string]: 2 }}
        d="M0 275C150 250 300 305 450 277S700 248 800 274V400H0Z"
        fill="#1E3A8A"
        fillOpacity="0.35"
      />
      <path
        className="b"
        style={{ ['--i' as string]: 3 }}
        d="M0 325C160 305 310 350 460 328S710 305 800 326V400H0Z"
        fill="#0A1E5E"
        fillOpacity="0.45"
      />
      <path
        className="vein"
        d="M-20 128C160 80 340 164 520 122S710 74 820 108"
        fill="none"
        stroke="#60A5FA"
        strokeOpacity="0.3"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      <path
        className="vein v2"
        d="M-10 238C130 208 280 268 430 236S690 204 810 232"
        fill="none"
        stroke="#3B82F6"
        strokeOpacity="0.38"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  </div>
);
