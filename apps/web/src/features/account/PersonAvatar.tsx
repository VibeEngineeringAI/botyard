import type { PublicUser } from "@botyard/core";
import { initialsOf, UserAvatar, type AvatarSize } from "../../ui/index.ts";
import { usePicture } from "./picture.ts";

/** A person's picture, or their initials when they have none. `own` marks the signed-in person. */
export function PersonAvatar({ user, own, size = "md", className, cachedOnly }: { user: Pick<PublicUser, "id" | "name" | "picture">; own: boolean; size?: AvatarSize; className?: string; cachedOnly?: boolean }) {
  const src = usePicture(user, own, cachedOnly);
  return <UserAvatar initials={initialsOf(user.name)} src={src} size={size} {...(className ? { className } : {})} />;
}
