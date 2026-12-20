import { useState } from "react";
import { api, ApiError } from "../api.js";

interface SetupScreenProps {
  onDone: () => void;
  loginOnly?: boolean;
}

export function SetupScreen({ onDone, loginOnly }: SetupScreenProps) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [setupSecret, setSetupSecret] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!loginOnly) {
      if (password.length < 10) {
        setError("Password must be at least 10 characters.");
        return;
      }
      if (password !== confirm) {
        setError("Passwords do not match.");
        return;
      }
      setLoading(true);
      try {
        await api.bootstrap(setupSecret, password);
        onDone();
      } catch (err) {
        setError(err instanceof ApiError ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    } else {
      setLoading(true);
      try {
        await api.login(password);
        onDone();
      } catch (err) {
        setError(err instanceof ApiError ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    }
  };

  return (
    <div className="centered-card">
      <h1>{loginOnly ? "Sign in" : "Set up Noesis"}</h1>
      {loginOnly ? (
        <p style={{ color: "var(--text-muted)", fontSize: 14 }}>
          Enter your password to continue. There is no default password.
        </p>
      ) : (
        <p style={{ color: "var(--text-muted)", fontSize: 14 }}>
          Create the owner account. The one-time setup secret was written to{" "}
          <code>setup-secret</code> in the server's data directory (NOESIS_DATA_DIR) on first run —
          read it from that file; it is never printed to service logs.
        </p>
      )}

      <form onSubmit={submit}>
        {!loginOnly && (
          <div className="field">
            <label htmlFor="setup-secret">Setup secret (from the setup-secret file in the data directory)</label>
            <input
              id="setup-secret"
              type="text"
              value={setupSecret}
              onChange={(e) => setSetupSecret(e.target.value)}
              placeholder="Paste the one-time setup secret"
              autoComplete="off"
            />
          </div>
        )}
        <div className="field">
          <label htmlFor="password">Password</label>
          <input
            id="password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={loginOnly ? "Your password" : "At least 10 characters"}
            autoComplete={loginOnly ? "current-password" : "new-password"}
            required
          />
        </div>
        {!loginOnly && (
          <div className="field">
            <label htmlFor="confirm">Confirm password</label>
            <input
              id="confirm"
              type="password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              autoComplete="new-password"
              required
            />
          </div>
        )}
        {error && (
          <div className="error-banner" role="alert" style={{ margin: "0 0 12px" }}>
            {error}
          </div>
        )}
        <button className="btn primary" type="submit" disabled={loading} style={{ width: "100%" }}>
          {loading ? "Working…" : loginOnly ? "Sign in" : "Create account"}
        </button>
      </form>
    </div>
  );
}
