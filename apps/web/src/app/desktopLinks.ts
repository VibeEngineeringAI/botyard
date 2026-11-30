/**
 * botyard:// links opened while the desktop app is running. The shell hands
 * the route here instead of loading it, so it goes through the router like a
 * click: unsaved-changes guards can stop it, Back returns to where you were,
 * and opening the page you are already on adds no history entry.
 */
interface DesktopLinks {
  onDeepLink?: (callback: (route: unknown) => void) => () => void;
}

// The shell sends only routes it built from a validated link; check the shape anyway.
const appRoute = /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)?(?:\?[A-Za-z]+=[A-Za-z0-9_-]+)?$/;

export function followDesktopLinks(navigate: (href: string) => unknown, bridge?: DesktopLinks): () => void {
  const desktop = bridge ?? (globalThis as { botyardDesktop?: DesktopLinks }).botyardDesktop;
  if (!desktop?.onDeepLink) return () => {};
  return desktop.onDeepLink((route) => {
    if (typeof route === "string" && appRoute.test(route)) void navigate(route);
  });
}
