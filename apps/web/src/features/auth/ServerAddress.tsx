import { useState } from "react";
import { errorMessage } from "../../lib/api.ts";
import { credentialMode, getApiBaseUrl, setApiBaseUrl } from "../../lib/connection.ts";
import { nativeShell } from "../../lib/native.ts";
import { Button, Field, Input } from "../../ui/index.ts";

/**
 * "Connected to …" under the sign-in forms, with a way to change the server.
 * The desktop and mobile apps need it before anyone can sign in; on the web it
 * is tucked away unless an address was set.
 */
export function ServerAddress() {
  const current = getApiBaseUrl();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(current);
  const [error, setError] = useState<string | null>(null);
  if (!nativeShell() && !current && credentialMode() === "cookie" && !editing) return null;
  if (!editing) {
    return (
      <p className="m-0">
        {current ? (
          <>
            Server: <span className="font-mono text-ink">{current}</span>
          </>
        ) : (
          "No server address set."
        )}{" "}
        <button type="button" className="cursor-pointer border-0 bg-transparent p-0 text-accent underline" onClick={() => setEditing(true)}>
          Change
        </button>
      </p>
    );
  }
  return (
    <form
      className="flex w-full flex-col gap-3 text-left"
      onSubmit={(e) => {
        e.preventDefault();
        try {
          setApiBaseUrl(value || null);
        } catch (err) {
          setError(errorMessage(err));
          return;
        }
        location.reload();
      }}
    >
      <Field label="Server address" hint="The address of your Botyard server, for example https://botyard.example.com." error={error ?? undefined}>
        {({ id, describedBy }) => (
          <Input id={id} aria-describedby={describedBy} className="font-mono" inputMode="url" placeholder="https://botyard.example.com" value={value} onChange={(e) => (setValue(e.target.value), setError(null))} />
        )}
      </Field>
      <div className="flex gap-2">
        <Button type="submit" variant="primary">
          Connect
        </Button>
        <Button variant="ghost" onClick={() => setEditing(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
