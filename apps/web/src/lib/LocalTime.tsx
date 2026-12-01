/**
 * A time in the viewer's zone and time format, as a `<time>` element whose
 * tooltip gives the full date and time.
 *
 *   <LocalTime at={message.createdAt} />                  "3:45 PM"
 *   <LocalTime at={chat.lastMessageAt} show="shortWhen" /> "3:45 PM" / "Tue" / "Dec 1"
 */
import { useTime } from "./time.ts";

export type LocalTimeShow = "time" | "shortWhen" | "dateTime" | "stamp";

export function LocalTime({ at, show = "time", now, className }: { at: number; show?: LocalTimeShow; now?: number; className?: string }) {
  const time = useTime();
  const d = new Date(at);
  const valid = !Number.isNaN(d.getTime());
  const text = show === "time" ? time.time(at) : show === "shortWhen" ? time.shortWhen(at, now) : show === "stamp" ? time.stamp(at, now) : time.dateTime(at);
  return (
    <time className={className} dateTime={valid ? d.toISOString() : undefined} title={valid ? time.dateTime(at, { weekday: true, year: true, zone: true }) : undefined}>
      {text}
    </time>
  );
}
