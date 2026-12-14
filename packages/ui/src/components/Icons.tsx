export function CheckIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <path
        d="M3.5 8.5L6.5 11.5L12.5 4.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="square"
        strokeLinejoin="miter"
      />
    </svg>
  );
}

export function XIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <path
        d="M4 4L12 12M12 4L4 12"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="square"
      />
    </svg>
  );
}

export function ChevronDownIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <path
        d="M4 6L8 10L12 6"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="square"
        strokeLinejoin="miter"
      />
    </svg>
  );
}

export function MoreHorizontalIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="currentColor">
      <rect x="2.5" y="7" width="2" height="2" />
      <rect x="7" y="7" width="2" height="2" />
      <rect x="11.5" y="7" width="2" height="2" />
    </svg>
  );
}

export function StatusIcon({
  kind,
  size = 12,
}: {
  kind: "check" | "clock" | "progress" | "cross" | "circle";
  size?: number;
}) {
  switch (kind) {
    case "check":
      return (
        <svg aria-hidden="true" width={size} height={size} viewBox="0 0 12 12" fill="none">
          <circle cx="6" cy="6" r="5" stroke="currentColor" strokeWidth="1.4" />
          <path d="M3.8 6.2L5.3 7.7L8.4 4.4" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      );
    case "clock":
      return (
        <svg aria-hidden="true" width={size} height={size} viewBox="0 0 12 12" fill="none">
          <circle cx="6" cy="6" r="5" stroke="currentColor" strokeWidth="1.4" />
          <path d="M6 3.5V6.2L7.8 7.5" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      );
    case "progress":
      return (
        <svg aria-hidden="true" width={size} height={size} viewBox="0 0 12 12" fill="none">
          <circle cx="6" cy="6" r="5" stroke="currentColor" strokeWidth="1.4" />
          <path d="M6 1A5 5 0 0 0 6 11Z" fill="currentColor" />
        </svg>
      );
    case "cross":
      return (
        <svg aria-hidden="true" width={size} height={size} viewBox="0 0 12 12" fill="none">
          <circle cx="6" cy="6" r="5" stroke="currentColor" strokeWidth="1.4" />
          <path d="M4.2 4.2L7.8 7.8M7.8 4.2L4.2 7.8" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      );
    case "circle":
      return (
        <svg aria-hidden="true" width={size} height={size} viewBox="0 0 12 12" fill="none">
          <circle cx="6" cy="6" r="4.5" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      );
  }
}

export function SunIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <circle cx="8" cy="8" r="3" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M8 1.5V3M8 13V14.5M1.5 8H3M13 8H14.5M3.4 3.4L4.5 4.5M11.5 11.5L12.6 12.6M12.6 3.4L11.5 4.5M4.5 11.5L3.4 12.6"
        stroke="currentColor"
        strokeWidth="1.6"
      />
    </svg>
  );
}

export function MoonIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <path
        d="M12.8 10.2A5.2 5.2 0 0 1 5.8 3.2A5.4 5.4 0 1 0 12.8 10.2Z"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="miter"
      />
    </svg>
  );
}

export function GlobeIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.6" />
      <ellipse cx="8" cy="8" rx="2.8" ry="6" stroke="currentColor" strokeWidth="1.4" />
      <path d="M2.2 8H13.8" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

export function MenuIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <path
        d="M2.5 4H13.5M2.5 8H13.5M2.5 12H13.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="square"
      />
    </svg>
  );
}

export function SearchIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M10.5 10.5L13.5 13.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="square"
      />
    </svg>
  );
}

export function KeyIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <circle cx="5.5" cy="8" r="3" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M8.5 8H14M12 8V10.5M14 8V10"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="square"
      />
    </svg>
  );
}

export function GridIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <rect x="2.5" y="2.5" width="4.5" height="4.5" stroke="currentColor" strokeWidth="1.6" />
      <rect x="9" y="2.5" width="4.5" height="4.5" stroke="currentColor" strokeWidth="1.6" />
      <rect x="2.5" y="9" width="4.5" height="4.5" stroke="currentColor" strokeWidth="1.6" />
      <rect x="9" y="9" width="4.5" height="4.5" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}

export function InboxIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <path
        d="M2.5 3H13.5V13H2.5V3ZM2.5 9.5H5.5L6.5 11H9.5L10.5 9.5H13.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="miter"
      />
    </svg>
  );
}

export function UsersIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <circle cx="6" cy="5.5" r="2.2" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M2.2 13C2.5 10.8 4 9.5 6 9.5C8 9.5 9.5 10.8 9.8 13M10.5 4C11.7 4.2 12.5 5 12.5 6C12.5 7 11.7 7.8 10.5 8M11.5 10C12.8 10.4 13.6 11.4 13.8 13"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="square"
      />
    </svg>
  );
}

export function CheckSquareIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <rect x="2.5" y="2.5" width="11" height="11" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M5 8.2L7 10.2L11 5.8"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="square"
        strokeLinejoin="miter"
      />
    </svg>
  );
}

export function UserPlusIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <circle cx="6" cy="5.5" r="2.2" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M2.2 13C2.5 10.8 4 9.5 6 9.5C8 9.5 9.5 10.8 9.8 13M12 6V10M10 8H14"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="square"
      />
    </svg>
  );
}

export function GitCompareIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <circle cx="4.5" cy="4" r="1.8" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="11.5" cy="12" r="1.8" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M4.5 6V12.5M11.5 10V4H8.5M9.5 2.5L8 4L9.5 5.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="square"
      />
    </svg>
  );
}

export function FileTextIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <path
        d="M3.5 2.5H10L12.5 5V13.5H3.5V2.5ZM5.5 7.5H10.5M5.5 10.5H9"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="square"
      />
    </svg>
  );
}

export function FolderIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <path
        d="M2 3.5H6.5L8 5H14V12.5H2V3.5Z"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="miter"
      />
    </svg>
  );
}

export function UserCogIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <circle cx="6" cy="5.5" r="2.2" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M2.2 13C2.5 10.8 4 9.5 6 9.5C8 9.5 9.5 10.8 9.8 13"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="square"
      />
      <circle cx="12" cy="10.5" r="2" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}

export function ServerIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <rect x="2.5" y="2.5" width="11" height="4.5" stroke="currentColor" strokeWidth="1.6" />
      <rect x="2.5" y="9" width="11" height="4.5" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M4.8 4.8H5.5M4.8 11.3H5.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="square"
      />
    </svg>
  );
}

export function SettingsIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <circle cx="8" cy="8" r="2.4" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M8 2V3.6M8 12.4V14M2 8H3.6M12.4 8H14M3.8 3.8L4.9 4.9M11.1 11.1L12.2 12.2M12.2 3.8L11.1 4.9M4.9 11.1L3.8 12.2"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="square"
      />
    </svg>
  );
}

export function LogOutIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <path
        d="M6.5 2.5H3V13.5H6.5M10 5L13 8L10 11M6 8H12.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="square"
        strokeLinejoin="miter"
      />
    </svg>
  );
}

export function HomeIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <path
        d="M2.5 7.5L8 2.5L13.5 7.5V13.5H9.5V9.5H6.5V13.5H2.5V7.5Z"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="square"
        strokeLinejoin="miter"
      />
    </svg>
  );
}

export function ExternalLinkIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <path
        d="M7 3.5H3.5V12.5H12.5V9M9.5 3.5H12.5V6.5M12.5 3.5L7.5 8.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="square"
        strokeLinejoin="miter"
      />
    </svg>
  );
}

export function PinIcon({ size = 16, filled = false }: { size?: number; filled?: boolean }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      {filled ? (
        <>
          <path d="M5.5 2.5H10.5L10 6.5L12 8.5V9.5H4V8.5L6 6.5L5.5 2.5Z" fill="currentColor" />
          <path d="M8 9.5V14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="square" />
        </>
      ) : (
        <path
          d="M5.5 2.5H10.5L10 6.5L12 8.5V9.5H4V8.5L6 6.5L5.5 2.5ZM8 9.5V14"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="square"
          strokeLinejoin="miter"
        />
      )}
    </svg>
  );
}

export function GroupIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none">
      <path
        d="M2.5 3.5H13.5M5.5 8H13.5M5.5 12.5H13.5M2.5 3.5V12.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="square"
      />
    </svg>
  );
}
