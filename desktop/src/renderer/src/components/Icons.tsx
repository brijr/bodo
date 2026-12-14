interface IconProps {
  size?: number;
  style?: React.CSSProperties;
  strokeWidth?: number;
}

function Svg({ size = 16, style, children, strokeWidth = 2 }: IconProps & { children: React.ReactNode }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" style={style}>
      {children}
    </svg>
  );
}

export const LogoIcon = ({ size = 20 }: IconProps) => (
  <svg viewBox="0 0 32 32" width={size} height={size} role="img" aria-label="Bodo">
    <g fill="none" stroke="currentColor" strokeWidth="3.6" strokeLinecap="round">
      <path d="M5 12H25" />
      <path d="M15 4V29" />
      <path d="M9 18.5L5.5 24.5" />
      <path d="M21 18.5L24.5 24.5" />
    </g>
    <g fill="#3DBE6C">
      <circle cx="22.2" cy="5" r="2.3" />
      <circle cx="27.9" cy="5" r="2.3" />
    </g>
  </svg>
);

export const GridIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 13h6V4H4zM14 20h6v-9h-6zM14 4h6v3h-6zM4 20h6v-3H4z" />
  </Svg>
);

export const BranchIcon = (p: IconProps) => (
  <Svg size={12} {...p}>
    <circle cx="6" cy="5" r="2" />
    <circle cx="6" cy="19" r="2" />
    <circle cx="18" cy="7" r="2" />
    <path d="M6 7v10M18 9c0 5-12 4-12 8" />
  </Svg>
);

export const FilesIcon = (p: IconProps) => (
  <Svg size={20} strokeWidth={1.7} {...p}>
    <path d="M8 3h7l4 4v11H8z" />
    <path d="M15 3v4h4M5 7v14h11" />
  </Svg>
);

export const SearchIcon = (p: IconProps) => (
  <Svg size={20} strokeWidth={1.7} {...p}>
    <circle cx="10.5" cy="10.5" r="6" />
    <path d="M15 15l5 5" />
  </Svg>
);

export const ChevronIcon = ({ open, ...p }: IconProps & { open: boolean }) => (
  <Svg size={14} {...p} style={{ transform: open ? "rotate(90deg)" : "none", color: "var(--muted)", ...p.style }}>
    <path d="M9 6l6 6-6 6" />
  </Svg>
);

export const PlusIcon = (p: IconProps) => (
  <Svg size={14} {...p}>
    <path d="M12 5v14M5 12h14" />
  </Svg>
);

export const XIcon = (p: IconProps) => (
  <Svg size={12} {...p}>
    <path d="M6 6l12 12M18 6L6 18" />
  </Svg>
);

export const FileIcon = (p: IconProps) => (
  <Svg size={14} {...p}>
    <path d="M7 3h7l4 4v14H7z" />
    <path d="M14 3v4h4" />
  </Svg>
);

export const LinkIcon = (p: IconProps) => (
  <Svg size={14} {...p}>
    <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" />
    <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />
  </Svg>
);
