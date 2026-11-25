import type { ReactNode } from "react";

/** A titled block on the settings page; `id` is the anchor the section nav links to. */
export function SettingsSection({ id, title, description, action, children }: { id: string; title: string; description?: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="flex scroll-mt-4 flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <h2 id={`${id}-title`} className="m-0 font-display text-[20px] font-semibold">
            {title}
          </h2>
          {description && <p className="m-0 max-w-[68ch] text-[13px] text-subtle">{description}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}
