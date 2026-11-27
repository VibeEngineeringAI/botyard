import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fetchDistro } from "unkernel/node";

export function chromiumImage(base: string) {
  return join(dirname(base), "alpine-chromium.ext4");
}

export async function guestImage(distro: "alpine" | "debian" | "none") {
  if (distro === "none") return undefined;
  const base = await fetchDistro(distro);
  if (distro === "alpine") {
    const image = chromiumImage(base);
    if (await stat(image, { throwIfNoEntry: false })) return image;
  }
  return base;
}
