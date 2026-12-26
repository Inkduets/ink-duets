import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { api } from "./api.ts";
import { Page, Panel } from "./ui.tsx";

const SAVED = "duets-team";
const saved = () => { try { return localStorage.getItem(SAVED); } catch { return null; } };
const save = (key: string | null) => { try { if (key) localStorage.setItem(SAVED, key); else localStorage.removeItem(SAVED); } catch { /* Then it is asked for again. */ } };

/** Shows what is inside only after the server accepts the team's password, which this browser then remembers. */
export function TeamOnly({ children }: { children: ComponentChildren }) {
  const [open, setOpen] = useState(false);
  const [checking, setChecking] = useState(() => saved() !== null);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState("");

  const enter = async (key: string) => {
    setChecking(true);
    setError("");
    try {
      await api("team", { "x-team-key": key });
      save(key);
      setOpen(true);
    } catch (e) {
      const message = (e as Error).message;
      if (message === "Wrong password") save(null);
      setError(message);
    }
    setChecking(false);
  };
  useEffect(() => { const key = saved(); if (key) void enter(key); }, []);

  if (open) return <>{children}</>;
  return (
    <Page title="Team only">
      <Panel class="blank">
        <form class="team" onSubmit={(e) => { e.preventDefault(); void enter(typed.trim()); }}>
          <label for="team-key">Password</label>
          <input id="team-key" type="password" autocomplete="current-password" required value={typed} onInput={(e) => setTyped(e.currentTarget.value)} />
          <button class="solid" type="submit" disabled={checking}>{checking ? "Checking" : "Open"}</button>
          {error && <p role="alert">{error}</p>}
        </form>
      </Panel>
    </Page>
  );
}
