/** Profile pictures on the client: loading one, and preparing a file for upload. */
import { useQuery } from "@tanstack/react-query";
import type { PublicUser } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";

/** Pictures are shown small, so this is plenty and keeps uploads to a few tens of kilobytes. */
export const PICTURE_SIDE = 256;
export const PICTURE_ACCEPT = "image/png,image/jpeg,image/webp";

/**
 * A person's picture as a URL for <img>, or undefined while it loads or when
 * they have none. `own` reads the signed-in person's picture; anyone else's
 * is admin-only on the server.
 */
export function usePicture(user: Pick<PublicUser, "id" | "picture">, own: boolean, cachedOnly = false): string | undefined {
  const pictureId = user.picture?.id;
  const picture = useQuery({
    queryKey: qk.auth.picture(user.id, pictureId ?? "none"),
    queryFn: () => (own ? api.auth.picture(pictureId!) : api.users.picture(user.id, pictureId!)),
    enabled: Boolean(pictureId) && !cachedOnly,
    // A picture never changes under its id.
    staleTime: Infinity,
    retry: false,
  });
  return picture.data ?? undefined;
}

/**
 * Crops a picked file to a centred square and scales it down. Whatever was
 * picked (a phone photo of several megabytes, say), what is sent is small.
 */
export async function preparePicture(file: Blob, signal?: AbortSignal): Promise<Blob> {
  signal?.throwIfAborted();
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error("That file isn't a picture this device can read. Try a PNG or JPEG.");
  }
  try {
    // Decoding a large photo takes a while; stop if whoever picked it is no longer signed in.
    signal?.throwIfAborted();
    const side = Math.min(bitmap.width, bitmap.height);
    const size = Math.min(PICTURE_SIDE, side);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("This device could not prepare the picture.");
    context.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
    // WebP keeps transparency; browsers that cannot write it fall back to PNG, which the server also takes.
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", 0.9));
    if (!blob) throw new Error("This device could not prepare the picture.");
    signal?.throwIfAborted();
    return blob;
  } finally {
    bitmap.close();
  }
}
