/** Icons for the admin Models and Routing screens, drawn on the same 24-unit grid as icons.tsx. */
import type { IconProps } from "./icons.tsx";

function Svg({ size = 20, strokeWidth = 1.75, children, ...rest }: IconProps & { children: React.ReactNode }) {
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

/** Three stacked layers: the models a workspace offers, small to large. */
export function ModelsIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 4l8 4-8 4-8-4z" />
      <path d="M4 12l8 4 8-4" />
      <path d="M4 16l8 4 8-4" />
    </Svg>
  );
}

/** Columns of different heights: what the workspace used over time. */
export function UsageIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4 20h16" />
      <path d="M7 20v-6M12 20V6M17 20v-9" />
    </Svg>
  );
}

/** A path splitting in two: where a turn was routed. */
export function RoutingIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="5" cy="12" r="2" />
      <path d="M7 12h4c2 0 3-1.5 4-3.5S17 6 19 6" />
      <path d="M11 12c2 0 3 1.5 4 3.5s2 2.5 4 2.5" />
      <path d="M17 4l2 2-2 2M17 16l2 2-2 2" />
    </Svg>
  );
}

