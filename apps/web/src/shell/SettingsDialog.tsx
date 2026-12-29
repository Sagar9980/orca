import { useEffect, useRef, useState, type ReactNode } from "react";
import { CloseIcon } from "../components/icons";
import { Button } from "../components/ui/button";

export interface SettingsTab {
  id: string;
  label: string;
  icon: ReactNode;
  content: ReactNode;
}

const FOCUSABLE = "a[href], button:not(:disabled), input:not(:disabled)";

/** A row in the dialog's nav: a tab, or an action such as signing out. */
export const settingsNavRow =
  "flex h-8 w-full flex-none items-center gap-2.5 rounded-md px-2.5 text-left text-[13px] whitespace-nowrap text-muted-foreground hover:bg-card hover:text-foreground aria-[current=page]:bg-card aria-[current=page]:text-foreground aria-[current=page]:shadow-[inset_0_0_0_1px_var(--color-border)] max-[640px]:w-auto [&>svg]:size-3.5 [&>svg]:shrink-0";

/** The settings popup: tabs on the left, the open one on the right. The screen behind it is inert (see Shell). */
export function SettingsDialog({
  tabs,
  initial,
  banner,
  footer,
  onClose,
}: {
  tabs: SettingsTab[];
  initial?: string;
  /** Shown above the first tab, until another one is picked. */
  banner?: ReactNode;
  /** Goes at the bottom of the nav. */
  footer?: ReactNode;
  onClose: () => void;
}) {
  const [active, setActive] = useState(initial ?? tabs[0]!.id);
  // Tabs stay mounted once opened, so looking at another one doesn't lose what was typed.
  const [visited, setVisited] = useState(() => new Set([active]));
  const [showBanner, setShowBanner] = useState(true);
  const panel = useRef<HTMLDivElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const pressedBackdrop = useRef(false);
  // Read while rendering: once the screen behind turns inert, its focused element loses focus.
  const [opener] = useState(() => document.activeElement);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    panel.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing) closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (opener instanceof HTMLElement) opener.focus();
    };
  }, [opener]);

  const open = (id: string) => {
    setActive(id);
    setVisited((cur) => new Set(cur).add(id));
    setShowBanner(false);
    pane.current?.scrollTo(0, 0);
  };

  /** Tab past either end of the dialog comes back in at the other one. */
  const wrapTo = (end: "first" | "last") => {
    const all = [...(panel.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].filter(
      (el) => el.getClientRects().length > 0,
    );
    all.at(end === "first" ? 0 : -1)?.focus();
  };

  return (
    <div
      className="fixed inset-x-0 top-tb bottom-0 z-48 grid place-items-center bg-background/65 p-6 backdrop-blur-[2px] max-[640px]:p-3"
      // Both halves of the click must land here: selecting text and letting go outside must not close the dialog.
      onPointerDown={(e) => (pressedBackdrop.current = e.target === e.currentTarget)}
      onClick={(e) => pressedBackdrop.current && e.target === e.currentTarget && onClose()}
    >
      <span tabIndex={0} className="sr-only" onFocus={() => wrapTo("last")} />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        tabIndex={-1}
        className="relative grid h-[min(560px,100%)] w-[min(820px,100%)] grid-cols-[190px_minmax(0,1fr)] overflow-hidden rounded-2xl border border-border-strong bg-panel text-[13px] shadow-[0_30px_70px_-20px_rgba(0,0,0,0.6)] outline-none max-[640px]:grid-cols-[minmax(0,1fr)] max-[640px]:grid-rows-[auto_minmax(0,1fr)]"
      >
        <nav
          aria-label="Settings"
          className="flex min-h-0 flex-col gap-0.5 border-r bg-background/45 p-2.5 max-[640px]:flex-row max-[640px]:overflow-x-auto max-[640px]:border-r-0 max-[640px]:border-b max-[640px]:p-2"
        >
          <h2
            id="settings-title"
            className="px-2.5 pt-1.5 pb-2.5 font-display text-[14.5px] leading-[1.2] font-bold max-[640px]:sr-only"
          >
            Settings
          </h2>
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={settingsNavRow}
              aria-current={tab.id === active ? "page" : undefined}
              onClick={() => open(tab.id)}
            >
              {tab.icon}
              {tab.label}
            </button>
          ))}
          {footer && <div className="mt-auto pt-2 max-[640px]:mt-0 max-[640px]:pt-0">{footer}</div>}
        </nav>
        <div className="flex min-h-0 min-w-0 flex-col">
          <header className="flex h-12 flex-none items-center justify-between gap-3 border-b pr-2.5 pl-5 max-[640px]:pl-4">
            <h3 className="truncate font-display text-[14.5px] leading-[1.2] font-bold">
              {tabs.find((tab) => tab.id === active)?.label}
            </h3>
            <Button variant="ghost" size="icon" onClick={onClose} aria-label="Close settings" title="Close (Esc)">
              <CloseIcon />
            </Button>
          </header>
          <div ref={pane} className="min-h-0 flex-1 overflow-y-auto px-5 py-2 max-[640px]:px-4">
            {showBanner && banner && <div className="py-2">{banner}</div>}
            {tabs.map(
              (tab) =>
                visited.has(tab.id) && (
                  <div key={tab.id} hidden={tab.id !== active}>
                    {tab.content}
                  </div>
                ),
            )}
          </div>
        </div>
      </div>
      <span tabIndex={0} className="sr-only" onFocus={() => wrapTo("first")} />
    </div>
  );
}

/** One setting: what it is on the left, its control on the right. */
export function SettingRow({
  label,
  htmlFor,
  description,
  children,
}: {
  label: ReactNode;
  /** The control's id, when the label names an input. */
  htmlFor?: string;
  description?: ReactNode;
  children?: ReactNode;
}) {
  const Label = htmlFor ? "label" : "p";
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b py-3 last:border-b-0">
      <div className="min-w-0 flex-[1_1_200px]">
        <Label htmlFor={htmlFor} className="flex items-center gap-2 font-semibold [&>svg]:size-4 [&>svg]:shrink-0">
          {label}
        </Label>
        {description && (
          <p className="mt-0.5 text-[12.5px] leading-[1.5] wrap-anywhere text-muted-foreground">{description}</p>
        )}
      </div>
      {children && <div className="flex max-w-full items-center gap-2">{children}</div>}
    </div>
  );
}
