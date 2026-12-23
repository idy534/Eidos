import { useEffect, useId, useRef, useState, type SVGProps } from "react";
import { t } from "../../../../shared/i18n/index.js";

type IconProps = SVGProps<SVGSVGElement>;

export type CompanionMood =
  | "idle"
  | "listening"
  | "thinking"
  | "working"
  | "approval"
  | "success"
  | "error"
  | "sleep";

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

const EIDO_BODY_PATH =
  "M 64 34 C 96 28, 138 30, 155 48 C 170 64, 172 95, 168 124 C 166 138, 156 150, 142 159 C 128 168, 114 170, 92 170 C 56 170, 34 154, 32 116 C 30 74, 38 39, 64 34 Z";

function renderEidoFace(mood: CompanionMood, compact: boolean) {
  if (mood === "thinking") {
    return (
      <>
        <g className="eido-blink-wrap">
          <ellipse cx="79" cy="91" rx="7.2" ry="9.5" fill="var(--eido-eye)" />
          <ellipse cx="119" cy="90" rx="7.2" ry="9.5" fill="var(--eido-eye)" />
          <circle cx="77" cy="87" r="2.4" fill="var(--eido-eye-glint)" />
          <circle cx="117" cy="86" r="2.4" fill="var(--eido-eye-glint)" />
        </g>
        {!compact && <circle cx="99" cy="110" r="2.3" fill="var(--eido-eye)" opacity="0.55" />}
      </>
    );
  }
  if (mood === "working") {
    return (
      <>
        <g className="eido-blink-wrap">
          <rect x="70" y="90" width="15" height="12" rx="6" fill="var(--eido-eye)" />
          <rect x="111" y="90" width="15" height="12" rx="6" fill="var(--eido-eye)" />
          <circle cx="74.5" cy="93.5" r="2.2" fill="var(--eido-eye-glint)" />
          <circle cx="115.5" cy="93.5" r="2.2" fill="var(--eido-eye-glint)" />
        </g>
        {!compact && (
          <path
            d="M 92 110 Q 98 113 104 110"
            fill="none"
            stroke="var(--eido-eye)"
            strokeWidth="2.5"
            strokeLinecap="round"
            opacity="0.65"
          />
        )}
      </>
    );
  }
  if (mood === "approval") {
    return (
      <>
        <g className="eido-blink-wrap">
          <ellipse cx="78" cy="97" rx="8.4" ry="11.2" fill="var(--eido-eye)" />
          <ellipse cx="118" cy="97" rx="8.4" ry="11.2" fill="var(--eido-eye)" />
          <circle cx="75" cy="92.5" r="3" fill="var(--eido-eye-glint)" />
          <circle cx="115" cy="92.5" r="3" fill="var(--eido-eye-glint)" />
          {!compact && (
            <>
              <circle cx="81" cy="100.5" r="1.3" fill="var(--eido-eye-glint)" opacity="0.7" />
              <circle cx="121" cy="100.5" r="1.3" fill="var(--eido-eye-glint)" opacity="0.7" />
            </>
          )}
        </g>
        {!compact && (
          <path
            d="M 94 112 Q 98 115 102 112"
            fill="none"
            stroke="var(--eido-eye)"
            strokeWidth="2.3"
            strokeLinecap="round"
            opacity="0.65"
          />
        )}
      </>
    );
  }
  if (mood === "success") {
    return (
      <>
        <path
          d="M 69 98 Q 78 86 87 98"
          fill="none"
          stroke="var(--eido-eye)"
          strokeWidth={compact ? "6" : "4.2"}
          strokeLinecap="round"
        />
        <path
          d="M 109 98 Q 118 86 127 98"
          fill="none"
          stroke="var(--eido-eye)"
          strokeWidth={compact ? "6" : "4.2"}
          strokeLinecap="round"
        />
        {!compact && (
          <path
            d="M 91 108 Q 98 116 105 108"
            fill="none"
            stroke="var(--eido-eye)"
            strokeWidth="2.8"
            strokeLinecap="round"
            opacity="0.88"
          />
        )}
      </>
    );
  }
  if (mood === "error") {
    return (
      <>
        <ellipse cx="78" cy="98" rx="8.8" ry="9.8" fill="var(--eido-eye)" />
        <ellipse cx="118" cy="96" rx="6.2" ry="7.4" fill="var(--eido-eye)" />
        <circle cx="75.5" cy="94" r="2.4" fill="var(--eido-eye-glint)" />
        <circle cx="116" cy="93.5" r="1.8" fill="var(--eido-eye-glint)" />
        {!compact && (
          <path
            d="M 93 113 Q 98 109 103 113"
            fill="none"
            stroke="var(--eido-eye)"
            strokeWidth="2.4"
            strokeLinecap="round"
            opacity="0.75"
          />
        )}
      </>
    );
  }
  if (mood === "sleep") {
    return (
      <>
        <path
          d="M 70 100 Q 78 105 86 100"
          fill="none"
          stroke="var(--eido-eye)"
          strokeWidth={compact ? "5" : "3.4"}
          strokeLinecap="round"
          opacity="0.75"
        />
        <path
          d="M 110 100 Q 118 105 126 100"
          fill="none"
          stroke="var(--eido-eye)"
          strokeWidth={compact ? "5" : "3.4"}
          strokeLinecap="round"
          opacity="0.75"
        />
      </>
    );
  }

  const rx = compact ? 9.2 : mood === "listening" ? 8.2 : 7.6;
  const ry = compact ? 11.4 : mood === "listening" ? 11.2 : 10.2;
  return (
    <>
      <g className="eido-blink-wrap">
        <ellipse cx="78" cy="96" rx={rx} ry={ry} fill="var(--eido-eye)" />
        <ellipse cx="118" cy="96" rx={rx} ry={ry} fill="var(--eido-eye)" />
        <circle cx="75.2" cy="91.5" r={compact ? 3 : 2.6} fill="var(--eido-eye-glint)" opacity="0.95" />
        <circle cx="115.2" cy="91.5" r={compact ? 3 : 2.6} fill="var(--eido-eye-glint)" opacity="0.95" />
        {!compact && (
          <>
            <circle cx="80.5" cy="99.5" r="1.1" fill="var(--eido-eye-glint)" opacity="0.55" />
            <circle cx="120.5" cy="99.5" r="1.1" fill="var(--eido-eye-glint)" opacity="0.55" />
          </>
        )}
      </g>
      {!compact && (
        <path
          d="M 93 110 Q 98 114.5 103 110"
          fill="none"
          stroke="var(--eido-eye)"
          strokeWidth="2.4"
          strokeLinecap="round"
          opacity="0.44"
        />
      )}
    </>
  );
}

function renderEidoAccessory(mood: CompanionMood, compact: boolean) {
  if (compact) return null;
  if (mood === "thinking") {
    return (
      <g className="eido-orbit-group">
        <circle cx="100" cy="18" r="6" fill="var(--accent)" opacity="0.92" />
        <circle cx="176" cy="98" r="4.2" fill="var(--accent)" opacity="0.6" />
        <circle cx="26" cy="112" r="3.4" fill="var(--accent)" opacity="0.4" />
      </g>
    );
  }
  if (mood === "approval") {
    return (
      <g>
        <circle cx="164" cy="46" r="11" fill="var(--status-warning)" opacity="0.22" />
        <circle cx="164" cy="46" r="6.2" fill="var(--status-warning)" />
        <circle cx="162" cy="44" r="1.8" fill="var(--eido-eye-glint)" opacity="0.9" />
      </g>
    );
  }
  if (mood === "success") {
    return (
      <g fill="var(--accent)">
        <path
          d="M 164 38 L 166.5 44.5 L 173 47 L 166.5 49.5 L 164 56 L 161.5 49.5 L 155 47 L 161.5 44.5 Z"
          opacity="0.95"
        />
        <circle cx="38" cy="52" r="4" opacity="0.65" />
      </g>
    );
  }
  if (mood === "working") {
    return (
      <g fill="var(--accent)">
        <rect x="158" y="48" width="16" height="5.5" rx="2.75" opacity="0.9" />
        <rect x="162" y="59" width="12" height="5.5" rx="2.75" opacity="0.55" />
      </g>
    );
  }
  if (mood === "error") {
    return (
      <g>
        <circle cx="162" cy="48" r="5.5" fill="var(--status-danger)" opacity="0.9" />
        <circle cx="162" cy="61" r="2.8" fill="var(--status-danger)" opacity="0.55" />
      </g>
    );
  }
  return (
    <g fill="var(--accent)" opacity="0.72">
      <circle cx="166" cy="54" r="4.2" />
      <circle cx="175" cy="66" r="2.5" opacity="0.55" />
    </g>
  );
}

export function CompanionOrb({
  size = "md",
  busy = false,
  mood,
  interactive = false,
  pokeTrigger = 0,
  className = "",
}: {
  size?: "xs" | "md" | "lg";
  busy?: boolean;
  mood?: CompanionMood;
  interactive?: boolean;
  pokeTrigger?: number;
  className?: string;
}) {
  const rawId = useId();
  const uid = `eido-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [poked, setPoked] = useState(false);
  const [pokeSeq, setPokeSeq] = useState(0);
  const pokeTimerRef = useRef<number | null>(null);
  const lastTriggerRef = useRef(pokeTrigger);

  const triggerPoke = () => {
    setPoked(true);
    setPokeSeq((seq) => seq + 1);
    if (pokeTimerRef.current !== null) {
      window.clearTimeout(pokeTimerRef.current);
    }
    pokeTimerRef.current = window.setTimeout(() => {
      setPoked(false);
      pokeTimerRef.current = null;
    }, 950);
  };

  useEffect(() => {
    if (pokeTrigger !== lastTriggerRef.current) {
      lastTriggerRef.current = pokeTrigger;
      if (pokeTrigger > 0) {
        triggerPoke();
      }
    }
  }, [pokeTrigger]);

  useEffect(() => {
    return () => {
      if (pokeTimerRef.current !== null) {
        window.clearTimeout(pokeTimerRef.current);
      }
    };
  }, []);

  const baseMood: CompanionMood = mood ?? (busy ? "working" : "idle");
  const activeMood: CompanionMood = poked && (baseMood === "idle" || baseMood === "sleep") ? "success" : baseMood;
  const compact = size === "xs";
  const coreTint =
    activeMood === "approval"
      ? "var(--status-warning)"
      : activeMood === "error"
        ? "var(--status-danger)"
        : "var(--accent)";
  const cheekOpacity = activeMood === "success" ? 0.85 : activeMood === "error" ? 0.55 : 0.42;

  const handlePoke = () => {
    if (!interactive) return;
    triggerPoke();
  };

  return (
    <span
      className={`personal-orb personal-orb--${size}${busy || activeMood === "working" || activeMood === "thinking" ? " is-busy" : ""}${poked ? " is-poked" : ""}${interactive ? " is-interactive" : ""}${className ? ` ${className}` : ""}`}
      data-mood={activeMood}
      role={interactive ? "button" : undefined}
      tabIndex={interactive ? 0 : undefined}
      aria-label={interactive ? t("轻戳互动") : undefined}
      aria-hidden={interactive ? undefined : "true"}
      onClick={interactive ? handlePoke : undefined}
      onKeyDown={
        interactive
          ? (event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                handlePoke();
              }
            }
          : undefined
      }
    >
      <svg className="personal-eido-svg" viewBox="0 0 200 200" aria-hidden="true">
        <defs>
          <radialGradient id={`${uid}-body`} cx="36%" cy="26%" r="74%" fx="32%" fy="22%">
            <stop offset="0%" stopColor="var(--eido-body-top)" />
            <stop offset="58%" stopColor="var(--eido-body-mid)" />
            <stop offset="100%" stopColor="var(--eido-body-bot)" />
          </radialGradient>
          <radialGradient id={`${uid}-core`} cx="62%" cy="74%" r="56%">
            <stop offset="0%" stopColor={coreTint} stopOpacity="var(--eido-core-opacity)" />
            <stop offset="100%" stopColor={coreTint} stopOpacity="0" />
          </radialGradient>
          <linearGradient id={`${uid}-spec`} x1="20%" y1="12%" x2="65%" y2="55%">
            <stop offset="0%" stopColor="var(--eido-eye-glint)" stopOpacity="0.9" />
            <stop offset="100%" stopColor="var(--eido-eye-glint)" stopOpacity="0" />
          </linearGradient>
          {!compact && (
            <radialGradient id={`${uid}-cheek`} cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="var(--eido-cheek)" />
              <stop offset="100%" stopColor="var(--eido-cheek)" stopOpacity="0" />
            </radialGradient>
          )}
        </defs>

        <g className="eido-float-group">
          {renderEidoAccessory(activeMood, compact)}
          <g key={pokeSeq} className="eido-body-squash">
            <path d={EIDO_BODY_PATH} fill={`url(#${uid}-body)`} stroke="var(--eido-rim)" strokeWidth={compact ? 4 : 2.2} />
            <path d={EIDO_BODY_PATH} fill={`url(#${uid}-core)`} />
            <ellipse
              cx="76"
              cy="56"
              rx="34"
              ry="15"
              transform="rotate(-14 76 56)"
              fill={`url(#${uid}-spec)`}
              opacity="0.72"
            />
            {!compact && (
              <path
                d="M 136 156 Q 152 146 161 131"
                fill="none"
                stroke={coreTint}
                strokeWidth="2.2"
                strokeLinecap="round"
                opacity="0.28"
              />
            )}
            <g className="eido-face-group">
              {!compact && (
                <>
                  <ellipse cx="64" cy="109" rx="14" ry="9" fill={`url(#${uid}-cheek)`} opacity={cheekOpacity} />
                  <ellipse cx="132" cy="109" rx="14" ry="9" fill={`url(#${uid}-cheek)`} opacity={cheekOpacity} />
                </>
              )}
              {renderEidoFace(activeMood, compact)}
            </g>
          </g>
        </g>
      </svg>
    </span>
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

/** Lucide `activity` — crisp pulse waveform for running status */
export function ActivityIcon(props: IconProps) {
  return (
    <svg {...lucideProps} {...props}>
      <path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2" />
    </svg>
  );
}

/** Lucide `list-checks` — checklist icon for Activities ("活动") */
export function ListChecksIcon(props: IconProps) {
  return (
    <svg {...lucideProps} {...props}>
      <path d="m3 7 2 2 4-4" />
      <path d="m3 17 2 2 4-4" />
      <path d="M13 5h8" />
      <path d="M13 12h8" />
      <path d="M13 19h8" />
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
