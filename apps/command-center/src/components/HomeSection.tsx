'use client';

import { Suspense, useEffect, useId, useState, type ReactNode } from 'react';

/**
 * The server streams each panel independently. On a reloaded tab the browser
 * can defer the frame that reveals a completed panel, even past window.load.
 * Give normal streaming a chance to finish, then let React render just that
 * pending boundary from the same server children. Never refetch operator data.
 */
export function HomeSection({ children, label }: { children: ReactNode; label: string }) {
  const pendingId = useId();
  const [recovered, setRecovered] = useState(false);

  useEffect(() => {
    let timer: number | undefined;
    function afterLoad() {
      if (!document.getElementById(pendingId)) return;
      timer = window.setTimeout(() => {
        if (document.getElementById(pendingId)) setRecovered(true);
      }, 750);
    }

    if (document.readyState === 'complete') afterLoad();
    else window.addEventListener('load', afterLoad, { once: true });
    return () => {
      window.removeEventListener('load', afterLoad);
      window.clearTimeout(timer);
    };
  }, [pendingId]);

  return (
    <Suspense key={recovered ? 'recovered' : 'stream'} fallback={<p id={pendingId} role="status">{label}</p>}>
      {children}
    </Suspense>
  );
}
