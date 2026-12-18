'use client';

import { useEffect, useState } from 'react';
import { Brand, HealthLink, NavLinks, type SidebarHealthStatus, type SidebarNavGroup } from './WorkspaceSidebar';

type TopBarProps = {
  title: string;
  groups: SidebarNavGroup[];
  activeRoute: string;
  healthStatus: SidebarHealthStatus;
  healthLabel: string;
  onOpenNavigation: () => void;
  onOpenPalette: () => void;
};

function ThemeIcon({ dark }: { dark: boolean }) {
  return dark ? (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
    </svg>
  ) : (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2" />
      <path d="M12 20v2" />
      <path d="m4.93 4.93 1.41 1.41" />
      <path d="m17.66 17.66 1.41 1.41" />
      <path d="M2 12h2" />
      <path d="M20 12h2" />
      <path d="m6.34 17.66-1.41 1.41" />
      <path d="m19.07 4.93-1.41 1.41" />
    </svg>
  );
}


export function TopBar(props: TopBarProps) {
  const { title, groups, activeRoute, onOpenNavigation, onOpenPalette } = props;
  const [dark, setDark] = useState(true);
  useEffect(() => { setDark(document.documentElement.dataset.theme !== 'light'); }, []);
  function toggleTheme() {
    document.documentElement.dataset.theme = dark ? 'light' : 'dark';
    setDark(!dark);
  }
  return (
    <header className="cc-topbar">
      <div className="cc-toolbar">
        <Brand />
        <nav aria-label="Primary">
          <NavLinks group={groups[1]} current={activeRoute} />
        </nav>
        <button type="button" className="cc-jump" onClick={onOpenPalette} aria-label="Open command palette">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <circle cx="10" cy="10" r="7" /><path d="M15 15l6 6" />
          </svg>
          <span>Search</span><kbd>⌘ K</kbd>
        </button>
        <button type="button" onClick={toggleTheme} aria-label="Toggle color theme">
          <ThemeIcon dark={dark} />
        </button>
      </div>
      <div className="cc-compact">
        <nav aria-label="Workspace switcher">
          <NavLinks group={groups[0]} current={activeRoute} />
        </nav>
        <HealthLink {...props} />
      </div>
      <button type="button" className="cc-picker" onClick={onOpenNavigation}
        aria-label={'Open navigation: ' + title} aria-haspopup="dialog">
        {title}
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <path d="m3 6 5 5 5-5" />
        </svg>
      </button>
    </header>
  );
}
