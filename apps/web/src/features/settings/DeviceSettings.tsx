import { useState } from "react";
import { getApiBaseUrl, getApiToken, setApiBaseUrl, setApiToken } from "../../lib/connection.ts";
import { useTheme, type ThemePreference } from "../../lib/theme.ts";
import { Button, Card, Field, Input, SectionLabel, useToast } from "../../ui/index.ts";

const themes: { value: ThemePreference; label: string }[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

/** Per-device preferences: theme, API address, API token. Stored in localStorage only. */
export function DeviceSettings() {
  const { preference, setPreference } = useTheme();
  const toast = useToast();
  const [base, setBase] = useState(getApiBaseUrl());
  const [token, setToken] = useState("");
  const hasToken = !!getApiToken();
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
          setApiBaseUrl(base || null);
          if (token) setApiToken(token);
          setToken("");
          toast.success("Connection saved. Reloading…");
          setTimeout(() => location.reload(), 600);
        }}
      >
        <Field label="Server address" hint="Leave empty to use the address this app was loaded from.">
          {({ id, describedBy }) => (
            <Input id={id} aria-describedby={describedBy} className="font-mono" placeholder="https://botyard.example.com" value={base} onChange={(e) => setBase(e.target.value)} />
          )}
        </Field>
        <Field label="API token" hint={hasToken ? "A token is saved on this device. Enter a new one to replace it." : "Needed only if the server sets BOTYARD_API_TOKEN."}>
          {({ id, describedBy }) => (
            <Input id={id} aria-describedby={describedBy} type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
          )}
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="primary">
            Save connection
          </Button>
          {hasToken && (
            <Button
              variant="danger"
              onClick={() => {
                setApiToken(null);
                toast.success("Token removed from this device.");
              }}
            >
              Remove token
            </Button>
          )}
        </div>
      </form>
    </Card>
  );
}
