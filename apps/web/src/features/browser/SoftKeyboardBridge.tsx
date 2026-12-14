import { useEffect, useImperativeHandle, useRef, type Ref } from "react";
import type { BrowserInputEvent } from "@botyard/core";
import { chunkText } from "./touchGestures.ts";

export interface SoftKeyboardBridgeHandle {
  focus: () => void;
  blur: () => void;
}

export interface SoftKeyboardBridgeProps {
  ref?: Ref<SoftKeyboardBridgeHandle>;
  active: boolean;
  /** Keep the phone keyboard open while inactive (a short pause, such as a reconnect); typing is still dropped. */
  keepOpen?: boolean;
  onSendInput: (ev: BrowserInputEvent) => void;
  onFocusChange?: (focused: boolean) => void;
}

const SENTINEL = " ";
const COMPOSITION_DEDUP_MS = 60;

function keyModifiers(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

function sendTapKey(onSendInput: (ev: BrowserInputEvent) => void, code: string, key: string, mods = 0): void {
  onSendInput({ t: "key", code, key, down: true, mods });
  onSendInput({ t: "key", code, key, down: false, mods });
}

function emitTextWithNewlines(text: string, onSendInput: (ev: BrowserInputEvent) => void): void {
  if (!text) return;
  const parts = text.replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]!;
    if (seg) {
      for (const chunk of chunkText(seg, 2000)) {
        onSendInput({ t: "text", s: chunk });
      }
    }
    if (i < parts.length - 1) {
      sendTapKey(onSendInput, "Enter", "Enter");
    }
  }
}

const SPECIAL_KEYS = new Set([
  "Enter",
  "Backspace",
  "Delete",
  "Tab",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

/**
 * Mobile / touch soft-keyboard bridge for remote Chromium control.
 *
 * Uses a 16px layout-anchored invisible textarea (preventing iOS Safari auto-zoom and
 * viewport jumps) seeded with a single-space sentinel so Android Gboard and iOS keyboards
 * reliably deliver Backspace, Enter, IME compositions, and multi-chunk pastes.
 *
 * Only handles `beforeinput` when `e.cancelable` is true so `preventDefault()` stops the
 * DOM mutation and prevents duplicate emission in `onChange`. Non-cancelable IME/Gboard
 * mutations fall through once to `onChange`.
 */
export function SoftKeyboardBridge({ ref, active, keepOpen = false, onSendInput, onFocusChange }: SoftKeyboardBridgeProps) {
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const lastCompositionRef = useRef<{ text: string; at: number } | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const sendRef = useRef(onSendInput);
  sendRef.current = onSendInput;

  const resetSentinel = () => {
    const el = areaRef.current;
    if (!el) return;
    el.value = SENTINEL;
    try {
      el.setSelectionRange(SENTINEL.length, SENTINEL.length);
    } catch {
      // Ignore selection errors when element is detached or unfocused.
    }
  };

  useImperativeHandle(ref, () => ({
    focus() {
      const el = areaRef.current;
      if (!el) return;
      resetSentinel();
      el.focus({ preventScroll: true });
      try {
        el.setSelectionRange(SENTINEL.length, SENTINEL.length);
      } catch {
        // Ignore
      }
    },
    blur() {
      areaRef.current?.blur();
    },
  }), []);

  useEffect(() => {
    if (!active && !keepOpen && document.activeElement === areaRef.current) {
      areaRef.current?.blur();
    }
  }, [active, keepOpen]);

  // Attach native `beforeinput` listener; handle only cancelable events so preventDefault suppresses `input`/`onChange`.
  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    resetSentinel();

    const onBeforeInput = (e: InputEvent) => {
      if (!activeRef.current || !e.cancelable) return;
      if (composingRef.current || e.isComposing || e.inputType === "insertCompositionText" || e.inputType === "insertFromComposition") {
        return;
      }

      if (e.inputType === "deleteContentBackward") {
        e.preventDefault();
        sendTapKey(sendRef.current, "Backspace", "Backspace");
        resetSentinel();
        return;
      }
      if (e.inputType === "deleteContentForward") {
        e.preventDefault();
        sendTapKey(sendRef.current, "Delete", "Delete");
        resetSentinel();
        return;
      }
      if (e.inputType === "insertLineBreak" || e.inputType === "insertParagraph") {
        e.preventDefault();
        sendTapKey(sendRef.current, "Enter", "Enter");
        resetSentinel();
        return;
      }
      if (e.inputType === "insertText" && typeof e.data === "string" && e.data.length > 0) {
        e.preventDefault();
        emitTextWithNewlines(e.data, sendRef.current);
        resetSentinel();
        return;
      }
      if (e.inputType === "insertFromPaste") {
        const pasted = e.dataTransfer?.getData("text") ?? e.data ?? "";
        if (pasted) {
          e.preventDefault();
          for (const chunk of chunkText(pasted, 2000)) {
            sendRef.current({ t: "text", s: chunk });
          }
          resetSentinel();
        }
      }
    };

    el.addEventListener("beforeinput", onBeforeInput);
    return () => el.removeEventListener("beforeinput", onBeforeInput);
  }, []);

  return (
    <textarea
      ref={areaRef}
      aria-label="Mobile keyboard input"
      defaultValue={SENTINEL}
      autoComplete="off"
      autoCorrect="off"
      autoCapitalize="none"
      spellCheck={false}
      enterKeyHint="enter"
      inputMode="text"
      tabIndex={-1}
      // 16px prevents iOS Safari / WKWebView involuntary zoom on focus; anchored in-stage avoids scroll jumps.
      className="pointer-events-none absolute bottom-1 left-1 h-px w-px resize-none border-0 bg-transparent p-0 text-[16px] leading-none opacity-0 outline-none"
      onFocus={() => {
        resetSentinel();
        onFocusChange?.(true);
      }}
      onBlur={() => {
        composingRef.current = false;
        resetSentinel();
        onFocusChange?.(false);
      }}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={(e) => {
        composingRef.current = false;
        if (!activeRef.current) {
          resetSentinel();
          return;
        }
        const fromEvent = e.data;
        const fromValue = e.currentTarget.value.startsWith(SENTINEL)
          ? e.currentTarget.value.slice(SENTINEL.length)
          : e.currentTarget.value;
        const committed = fromEvent || fromValue;
        if (committed) {
          lastCompositionRef.current = { text: committed, at: Date.now() };
          emitTextWithNewlines(committed, sendRef.current);
        }
        resetSentinel();
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (!activeRef.current) return;
        if (composingRef.current || e.nativeEvent.isComposing || e.key === "Process" || e.key === "Unidentified" || e.keyCode === 229) {
          return;
        }
        if (e.key === "Escape" && e.shiftKey) {
          e.preventDefault();
          areaRef.current?.blur();
          return;
        }
        const mods = keyModifiers(e);
        const hasCmdMod = (mods & (1 | 2 | 4)) !== 0;
        if (SPECIAL_KEYS.has(e.key) || hasCmdMod) {
          e.preventDefault();
          sendRef.current({ t: "key", code: e.code || e.key, key: e.key, down: true, mods });
          sendRef.current({ t: "key", code: e.code || e.key, key: e.key, down: false, mods });
          resetSentinel();
        }
      }}
      onKeyUp={(e) => {
        e.stopPropagation();
      }}
      onPaste={(e) => {
        e.stopPropagation();
        if (!activeRef.current) return;
        const pasted = e.clipboardData.getData("text");
        if (pasted) {
          e.preventDefault();
          for (const chunk of chunkText(pasted, 2000)) {
            sendRef.current({ t: "text", s: chunk });
          }
          resetSentinel();
        }
      }}
      onChange={(e) => {
        if (composingRef.current) return;
        if (!activeRef.current) {
          // Dropped, not held: text typed while input is paused must not reach the page once it resumes.
          resetSentinel();
          return;
        }
        const val = e.target.value;
        if (val === SENTINEL) return;
        if (val.length === 0) {
          // Android Gboard deleted our sentinel character on Backspace without a cancelable beforeinput.
          sendTapKey(sendRef.current, "Backspace", "Backspace");
        } else {
          const added = val.startsWith(SENTINEL) ? val.slice(SENTINEL.length) : val;
          // Deduplicate trailing iOS Safari insertFromComposition input events fired right after compositionend.
          const recent = lastCompositionRef.current;
          if (recent && added === recent.text && Date.now() - recent.at < COMPOSITION_DEDUP_MS) {
            lastCompositionRef.current = null;
          } else if (added) {
            emitTextWithNewlines(added, sendRef.current);
          }
        }
        resetSentinel();
      }}
    />
  );
}
