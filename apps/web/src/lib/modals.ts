/**
 * The modal dialogs open right now, in the order they were opened.
 *
 * A `<dialog open>` is not necessarily a modal: an inline chart or frame keeps
 * a non-modal dialog in the page so it can be promoted to the top layer later
 * without remounting. Android's Back and anything else that asks "which modal
 * is on top?" must ignore those, and must follow open order rather than DOM
 * order (a portalled viewer opened from inside a drawer sits earlier in the
 * document). `:modal` would answer the first question in browsers, but not the
 * second, and test DOMs do not implement it.
 */
const stack: HTMLDialogElement[] = [];
const watched = new WeakSet<HTMLDialogElement>();

function forget(dialog: HTMLDialogElement): void {
  const at = stack.indexOf(dialog);
  if (at !== -1) stack.splice(at, 1);
}

/**
 * Opens `dialog` as a modal (falling back to the `open` attribute where
 * `showModal` is missing) and records it as the topmost one until it closes.
 */
export function showModalDialog(dialog: HTMLDialogElement): void {
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
  prune();
  forget(dialog);
  stack.push(dialog);
  if (!watched.has(dialog)) {
    watched.add(dialog);
    // For closes we did not start (a browser's close watcher). Browsers fire
    // `close` from a task, so the dialog may be open again by then, as a modal
    // or inline; only `closeModalDialog` knows for sure.
    dialog.addEventListener("close", () => {
      if (!dialog.open) forget(dialog);
    });
  }
}

/**
 * Closes a modal opened with `showModalDialog` and forgets it at once, so a
 * dialog reopened inline straight after (a viewer collapsing back into the
 * page) is never mistaken for a modal.
 */
export function closeModalDialog(dialog: HTMLDialogElement): void {
  forget(dialog);
  if (typeof dialog.close === "function") dialog.close();
  else dialog.removeAttribute("open");
}

/** Drops dialogs that were closed without a `close` event or removed from the page while open. */
function prune(): void {
  for (let i = stack.length - 1; i >= 0; i--) {
    const dialog = stack[i]!;
    if (!dialog.open || !dialog.isConnected) stack.splice(i, 1);
  }
}

/**
 * The most recently opened modal that is still open and in `doc`. A dialog
 * that was removed from the page, or closed without a `close` event (the
 * attribute fallback), no longer counts.
 */
export function topModal(doc: Document = document): HTMLDialogElement | undefined {
  prune();
  return stack.findLast((dialog) => dialog.ownerDocument === doc);
}
