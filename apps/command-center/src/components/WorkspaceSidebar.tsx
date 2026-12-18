'use client';

import Link from '@/components/OperatorLink';
import { useEffect, useRef, useState } from 'react';

export type SidebarNavItem = {
  href: string;
  label: string;
  icon: React.ReactNode;
  match?: string[];
  unreadCount?: number;
  active?: boolean;
  unavailable?: boolean;
  workspace?: boolean;
};

export type SidebarNavGroup = {
  label: string;
  items: SidebarNavItem[];
};

export type SidebarHealthStatus = 'healthy' | 'warning' | 'critical';

type WorkspaceSidebarProps = {
  actor?: string;
  canSignOut?: boolean;
  navGroups: SidebarNavGroup[];
  activeRoute: string;
  healthStatus: SidebarHealthStatus;
  healthLabel?: string;
  mobileOpen: boolean;
  onCloseMobile: () => void;
};

function BoundaryBadge({ actor, canSignOut }: { actor?: string; canSignOut?: boolean }) {
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  async function signOut() {
    setPending(true);
    setError('');
    try {
      const response = await fetch('/api/session', { method: 'DELETE' });
      if (!response.ok) throw new Error('Sign-out refused');
      window.location.reload();
    } catch {
      setError('Could not sign out. Please try again.');
      setPending(false);
    }
  }

  return (
    <footer className="cc-identity">
      <span className="cc-avatar" aria-hidden="true">{actor?.slice(0, 2).toUpperCase() || '—'}</span>
      <div className="min-w-0">
        <strong data-testid="operator-identity">{actor ?? 'Identity unavailable'}</strong>
        <small>{actor === 'command-center:dev-bypass' ? 'Unauthenticated development' : actor ? 'Authenticated operator' : 'Identity unavailable'}</small>
        {canSignOut && <button type="button" disabled={pending} onClick={signOut}>{pending ? 'Signing out…' : 'Sign out'}</button>}
        {error && <p role="alert">{error}</p>}
      </div>
    </footer>
  );
}

export function Brand() {
  return <Link href="/" className="cc-brand">
    <span className="cc-mark" aria-hidden="true" />
    <span>UNIT TALK<small>Command Center</small></span>
  </Link>;
}

export function NavLinks({ group, current, onSelect }: {
  group: SidebarNavGroup;
  current: string;
  onSelect?: () => void;
}) {
  return <>{group.items.map(item => {
    const active = item.active ?? item.href === current;
    if (item.unavailable) return null;
    return (
      <Link key={item.href} href={item.href} onClick={onSelect}
        aria-current={active ? item.workspace ? 'location' : 'page' : undefined}>
        {item.icon}<span>{item.label}</span>
      </Link>
    );
  })}</>;
}

export function HealthLink({ healthStatus, healthLabel }: Pick<WorkspaceSidebarProps, 'healthStatus' | 'healthLabel'>) {
  return <Link href="/api-health" className="cc-health" data-state={healthStatus}>
    <span aria-hidden="true" />API {healthLabel ?? healthStatus}
  </Link>;
}

export function WorkspaceSidebar(props: WorkspaceSidebarProps) {
  const { actor, canSignOut, navGroups, activeRoute, mobileOpen, onCloseMobile } = props;
  const drawer = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const panel = drawer.current;
    if (!panel) return;
    if (mobileOpen) panel.showModal();
    else panel.close();
  }, [mobileOpen]);

  useEffect(() => {
    const wide = window.matchMedia('(min-width: 1024px)');
    function closeOnDesktop() { if (wide.matches) drawer.current?.close(); }
    wide.addEventListener('change', closeOnDesktop);
    return () => wide.removeEventListener('change', closeOnDesktop);
  }, []);

  return (
    <>
      <aside className="cc-rail">
        <Brand />
        <nav aria-label="Workspaces">
          <NavLinks group={navGroups[0]} current={activeRoute} />
        </nav>
        <HealthLink {...props} />
        <BoundaryBadge actor={actor} canSignOut={canSignOut} />
      </aside>
      <dialog ref={drawer} className="cc-drawer" aria-label="Command Center navigation"
        onClose={onCloseMobile} onClick={event => {
          if (event.target === event.currentTarget) onCloseMobile();
        }}>
        <div>
          <div className="cc-drawer-head">
            <strong>Command Center</strong>
            <button type="button" onClick={onCloseMobile} aria-label="Close navigation">Close ×</button>
          </div>
          <nav aria-label="Workspaces">
            <NavLinks group={navGroups[0]} current={activeRoute} onSelect={onCloseMobile} />
          </nav>
          <nav aria-label="Primary">
            <NavLinks group={navGroups[1]} current={activeRoute} onSelect={onCloseMobile} />
          </nav>
          <BoundaryBadge actor={actor} canSignOut={canSignOut} />
        </div>
      </dialog>
    </>
  );
}
