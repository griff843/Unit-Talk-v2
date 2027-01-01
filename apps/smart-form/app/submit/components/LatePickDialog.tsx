'use client';

import { useEffect, useRef } from 'react';
import { Button } from '@/components/ui/button';

/**
 * Asks once more before a pick on a started game is sent. It opens in the middle of the screen, away
 * from the send button, so a double tap cannot confirm it.
 */
export function LatePickDialog({ notice, official, onCancel, onConfirm }: {
  notice: string;
  official: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return (
    <dialog ref={dialog} className="late-dialog" role="alertdialog" aria-labelledby="late-title" aria-describedby="late-notice" onCancel={onCancel}>
      <h2 id="late-title">This game has started</h2>
      <p id="late-notice">{notice}</p>
      <p>{official ? 'It will post to members as an Official pick.' : 'It will be saved as Track Only.'}</p>
      <div>
        <Button type="button" variant="outline" autoFocus onClick={onCancel}>Go back</Button>
        <Button type="button" className="submit-button" data-mode={official ? 'official' : 'track-only'} onClick={onConfirm}>
          {official ? 'Post anyway' : 'Save anyway'}
        </Button>
      </div>
    </dialog>
  );
}
