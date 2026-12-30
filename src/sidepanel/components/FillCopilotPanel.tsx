import React, { useState } from 'react';
import type {
  JobRecord,
  LlmConfig,
  ProbedField,
  ProbeResult,
  ResumeRecord,
} from '../../shared/types.js';
import type {
  ApiResponse,
  ResumeUploadChunkMessage,
  ResumeUploadResultMessage,
  SuggestUnmappedFieldsResponse,
  WriteFrameValuesResponse,
} from '../../shared/messages.js';
import { getProfile, listQaEntries, upsertQaEntry } from '../../shared/db.js';
import { matchFieldsDeterministically } from '../../shared/matcher.js';
import { getProviderOriginPattern } from '../../shared/llmAdapters.js';
import { uint8ArrayToBase64 } from '../../shared/utils.js';
import type { ActiveTabState } from '../hooks/useActiveTab.js';
import { ReviewCard, type ReviewItem } from './ReviewCard.js';

interface FillCopilotPanelProps {
  activeTab: ActiveTabState;
  refreshActiveTab: () => Promise<void>;
  jobs: JobRecord[];
  resumes: ResumeRecord[];
  llmConfig: LlmConfig | null;
  hasLlmPermission: boolean;
  onRefreshData: () => Promise<void>;
  onQuotaError: (err: unknown) => void;
}

const UPLOAD_CHUNK_BYTES = 512 * 1024;

export function matchActiveJob(tabUrl: string, jobs: JobRecord[]): JobRecord | null {
  try {
    const parsed = new URL(tabUrl);
    const ghJid = parsed.searchParams.get('gh_jid') || parsed.searchParams.get('token');
    return (
      jobs.find((j) => j.applyUrl === tabUrl || j.canonicalUrl === tabUrl) ??
      (ghJid ? jobs.find((j) => j.externalId === ghJid) : undefined) ??
      null
    );
  } catch {
    return null;
  }
}

async function uploadResumeToFrame(
  tabId: number,
  frameId: number,
  resume: ResumeRecord
): Promise<ResumeUploadResultMessage> {
  const buf = new Uint8Array(await resume.blob.arrayBuffer());
  const total = Math.max(1, Math.ceil(buf.byteLength / UPLOAD_CHUNK_BYTES));

  return new Promise((resolve) => {
    const port = chrome.tabs.connect(tabId, { frameId, name: 'resume-upload' });
    port.onMessage.addListener((res: ResumeUploadResultMessage) => {
      port.disconnect();
      resolve(res);
    });
    port.onDisconnect.addListener(() => {
      resolve({
        attached: false,
        fallbackMessage: `Click Browse to attach ${resume.filename}`,
      });
    });

    for (let seq = 0; seq < total; seq += 1) {
      const slice = buf.subarray(
        seq * UPLOAD_CHUNK_BYTES,
        Math.min(buf.byteLength, (seq + 1) * UPLOAD_CHUNK_BYTES)
      );
      const msg: ResumeUploadChunkMessage = {
        seq,
        total,
        filename: resume.filename,
        mimeType: resume.blob.type || 'application/pdf',
        chunkB64: uint8ArrayToBase64(slice),
      };
      port.postMessage(msg);
    }
  });
}

export function FillCopilotPanel({
  activeTab,
  refreshActiveTab,
  jobs,
  resumes,
  llmConfig,
  hasLlmPermission,
  onRefreshData,
  onQuotaError,
}: FillCopilotPanelProps) {
  const defaultResume = resumes.find((r) => r.isDefault) ?? resumes[0] ?? null;
  const [selectedResumeId, setSelectedResumeId] = useState<number | null>(null);
  const [unmappedFields, setUnmappedFields] = useState<ProbedField[]>([]);
  const [unpermittedEmbeds, setUnpermittedEmbeds] = useState<string[]>([]);
  const [needsManualLabels, setNeedsManualLabels] = useState<string[]>([]);
  const [reviewItems, setReviewItems] = useState<ReviewItem[]>([]);
  const [usage, setUsage] = useState<{
    inputTokens: number;
    outputTokens: number;
    estCostUsd: number;
  } | null>(null);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [drafting, setDrafting] = useState(false);

  const activeResume =
    resumes.find((r) => r.id === selectedResumeId) ?? defaultResume;

  async function runTwoPhaseFill(tabId: number, host: string) {
    setErrorMsg('');
    setUnmappedFields([]);
    setNeedsManualLabels([]);
    setStatusMsg('Probing visible form fields...');

    const probeResults = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['content/probeForm.js'],
    });

    const allFields: ProbedField[] = [];
    const embedOrigins = new Set<string>();
    let fileFrameId: number | null = null;

    for (const entry of probeResults) {
      const res = entry.result as ProbeResult | undefined;
      if (!res) continue;
      for (const embedOrigin of res.unpermittedEmbedOrigins || []) {
        const pattern = `${embedOrigin}/*`;
        const already = await chrome.permissions.contains({ origins: [pattern] });
        if (!already) embedOrigins.add(embedOrigin);
      }
      if (!res.eligible) continue;
      if (res.hasFileInput && fileFrameId === null) {
        fileFrameId = entry.frameId;
      }
      for (const f of res.fields) {
        allFields.push({ ...f, frameId: entry.frameId });
      }
    }

    setUnpermittedEmbeds(Array.from(embedOrigins));

    const [profile, qaEntries] = await Promise.all([
      getProfile(),
      listQaEntries(),
    ]);

    const { matched, unmapped } = matchFieldsDeterministically(
      allFields,
      profile,
      qaEntries,
      host
    );

    const byFrame = new Map<number, Array<{ fid: string; value: string | string[] }>>();
    for (const m of matched) {
      const arr = byFrame.get(m.field.frameId) ?? [];
      arr.push({ fid: m.field.fid, value: m.value });
      byFrame.set(m.field.frameId, arr);
    }

    let totalApplied = 0;
    const manual: string[] = [];

    for (const [frameId, pairs] of byFrame.entries()) {
      await chrome.scripting.executeScript({
        target: { tabId, frameIds: [frameId] },
        files: ['content/writeForm.js'],
      });
      const resp = (await chrome.tabs.sendMessage(
        tabId,
        { type: 'WRITE_FRAME_VALUES', pairs },
        { frameId }
      )) as WriteFrameValuesResponse;
      totalApplied += resp?.appliedCount ?? 0;
      for (const fid of resp?.needsManualFids ?? []) {
        const fld = allFields.find((f) => f.fid === fid && f.frameId === frameId);
        if (fld) manual.push(fld.label);
      }
    }

    let uploadNote = '';
    if (fileFrameId !== null && activeResume) {
      await chrome.scripting.executeScript({
        target: { tabId, frameIds: [fileFrameId] },
        files: ['content/writeForm.js'],
      });
      const upRes = await uploadResumeToFrame(tabId, fileFrameId, activeResume);
      uploadNote = upRes.attached
        ? ` Resume attached (${activeResume.filename}).`
        : ` ${upRes.fallbackMessage ?? `Click Browse to attach ${activeResume.filename}`}.`;
    }

    setNeedsManualLabels(manual);
    setUnmappedFields(unmapped.slice(0, 30));
    setStatusMsg(
      `Applied ${totalApplied} fields.${uploadNote} Review fields on the page and click Submit yourself.`
    );
  }

  // Synchronous line-1 chrome.permissions.request() gated on declared v1.0 ATS hosts
  function handleFillThisPageClick() {
    setErrorMsg('');
    if (!activeTab.id || !activeTab.originPattern || !activeTab.isSupportedScheme) {
      setErrorMsg('Open a supported https:// ATS application tab first.');
      return;
    }
    if (activeTab.isBlocked) {
      setErrorMsg(`Autofill is blocked on ${activeTab.host}.`);
      return;
    }
    if (!activeTab.isDeclaredAtsHost) {
      setErrorMsg(
        `${activeTab.host} is outside the 6 supported v1.0 ATS platforms (Greenhouse, Lever, Ashby, Workday, iCIMS, SmartRecruiters).`
      );
      return;
    }

    if (!activeTab.hasOriginPermission) {
      const permPromise = chrome.permissions.request({
        origins: [activeTab.originPattern],
      });
      void (async () => {
        try {
          const granted = await permPromise;
          await refreshActiveTab();
          if (!granted) {
            setErrorMsg(`Permission denied for ${activeTab.originPattern}.`);
            return;
          }
          await runTwoPhaseFill(activeTab.id!, activeTab.host);
        } catch (err) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      })();
      return;
    }

    void runTwoPhaseFill(activeTab.id, activeTab.host);
  }

  function handleGrantEmbedClick(embedOrigin: string) {
    setErrorMsg('');
    const pattern = `${embedOrigin}/*`;
    const req = chrome.permissions.request({ origins: [pattern] });
    void (async () => {
      try {
        const granted = await req;
        if (granted && activeTab.id) {
          await runTwoPhaseFill(activeTab.id, activeTab.host);
        } else {
          setErrorMsg(`Permission denied for ${pattern}.`);
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    })();
  }

  // Explicit user-triggered Stage B AI draft with synchronous line-1 LLM permission request
  function handleDraftUnmappedClick() {
    setErrorMsg('');
    if (unmappedFields.length === 0) return;
    if (!llmConfig) {
      setErrorMsg('Configure a BYO-LLM provider in Settings first.');
      return;
    }
    const providerOrigin = getProviderOriginPattern(llmConfig.provider, llmConfig.baseUrl);
    if (!providerOrigin) {
      setErrorMsg('Configured LLM endpoint URL is outside declared v1.0 origins.');
      return;
    }

    const permPromise = hasLlmPermission
      ? Promise.resolve(true)
      : chrome.permissions.request({ origins: [providerOrigin] });

    setDrafting(true);
    void (async () => {
      try {
        const granted = await permPromise;
        if (!granted) {
          setErrorMsg(`Permission denied for ${providerOrigin}.`);
          return;
        }
        const matchedJob = matchActiveJob(activeTab.url, jobs);
        const llmResp = (await chrome.runtime.sendMessage({
          type: 'SUGGEST_UNMAPPED_FIELDS',
          payload: {
            jobContext: {
              title: matchedJob?.title || activeTab.title || activeTab.host,
              company: matchedJob?.company || activeTab.host,
              descriptionExcerpt: (matchedJob?.descriptionText || '').slice(0, 4000),
            },
            unmappedFields: unmappedFields.slice(0, 30),
          },
        })) as ApiResponse<SuggestUnmappedFieldsResponse>;

        if (!llmResp.ok) {
          setErrorMsg(`${llmResp.error.code}: ${llmResp.error.message}`);
          return;
        }

        setUsage(llmResp.data.usage);
        setReviewItems(
          llmResp.data.answers.map((a) => {
            const fld = unmappedFields.find(
              (u) => u.fid === a.fid && u.frameId === a.frameId
            );
            return {
              fid: a.fid,
              frameId: a.frameId,
              label: fld?.label ?? a.fid,
              fieldType: fld?.type ?? 'text',
              value: Array.isArray(a.value) ? a.value.join(', ') : a.value,
              options: fld?.options,
              confidence: a.confidence,
              checked: a.confidence !== 'low',
              saveToQa: false,
              qaScope: 'domain',
              source: 'llm',
            };
          })
        );
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setDrafting(false);
      }
    })();
  }

  async function handleApplyReviewItems() {
    if (!activeTab.id) return;
    const approved = reviewItems.filter((i) => i.checked);
    const byFrame = new Map<number, Array<{ fid: string; value: string }>>();
    try {
      for (const item of approved) {
        const arr = byFrame.get(item.frameId) ?? [];
        arr.push({ fid: item.fid, value: item.value });
        byFrame.set(item.frameId, arr);
        if (item.saveToQa) {
          await upsertQaEntry({
            question: item.label,
            answer: item.value,
            questionType: item.fieldType,
            sourceDomain: item.qaScope === 'domain' ? activeTab.host : '',
          });
        }
      }
      let applied = 0;
      for (const [frameId, pairs] of byFrame.entries()) {
        await chrome.scripting.executeScript({
          target: { tabId: activeTab.id, frameIds: [frameId] },
          files: ['content/writeForm.js'],
        });
        const resp = (await chrome.tabs.sendMessage(
          activeTab.id,
          { type: 'WRITE_FRAME_VALUES', pairs },
          { frameId }
        )) as WriteFrameValuesResponse;
        applied += resp?.appliedCount ?? 0;
      }
      setReviewItems([]);
      setUnmappedFields([]);
      setStatusMsg(`Applied ${applied} reviewed answers. Review fields and click Submit yourself.`);
      await onRefreshData();
    } catch (err) {
      onQuotaError(err);
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }

  const matchedGhJob = !activeTab.isDeclaredAtsHost
    ? matchActiveJob(activeTab.url, jobs)
    : null;

  return (
    <header className="pinned-header">
      <div className="stack">
        <div className="between">
          <h1>LangHire Local Co-Pilot</h1>
          <span className="muted small" data-testid="active-tab-status">
            Tab: {activeTab.host || 'none'} | Perm:{' '}
            {activeTab.hasOriginPermission ? 'granted' : 'prompt'}
          </span>
        </div>

        <div className="row">
          <button
            type="button"
            data-testid="fill-page-btn"
            onClick={handleFillThisPageClick}
          >
            Fill This Page
          </button>

          {resumes.length > 0 && (
            <select
              aria-label="Active resume PDF"
              style={{ flex: 1, minWidth: 110 }}
              value={activeResume?.id ?? ''}
              onChange={(e) => setSelectedResumeId(Number(e.target.value) || null)}
            >
              {resumes.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.filename}
                </option>
              ))}
            </select>
          )}
        </div>

        {unmappedFields.length > 0 && (
          <div className="row">
            <button
              type="button"
              className="secondary"
              disabled={drafting}
              data-testid="draft-ai-btn"
              onClick={handleDraftUnmappedClick}
            >
              {drafting
                ? 'Drafting...'
                : `Draft ${unmappedFields.length} Unmapped Questions with AI`}
            </button>
          </div>
        )}

        {matchedGhJob?.applyUrl &&
          matchedGhJob.applyUrl.includes('job-boards.greenhouse.io/embed/job_app') && (
            <button
              type="button"
              className="secondary"
              data-testid="open-gh-embed-btn"
              onClick={() => void chrome.tabs.create({ url: matchedGhJob.applyUrl! })}
            >
              Open Hosted Greenhouse Form
            </button>
          )}

        {unpermittedEmbeds.map((origin) => (
          <button
            key={origin}
            type="button"
            data-testid="grant-embed-btn"
            onClick={() => handleGrantEmbedClick(origin)}
          >
            Grant embedded {new URL(origin).hostname} form access
          </button>
        ))}

        {needsManualLabels.length > 0 && (
          <div className="row small">
            <span className="warn">Needs manual:</span>
            {needsManualLabels.map((lbl) => (
              <span key={lbl} className="badge warn">
                {lbl}
              </span>
            ))}
          </div>
        )}

        {statusMsg && (
          <div className="ok" data-testid="status-msg">
            {statusMsg}
          </div>
        )}
        {errorMsg && (
          <div className="err" data-testid="error-msg">
            {errorMsg}
          </div>
        )}

        <ReviewCard
          items={reviewItems}
          usage={usage}
          currentHost={activeTab.host}
          onChange={setReviewItems}
          onApply={handleApplyReviewItems}
          onDismiss={() => setReviewItems([])}
        />
      </div>
    </header>
  );
}
