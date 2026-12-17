import type { SVGProps } from "react";

type P = SVGProps<SVGSVGElement>;

const base = {
  width: 24,
  height: 24,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.7,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

export function HeartIcon({ filled, ...p }: P & { filled?: boolean }) {
  return (
    <svg {...base} {...p} fill={filled ? "currentColor" : "none"}>
      <path d="M12 20.3s-7.6-4.6-9.4-9.3C1.4 7.6 3.4 4.4 6.8 4.2c2-.1 3.6 1 5.2 2.9 1.6-1.9 3.2-3 5.2-2.9 3.4.2 5.4 3.4 4.2 6.8-1.8 4.7-9.4 9.3-9.4 9.3Z" />
    </svg>
  );
}

export function PlayIcon(p: P) {
  return (
    <svg {...base} {...p} fill="currentColor" stroke="none">
      <path d="M8.2 5.3c0-.9 1-1.5 1.8-1l9.3 5.9c.8.5.8 1.6 0 2.1L10 18.6c-.8.5-1.8 0-1.8-1V5.3Z" />
    </svg>
  );
}

export function PauseIcon(p: P) {
  return (
    <svg {...base} {...p} fill="currentColor" stroke="none">
      <rect x="6.5" y="5" width="4" height="14" rx="1.3" />
      <rect x="13.5" y="5" width="4" height="14" rx="1.3" />
    </svg>
  );
}

export function BackIcon(p: P) {
  return (
    <svg {...base} {...p}>
      <path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3" />
      <path d="M4.5 4.5v3.7h3.7" />
      <text x="12" y="15.4" textAnchor="middle" fontSize="7.2" fontWeight="700" fill="currentColor" stroke="none">
        10
      </text>
    </svg>
  );
}

export function ForwardIcon(p: P) {
  return (
    <svg {...base} {...p}>
      <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" />
      <path d="M19.5 4.5v3.7h-3.7" />
      <text x="12" y="15.4" textAnchor="middle" fontSize="7.2" fontWeight="700" fill="currentColor" stroke="none">
        10
      </text>
    </svg>
  );
}

export function SendIcon(p: P) {
  return (
    <svg {...base} {...p}>
      <path d="M4 12 20 4l-4.5 16-3.2-6.3L4 12Z" />
      <path d="m12.3 13.7 3.4-3.4" />
    </svg>
  );
}

export function LinkIcon(p: P) {
  return (
    <svg {...base} {...p}>
      <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" />
      <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />
    </svg>
  );
}

export function LogoutIcon(p: P) {
  return (
    <svg {...base} {...p}>
      <path d="M14 4h3.5A2.5 2.5 0 0 1 20 6.5v11a2.5 2.5 0 0 1-2.5 2.5H14" />
      <path d="M10 8 6 12l4 4" />
      <path d="M6 12h9" />
    </svg>
  );
}

export function CloseIcon(p: P) {
  return (
    <svg {...base} {...p}>
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}

export function RetryIcon(p: P) {
  return (
    <svg {...base} {...p}>
      <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" />
      <path d="M19.5 4.5v3.7h-3.7" />
    </svg>
  );
}
