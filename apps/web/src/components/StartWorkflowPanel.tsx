import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, type StartRunPayload } from "../api/client";
import {
  buildStartRunPayload,
  createDemoPresetDraft,
  INITIAL_START_WORKFLOW_DRAFT,
  parseWorkflowInputJson,
  type DemoWorkflowPresetId,
  type StartWorkflowDraft,
} from "../lib/startWorkflow";

export function StartWorkflowPanel({
  demoMode,
  onStarted,
}: {
  demoMode: boolean;
  onStarted: (runId: string) => void;
}) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<StartWorkflowDraft>(() => ({ ...INITIAL_START_WORKFLOW_DRAFT }));
  const [showAdvanced, setShowAdvanced] = useState(false);

  const inputCheck = useMemo(() => parseWorkflowInputJson(draft.inputJson), [draft.inputJson]);
  const payloadCheck = useMemo(
    () => buildStartRunPayload(draft, inputCheck),
    [draft, inputCheck],
  );

  const startMutation = useMutation({
    mutationFn: (payload: StartRunPayload) => api.startRun(payload),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: ["runs"] });
      onStarted(res.runId);
    },
  });

  const applyDemoPreset = (preset: DemoWorkflowPresetId) => {
    setDraft(createDemoPresetDraft(preset));
    startMutation.reset();
  };

  const handleFormatJson = () => {
    if (inputCheck.ok) {
      setDraft((prev) => ({ ...prev, inputJson: JSON.stringify(inputCheck.value, null, 2) }));
    }
  };

  return (
    <div className="card stack">
      <div className="card-header" style={{ marginBottom: 0 }}>
        <h3 className="card-title">Start Workflow Run</h3>
      </div>

      {demoMode && (
        <div className="preset-group">
          <span className="muted" style={{ fontSize: 12 }}>
            Demo Presets
          </span>
          <div className="preset-grid">
            <button
              type="button"
              className="preset-btn"
              onClick={() => applyDemoPreset("passkey-payout")}
            >
              <span className="preset-btn-title">Passkey Payout</span>
              <span className="preset-btn-sub">$1,500 · approval gate</span>
            </button>
            <button
              type="button"
              className="preset-btn"
              onClick={() => applyDemoPreset("step4-failure")}
            >
              <span className="preset-btn-title">Step-4 Failure</span>
              <span className="preset-btn-sub">$500 · fork demo</span>
            </button>
          </div>
        </div>
      )}

      <form
        className="stack"
        style={{ gap: 10 }}
        onSubmit={(e) => {
          e.preventDefault();
          if (payloadCheck.ok && !startMutation.isPending) {
            startMutation.mutate(payloadCheck.value);
          }
        }}
      >
        <label className="stack" style={{ gap: 4 }}>
          <span className="muted" style={{ fontSize: 12 }}>
            Workflow Name
          </span>
          <input
            className="input mono"
            placeholder="e.g. order-fulfillment"
            value={draft.workflowName}
            onChange={(e) => setDraft((prev) => ({ ...prev, workflowName: e.target.value }))}
          />
        </label>

        <label className="stack" style={{ gap: 4 }}>
          <span className="muted" style={{ fontSize: 12 }}>
            Queue Name
          </span>
          <input
            className="input mono"
            placeholder="default"
            value={draft.queueName}
            onChange={(e) => setDraft((prev) => ({ ...prev, queueName: e.target.value }))}
          />
        </label>

        <label className="stack" style={{ gap: 4 }}>
          <div className="field-label-row">
            <span className="muted" style={{ fontSize: 12 }}>
              Input (JSON)
            </span>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!inputCheck.ok}
              onClick={handleFormatJson}
            >
              Format JSON
            </button>
          </div>
          <textarea
            className="textarea mono"
            rows={7}
            spellCheck={false}
            value={draft.inputJson}
            onChange={(e) => setDraft((prev) => ({ ...prev, inputJson: e.target.value }))}
          />
          {!inputCheck.ok && (
            <span role="alert" style={{ fontSize: 12, color: "#fca5a5" }}>
              {inputCheck.error}
            </span>
          )}
        </label>

        <div>
          <button
            type="button"
            className="btn btn-sm"
            aria-expanded={showAdvanced}
            onClick={() => setShowAdvanced((v) => !v)}
          >
            {showAdvanced ? "Hide Advanced Options" : "Advanced Options"}
          </button>
        </div>

        {showAdvanced && (
          <div className="stack" style={{ gap: 10 }}>
            <label className="stack" style={{ gap: 4 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                Workflow ID (optional)
              </span>
              <input
                className="input mono"
                placeholder="Auto-generated if blank"
                value={draft.workflowId}
                onChange={(e) => setDraft((prev) => ({ ...prev, workflowId: e.target.value }))}
              />
            </label>

            <label className="stack" style={{ gap: 4 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                Namespace
              </span>
              <input
                className="input mono"
                placeholder="default"
                value={draft.namespace}
                onChange={(e) => setDraft((prev) => ({ ...prev, namespace: e.target.value }))}
              />
            </label>

            <label className="stack" style={{ gap: 4 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                Idempotency Key (optional)
              </span>
              <input
                className="input mono"
                placeholder="Optional deduplication key"
                value={draft.idempotencyKey}
                onChange={(e) => setDraft((prev) => ({ ...prev, idempotencyKey: e.target.value }))}
              />
            </label>
          </div>
        )}

        {startMutation.isError && (
          <div className="banner banner-danger" style={{ marginBottom: 0 }}>
            {String(startMutation.error)}
          </div>
        )}

        <button
          type="submit"
          className="btn btn-primary"
          disabled={startMutation.isPending || !payloadCheck.ok}
        >
          {startMutation.isPending ? "Starting…" : "Run Workflow"}
        </button>
      </form>
    </div>
  );
}
