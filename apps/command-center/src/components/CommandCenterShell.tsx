'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { CommandPalette } from '@/components/CommandPalette';
import { TopBar } from '@/components/TopBar';
import { SidebarHealthStatus, SidebarNavGroup, WorkspaceSidebar } from '@/components/WorkspaceSidebar';
import type { CommandEntry } from '@/lib/command-palette-model';
import {
  retainPrivilegedHealthAcrossPublicLiveness,
  type GlobalHealth,
} from '@/lib/global-health-contract';
import {
  getPrimaryCommandCenterRoutes,
  getPrimaryRouteForPath,
  getRouteMeta,
  COMMAND_CENTER_WORKSPACES,
  getActiveWorkspace,
  type CommandCenterPrimaryIcon,
  type CommandCenterRoute,
} from '@/lib/command-center-nav';

type CommandCenterShellProps = {
  children: React.ReactNode;
  initialHealth: GlobalHealth | null;
  actor?: string;
  canSignOut?: boolean;
};

function icon(path: React.ReactNode) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      {path}
    </svg>
  );
}

const PRIMARY_ICONS: Record<CommandCenterPrimaryIcon, React.ReactNode> = {
  overview: icon(<><path d="M4 5h16v14H4z" /><path d="M4 10h16" /><path d="M9 10v9" /></>),
  review: icon(<><path d="M8 6h13" /><path d="M8 12h13" /><path d="M8 18h13" /><path d="M3 6h.01" /><path d="M3 12h.01" /><path d="M3 18h.01" /></>),
  picks: icon(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18" /><path d="M9 4v16" /></>),
  settlement: icon(<><path d="M4 4h16v16H4z" /><path d="m8 12 2.5 2.5L16 9" /></>),
  exceptions: icon(<><path d="M12 3 2.5 20h19L12 3Z" /><path d="M12 9v4" /><path d="M12 17h.01" /></>),
  health: icon(<path d="M3 12h4l3-9 4 18 3-9h4" />),
};

function buildNavigation(pathname: string): { groups: SidebarNavGroup[]; commands: CommandEntry[] } {
  const routes = getPrimaryCommandCenterRoutes();
  const activeWorkspace = getActiveWorkspace(pathname);
  return {
    groups: [{
      label: 'Workspaces',
      items: COMMAND_CENTER_WORKSPACES.map((workspace) => ({
        href: workspace.href, label: workspace.label, workspace: true,
        icon: PRIMARY_ICONS[workspace.id === 'operations' ? 'overview' : workspace.id === 'intelligence' ? 'health' : 'review'],
        active: activeWorkspace === workspace.id, unavailable: !workspace.available,
      })),
    }, {
      label: COMMAND_CENTER_WORKSPACES.find((workspace) => workspace.id === activeWorkspace)!.label,
      items: routes.filter((route) => route.workspace === activeWorkspace).map((routeEntry) => ({
        href: routeEntry.href,
        label: routeEntry.label,
        icon: PRIMARY_ICONS[routeEntry.primaryIcon!],
      })),
    }],
    commands: routes.map((routeEntry) => ({
      href: routeEntry.href,
      label: routeEntry.label,
      group: routeEntry.workspace === 'intelligence' ? 'Intelligence' : 'Operations',
      keywords: [routeEntry.description],
    })),
  };
}

function titleize(pathname: string) {
  const segment = pathname.split('/').filter(Boolean).at(-1) ?? 'Overview';
  return segment.split('-').map((value) => value.charAt(0).toUpperCase() + value.slice(1)).join(' ');
}

function resolveChrome(pathname: string, routeEntry: CommandCenterRoute | null) {
  const primaryHref = getPrimaryRouteForPath(pathname);
  const title = routeEntry?.label ?? titleize(pathname);
  return {
    activeRoute: primaryHref ?? '',
    title,
  };
}

function displayHealth(health: GlobalHealth | null): { status: SidebarHealthStatus; label: string } {
  if (health?.status === 'healthy') return { status: 'healthy', label: 'healthy' };
  if (health?.status === 'degraded') return { status: 'warning', label: 'degraded' };
  if (health?.status === 'down') return { status: 'critical', label: 'down' };
  return { status: 'warning', label: health ? 'unknown' : 'unavailable' };
}

function useGlobalHealth(initialHealth: GlobalHealth | null): { status: SidebarHealthStatus; label: string } {
  const [health, setHealth] = useState<GlobalHealth | null>(initialHealth);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const response = await fetch('/api/health', { cache: 'no-store' });
        const body: unknown = await response.json();
        if (cancelled) return;
        if (!response.ok) {
          throw new Error(`Health request failed: ${response.status}`);
        }
        // Bearer-authenticated navigations cannot safely expose their secret to
        // browser JavaScript. In that deployment the public endpoint returns
        // liveness only, so retain the privileged server-rendered snapshot.
        setHealth((current) => retainPrivilegedHealthAcrossPublicLiveness(current, body));
      } catch (error) {
        console.error('Command Center health refresh failed', error);
        if (!cancelled) setHealth(null);
      }
    };
    void load();
    const id = window.setInterval(load, 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, []);

  return displayHealth(health);
}

function RouteDispositionNotice({ routeEntry }: { routeEntry: CommandCenterRoute | null }) {
  if (!routeEntry || routeEntry.classification === 'authoritative') return null;

  const tone = routeEntry.classification === 'degraded'
    ? 'border-amber-500/35 bg-amber-500/10 text-amber-100'
    : 'border-sky-500/25 bg-sky-500/10 text-sky-100';

  return (
    <aside className={`mb-6 rounded-2xl border px-4 py-3 ${tone}`} data-route-classification={routeEntry.classification}>
      <div className="text-xs font-semibold uppercase tracking-[0.2em]">{routeEntry.classification} surface</div>
      <p className="mt-1 text-sm opacity-90">{routeEntry.classificationReason}</p>
    </aside>
  );
}

export function CommandCenterShell({ children, initialHealth, actor, canSignOut }: CommandCenterShellProps) {
  const pathname = usePathname();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const navigation = useMemo(() => buildNavigation(pathname), [pathname]);
  const routeEntry = getRouteMeta(pathname);
  const chrome = resolveChrome(pathname, routeEntry);
  const health = useGlobalHealth(initialHealth);

  useEffect(() => {
    setMobileOpen(false);
  }, [pathname]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setMobileOpen(false);
        setPaletteOpen((current) => !current);
      }
      if (event.key === 'Escape') {
        setMobileOpen(false);
        setPaletteOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <>
      <WorkspaceSidebar
        actor={actor}
        canSignOut={canSignOut}
        navGroups={navigation.groups}
        activeRoute={chrome.activeRoute}
        healthStatus={health.status}
        healthLabel={health.label}
        mobileOpen={mobileOpen}
        onCloseMobile={() => setMobileOpen(false)}
      />
      <div className="cc-stage">
        <TopBar
          groups={navigation.groups}
          activeRoute={chrome.activeRoute}
          title={chrome.title}
          healthLabel={health.label}
          healthStatus={health.status}
          onOpenNavigation={() => setMobileOpen(true)}
          onOpenPalette={() => setPaletteOpen(true)}
        />
        <main id="main-content" className="cc-content" tabIndex={-1}>
          {pathname !== '/' && (
            <header className="cc-page-heading">
              <h1>{chrome.title}</h1>
            </header>
          )}
          <RouteDispositionNotice routeEntry={routeEntry} />
          {children}
        </main>
      </div>
      <CommandPalette entries={navigation.commands} open={paletteOpen} onClose={() => setPaletteOpen(false)} />
    </>
  );
}
