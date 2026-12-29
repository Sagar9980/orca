import { useCallback, useEffect, useState, type SyntheticEvent, type ReactNode } from "react";
import {
  ChevronIcon,
  DeviceIcon,
  InfoIcon,
  KeyIcon,
  LinkIcon,
  LockIcon,
  MailIcon,
  ModelIcon,
  SignOutIcon,
  ThemeIcon,
  TrashIcon,
  UserIcon,
} from "../components/icons";
import { Badge } from "../components/ui/badge";
import { Button, buttonVariants } from "../components/ui/button";
import { Input } from "../components/ui/input";
import {
  bridgeError,
  type ClaudeLoginStatus,
  type DesktopBridge,
  type KeyStatus,
  type VersionInfo,
  type ListedModel,
} from "../lib/desktop";
import type { Theme, useTheme } from "../lib/hooks";
import { cn } from "../lib/utils";
import { clearQuery, Link, navigate, useLocation } from "../router";
import { SettingRow, SettingsDialog, settingsNavRow } from "../shell/SettingsDialog";
import { appUrl, authClient, describeError, type SocialProvider } from "./client";
import { Notice, PasswordField, ProviderIcon, Submit, useAuthConfig } from "./ui";

type SessionData = NonNullable<ReturnType<typeof authClient.useSession>["data"]>;
type Note = { tone: "error" | "info" | "success"; text: ReactNode } | null;
type ThemeChoice = ReturnType<typeof useTheme>;

interface KeyProvider {
  provider: string;
  name: string;
  /** Whose account the key bills. */
  account: string;
  apiKeyLink: string;
  placeholder: string;
}
// API keys the desktop app can keep.
const KEY_PROVIDERS: KeyProvider[] = [
  {
    provider: "anthropic",
    name: "Anthropic",
    account: "Anthropic",
    apiKeyLink: "https://console.anthropic.com/settings/keys",
    placeholder: "sk-ant-…",
  },
  {
    provider: "grok",
    name: "Grok",
    account: "xAI",
    apiKeyLink: "https://grok.com/dashboard/api-keys",
    placeholder: "xai-…",
  },
  {
    provider: "openai",
    name: "OpenAI",
    account: "OpenAI",
    apiKeyLink: "https://platform.openai.com/api-keys",
    placeholder: "sk-…",
  },
];

/** Inputs and submit buttons at the dialog's size; other buttons use `size="sm"`. */
const field = "h-8 rounded-md px-2.5 text-[13px]";
const submitSize = "h-8 gap-[7px] rounded-md px-3 text-[12.5px]";
/** An input and its button on one line. */
const inline = "flex max-w-full items-center gap-2 [&_input]:w-[220px] [&_input]:min-w-0 [&_input]:shrink";
const intro = "border-b py-3 text-[12.5px] leading-[1.5] text-muted-foreground";
const check =
  "flex cursor-pointer items-start gap-[9px] text-[13px] text-muted-foreground [&_input]:mt-[3px] [&_input]:accent-primary";

const PROVIDER_LABEL: Record<string, string> = { credential: "Email and password", github: "GitHub", google: "Google" };

/** What the last action did, above the rows it belongs to. */
function NoteLine({ note }: { note: Note }) {
  return (
    note && (
      <div className="py-2">
        <Notice tone={note.tone}>{note.text}</Notice>
      </div>
    )
  );
}

/** The desktop app's settings: what agents run on. There is no account to manage, everything is on this computer. */
export function DesktopSettings({
  bridge,
  theme,
  onClose,
}: {
  bridge: DesktopBridge;
  theme: ThemeChoice;
  onClose: () => void;
}) {
  return (
    <SettingsDialog
      onClose={onClose}
      tabs={[
        { id: "claude", label: "Claude Code", icon: <ModelIcon />, content: <ClaudeCodeSection bridge={bridge} /> },
        { id: "keys", label: "Models & keys", icon: <KeyIcon />, content: <KeysSection bridge={bridge} /> },
        { id: "appearance", label: "Appearance", icon: <ThemeIcon />, content: <AppearanceSection theme={theme} /> },
        { id: "about", label: "About", icon: <InfoIcon />, content: <AboutSection bridge={bridge} /> },
      ]}
    />
  );
}

export function AccountSettings({
  session,
  theme,
  onClose,
}: {
  session: SessionData;
  theme: ThemeChoice;
  onClose: () => void;
}) {
  const { query } = useLocation();
  // Links from emails and sign-in providers come back here. Open the tab they are about.
  const [arrival] = useState<{ tab?: string; note: Note }>(() =>
    query.get("email") === "changed"
      ? { tab: "email", note: { tone: "success", text: "Your email address is updated." } }
      : query.get("error")
        ? {
            tab: "methods",
            note: { tone: "error", text: describeError({ code: query.get("error")!.toUpperCase() }) },
          }
        : { note: null },
  );
  useEffect(() => clearQuery("email", "error"), []);

  const [accounts, setAccounts] = useState<{ id: string; providerId: string }[] | null>(null);
  const loadAccounts = useCallback(async () => {
    const { data } = await authClient.listAccounts();
    setAccounts(data ?? []);
  }, []);
  useEffect(() => void loadAccounts(), [loadAccounts]);
  const hasPassword = accounts?.some((a) => a.providerId === "credential") ?? true;

  const signOut = async () => {
    await authClient.signOut();
    navigate("/sign-in", { replace: true });
  };

  return (
    <SettingsDialog
      onClose={onClose}
      initial={arrival.tab}
      banner={arrival.note && <Notice tone={arrival.note.tone}>{arrival.note.text}</Notice>}
      footer={
        <button type="button" className={settingsNavRow} onClick={signOut}>
          <SignOutIcon />
          Sign out
        </button>
      }
      tabs={[
        { id: "profile", label: "Profile", icon: <UserIcon />, content: <ProfileSection session={session} /> },
        { id: "email", label: "Email", icon: <MailIcon />, content: <EmailSection session={session} /> },
        {
          id: "password",
          label: "Password",
          icon: <LockIcon />,
          content: <PasswordSection hasPassword={hasPassword} email={session.user.email} />,
        },
        {
          id: "methods",
          label: "Sign-in methods",
          icon: <LinkIcon />,
          content: <MethodsSection accounts={accounts} reload={loadAccounts} />,
        },
        {
          id: "devices",
          label: "Devices",
          icon: <DeviceIcon />,
          content: <SessionsSection currentId={session.session.id} />,
        },
        { id: "appearance", label: "Appearance", icon: <ThemeIcon />, content: <AppearanceSection theme={theme} /> },
        { id: "delete", label: "Delete account", icon: <TrashIcon />, content: <DeleteSection /> },
      ]}
    />
  );
}

const THEMES: { value: Theme | null; label: string }[] = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: null, label: "System" },
];

function AppearanceSection({ theme }: { theme: ThemeChoice }) {
  return (
    <SettingRow label="Theme" description="System follows this computer's light or dark mode.">
      <div role="group" aria-label="Theme" className="flex h-8 rounded-md border bg-background p-0.5">
        {THEMES.map(({ value, label }) => (
          <button
            key={label}
            type="button"
            aria-pressed={theme.theme === value}
            className="rounded-[6px] px-3 text-[12.5px] text-muted-foreground hover:text-foreground aria-pressed:bg-card aria-pressed:font-semibold aria-pressed:text-foreground aria-pressed:shadow-[0_0_0_1px_var(--color-border-strong)]"
            onClick={() => theme.pick(value)}
          >
            {label}
          </button>
        ))}
      </div>
    </SettingRow>
  );
}

function AboutSection({ bridge }: { bridge: DesktopBridge }) {
  const [info, setInfo] = useState<VersionInfo | null>(null);
  useEffect(() => {
    bridge.version().then(setInfo, () => {});
  }, [bridge]);
  return (
    <>
      {info && (
        <SettingRow
          label={`Orca ${info.version}`}
          description={
            info.ready
              ? `Version ${info.ready} is ready and installs when you quit.`
              : info.updatesItself
                ? "It updates itself."
                : "This build doesn't update itself."
          }
        >
          {!info.ready && !info.updatesItself && (
            <a
              href="https://github.com/Sagar9980/orca/releases"
              target="_blank"
              rel="noreferrer"
              className={buttonVariants({ variant: "secondary", size: "sm" })}
            >
              See new versions
            </a>
          )}
        </SettingRow>
      )}
      <SettingRow
        label="Your data"
        description="Your projects, runs and keys are kept on this computer. Orca needs no account."
      />
    </>
  );
}

function ProfileSection({ session }: { session: SessionData }) {
  const [name, setName] = useState(session.user.name ?? "");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);

  const submit = async (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setNote(null);
    const { error } = await authClient.updateUser({ name: name.trim() });
    setBusy(false);
    setNote(error ? { tone: "error", text: describeError(error) } : { tone: "success", text: "Name saved." });
  };

  return (
    <form onSubmit={submit}>
      <NoteLine note={note} />
      <SettingRow label="Name" htmlFor="acct-name" description="The name Orca uses when it talks to you.">
        <div className={inline}>
          <Input
            className={field}
            id="acct-name"
            autoComplete="name"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <Submit className={submitSize} busy={busy} disabled={!name.trim() || name.trim() === session.user.name}>
            Save
          </Submit>
        </div>
      </SettingRow>
    </form>
  );
}

/** The Claude Code login on this computer, which runs come through first. Signing in happens in Claude Code. */
function ClaudeCodeSection({ bridge }: { bridge: DesktopBridge }) {
  const [login, setLogin] = useState<ClaudeLoginStatus | null>(null);
  const [checking, setChecking] = useState(false);

  const check = useCallback(async () => {
    setChecking(true);
    try {
      setLogin(await bridge.claudeLogin());
    } catch (err) {
      setLogin({ signedIn: false, installed: false, email: null, plan: null, detail: bridgeError(err), models: [] });
    } finally {
      setChecking(false);
    }
  }, [bridge]);
  useEffect(() => void check(), [check]);

  // Claude Code reports the plan as "Claude Pro" or as "pro", depending on its version.
  const plan = login?.plan
    ? /^claude\b/i.test(login.plan)
      ? login.plan
      : `Claude ${login.plan.charAt(0).toUpperCase()}${login.plan.slice(1)}`
    : null;

  return (
    <>
      <SettingRow
        label="Claude Code login"
        description={
          login === null
            ? "Checking Claude Code…"
            : login.signedIn
              ? `Signed in${login.email ? ` as ${login.email}` : ""}`
              : "Not signed in"
        }
      >
        {login?.signedIn && <Badge tone="tone-success">{plan ?? "Signed in"}</Badge>}
        <Button variant="secondary" size="sm" onClick={check} disabled={checking}>
          {checking ? "Checking…" : "Check again"}
        </Button>
      </SettingRow>
      {login && !login.signedIn && (
        <div className="border-b py-3">
          <Notice tone="info">
            {login.installed ? (
              <>
                Claude Code isn't signed in. Run <code className="font-mono">claude auth login</code> in a terminal,
                then check again.
              </>
            ) : (
              <>
                Install{" "}
                <a
                  href="https://claude.com/product/claude-code"
                  target="_blank"
                  rel="noreferrer"
                  className="text-primary"
                >
                  Claude Code
                </a>{" "}
                and run <code className="font-mono">claude auth login</code> in a terminal, then check again.
              </>
            )}
          </Notice>
        </div>
      )}
      <p className="py-3 text-[12.5px] leading-[1.5] text-muted-foreground">
        Runs use this login first, so agents work on your own Claude plan. An API key is only used when Claude Code
        isn't signed in.
      </p>
    </>
  );
}

function KeysSection({ bridge }: { bridge: DesktopBridge }) {
  return (
    <>
      <p className={intro}>
        Agents call models with your own keys. They're encrypted with this computer's keychain and never sent to Orca's
        servers.
      </p>
      {KEY_PROVIDERS.map((p) => (
        <ApiKeyRow key={p.provider} bridge={bridge} {...p} />
      ))}
    </>
  );
}

/** A provider key kept by the desktop app. The page sends a new key but never reads one back. */
function ApiKeyRow({
  bridge,
  provider,
  name,
  account,
  apiKeyLink,
  placeholder,
}: KeyProvider & { bridge: DesktopBridge }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<KeyStatus | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);
  const [models, setModels] = useState<ListedModel[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [modelsNote, setModelsNote] = useState<string | null>(null);

  useEffect(() => {
    bridge.keyStatus(provider).then(setStatus, () => setStatus({ source: null, last4: null }));
  }, [bridge, provider]);

  // The list is whatever this key can call right now, so a replaced key loads a new list. It costs a request, so it
  // waits until the row is opened.
  const wanted = open || models !== null;
  useEffect(() => {
    if (!wanted) return;
    if (!status?.source) {
      setModels(null);
      setSelected(null);
      setModelsNote(null);
      return;
    }
    let live = true;
    setModels(null);
    setModelsNote(null);
    bridge
      .models(provider)
      .then((list) => {
        if (!live) return;
        setModels(list.models);
        setSelected(list.selected);
      })
      .catch((err) => {
        if (!live) return;
        setModels([]);
        setModelsNote(bridgeError(err));
      });
    return () => {
      live = false;
    };
  }, [bridge, provider, status?.source, status?.last4, wanted]);

  const pick = async (id: string) => {
    const previous = selected;
    setSelected(id);
    setModelsNote(null);
    try {
      const list = await bridge.saveModel(provider, id);
      setSelected(list.selected);
    } catch (err) {
      setSelected(previous);
      setModelsNote(bridgeError(err));
    }
  };

  const submit = async (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setNote(null);
    try {
      setStatus(await bridge.saveKey(key.trim(), provider));
      setKey("");
      setNote({ tone: "success", text: "Key checked and saved." });
    } catch (err) {
      setNote({ tone: "error", text: bridgeError(err) });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    setNote(null);
    try {
      setStatus(await bridge.removeKey(provider));
      setNote({ tone: "success", text: "Key removed from this computer." });
    } catch (err) {
      setNote({ tone: "error", text: bridgeError(err) });
    } finally {
      setBusy(false);
    }
  };

  const keyId = `acct-api-key-${provider}`;
  return (
    <div className="border-b last:border-b-0">
      <button
        type="button"
        className="flex min-h-12 w-full items-center gap-2.5 py-2 text-left"
        aria-expanded={open}
        aria-controls={`${keyId}-panel`}
        onClick={() => setOpen((o) => !o)}
      >
        <span className={cn("text-faint transition-transform [&_svg]:size-3", open && "rotate-90")}>
          <ChevronIcon />
        </span>
        <span className="flex-1 font-semibold">{name}</span>
        {status === null ? (
          <span className="text-[12.5px] text-muted-foreground">Loading…</span>
        ) : status.source ? (
          <>
            <span className="font-mono text-xs text-muted-foreground">
              <span className="sr-only">Key ending in </span>…{status.last4}
            </span>
            {status.source === "saved" ? (
              <Badge tone="tone-success">Saved</Badge>
            ) : (
              <Badge tone="tone-muted">From .env</Badge>
            )}
          </>
        ) : (
          <span className="text-[12.5px] text-primary">Add key</span>
        )}
      </button>
      <div id={`${keyId}-panel`} hidden={!open} className="flex flex-col gap-3 pb-4 pl-[22px]">
        {note && <Notice tone={note.tone}>{note.text}</Notice>}
        <form className="flex flex-col gap-1.5" onSubmit={submit}>
          <div className="flex items-end gap-2">
            <div className="min-w-0 flex-1 [&_input]:w-full">
              <PasswordField
                label={status?.source === "saved" ? "Replace key" : "API key"}
                id={keyId}
                className={field}
                autoComplete="off"
                spellCheck={false}
                placeholder={placeholder}
                required
                value={key}
                onChange={(e) => setKey(e.target.value)}
              />
            </div>
            <Submit className={submitSize} busy={busy} disabled={!key.trim()}>
              Check and save
            </Submit>
          </div>
          <div className="flex items-center justify-between gap-3 text-[12.5px] text-muted-foreground">
            <span>
              Billed to your {account} account.{" "}
              <a href={apiKeyLink} target="_blank" rel="noreferrer" className="text-primary">
                Get a key
              </a>
            </span>
            {status?.source === "saved" && (
              <Button variant="link" onClick={remove} disabled={busy}>
                Remove key
              </Button>
            )}
          </div>
        </form>
        {status?.source && (
          <fieldset className="min-w-0">
            <legend className="mb-1.5 text-[13px] font-semibold">Model</legend>
            {modelsNote && <Notice tone="error">{modelsNote}</Notice>}
            {models === null ? (
              <p className="text-[12.5px] text-muted-foreground">Loading models…</p>
            ) : models.length === 0 ? (
              !modelsNote && <Notice tone="info">This key didn't return any chat models.</Notice>
            ) : (
              <ul className="max-h-44 overflow-auto rounded-md border bg-card p-1">
                {models.map((model) => (
                  <li key={model.id}>
                    <label className="flex cursor-pointer items-center gap-2.5 rounded-sm px-2 py-1 hover:bg-panel">
                      <input
                        type="radio"
                        name={`acct-model-${provider}`}
                        className="size-3.5 shrink-0 accent-primary"
                        checked={selected === model.id}
                        onChange={() => void pick(model.id)}
                      />
                      <span className="min-w-0 truncate font-mono text-xs">{model.id}</span>
                      {model.name !== model.id && (
                        <span className="ml-auto min-w-0 truncate text-xs text-muted-foreground">{model.name}</span>
                      )}
                    </label>
                  </li>
                ))}
              </ul>
            )}
          </fieldset>
        )}
      </div>
    </div>
  );
}

function EmailSection({ session }: { session: SessionData }) {
  const [newEmail, setNewEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);

  const submit = async (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setNote(null);
    const target = newEmail.trim();
    const { error } = await authClient.changeEmail({ newEmail: target, callbackURL: appUrl("/account?email=changed") });
    setBusy(false);
    if (error) return setNote({ tone: "error", text: describeError(error) });
    setNewEmail("");
    setNote({
      tone: "info",
      text: (
        <>
          To approve the change, open the email we sent to <strong>{session.user.email}</strong>. Then we'll send a link
          to <strong>{target}</strong> to verify it.
        </>
      ),
    });
  };

  return (
    <form onSubmit={submit}>
      <NoteLine note={note} />
      <SettingRow label="Current email" description={session.user.email}>
        {session.user.emailVerified ? (
          <Badge tone="tone-success">Verified</Badge>
        ) : (
          <Badge tone="tone-muted">Not verified</Badge>
        )}
      </SettingRow>
      <SettingRow label="New email" htmlFor="acct-email" description="You approve the change from your current email.">
        <div className={inline}>
          <Input
            className={field}
            id="acct-email"
            type="email"
            autoComplete="email"
            required
            value={newEmail}
            onChange={(e) => setNewEmail(e.target.value)}
          />
          <Submit
            className={submitSize}
            busy={busy}
            disabled={!newEmail.trim() || newEmail.trim().toLowerCase() === session.user.email.toLowerCase()}
          >
            Change
          </Submit>
        </div>
      </SettingRow>
    </form>
  );
}

function PasswordSection({ hasPassword, email }: { hasPassword: boolean; email: string }) {
  const min = useAuthConfig()?.minPasswordLength ?? 10;
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [signOutOthers, setSignOutOthers] = useState(true);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);

  if (!hasPassword) {
    return (
      <SettingRow
        label="No password yet"
        description="You sign in with a connected account. To add a password, we'll email you a link to set it."
      >
        <Link
          to={`/forgot-password?email=${encodeURIComponent(email)}`}
          className={buttonVariants({ variant: "secondary", size: "sm" })}
        >
          Set a password
        </Link>
      </SettingRow>
    );
  }

  const submit = async (e: SyntheticEvent) => {
    e.preventDefault();
    if (next.length < min) return setNote({ tone: "error", text: `Use at least ${min} characters.` });
    setBusy(true);
    setNote(null);
    const { error } = await authClient.changePassword({
      currentPassword: current,
      newPassword: next,
      revokeOtherSessions: signOutOthers,
    });
    setBusy(false);
    if (error) return setNote({ tone: "error", text: describeError(error) });
    setCurrent("");
    setNext("");
    setNote({ tone: "success", text: "Password changed. We emailed you a notice." });
  };

  return (
    <form className="flex max-w-[340px] flex-col gap-3 py-3" onSubmit={submit}>
      <p className="text-[12.5px] leading-[1.5] text-muted-foreground">
        At least {min} characters. We email you whenever it changes.
      </p>
      {note && <Notice tone={note.tone}>{note.text}</Notice>}
      <PasswordField
        label="Current password"
        id="acct-current"
        className={field}
        autoComplete="current-password"
        required
        value={current}
        onChange={(e) => setCurrent(e.target.value)}
      />
      <PasswordField
        label="New password"
        id="acct-new"
        className={field}
        autoComplete="new-password"
        required
        value={next}
        onChange={(e) => setNext(e.target.value)}
      />
      <label className={check}>
        <input type="checkbox" checked={signOutOthers} onChange={(e) => setSignOutOthers(e.target.checked)} />
        Sign out my other devices
      </label>
      <Submit className={cn(submitSize, "self-start")} busy={busy} disabled={!current || !next}>
        Change password
      </Submit>
    </form>
  );
}

function MethodsSection({
  accounts,
  reload,
}: {
  accounts: { id: string; providerId: string }[] | null;
  reload: () => Promise<void>;
}) {
  const config = useAuthConfig();
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<Note>(null);
  const linked = new Set(accounts?.map((a) => a.providerId));
  const available = (config?.socialProviders ?? []).filter((p) => !linked.has(p));

  const connect = async (provider: SocialProvider) => {
    setBusy(provider);
    const { error } = await authClient.linkSocial({
      provider,
      callbackURL: appUrl("/account"),
      errorCallbackURL: appUrl("/account"),
    });
    if (error) {
      setBusy(null);
      setNote({ tone: "error", text: describeError(error) });
    }
  };

  const disconnect = async (accountId: string, providerId: string) => {
    setBusy(providerId);
    setNote(null);
    const { error } = await authClient.unlinkAccount({ accountId });
    setBusy(null);
    if (error) setNote({ tone: "error", text: describeError(error) });
    else {
      setNote({ tone: "success", text: `${PROVIDER_LABEL[providerId] ?? providerId} disconnected.` });
      await reload();
    }
  };

  return (
    <>
      <NoteLine note={note} />
      {accounts === null ? (
        <p className="py-3 text-muted-foreground">Loading…</p>
      ) : (
        <>
          {accounts.map((a) => (
            <SettingRow
              key={a.id}
              label={
                <>
                  {a.providerId !== "credential" && <ProviderIcon provider={a.providerId as SocialProvider} />}
                  {PROVIDER_LABEL[a.providerId] ?? a.providerId}
                </>
              }
            >
              {accounts.length > 1 && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => disconnect(a.id, a.providerId)}
                  disabled={busy !== null}
                >
                  Disconnect
                </Button>
              )}
            </SettingRow>
          ))}
          {available.map((p) => (
            <SettingRow
              key={p}
              label={
                <>
                  <ProviderIcon provider={p} />
                  {PROVIDER_LABEL[p]}
                </>
              }
              description="Not connected"
            >
              <Button variant="secondary" size="sm" onClick={() => connect(p)} disabled={busy !== null}>
                Connect
              </Button>
            </SettingRow>
          ))}
        </>
      )}
    </>
  );
}

interface DeviceSession {
  id: string;
  token: string;
  userAgent?: string | null;
  ipAddress?: string | null;
  createdAt: Date | string;
}

/** "Chrome on macOS" from a user-agent string, good enough to recognise a device. */
function describeDevice(ua?: string | null): string {
  if (!ua) return "Unknown device";
  if (ua.includes("Electron")) return "Orca desktop app";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : /curl\//.test(ua)
            ? "curl"
            : "Browser";
  const os = /iPhone|iPad/.test(ua)
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Mac OS X/.test(ua)
        ? "macOS"
        : /Windows/.test(ua)
          ? "Windows"
          : /Linux/.test(ua)
            ? "Linux"
            : "";
  return os ? `${browser} on ${os}` : browser;
}

function SessionsSection({ currentId }: { currentId: string }) {
  const [sessions, setSessions] = useState<DeviceSession[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);

  const load = useCallback(async () => {
    const { data } = await authClient.listSessions();
    setSessions((data as DeviceSession[] | null) ?? []);
  }, []);
  useEffect(() => void load(), [load]);

  const revoke = async (token: string) => {
    setBusy(true);
    const { error } = await authClient.revokeSession({ token });
    setBusy(false);
    if (error) setNote({ tone: "error", text: describeError(error) });
    await load();
  };

  const revokeOthers = async () => {
    setBusy(true);
    const { error } = await authClient.revokeOtherSessions();
    setBusy(false);
    setNote(
      error
        ? { tone: "error", text: describeError(error) }
        : { tone: "success", text: "Signed out of your other devices." },
    );
    await load();
  };

  const others = sessions?.filter((s) => s.id !== currentId).length ?? 0;

  return (
    <>
      <NoteLine note={note} />
      {sessions === null ? (
        <p className="py-3 text-muted-foreground">Loading…</p>
      ) : (
        sessions.map((s) => (
          <SettingRow
            key={s.id}
            label={describeDevice(s.userAgent)}
            description={
              <>
                Since{" "}
                {new Date(s.createdAt).toLocaleDateString(undefined, {
                  month: "short",
                  day: "numeric",
                  year: "numeric",
                })}
                {s.ipAddress ? ` · ${s.ipAddress}` : ""}
              </>
            }
          >
            {s.id === currentId ? (
              <Badge tone="tone-success">This device</Badge>
            ) : (
              <Button variant="secondary" size="sm" onClick={() => revoke(s.token)} disabled={busy}>
                Sign out
              </Button>
            )}
          </SettingRow>
        ))
      )}
      {others > 0 && (
        <Button variant="secondary" size="sm" className="my-3" onClick={revokeOthers} disabled={busy}>
          Sign out of {others} other {others === 1 ? "device" : "devices"}
        </Button>
      )}
    </>
  );
}

function DeleteSection() {
  const [confirming, setConfirming] = useState(false);
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);

  const submit = async (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setNote(null);
    const { error } = await authClient.deleteUser({ callbackURL: appUrl("/goodbye") });
    setBusy(false);
    if (error) return setNote({ tone: "error", text: describeError(error) });
    setConfirming(false);
    setNote({
      tone: "info",
      text: "Check your email. Your account is deleted only after you open the link we sent, within 24 hours.",
    });
  };

  return (
    <>
      <NoteLine note={note} />
      <SettingRow
        label="Delete account"
        description="Removes your account and everything in it. This can't be undone."
      >
        {!confirming && (
          <Button variant="destructive-outline" size="sm" onClick={() => setConfirming(true)}>
            Delete my account…
          </Button>
        )}
      </SettingRow>
      {confirming && (
        <form className="flex flex-col gap-3 py-3" onSubmit={submit}>
          <label className={check}>
            <input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />I understand
            my runs and settings will be deleted for good
          </label>
          <div className="flex flex-wrap gap-2">
            <Submit className={submitSize} busy={busy} disabled={!understood} variant="destructive">
              Email me a deletion link
            </Submit>
            <Button variant="secondary" size="sm" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </>
  );
}
