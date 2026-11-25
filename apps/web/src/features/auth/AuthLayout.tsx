import type { ReactNode } from "react";

/** The frame for the screens shown before anyone is signed in. */
export function AuthLayout({ title, subtitle, children, footer }: { title: string; subtitle?: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <main className="flex min-h-[var(--app-height,100dvh)] w-full items-start justify-center overflow-y-auto bg-ground px-4 pb-10 pt-[max(48px,env(safe-area-inset-top))] text-ink shell:items-center shell:pt-10">
      <div className="flex w-full max-w-[400px] flex-col gap-6">
        <div className="flex flex-col items-center gap-3 text-center">
          <div aria-hidden="true" className="flex size-11 items-center justify-center rounded-control bg-ink font-display text-[18px] font-semibold text-surface">
            B
          </div>
          <h1 className="m-0 font-display text-[24px] font-semibold">{title}</h1>
          {subtitle && <p className="m-0 max-w-[44ch] text-[14px] text-subtle">{subtitle}</p>}
        </div>
        <div className="flex flex-col gap-5 rounded-panel border border-line bg-surface p-5 shell:p-6">{children}</div>
        {footer && <div className="flex flex-col items-center gap-2 text-center text-[13px] text-subtle">{footer}</div>}
      </div>
    </main>
  );
}

/** A message at the top of an auth form. `role="alert"` for errors so screen readers announce them. */
export function FormNotice({ tone, children }: { tone: "error" | "info"; children: ReactNode }) {
  return (
    <p
      role={tone === "error" ? "alert" : "status"}
      className={
        tone === "error"
          ? "m-0 rounded-control border border-line bg-sunken px-3 py-2 text-[13px] text-danger"
          : "m-0 rounded-control border border-line bg-sunken px-3 py-2 text-[13px] text-ink"
      }
    >
      {children}
    </p>
  );
}
