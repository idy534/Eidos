import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement>;

const defaultIconProps: IconProps = {
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.4,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": "true",
  className: "menu-item-icon-svg",
};

export function PinIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <path d="m6 2 5 0-1 4 2 3H4l2-3V2ZM8 9v5" />
    </svg>
  );
}

/**
 * Automations / Scheduled Tasks Clock icon
 */
export function AutomationsIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <circle cx="8" cy="8" r="6.2" />
      <path d="M8 4.6V8l2.3 1.4" />
    </svg>
  );
}

/**
 * macOS Finder icon (or Folder open in Finder)
 */
export function FinderIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <path d="M2 3.5C2 2.67 2.67 2 3.5 2H6.2C6.6 2 6.98 2.16 7.26 2.44L8.56 3.74C8.84 4.02 9.22 4.18 9.62 4.18H12.5C13.33 4.18 14 4.85 14 5.68V12.5C14 13.33 13.33 14 12.5 14H3.5C2.67 14 2 13.33 2 12.5V3.5Z" />
      <path d="M6 9.5H10M8 7.5V11.5" />
    </svg>
  );
}

/**
 * Edit / Rename Pencil icon
 */
export function EditIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <path d="M11.3 2.7a1.41 1.41 0 0 1 2 2L4.7 13.3 2 14l.7-2.7L11.3 2.7z" />
      <path d="m10 4 2 2" />
    </svg>
  );
}

/**
 * Trash / Delete / Remove icon
 */
export function TrashIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <path d="M3 4.5h10M5.5 4.5V3a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1.5M12 4.5v8a1.5 1.5 0 0 1-1.5 1.5h-5A1.5 1.5 0 0 1 4 12.5v-8" />
      <path d="M6.5 7.5v4M9.5 7.5v4" />
    </svg>
  );
}

/**
 * Copy / Clipboard icon
 */
export function CopyIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <rect x="5.5" y="5.5" width="8.5" height="8.5" rx="1.5" />
      <path d="M4 10.5H3.5A1.5 1.5 0 0 1 2 9V3.5A1.5 1.5 0 0 1 3.5 2H9a1.5 1.5 0 0 1 1.5 1.5V4" />
    </svg>
  );
}

/**
 * External link / Open in default app
 */
export function ExternalLinkIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <path d="M12 9v4a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h4" />
      <path d="M9.5 2H14v4.5" />
      <path d="M6.5 9.5 13.8 2.2" />
    </svg>
  );
}

/**
 * Preview / Eye icon
 */
export function PreviewIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <path d="M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8s-2.5 4.5-6.5 4.5S1.5 8 1.5 8z" />
      <circle cx="8" cy="8" r="2" />
    </svg>
  );
}

/**
 * Git Branch icon
 */
export function GitBranchIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <circle cx="4" cy="4" r="1.8" />
      <circle cx="4" cy="12" r="1.8" />
      <circle cx="12" cy="5.5" r="1.8" />
      <path d="M4 5.8v4.4" />
      <path d="M4 8.5a4 4 0 0 1 4-4h2.2" />
    </svg>
  );
}

/**
 * Send / Review feedback paper plane icon
 */
export function SendIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <path d="m14 2-6 12-2.5-4.5L1 7l13-5z" />
      <path d="m5.5 9.5 4-4" />
    </svg>
  );
}

export function SteerIcon(props: IconProps) {
  return <svg {...defaultIconProps} {...props}><path d="M2 8h12M9 3l5 5-5 5" /></svg>;
}

/**
 * Checkmark icon for single-select or checkable items
 */
export function CheckmarkIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <path d="m3.5 8.5 3 3 6-7" />
    </svg>
  );
}

/**
 * Chevron Right '>' icon for submenus
 */
export function ChevronRightIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} strokeWidth={1.6} {...props}>
      <path d="m6 3.5 4.5 4.5-4.5 4.5" />
    </svg>
  );
}

/**
 * Chevron Down 'v' icon for collapsing/expanding
 */
export function ChevronDownIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} strokeWidth={1.6} {...props}>
      <path d="m3.5 6 4.5 4.5 4.5-4.5" />
    </svg>
  );
}

/**
 * Close Tab '×' icon
 */
export function CloseIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

/**
 * Close other tabs icon
 */
export function CloseOthersIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <rect x="2" y="3" width="9" height="10" rx="1.5" />
      <path d="M5 1h7a1.5 1.5 0 0 1 1.5 1.5V11" />
      <path d="m4.5 6.5 4 4M8.5 6.5l-4 4" />
    </svg>
  );
}

/**
 * Message Queue / Stacked Bubbles icon for prompt queue
 */
export function MessageQueueIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <path d="M5 2.5h6.5a1.5 1.5 0 0 1 1.5 1.5v4a1.5 1.5 0 0 1-1.5 1.5H10" />
      <path d="M2.5 5.5h6A1.5 1.5 0 0 1 10 7v4a1.5 1.5 0 0 1-1.5 1.5H5.2L2.8 14v-1.5H2.5A1.5 1.5 0 0 1 1 11V7a1.5 1.5 0 0 1 1.5-1.5Z" />
    </svg>
  );
}

/**
 * Clock / History icon for "最近一轮"
 */
export function HistoryIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 4.5V8l2.5 1.5" />
    </svg>
  );
}

/**
 * File changes / Diff icon for "未提交"
 */
export function FileDiffIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <path d="M9.5 2H4a1.5 1.5 0 0 0-1.5 1.5v9A1.5 1.5 0 0 0 4 14h8a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2z" />
      <path d="M9 2v4h4" />
      <path d="M5.5 9h5M5.5 11.5h3" />
    </svg>
  );
}

/**
 * Task scope / Stack icon for "整个任务"
 */
export function TaskScopeIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <polygon points="8 2 14 5 8 8 2 5 8 2" />
      <path d="m2 8.5 6 3 6-3" />
      <path d="m2 12 6 3 6-3" />
    </svg>
  );
}

/**
 * Plus / Add icon
 */
export function PlusIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <path d="M8 3.5v9M3.5 8h9" />
    </svg>
  );
}

/**
 * Expand / Maximize icon for fullscreen preview
 */
export function ExpandIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <path d="M10 2.5h3.5v3.5M6 13.5H2.5V10M13.5 2.5 9 7M2.5 13.5 7 9" />
    </svg>
  );
}

/**
 * Compress / Collapse icon to exit enlarged editor
 */
export function CompressIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <path d="M13.5 6H10V2.5M2.5 10H6v3.5M10 6l3.5-3.5M6 10l-3.5 3.5" />
    </svg>
  );
}

/**
 * Three dots horizontal icon for dropdown triggers
 */
export function MoreHorizontalIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <circle cx="3" cy="8" r="1.25" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8" r="1.25" fill="currentColor" stroke="none" />
      <circle cx="13" cy="8" r="1.25" fill="currentColor" stroke="none" />
    </svg>
  );
}

/**
 * Download arrow tray icon
 */
export function DownloadIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <path d="M8 2.5v7.5M5 7.5l3 3 3-3M2.5 13.5h11" />
    </svg>
  );
}

/**
 * Code </> icon for copy as code
 */
export function CodeIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <path d="M5.5 5 2.5 8l3 3M10.5 5l3 3-3 3" />
    </svg>
  );
}

/**
 * Zoom In / Magnifying glass plus icon
 */
export function ZoomInIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <circle cx="6.5" cy="6.5" r="4.5" />
      <path d="M10 10l4 4" />
      <path d="M6.5 4.5v4M4.5 6.5h4" />
    </svg>
  );
}

/**
 * Zoom Out / Magnifying glass minus icon
 */
export function ZoomOutIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <circle cx="6.5" cy="6.5" r="4.5" />
      <path d="M10 10l4 4" />
      <path d="M4.5 6.5h4" />
    </svg>
  );
}

/**
 * Reset Zoom / Circular counter-clockwise reset icon
 */
export function ResetZoomIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <path d="M3 2v4h4" />
      <path d="M3 6a6 6 0 1 1-1 4" />
    </svg>
  );
}

export function GlobeIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <circle cx="8" cy="8" r="6.2" />
      <path d="M1.8 8h12.4M8 1.8c1.8 1.9 2.6 3.9 2.6 6.2S9.8 12.3 8 14.2C6.2 12.3 5.4 10.3 5.4 8S6.2 3.7 8 1.8Z" />
    </svg>
  );
}

/**
 * Circle with plus icon for staging changes
 */
export function StageIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 5v6M5 8h6" />
    </svg>
  );
}

/**
 * Circle with minus icon for unstaging changes
 */
export function UnstageIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <circle cx="8" cy="8" r="6" />
      <path d="M5 8h6" />
    </svg>
  );
}

/**
 * Circle with checkmark icon for marking conflicts resolved
 */
export function ResolveCheckIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <circle cx="8" cy="8" r="6" />
      <path d="m5.3 8.2 1.8 1.8 3.6-4" />
    </svg>
  );
}

/**
 * Folder outline icon for opening in workspace files tab
 */
export function WorkspaceFolderMenuIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.3 1.5h5.3A1.2 1.2 0 0 1 14 5.7v6.1a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8Z" />
    </svg>
  );
}

/**
 * Speech bubble icon for quoting file into chat
 */
export function QuoteChatIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <path d="M3 3.5h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H6.8L3.5 14v-2.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1Z" />
    </svg>
  );
}

/**
 * Revert arrow icon for discarding changes
 */
export function UndoIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} {...props}>
      <path d="M4 6.5H10a3.5 3.5 0 1 1 0 7H7.5" />
      <path d="M6.5 4 4 6.5 6.5 9" />
    </svg>
  );
}

/**
 * Diff box (+/-) icon shared with EnvironmentPopover and WorkspaceExplorer
 */
export function DiffBoxIcon(props: IconProps) {
  return (
    <svg {...defaultIconProps} strokeWidth={1.35} {...props}>
      <rect x="2.5" y="2.5" width="11" height="11" rx="2.2" />
      <path d="M8 5.25v3.5M6.25 7h3.5M6.25 10.75h3.5" />
    </svg>
  );
}

/**
 * Circular refresh icon shared with GitChangesPanel and WorkspaceExplorer
 */
export function RefreshIcon(props: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="menu-item-icon-svg"
      {...props}
    >
      <path d="M16.5 8a6.5 6.5 0 0 0-11.1-2L4 7.5M3.5 4.5v3h3M3.5 12a6.5 6.5 0 0 0 11.1 2L16 12.5M16.5 15.5v-3h-3" />
    </svg>
  );
}
