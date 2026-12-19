import { useEffect, useState } from "react";
import { api, ApiError } from "../api.js";

import type { ProviderPreset as Preset } from "@noesis/contracts";

interface ConnectModelScreenProps {
  onDone: () => void;
  onSkip: () => void;
}

type Stage = "pick" | "configure" | "model" | "error";

/**
 * Post-setup "Connect a model" flow: provider preset first, then credential,
 * then model selection from a discovered or manual catalog. Local presets
 * explain that addresses resolve on the backend machine.
 */
export function ConnectModelScreen({ onDone, onSkip }: ConnectModelScreenProps) {
  const [presets, setPresets] = useState<Preset[]>([]);
  const [stage, setStage] = useState<Stage>("pick");
  const [preset, setPreset] = useState<Preset | null>(null);
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [kind, setKind] = useState("chat_completions");
  const [discovered, setDiscovered] = useState<string[] | null>(null);
  const [selectedModel, setSelectedModel] = useState("");
  const [connectionId, setConnectionId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.listProviderPresets()
      .then((res) => setPresets(res.presets))
      .catch(() => setPresets([]));
  }, []);

  const pickPreset = (p: Preset) => {
    setApiKey("");
    setError(null);
    setPreset(p);
    setName(p.id === "custom" ? "" : p.label);
    setBaseUrl(p.baseUrl);
    setKind(p.kind);
    setDiscovered(null);
    setSelectedModel("");
    setStage("configure");
  };

  const connect = async () => {
    if (!preset || !name.trim() || !baseUrl.trim()) {
      setError("Name and endpoint are required.");
      return;
    }
    if (preset.requiresKey && !apiKey.trim()) {
      setError(`${preset.label} requires an API key.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const created = await api.createConnection({
        name: name.trim(),
        kind,
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim() || undefined,
        preset: preset.id,
      });
      const id = String(created.connection["id"]);
      setConnectionId(id);
      // Authentication and listing are separate from inference.
      const test = await api.testConnection({ connectionId: id, discloseBillable: false });
      if (test.ok && test.models && test.models.length > 0) {
        setDiscovered(test.models);
        setStage("model");
      } else if (test.ok) {
        setDiscovered([]);
        setStage("model");
      } else {
        // Preserve safe fields: connection stays; user can fix the endpoint/key.
        setError(`Connection saved, but listing models failed: ${test.error ?? "unknown error"}. You can enter a model ID manually.`);
        setDiscovered([]);
        setStage("model");
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const finish = async () => {
    if (!connectionId || !selectedModel.trim()) {
      setError("Choose or enter a model to continue.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.saveConnectionModels(connectionId, {
        modelIds: [selectedModel.trim()],
        defaultModelId: selectedModel.trim(),
      });
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="centered-card">
      {stage === "pick" && (
        <>
          <h1>Connect a model</h1>
          <p style={{ color: "var(--text-muted)", fontSize: 14 }}>
            Choose a provider. Hosted providers need an API key; local ones run on the machine running Noesis.
            You can also skip and add one later in Settings.
          </p>
          <div className="preset-grid">
            {presets.map((p) => (
              <button key={p.id} className="preset-card" onClick={() => pickPreset(p)}>
                <strong>{p.label}</strong>
                <span>{p.hint}</span>
              </button>
            ))}
          </div>
          <button className="btn ghost" onClick={onSkip} style={{ marginTop: 12 }}>
            Skip for now
          </button>
        </>
      )}

      {stage === "configure" && preset && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void connect();
          }}
        >
          <h1>{preset.label}</h1>
          {preset.local && (
            <p className="info-banner">
              Local endpoint: the address resolves on the machine running the Noesis backend, not in your browser.
              The default points at localhost on that host.
            </p>
          )}
          <div className="field">
            <label htmlFor="cm-name">Connection name</label>
            <input id="cm-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. My OpenAI" required />
          </div>
          <div className="field">
            <label htmlFor="cm-url">Endpoint</label>
            <input id="cm-url" value={baseUrl} onChange={(e) => { setBaseUrl(e.target.value); setApiKey(""); }} placeholder="https://…/v1" required />
          </div>
          <div className="field">
            <label htmlFor="cm-key">API key{preset.requiresKey ? "" : " (optional)"}</label>
            <input id="cm-key" type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="sk-…" autoComplete="off" />
          </div>
          {error && <div className="error-banner" role="alert">{error}</div>}
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn primary" type="submit" disabled={busy}>
              {busy ? "Testing…" : "Connect"}
            </button>
            <button className="btn ghost" type="button" disabled={busy} onClick={() => { setApiKey(""); setStage("pick"); }}>
              Back
            </button>
          </div>
        </form>
      )}

      {stage === "model" && (
        <>
          <h1>Choose a model</h1>
          {discovered && discovered.length > 0 ? (
            <p style={{ color: "var(--text-muted)", fontSize: 13 }}>
              {discovered.length} models discovered. A successful listing is not a generation test — you can verify inference after setup.
            </p>
          ) : (
            <p style={{ color: "var(--text-muted)", fontSize: 13 }}>
              No model list available. Enter the model ID manually (e.g. <code>gpt-4o</code>, <code>llama3.1:8b</code>).
            </p>
          )}
          {discovered && discovered.length > 0 && (
            <div className="field">
              <label htmlFor="cm-model-select">Discovered models</label>
              <select id="cm-model-select" value={selectedModel} onChange={(e) => setSelectedModel(e.target.value)}>
                <option value="">Select a model…</option>
                {discovered.map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
            </div>
          )}
          <div className="field">
            <label htmlFor="cm-model-manual">Or model ID</label>
            <input
              id="cm-model-manual"
              value={selectedModel}
              onChange={(e) => setSelectedModel(e.target.value)}
              placeholder="model-id"
            />
          </div>
          {error && <div className="error-banner" role="alert">{error}</div>}
          <button className="btn primary" onClick={finish} disabled={busy || !selectedModel.trim()}>
            {busy ? "Saving…" : "Start using Noesis"}
          </button>
        </>
      )}
    </div>
  );
}
