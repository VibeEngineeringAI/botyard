import { useBlocker } from "@tanstack/react-router";
import { useCallback, useRef, useState } from "react";
import { Button, Dialog } from "../../ui/index.ts";

/** Guard route changes, browser unload, and dismissal of an editor in a dialog. */
export function useUnsavedChanges(dirty: boolean, description: string) {
  const leaving = useRef(false);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const [close, setClose] = useState<(() => void) | null>(null);
  const blocker = useBlocker({
    shouldBlockFn: ({ current, next }) => dirtyRef.current && !leaving.current && current.pathname !== next.pathname,
    enableBeforeUnload: () => dirtyRef.current && !leaving.current,
    withResolver: true,
  });
  const resetRef = useRef(blocker.reset);
  resetRef.current = blocker.reset;
  const keep = () => {
    setClose(null);
    blocker.reset?.();
  };
  const dialog = (
    <Dialog
      open={blocker.status === "blocked" || !!close}
      title="Leave without saving?"
      onClose={keep}
      footer={
        <>
          <Button onClick={keep}>Keep editing</Button>
          <Button variant="danger" onClick={() => blocker.proceed ? blocker.proceed() : close?.()}>Discard changes</Button>
        </>
      }
    >
      <p className="m-0 text-[14px]">{description}</p>
    </Dialog>
  );
  const requestClose = (onClose: () => void) => {
    if (dirty) setClose(() => onClose);
    else onClose();
  };
  /** Takes away a question `requestClose` opened, e.g. once there is nothing left to discard. Route changes keep theirs. */
  const cancelClose = useCallback(() => setClose(null), []);
  /** Resets a blocked route change and takes away its question, e.g. once a save is already on its way. */
  const resetBlocker = useCallback(() => resetRef.current?.(), []);
  return { leaving, dialog, requestClose, cancelClose, resetBlocker };
}
