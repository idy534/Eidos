import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement>;

const lucideProps: IconProps = {
  viewBox: "0 0 24 24",
  width: 16,
  height: 16,
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": "true",
};

export function CompanionOrb({
  size = "md",
  busy = false,
  className = "",
}: {
  size?: "xs" | "md" | "lg";
  busy?: boolean;
  className?: string;
}) {
  return (
    <span
      className={`personal-orb personal-orb--${size}${busy ? " is-busy" : ""}${className ? ` ${className}` : ""}`}
      aria-hidden="true"
    />
  );
}

/** Lucide `shield` */
export function ShieldIcon(props: IconProps) {
  return (
    <svg {...lucideProps} {...props}>
      <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
    </svg>
  );
}

/** Lucide `activity` — crisp pulse waveform for Activities ("活动") */
export function ActivityIcon(props: IconProps) {
  return (
    <svg {...lucideProps} {...props}>
      <path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2" />
    </svg>
  );
}

/** Lucide `file-text` */
export function FileTextIcon(props: IconProps) {
  return (
    <svg {...lucideProps} {...props}>
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
      <path d="M10 9H8" />
      <path d="M16 13H8" />
      <path d="M16 17H8" />
    </svg>
  );
}

/** Lucide `list-filter` */
export function ListFilterIcon(props: IconProps) {
  return (
    <svg {...lucideProps} {...props}>
      <path d="M3 6h18" />
      <path d="M7 12h10" />
      <path d="M10 18h4" />
    </svg>
  );
}

/** Lucide `clock` */
export function ClockIcon(props: IconProps) {
  return (
    <svg {...lucideProps} {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

/** Lucide `reply` */
export function ReplyIcon(props: IconProps) {
  return (
    <svg {...lucideProps} {...props}>
      <path d="M9 14 4 9l5-5" />
      <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
    </svg>
  );
}

/** Lucide `quote` / excerpt */
export function ExcerptIcon(props: IconProps) {
  return (
    <svg {...lucideProps} {...props}>
      <path d="M4 6h16" />
      <path d="M4 12h10" />
      <path d="M4 18h12" />
      <path d="m17 14 3 3-3 3" />
    </svg>
  );
}

/** Lucide `square` stop */
export function StopSquareIcon(props: IconProps) {
  return (
    <svg {...lucideProps} {...props}>
      <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** Lucide `check` */
export function CheckTinyIcon(props: IconProps) {
  return (
    <svg {...lucideProps} strokeWidth={2.5} {...props}>
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

/** Lucide `chevron-right` */
export function ChevronRightTinyIcon(props: IconProps) {
  return (
    <svg {...lucideProps} strokeWidth={2} {...props}>
      <path d="m9 18 6-6-6-6" />
    </svg>
  );
}

/** Lucide `arrow-down` */
export function ArrowDownIcon(props: IconProps) {
  return (
    <svg {...lucideProps} strokeWidth={2} {...props}>
      <path d="M12 5v14" />
      <path d="m19 12-7 7-7-7" />
    </svg>
  );
}

/** Lucide `terminal` */
export function TerminalIcon(props: IconProps) {
  return (
    <svg {...lucideProps} {...props}>
      <polyline points="4 17 10 11 4 5" />
      <line x1="12" y1="19" x2="20" y2="19" />
    </svg>
  );
}

/** Lucide `globe` */
export function GlobeIcon(props: IconProps) {
  return (
    <svg {...lucideProps} {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M3.6 9h16.8" />
      <path d="M3.6 15h16.8" />
      <path d="M12 3a14 14 0 0 0 0 18" />
      <path d="M12 3a14 14 0 0 1 0 18" />
    </svg>
  );
}

/** Lucide `key-round` */
export function KeyIcon(props: IconProps) {
  return (
    <svg {...lucideProps} {...props}>
      <circle cx="7.5" cy="15.5" r="4.5" />
      <path d="m21 2-9.6 9.6" />
      <path d="m15.5 7.5 3 3L22 7l-3-3" />
    </svg>
  );
}

/** Lucide `check-circle-2` */
export function CheckCircleIcon(props: IconProps) {
  return (
    <svg {...lucideProps} {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

/** Lucide `sparkles` */
export function SparkIcon(props: IconProps) {
  return (
    <svg {...lucideProps} {...props}>
      <path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" />
    </svg>
  );
}
