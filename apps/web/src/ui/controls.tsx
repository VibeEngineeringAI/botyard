/** Form controls and buttons. All color comes from theme tokens (styles.css). */
import { forwardRef, useId, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { cn } from "../lib/cn.ts";
import { Icon } from "./icons.tsx";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md";

const buttonBase =
  "inline-flex items-center justify-center gap-2 rounded-control border font-medium whitespace-nowrap cursor-pointer select-none touch-target " +
  "disabled:cursor-not-allowed disabled:opacity-50 transition-colors";
const buttonVariants: Record<ButtonVariant, string> = {
  primary: "bg-accent border-accent text-on-accent hover:opacity-90",
  secondary: "bg-surface border-line text-ink hover:bg-sunken",
  ghost: "bg-transparent border-transparent text-subtle hover:bg-sunken hover:text-ink",
  danger: "bg-surface border-line text-danger hover:bg-sunken",
};
const buttonSizes: Record<ButtonSize, string> = {
  sm: "h-[30px] px-2.5 text-[13px]",
  md: "h-9 px-3.5 text-[13px]",
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Shows a spinner and disables the button. */
  loading?: boolean;
  icon?: ReactNode;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "secondary", size = "md", loading, icon, className, children, disabled, type = "button", ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cn(buttonBase, buttonVariants[variant], buttonSizes[size], className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <Spinner /> : icon}
      {children}
    </button>
  );
});

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** Required: the accessible name. */
  label: string;
  variant?: ButtonVariant;
  size?: ButtonSize | "lg";
}

/** A square button with only an icon. `lg` is the 44 px rail/tab size. */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, variant = "ghost", size = "md", className, children, type = "button", ...rest },
  ref,
) {
  const sz = size === "sm" ? "size-[30px]" : size === "lg" ? "size-11" : "size-9";
  return (
    <button
      ref={ref}
      type={type}
      aria-label={label}
      title={label}
      className={cn(buttonBase, buttonVariants[variant], sz, "p-0", className)}
      {...rest}
    >
      {children}
    </button>
  );
});

export function Spinner({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className={cn("animate-spin", className)}>
      <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 00-9-9" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

const fieldBase =
  "w-full rounded-control border border-line bg-sunken px-3 text-[14px] text-ink placeholder:text-subtle " +
  "focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1 disabled:opacity-60 aria-[invalid=true]:border-danger";

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input({ className, ...rest }, ref) {
  return <input ref={ref} className={cn(fieldBase, "h-9 pointer-coarse:h-11", className)} {...rest} />;
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea(
  { className, ...rest },
  ref,
) {
  return <textarea ref={ref} className={cn(fieldBase, "py-2 min-h-[72px] resize-y leading-[1.45]", className)} {...rest} />;
});

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(function Select(
  { className, children, ...rest },
  ref,
) {
  return (
    <span className={cn("relative inline-flex w-full", className)}>
      <select ref={ref} className={cn(fieldBase, "h-9 pointer-coarse:h-11 appearance-none pr-8 cursor-pointer")} {...rest}>
        {children}
      </select>
      <Icon.ChevronDown size={14} className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-subtle" />
    </span>
  );
});

export interface FieldProps {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  /** Render prop receives the id to put on the control and the describedby id. */
  children: (ids: { id: string; describedBy?: string; invalid: boolean }) => ReactNode;
  className?: string;
}

/** Label + control + hint/error, wired with ids. */
export function Field({ label, hint, error, children, className }: FieldProps) {
  const id = useId();
  const descId = hint || error ? `${id}-desc` : undefined;
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <label htmlFor={id} className="text-[13px] font-medium text-ink">
        {label}
      </label>
      {children({ id, describedBy: descId, invalid: !!error })}
      {(error || hint) && (
        <p id={descId} className={cn("m-0 text-[12px]", error ? "text-danger" : "text-subtle")}>
          {error || hint}
        </p>
      )}
    </div>
  );
}

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Visible label. If omitted, pass `aria-label`. */
  label?: ReactNode;
  "aria-label"?: string;
  disabled?: boolean;
  className?: string;
  /** Render as a pill-shaped toggle (composer style). */
  pill?: boolean;
}

/** A toggle button (`role="switch"`). */
export function Switch({ checked, onChange, label, disabled, className, pill, ...aria }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={aria["aria-label"]}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "inline-flex items-center gap-2 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 text-[13px] text-ink touch-target",
        pill && "h-[30px] rounded-full border border-line bg-surface px-2 text-[12px] font-medium hover:bg-sunken",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn("relative inline-block h-4 w-[26px] shrink-0 rounded-full transition-colors", checked ? "bg-accent" : "bg-idle")}
      >
        <span
          className={cn(
            "absolute top-0.5 size-3 rounded-full transition-[left]",
            checked ? "left-[12px] bg-on-accent" : "left-0.5 bg-surface",
          )}
        />
      </span>
      {label}
    </button>
  );
}

export interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type"> {
  label: ReactNode;
  description?: ReactNode;
}

export const Checkbox = forwardRef<HTMLInputElement, CheckboxProps>(function Checkbox({ label, description, className, ...rest }, ref) {
  const id = useId();
  return (
    <label htmlFor={rest.id ?? id} className={cn("flex items-start gap-2.5 cursor-pointer touch-target", className)}>
      <input ref={ref} id={rest.id ?? id} type="checkbox" className="mt-0.5 size-4 shrink-0 accent-(--accent) cursor-pointer" {...rest} />
      <span className="flex flex-col">
        <span className="text-[14px]">{label}</span>
        {description && <span className="text-[12px] text-subtle">{description}</span>}
      </span>
    </label>
  );
});
