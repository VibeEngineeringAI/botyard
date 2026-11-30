/**
 * Inline stroke icons on a 24-unit grid, drawn to match the design canvas.
 * Usage: <Icon.Chats size={20} />. Decorative by default (aria-hidden); give
 * the surrounding button an aria-label.
 */
import type { ReactNode, SVGProps } from "react";

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, "children"> {
  size?: number;
  strokeWidth?: number;
}

function make(name: string, body: ReactNode, defaults: { strokeWidth?: number } = {}) {
  function IconComponent({ size = 20, strokeWidth = defaults.strokeWidth ?? 1.75, ...rest }: IconProps) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
        {...rest}
      >
        {body}
      </svg>
    );
  }
  IconComponent.displayName = `Icon.${name}`;
  return IconComponent;
}

export const Icon = {
  Chats: make("Chats", <path d="M4 5h16v11H9l-5 4z" />),
  Bots: make("Bots", <><rect x="5" y="8" width="14" height="11" rx="2" /><path d="M12 4v4M9.5 13.5h0M14.5 13.5h0" /></>),
  Computers: make("Computers", <><rect x="3" y="4" width="18" height="12" rx="1.5" /><path d="M8 20h8M12 16v4" /></>),
  Routines: make("Routines", <><circle cx="12" cy="12" r="8" /><path d="M12 8v4l3 2" /></>),
  Marketplace: make("Marketplace", <><rect x="4" y="4" width="7" height="7" rx="1" /><rect x="13" y="4" width="7" height="7" rx="1" /><rect x="4" y="13" width="7" height="7" rx="1" /><path d="M16.5 13.5v6M13.5 16.5h6" /></>),
  Settings: make("Settings", <><path d="M4 7h9M19 7h1M4 17h3M13 17h7" /><circle cx="16" cy="7" r="2.5" /><circle cx="10" cy="17" r="2.5" /></>),
  Webhooks: make("Webhooks", <><circle cx="6" cy="17" r="2.5" /><circle cx="18" cy="17" r="2.5" /><circle cx="12" cy="6" r="2.5" /><path d="M10.8 8.2L7.2 14.8M8.5 17h7M13.2 8.2l3.6 6.6" /></>),
  More: make("More", <><circle cx="5" cy="12" r="1.2" /><circle cx="12" cy="12" r="1.2" /><circle cx="19" cy="12" r="1.2" /></>),
  Plus: make("Plus", <path d="M12 5v14M5 12h14" />, { strokeWidth: 2 }),
  Close: make("Close", <path d="M6 6l12 12M18 6L6 18" />),
  Back: make("Back", <path d="M15 5l-7 7 7 7" />, { strokeWidth: 2 }),
  ChevronDown: make("ChevronDown", <path d="M6 9l6 6 6-6" />, { strokeWidth: 2 }),
  ChevronRight: make("ChevronRight", <path d="M9 6l6 6-6 6" />, { strokeWidth: 2 }),
  Search: make("Search", <><circle cx="11" cy="11" r="6" /><path d="M20 20l-4.5-4.5" /></>),
  Send: make("Send", <path d="M5 12h13M13 6l6 6-6 6" />, { strokeWidth: 2 }),
  Stop: make("Stop", <rect x="7" y="7" width="10" height="10" rx="1.5" />),
  Terminal: make("Terminal", <path d="M5 8l4 4-4 4M12 17h7" />),
  Group: make("Group", <><circle cx="9" cy="10" r="3" /><circle cx="16" cy="12" r="3" /><path d="M4 19c1-3 3-4 5-4M12 19c.8-2.2 2.2-3 4-3s3.2.8 4 3" /></>),
  Handoff: make("Handoff", <path d="M4 12h12M12 7l5 5-5 5M20 5v14" />),
  Skill: make("Skill", <><path d="M6 4h9l3 3v13H6z" /><path d="M9 11h6M9 15h4" /></>),
  Plug: make("Plug", <><path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 01-12 0zM12 17v4" /></>),
  Tool: make("Tool", <path d="M14.5 5.5a4 4 0 00-5 5L4 16l4 4 5.5-5.5a4 4 0 005-5l-2.5 2.5-2.5-.5-.5-2.5z" />),
  Mail: make("Mail", <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M3 7l9 6 9-6" /></>),
  Shield: make("Shield", <path d="M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6z" />),
  Pause: make("Pause", <><circle cx="12" cy="12" r="8" /><path d="M10 9v6M14 9v6" /></>),
  Info: make("Info", <><circle cx="12" cy="12" r="8" /><path d="M12 11v5M12 8h0" /></>),
  Alert: make("Alert", <><path d="M12 4l9 16H3z" /><path d="M12 10v4M12 17h0" /></>),
  Check: make("Check", <path d="M5 12l5 5 9-10" />, { strokeWidth: 2 }),
  Retry: make("Retry", <><path d="M4 12a8 8 0 0114-5.3L20 9" /><path d="M20 4v5h-5" /><path d="M20 12a8 8 0 01-14 5.3L4 15" /><path d="M4 20v-5h5" /></>),
  Brain: make("Brain", <><path d="M9 5a3 3 0 00-3 3 3 3 0 00-2 5 3 3 0 003 5 3 3 0 005 0V6a3 3 0 00-3-1z" /><path d="M15 5a3 3 0 013 3 3 3 0 012 5 3 3 0 01-3 5 3 3 0 01-5 0" /></>),
  Panel: make("Panel", <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M15 4v16" /></>),
  Sun: make("Sun", <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>),
  Moon: make("Moon", <path d="M20 14.5A8 8 0 019.5 4 8 8 0 1020 14.5z" />),
  Monitor: make("Monitor", <><rect x="3" y="4" width="18" height="12" rx="1.5" /><path d="M8 20h8M12 16v4" /></>),
  File: make("File", <><path d="M6 3h8l4 4v14H6z" /><path d="M14 3v4h4" /></>),
  Snapshot: make("Snapshot", <><rect x="3" y="7" width="18" height="13" rx="2" /><path d="M8 7l2-3h4l2 3" /><circle cx="12" cy="13.5" r="3.5" /></>),
  Play: make("Play", <path d="M8 5l11 7-11 7z" />),
  Power: make("Power", <><path d="M12 3v8" /><path d="M6.3 7a8 8 0 1011.4 0" /></>),
  Pin: make("Pin", <><path d="M9 4h6l-1 6 3 3H7l3-3z" /><path d="M12 13v7" /></>),
  Summary: make("Summary", <><path d="M5 5h14M5 10h14M5 15h8" /><path d="M16 17l2 2 3-4" /></>),
  User: make("User", <><circle cx="12" cy="8" r="3.5" /><path d="M5 20c1-4 4-5.5 7-5.5s6 1.5 7 5.5" /></>),
  Archive: make("Archive", <><rect x="3" y="4" width="18" height="4" rx="1" /><path d="M5 8v11h14V8M10 12h4" /></>),
  Restore: make("Restore", <><path d="M4 4v5h5" /><path d="M4.6 14a8 8 0 1 0 1.9-7.6L4 9" /></>),
  Trash: make("Trash", <path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />),
  Mic: make("Mic", <><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3M8 21h8" /></>),
  MicOff: make("MicOff", <><path d="M9 9v2a3 3 0 0 0 5.12 2.12M15 9.34V6a3 3 0 0 0-5.94-.6" /><path d="M17 16.95A7 7 0 0 1 5 11M19 11a7 7 0 0 1-.11 1.23M12 18v3M8 21h8M3 3l18 18" /></>),
  PhoneOff: make("PhoneOff", <><path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-3.33-2.67" /><path d="M6.34 6.34A19.79 19.79 0 0 1 3.12 4.18 2 2 0 0 1 5.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91" /><path d="M3 3l18 18" /></>),
  Volume: make("Volume", <><path d="M11 5L6 9H3v6h3l5 4V5z" /><path d="M15.54 8.46a5 5 0 0 1 0 7.07M19.07 4.93a10 10 0 0 1 0 14.14" /></>),
};

export type IconName = keyof typeof Icon;
