import React from 'react';

interface LoadingScreenProps {
  message?: string;
}

export const LoadingScreen: React.FC<LoadingScreenProps> = ({
  message = 'Loading your workspace...',
}) => {
  return (
    <div className="km-loader km-loader-optical" role="status" aria-live="polite" aria-label={message}>
      {/* Optical mining scene backdrop */}
      <div className="km-loader-scene" aria-hidden="true" />
      <div className="km-loader-scrim" aria-hidden="true" />

      {/* Topographic contour ripples & cyan beam trails */}
      <svg
        className="km-loader-trails"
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

      {/* Diagonal optical sweep */}
      <div className="km-loader-sweep" aria-hidden="true" />

      {/* 6-strand glowing optical fiber light */}
      <svg
        className="km-loader-fiber"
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

      {/* Main centered optical splash stage */}
      <div className="km-loader-stage">
        <div className="km-loader-emblem" aria-hidden="true">
          <div className="km-loader-aura" />

          {/* Optical cyan orbit rings */}
          <svg className="km-loader-orbit" viewBox="0 0 180 180" xmlns="http://www.w3.org/2000/svg">
            <defs>
              <linearGradient id="kmOpticalOrbitGrad" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor="#eaffff" stopOpacity="1" />
                <stop offset="45%" stopColor="#42caff" stopOpacity="0.95" />
                <stop offset="80%" stopColor="#168dff" stopOpacity="0.45" />
                <stop offset="100%" stopColor="#168dff" stopOpacity="0" />
              </linearGradient>
            </defs>
            <circle
              cx="90"
              cy="90"
              r="84"
              fill="none"
              stroke="rgba(117, 200, 255, 0.2)"
              strokeWidth="1.4"
            />
            <circle
              className="km-orbit-arc"
              cx="90"
              cy="90"
              r="84"
              fill="none"
              stroke="url(#kmOpticalOrbitGrad)"
              strokeWidth="3.2"
              strokeLinecap="round"
              strokeDasharray="138 390"
            />
            <circle
              className="km-orbit-inner"
              cx="90"
              cy="90"
              r="72"
              fill="none"
              stroke="rgba(145, 181, 255, 0.24)"
              strokeWidth="1"
              strokeDasharray="4 10"
            />
          </svg>

          <div className="km-loader-logo-ring">
            <img src="/assets/kmpl-logo.png" alt="" className="km-loader-logo" />
          </div>
        </div>

        <div className="km-loader-brand">
          <h1 className="km-loader-title">
            KEJMIN <span>OPS</span>
          </h1>
          <div className="km-loader-org">KEJ Minerals Private Limited</div>
        </div>

        <div className="km-loader-progress-wrap">
          <div className="km-loader-track" aria-hidden="true">
            <div className="km-loader-bar" />
          </div>
          <div className="km-loader-msg">
            <i className="km-loader-dot" aria-hidden="true" />
            <span>{message}</span>
          </div>
        </div>
      </div>
    </div>
  );
};
