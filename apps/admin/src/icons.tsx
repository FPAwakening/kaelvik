import type { CSSProperties, ReactNode } from "react";

export type IconName =
  | "overview"
  | "members"
  | "teams"
  | "roles"
  | "projects"
  | "procedures"
  | "approvals"
  | "audit"
  | "models"
  | "usage"
  | "runner"
  | "tickets"
  | "reviews"
  | "knowledge"
  | "search"
  | "sun"
  | "moon"
  | "globe"
  | "shield"
  | "key"
  | "lock"
  | "user"
  | "plus"
  | "check"
  | "logout"
  | "sidebar"
  | "spark"
  | "device"
  | "alert";

const PATHS: Record<IconName, ReactNode> = {
  overview: (
    <>
      <rect x="3" y="3" width="7.5" height="7.5" rx="1.8" />
      <rect x="13.5" y="3" width="7.5" height="4.8" rx="1.6" />
      <rect x="13.5" y="10.8" width="7.5" height="10.2" rx="1.8" />
      <rect x="3" y="13.5" width="7.5" height="7.5" rx="1.8" />
    </>
  ),
  members: (
    <>
      <circle cx="9" cy="7.5" r="3.2" />
      <path d="M3.2 19.2c0-3.1 2.6-5.4 5.8-5.4s5.8 2.3 5.8 5.4" />
      <circle cx="16.8" cy="8.5" r="2.4" />
      <path d="M16.5 14c2.4.2 4.3 2 4.3 4.6" />
    </>
  ),
  teams: (
    <>
      <rect x="3" y="3.5" width="7.5" height="6" rx="1.5" />
      <rect x="13.5" y="3.5" width="7.5" height="6" rx="1.5" />
      <rect x="8.2" y="14.5" width="7.6" height="6" rx="1.5" />
      <path d="M6.8 9.5v2.5h10.4V9.5M12 12v2.5" />
    </>
  ),
  roles: (
    <>
      <path d="M12 2.8 4.5 6v5.4c0 5 3.2 8.7 7.5 9.8 4.3-1.1 7.5-4.8 7.5-9.8V6L12 2.8Z" />
      <path d="m9.2 12 2 2 3.8-3.8" />
    </>
  ),
  projects: (
    <>
      <path d="M3.5 6.5A2 2 0 0 1 5.5 4.5h4l2 2.2h7a2 2 0 0 1 2 2v8.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V6.5Z" />
      <path d="M8.5 13h7" />
    </>
  ),
  procedures: (
    <>
      <path d="M6 4.5h12a1.5 1.5 0 0 1 1.5 1.5v12A1.5 1.5 0 0 1 18 19.5H6A1.5 1.5 0 0 1 4.5 18V6A1.5 1.5 0 0 1 6 4.5Z" />
      <path d="M8.5 9h7M8.5 12.5h7M8.5 16h4.5" />
    </>
  ),
  approvals: (
    <>
      <circle cx="12" cy="12" r="8.8" />
      <path d="m8.6 12.2 2.3 2.3 4.6-4.8" />
    </>
  ),
  audit: (
    <>
      <path d="M4.5 6.5h15M4.5 12h15M4.5 17.5h10" />
      <circle cx="18" cy="17.5" r="2.2" />
    </>
  ),
  models: (
    <>
      <rect x="5" y="5" width="14" height="14" rx="2.5" />
      <rect x="9" y="9" width="6" height="6" rx="1" />
      <path d="M9 2.5V5M15 2.5V5M9 19v2.5M15 19v2.5M2.5 9H5M2.5 15H5M19 9h2.5M19 15h2.5" />
    </>
  ),
  usage: (
    <>
      <path d="M4 19.5h16" />
      <rect x="6" y="11" width="2.8" height="8.5" rx="0.8" />
      <rect x="10.6" y="6.5" width="2.8" height="13" rx="0.8" />
      <rect x="15.2" y="9" width="2.8" height="10.5" rx="0.8" />
    </>
  ),
  runner: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.2" />
      <path d="m8 10 2.8 2.5L8 15M12.8 15H16" />
    </>
  ),
  tickets: (
    <>
      <path d="M4 7.5A1.8 1.8 0 0 1 5.8 5.7h12.4A1.8 1.8 0 0 1 20 7.5v2.4a2.1 2.1 0 0 0 0 4.2v2.4a1.8 1.8 0 0 1-1.8 1.8H5.8A1.8 1.8 0 0 1 4 16.5v-2.4a2.1 2.1 0 0 0 0-4.2V7.5Z" />
      <path d="M9.5 9.5h5M9.5 14.5h3.5" />
    </>
  ),
  reviews: (
    <>
      <circle cx="7" cy="6.5" r="2.2" />
      <circle cx="7" cy="17.5" r="2.2" />
      <circle cx="17" cy="12" r="2.2" />
      <path d="M7 8.7v6.6M9.2 6.5h3.3a4.5 4.5 0 0 1 4.5 3.3" />
    </>
  ),
  knowledge: (
    <>
      <path d="M5 4.5h11.5A2.5 2.5 0 0 1 19 7v12.5H6.8A1.8 1.8 0 0 1 5 17.7V4.5Z" />
      <path d="M5 16.5h14M8.5 8.5h6.5M8.5 12h4.5" />
    </>
  ),
  search: (
    <>
      <circle cx="10.8" cy="10.8" r="6.3" />
      <path d="m15.6 15.6 4.2 4.2" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.8v2.1M12 19.1v2.1M4.9 4.9l1.5 1.5M17.6 17.6l1.5 1.5M2.8 12h2.1M19.1 12h2.1M4.9 19.1l1.5-1.5M17.6 6.4l1.5-1.5" />
    </>
  ),
  moon: <path d="M19.5 14.5A7.8 7.8 0 0 1 9.5 4.5a7.9 7.9 0 1 0 10 10Z" />,
  globe: (
    <>
      <circle cx="12" cy="12" r="8.8" />
      <path d="M3.5 12h17M12 3.2c2.5 2.4 3.8 5.5 3.8 8.8s-1.3 6.4-3.8 8.8c-2.5-2.4-3.8-5.5-3.8-8.8S9.5 5.6 12 3.2Z" />
    </>
  ),
  shield: <path d="M12 2.8 4.5 6v5.4c0 5 3.2 8.7 7.5 9.8 4.3-1.1 7.5-4.8 7.5-9.8V6L12 2.8Z" />,
  key: (
    <>
      <circle cx="8.5" cy="14.5" r="4.2" />
      <path d="m11.6 11.4 7.6-7.6M16 7l2.5 2.5M13.8 9.2l2 2" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="10.5" width="14" height="9.5" rx="2" />
      <path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" />
    </>
  ),
  user: (
    <>
      <circle cx="12" cy="8" r="3.6" />
      <path d="M4.8 19.6c0-3.6 3.2-6.2 7.2-6.2s7.2 2.6 7.2 6.2" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  check: <path d="m5.5 12.5 4.2 4.2L18.5 7.8" />,
  logout: (
    <>
      <path d="M9.5 4.5H6.2A1.8 1.8 0 0 0 4.4 6.3v11.4a1.8 1.8 0 0 0 1.8 1.8h3.3" />
      <path d="M15.5 8.2 19.6 12l-4.1 3.8M9.5 12h10" />
    </>
  ),
  sidebar: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.2" />
      <path d="M9 4.5v15" />
    </>
  ),
  spark: <path d="m12 3 2.2 6.2L20.5 12l-6.3 2.8L12 21l-2.2-6.2L3.5 12l6.3-2.8L12 3Z" />,
  device: (
    <>
      <rect x="4" y="4.5" width="16" height="11.5" rx="1.8" />
      <path d="M2.5 19h19" />
    </>
  ),
  alert: (
    <>
      <path d="M12 4 3.2 19h17.6L12 4Z" />
      <path d="M12 10v4M12 16.8h.01" />
    </>
  ),
};

export function Icon({
  name,
  size = 16,
  style,
}: {
  name: IconName;
  size?: number;
  style?: CSSProperties;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0, display: "inline-block", verticalAlign: "middle", ...style }}
    >
      {PATHS[name]}
    </svg>
  );
}

/** Kaelvik geometric prism-shield brand mark. */
export function BrandLogo({ size = 28 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <defs>
        <linearGradient
          id="kv-brand-g"
          x1="0"
          y1="0"
          x2="32"
          y2="32"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#4F6EF7" />
          <stop offset="55%" stopColor="#3554D1" />
          <stop offset="100%" stopColor="#1E3A8A" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="9" fill="url(#kv-brand-g)" />
      <path
        d="M16 6.2 8.6 9.6v6c0 5.3 3.3 9.2 7.4 10.4 4.1-1.2 7.4-5.1 7.4-10.4v-6L16 6.2Z"
        stroke="rgba(255,255,255,0.92)"
        strokeWidth="1.7"
        fill="rgba(255,255,255,0.08)"
      />
      <path
        d="M13.2 12v8M13.2 16l4.6-4M14.8 14.8l3.4 5.2"
        stroke="#FFFFFF"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
