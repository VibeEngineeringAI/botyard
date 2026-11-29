/** Icons for the Library page and chat Library tools, drawn on the same 24-unit grid as icons.tsx. */
import type { ReactNode } from "react";
import type { IconProps } from "./icons.tsx";

function Svg({ size = 20, strokeWidth = 1.75, children, ...rest }: IconProps & { children: ReactNode }) {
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
      {children}
    </svg>
  );
}

/** Files standing on a shelf: a person's Library. */
export function LibraryIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4 19.5V5a1 1 0 011-1h3a1 1 0 011 1v14.5" />
      <path d="M9 19.5V7a1 1 0 011-1h3a1 1 0 011 1v12.5" />
      <path d="M14.5 19.5l1.6-12.4a1 1 0 011.1-.9l2.6.4a1 1 0 01.9 1.1L19.1 19.5" />
      <path d="M3 20h18" />
    </Svg>
  );
}

/** Upload arrow into a tray. */
export function UploadIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 15V4" />
      <path d="M7.5 8.5L12 4l4.5 4.5" />
      <path d="M4 17v2a1 1 0 001 1h14a1 1 0 001-1v-2" />
    </Svg>
  );
}

/** Download arrow into a tray. */
export function DownloadIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 4v11" />
      <path d="M7.5 10.5L12 15l4.5-4.5" />
      <path d="M4 17v2a1 1 0 001 1h14a1 1 0 001-1v-2" />
    </Svg>
  );
}

/** Folder outline for destinations and paths. */
export function FolderIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z" />
    </Svg>
  );
}

/** Arrow leaving a box: send a Library file to a destination. */
export function SendToIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M14 4h6v6" />
      <path d="M20 4l-9 9" />
      <path d="M19 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V6a1 1 0 011-1h5" />
    </Svg>
  );
}
