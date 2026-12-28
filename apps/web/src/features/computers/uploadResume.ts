import { apiUrl } from "../../lib/connection.ts";
import { onSessionBoundary } from "../../lib/session.ts";

const prefix = "botyard:upload:";
const memory = new Map<string, string>();
const localFiles = new WeakMap<File, string>();

onSessionBoundary(() => {
  memory.clear();
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith(prefix)) sessionStorage.removeItem(key);
    }
  } catch { /* Browsers can disable storage. */ }
});

// Hash the complete contents in bounded pieces. Two files with identical names, lengths and
// timestamps must never share an upload if even one byte differs. No file data goes into storage.
export async function resumeKey(url: string, path: string, file: File, signal: AbortSignal) {
  if (!crypto.subtle) {
    // Insecure HTTP origins can retry the same File object, but cannot resume across reloads.
    if (!localFiles.has(file)) localFiles.set(file, Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-"));
    return JSON.stringify([apiUrl(url), path, localFiles.get(file)]);
  }
  const block = 2 * 1024 * 1024;
  const context = new TextEncoder().encode(JSON.stringify([apiUrl(url), path, file.size]));
  const manifest = new Uint8Array(context.length + Math.ceil(file.size / block) * 32);
  manifest.set(context);
  for (let offset = 0; offset < file.size; offset += block) {
    signal.throwIfAborted();
    const data = await file.slice(offset, offset + block).arrayBuffer();
    manifest.set(new Uint8Array(await crypto.subtle.digest("SHA-256", data)), context.length + offset / block * 32);
  }
  const hash = await crypto.subtle.digest("SHA-256", manifest);
  return prefix + Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, "0")).join("");
}

export function checkpoint(key: string) {
  if (key.startsWith(prefix)) {
    try { return sessionStorage.getItem(key) ?? memory.get(key); } catch { /* Use the in-memory copy. */ }
  }
  return memory.get(key);
}

export function rememberUpload(key: string, id: string) {
  memory.set(key, id);
  if (key.startsWith(prefix)) {
    try { sessionStorage.setItem(key, id); } catch { /* The current tab can still resume. */ }
  }
}

export function forgetUpload(key: string, id: string) {
  if (memory.get(key) === id) memory.delete(key);
  try {
    if (key.startsWith(prefix) && sessionStorage.getItem(key) === id) sessionStorage.removeItem(key);
  } catch { /* The server also expires abandoned staging objects. */ }
}
