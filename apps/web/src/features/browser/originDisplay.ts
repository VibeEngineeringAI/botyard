/** Strips Unicode bidi override, embedding, isolate, and directional mark characters. */
const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;

export function stripBidi(text: string): string {
  return text.replace(BIDI_CONTROL_RE, "");
}

export function stripBidiOptional(text: string | undefined): string | undefined {
  return text === undefined ? undefined : stripBidi(text);
}

/** Extracts the authoritative `host` (`hostname[:port]`) from an origin or URL for anti-spoofing display. */
export function extractOriginHost(origin?: string, url?: string): string | undefined {
  const candidate = stripBidiOptional(origin) ?? stripBidiOptional(url);
  if (!candidate) return undefined;
  try {
    const parsed = new URL(candidate);
    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.host) {
      return stripBidi(parsed.host);
    }
    return undefined;
  } catch {
    return undefined;
  }
}
