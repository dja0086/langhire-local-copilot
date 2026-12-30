import React from 'react';
import type { FieldControlType } from '../../shared/types.js';

export interface ReviewItem {
  fid: string;
  frameId: number;
  label: string;
  fieldType: FieldControlType;
  value: string;
  options?: string[];
  confidence: 'high' | 'medium' | 'low';
  checked: boolean;
  saveToQa: boolean;
  qaScope: 'domain' | 'global';
  source: 'profile' | 'qa' | 'llm';
}

interface ReviewCardProps {
  items: ReviewItem[];
  usage: { inputTokens: number; outputTokens: number; estCostUsd: number } | null;
  currentHost: string;
  onChange: (next: ReviewItem[]) => void;
  onApply: () => Promise<void>;
  onDismiss: () => void;
}

export function ReviewCard({
  items,
  usage,
  currentHost,
  onChange,
  onApply,
  onDismiss,
}: ReviewCardProps) {
  if (items.length === 0) return null;

  return (
    <section className="panel" data-testid="review-card">
      <div className="between">
        <h3>Review Drafted Answers ({items.filter((i) => i.checked).length}/{items.length})</h3>
        <button type="button" className="secondary compact" onClick={onDismiss}>
          Dismiss
        </button>
      </div>

      {usage && (
        <div className="muted small">
          Tokens: {usage.inputTokens} in / {usage.outputTokens} out | Est. ${usage.estCostUsd.toFixed(6)}
        </div>
      )}

      {items.map((item, idx) => (
        <div key={`${item.frameId}:${item.fid}`} className="item">
          <div className="between">
            <label className="row small">
              <input
                type="checkbox"
                checked={item.checked}
                onChange={(e) => {
                  const next = [...items];
                  next[idx] = { ...item, checked: e.target.checked };
                  onChange(next);
                }}
              />
              <strong>{item.label}</strong>
            </label>
            <span
              className={`badge ${
                item.confidence === 'high'
                  ? 'ok'
                  : item.confidence === 'low'
                  ? 'warn'
                  : ''
              }`}
            >
              {item.confidence}
            </span>
          </div>

          {item.options && item.options.length > 0 && (item.fieldType === 'select' || item.fieldType === 'radio') ? (
            <select
              value={item.value}
              onChange={(e) => {
                const next = [...items];
                next[idx] = { ...item, value: e.target.value };
                onChange(next);
              }}
            >
              {item.options.map((opt) => (
                <option key={opt} value={opt}>
                  {opt}
                </option>
              ))}
            </select>
          ) : (
            <textarea
              rows={item.fieldType === 'textarea' ? 3 : 1}
              value={item.value}
              onChange={(e) => {
                const next = [...items];
                next[idx] = { ...item, value: e.target.value };
                onChange(next);
              }}
            />
          )}

          <div className="row small">
            <label className="row">
              <input
                type="checkbox"
                checked={item.saveToQa}
                onChange={(e) => {
                  const next = [...items];
                  next[idx] = { ...item, saveToQa: e.target.checked };
                  onChange(next);
                }}
              />
              Save to Q&A
            </label>
            {item.saveToQa && (
              <select
                style={{ width: 'auto' }}
                value={item.qaScope}
                onChange={(e) => {
                  const next = [...items];
                  next[idx] = { ...item, qaScope: e.target.value as 'domain' | 'global' };
                  onChange(next);
                }}
              >
                <option value="domain">Only {currentHost || 'this host'}</option>
                <option value="global">All ATS hosts (global)</option>
              </select>
            )}
          </div>
        </div>
      ))}

      <button
        type="button"
        data-testid="apply-review-btn"
        onClick={() => void onApply()}
      >
        Apply Approved Answers
      </button>
      <div className="muted small">
        Review fields on the page and click Submit yourself.
      </div>
    </section>
  );
}
