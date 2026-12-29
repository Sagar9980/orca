export function OrcaMark() {
  return (
    <svg viewBox="0 0 28 28" fill="none" aria-hidden="true">
      <path
        d="M3 21.5c6.5-.6 10.6-6.6 12.4-18.3 1.7 1 2.9 3 2.9 6.4 0 6.2 2.6 9.9 6.7 11.9"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M2 25.2c3-1.4 5.4-1.4 8 0s5 1.4 8 0 5.2-1.4 8 0"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        opacity=".55"
      />
    </svg>
  );
}

export function PauseIcon() {
  return (
    <svg viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
      <rect x="3" y="2" width="3" height="10" rx="1" />
      <rect x="8" y="2" width="3" height="10" rx="1" />
    </svg>
  );
}

export function PlayIcon() {
  return (
    <svg viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
      <path d="M4 2.2v9.6a.6.6 0 0 0 .9.5l7.6-4.8a.6.6 0 0 0 0-1L4.9 1.7a.6.6 0 0 0-.9.5z" />
    </svg>
  );
}

export function ThemeIcon() {
  return (
    <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <circle cx="7" cy="7" r="5.2" />
      <path d="M7 1.8v10.4a5.2 5.2 0 0 0 0-10.4z" fill="currentColor" />
    </svg>
  );
}

export function ArrowIcon() {
  return (
    <svg viewBox="0 0 14 10" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <path d="M1 5h11M8.5 1.5 12 5 8.5 8.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// Shell icons: 16px grid, drawn with the current text colour.
function Stroke({ d, width = 1.7 }: { d: string; width?: number }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

export const FolderIcon = () => <Stroke d="M2 4.6c0-.9.7-1.6 1.6-1.6h2.7l1.5 1.5h4.6c.9 0 1.6.7 1.6 1.6v5.3c0 .9-.7 1.6-1.6 1.6H3.6c-.9 0-1.6-.7-1.6-1.6V4.6z" />;
export const BranchIcon = () => <Stroke d="M4.5 2.5v8M11.5 6.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4zm0 0c0 3.2-4 2.6-7 4.2m0 0a2 2 0 1 0 0 4 2 2 0 0 0 0-4z" width={1.5} />;
export const PlusIcon = () => <Stroke d="M8 3v10M3 8h10" />;
export const ComposeIcon = () => <Stroke d="M3 13h2.8L13 5.8 10.2 3 3 10.2V13zM8.8 4.4l2.8 2.8" />;
export const ChevronIcon = () => <Stroke d="m6 3.5 4.5 4.5L6 12.5" width={1.9} />;
export const CaretIcon = () => <Stroke d="m4 6 4 4 4-4" width={2} />;
export const ArrowUpIcon = () => <Stroke d="M8 13V3M3.5 7.5 8 3l4.5 4.5" width={2} />;
export const SidebarIcon = () => <Stroke d="M3.5 2.5h9a1.5 1.5 0 0 1 1.5 1.5v8a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12V4a1.5 1.5 0 0 1 1.5-1.5zM6.5 2.5v11" width={1.5} />;
export const MenuIcon = () => <Stroke d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />;
export const GearIcon = () => <Stroke d="M8 10.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4zM8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2M3.6 3.6 5 5M11 11l1.4 1.4M12.4 3.6 11 5M5 11l-1.4 1.4" width={1.5} />;
export const CheckIcon = () => <Stroke d="m3 8.5 3.2 3L13 4.5" width={2} />;

export function ModelIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 1.2 9.35 6.15 14.3 8 9.35 9.85 8 14.8 6.65 9.85 1.7 8l4.95-1.85L8 1.2z" />
    </svg>
  );
}
export const BackIcon = () => <Stroke d="M10 3.5 5.5 8l4.5 4.5" width={1.9} />;
export const CoinIcon = () => <Stroke d="M8 2v12M10.8 4.8C10.4 3.9 9.4 3.4 8 3.4S5.2 4.1 5.2 5.4c0 2.9 5.6 1.7 5.6 4.6 0 1.3-1.2 2-2.8 2s-2.6-.6-3-1.6" width={1.5} />;

// Settings icons.
export const CloseIcon = () => <Stroke d="m4 4 8 8M12 4l-8 8" />;
export const KeyIcon = () => <Stroke d="M5.5 13.5a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM7.7 8.3 13.5 2.5M11 5l2 2" width={1.5} />;
export const InfoIcon = () => <Stroke d="M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 7.5V11M8 5v.1" width={1.5} />;
export const UserIcon = () => <Stroke d="M8 8a2.8 2.8 0 1 0 0-5.6A2.8 2.8 0 0 0 8 8zM2.8 13.8c.6-2.4 2.6-3.6 5.2-3.6s4.6 1.2 5.2 3.6" width={1.5} />;
export const MailIcon = () => <Stroke d="M2 3.5h12v9H2zM2.3 4 8 8.8 13.7 4" width={1.5} />;
export const LockIcon = () => <Stroke d="M3.5 7h9v6.5h-9zM5.3 7V5a2.7 2.7 0 0 1 5.4 0v2" width={1.5} />;
export const LinkIcon = () => <Stroke d="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2.2-2.2A2.6 2.6 0 0 0 9 3.3l-.8.8M9.2 6.8a2.6 2.6 0 0 0-3.7 0L3.3 9A2.6 2.6 0 0 0 7 12.7l.8-.8" width={1.5} />;
export const DeviceIcon = () => <Stroke d="M3 3h10v7.5H3zM1.5 13h13" width={1.5} />;
export const TrashIcon = () => <Stroke d="M2.5 4.2h11M6 4.2V2.5h4v1.7M4 4.2l.6 9.3h6.8l.6-9.3" width={1.5} />;
export const SignOutIcon = () => <Stroke d="M6.5 2.5h-4v11h4M6.5 8h7M10.8 5.2 13.5 8l-2.7 2.8" width={1.5} />;
