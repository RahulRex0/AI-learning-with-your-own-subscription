import type { InteractionIntent } from '../shared/protocol';

type DiagnosticFields = {
  correlationId?: string;
  promptVersion?: string;
  provider?: string;
  model?: string;
  intent?: InteractionIntent;
  completion?: string;
  validation?: 'valid' | 'invalid' | 'not_run';
  contextBudget?: 'fits' | 'fits_json_fallback' | 'context_too_large' | 'not_run';
  retryCount?: number;
  latencyMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  saveConflict?: 'stale_state' | 'stale_content' | 'saved';
  errorCode?: string;
};

export function diagnosticRecord(event: 'tutor_turn' | 'artifact_save', {
  correlationId, promptVersion, provider, model, intent, completion, validation, contextBudget, retryCount,
  latencyMs, inputTokens, outputTokens, totalTokens, saveConflict, errorCode,
}: DiagnosticFields) {
  return {
    event, correlationId, promptVersion, provider, model, intent, completion, validation, contextBudget,
    retryCount, latencyMs, inputTokens, outputTokens, totalTokens, saveConflict, errorCode,
  };
}

export function diagnostic(event: 'tutor_turn' | 'artifact_save', fields: DiagnosticFields) {
  if (process.env.STUDY_DIAGNOSTICS === 'true') console.info(JSON.stringify(diagnosticRecord(event, fields)));
}
