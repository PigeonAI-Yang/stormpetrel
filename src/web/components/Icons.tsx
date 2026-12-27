import type { SVGProps } from "react";

type IconProps = Omit<SVGProps<SVGSVGElement>, "width" | "height"> & {
  readonly size?: number;
};

function baseProps(size: number): SVGProps<SVGSVGElement> {
  return {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": true,
    focusable: false
  };
}

export function LogoMark({ size = 24, ...props }: IconProps) {
  return (
    <svg {...baseProps(size)} {...props}>
      <path d="M3.5 13.2c4.9-5.1 9.7-7 14.2-7.1-2.1 1.5-3.8 3.3-5 5.5 2.1-.4 4.2-.3 6.3.2-3.4.7-6.2 2.1-8.4 4.3.2-1.8-.1-3.3-1-4.5-1.2 1.7-3.2 3.1-6.1 4.2.6-1.2.7-2.2.1-3-.2-.1-.1 0-.1.4Z" />
      <path d="M5 18.5c4.2-.4 8.2-1.5 12-3.2" />
    </svg>
  );
}

export function OverviewIcon({ size = 16, ...props }: IconProps) {
  return (
    <svg {...baseProps(size)} {...props}>
      <rect x="4" y="4" width="7" height="7" rx="1.5" />
      <rect x="13" y="4" width="7" height="7" rx="1.5" />
      <rect x="4" y="13" width="7" height="7" rx="1.5" />
      <rect x="13" y="13" width="7" height="7" rx="1.5" />
    </svg>
  );
}

export function RoutingIcon({ size = 16, ...props }: IconProps) {
  return (
    <svg {...baseProps(size)} {...props}>
      <path d="M4 7h5.5c2.8 0 3.7 10 6.6 10H20" />
      <path d="m17.5 14.5 2.5 2.5-2.5 2.5" />
      <path d="M4 17h5.5c1.5 0 2.4-3.4 3.5-6" />
      <path d="M4 7h5.5c1.5 0 2.4 3.4 3.5 6" />
    </svg>
  );
}

export function NodesIcon({ size = 16, ...props }: IconProps) {
  return (
    <svg {...baseProps(size)} {...props}>
      <rect x="4" y="4" width="16" height="6" rx="1.5" />
      <rect x="4" y="14" width="16" height="6" rx="1.5" />
      <path d="M8 7h.01" />
      <path d="M8 17h.01" />
      <path d="M12 10v4" />
    </svg>
  );
}

export function SettingsIcon({ size = 16, ...props }: IconProps) {
  return (
    <svg {...baseProps(size)} {...props}>
      <path d="M5 7h14" />
      <path d="M5 12h14" />
      <path d="M5 17h14" />
      <circle cx="9" cy="7" r="2" />
      <circle cx="15" cy="12" r="2" />
      <circle cx="8" cy="17" r="2" />
    </svg>
  );
}
