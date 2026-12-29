import { useCallback, useEffect, useRef, type ComponentType } from "react";
import { authClient } from "./auth/client";
import { AccountSettings, DesktopSettings } from "./auth/Account";
import { Boot } from "./components/Boot";
import { ForgotPassword, Goodbye, ResetPassword, SignIn, SignUp } from "./auth/pages";
import { desktop, type DesktopBridge } from "./lib/desktop";
import { useTheme } from "./lib/hooks";
import { resetProjects } from "./projects/store";
import { Link, navigate, useLocation } from "./router";
import { Shell, type ShellRoute } from "./shell/Shell";

/** Pages for signed-out visitors. Signed-in visitors are sent to the app. */
const GUEST_ONLY: Record<string, ComponentType> = {
  "/sign-in": SignIn,
  "/sign-up": SignUp,
  "/forgot-password": ForgotPassword,
};
/** Pages anyone can open: they come from email links. */
const PUBLIC: Record<string, ComponentType> = {
  "/reset-password": ResetPassword,
  "/goodbye": Goodbye,
};

function shellRoute(path: string): ShellRoute | null {
  if (path === "/") return { view: "home" };
  const m = path.match(/^\/p\/([^/]+)(?:\/r\/([^/]+))?$/);
  if (!m) return null;
  try {
    const slug = decodeURIComponent(m[1]!);
    return m[2] ? { view: "run", slug, runId: decodeURIComponent(m[2]) } : { view: "project", slug };
  } catch {
    return null;
  }
}

/**
 * What the shell shows, and whether settings are open over it. /account is an address of its own (email links return
 * to it), but the screen behind it stays: it keeps the last route, so a live run isn't unmounted.
 */
function useShellRoute(path: string) {
  const route = shellRoute(path);
  const last = useRef<{ route: ShellRoute; href: string }>({ route: { view: "home" }, href: "/" });
  if (route) last.current = { route, href: path };
  const closeSettings = useCallback(() => navigate(last.current.href, { replace: true }), []);
  const settingsOpen = path === "/account";
  return { route: route ?? (settingsOpen ? last.current.route : null), settingsOpen, closeSettings };
}

export function App() {
  return desktop ? <DesktopApp bridge={desktop} /> : <WebApp />;
}

/** Everything is on this computer, so there is no sign-in and the server is never asked for anything. */
function DesktopApp({ bridge }: { bridge: DesktopBridge }) {
  const theme = useTheme();
  const { path } = useLocation();
  const { route, settingsOpen, closeSettings } = useShellRoute(path);
  if (!route) return <NotFound />;
  return (
    <>
      <Shell route={route} user={null} settingsOpen={settingsOpen} onToggleTheme={theme.toggle} />
      {settingsOpen && <DesktopSettings bridge={bridge} theme={theme} onClose={closeSettings} />}
    </>
  );
}

/** In a browser: projects come from the server, so it needs an account. */
function WebApp() {
  const theme = useTheme();
  const { path } = useLocation();
  const { route, settingsOpen, closeSettings } = useShellRoute(path);
  const { data: session, isPending, error } = authClient.useSession();
  // The client re-checks the session after sign-up, sign-in and so on. Only the first
  // check shows the loading screen; later ones must not unmount the page that's open.
  const checked = useRef(false);
  if (!isPending) checked.current = true;

  // A different person (or nobody) is signed in: drop the previous user's projects.
  const userId = session?.user.id ?? null;
  const lastUser = useRef(userId);
  useEffect(() => {
    if (lastUser.current !== userId) resetProjects();
    lastUser.current = userId;
  }, [userId]);

  const Public: ComponentType | undefined = PUBLIC[path];
  const GuestOnly: ComponentType | undefined = GUEST_ONLY[path];
  const known = Public || GuestOnly || route;

  if (Public) return <Public />;
  if (isPending && !checked.current) return <Boot>Starting Orca…</Boot>;
  if (error && !session) {
    return (
      <Boot>
        <p>Can't reach the Orca server. Check that it's running, then reload.</p>
      </Boot>
    );
  }
  if (!known) return <NotFound />;

  if (!session) {
    if (GuestOnly) return <GuestOnly />;
    // Keep the query (e.g. ?error= from a failed verification link) for the sign-in page.
    return <Redirect to={`/sign-in${window.location.search}`} />;
  }
  if (GuestOnly) return <Redirect to="/" />;
  return (
    <>
      <Shell route={route!} user={session.user} settingsOpen={settingsOpen} onToggleTheme={theme.toggle} />
      {settingsOpen && <AccountSettings session={session} theme={theme} onClose={closeSettings} />}
    </>
  );
}

function Redirect({ to }: { to: string }) {
  useEffect(() => navigate(to, { replace: true }), [to]);
  return <Boot>Starting Orca…</Boot>;
}

function NotFound() {
  return (
    <Boot>
      <p>There's nothing at this address.</p>
      <Link to="/">Go to Orca</Link>
    </Boot>
  );
}
