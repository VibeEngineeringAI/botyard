import { useState } from "react";
import { errorMessage } from "../../lib/api.ts";
import { getApiBaseUrl, setApiBaseUrl } from "../../lib/connection.ts";
import { useTheme, type ThemePreference } from "../../lib/theme.ts";
import { Button, Card, Field, Input, SectionLabel, useToast } from "../../ui/index.ts";
import { ActionHint } from "./ActionHint.tsx";

const themes: { value: ThemePreference; label: string }[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

/**
 * Per-device preferences: theme and server address, stored in localStorage
 * only. Signing in replaced the old "API token" field: the session token
 * (desktop, mobile, other API addresses) is kept by lib/connection.ts.
 */
export function DeviceSettings() {
  const { preference, setPreference } = useTheme();
  const toast = useToast();
  const initial = getApiBaseUrl();
  const [base, setBase] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const changed = base.trim().replace(/\/+$/, "") !== initial;
  return (
    <Card className="flex flex-col gap-5 p-4">
      <SectionLabel>This device</SectionLabel>
      <div role="radiogroup" aria-label="Theme" className="flex flex-wrap gap-2">
        {themes.map((t) => (
          <Button
            key={t.value}
            role="radio"
            aria-checked={preference === t.value}
            variant={preference === t.value ? "primary" : "secondary"}
            onClick={() => setPreference(t.value)}
          >
            {t.label}
          </Button>
        ))}
      </div>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          try {
            setApiBaseUrl(base || null);
          } catch (err) {
            setError(errorMessage(err));
            return;
          }
          toast.success("Server address saved. Reloading…");
          setTimeout(() => location.reload(), 600);
        }}
      >
        <Field
          label="Server address"
          hint={changed ? "Saving a different server signs you out of this one on this device." : "Leave empty to use the address this app was loaded from."}
          error={error ?? undefined}
        >
          {({ id, describedBy }) => (
            <Input id={id} aria-describedby={describedBy} className="font-mono" placeholder="https://botyard.example.com" value={base} onChange={(e) => (setBase(e.target.value), setError(null))} />
          )}
        </Field>
        <div className="flex flex-wrap gap-2">
          <ActionHint reason={!changed && "No changes"}>
            <Button type="submit" variant="primary" disabled={!changed}>
              Save server address
            </Button>
          </ActionHint>
        </div>
      </form>
    </Card>
  );
}
