import React, { useState } from 'react';
import type { JobRecord, JobStatus, ResumeRecord } from '../../shared/types.js';
import { updateJobDetails, updateJobStatus, upsertJob } from '../../shared/db.js';
import { canonicalizeUrl, detectAtsPlatform, sha256Hex } from '../../shared/utils.js';

interface JobsViewProps {
  jobs: JobRecord[];
  resumes: ResumeRecord[];
  pendingCaptureEditId: number | null;
  onClearPendingCapture: () => Promise<void>;
  onRefresh: () => Promise<void>;
  onQuotaError: (err: unknown) => void;
}

export function JobsView({
  jobs,
  resumes,
  pendingCaptureEditId,
  onClearPendingCapture,
  onRefresh,
  onQuotaError,
}: JobsViewProps) {
  const [statusFilter, setStatusFilter] = useState<'all' | JobStatus>('pending');
  const [search, setSearch] = useState('');
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [showManualForm, setShowManualForm] = useState(false);
  const [manualUrl, setManualUrl] = useState('');
  const [manualTitle, setManualTitle] = useState('');
  const [manualCompany, setManualCompany] = useState('');
  const [manualErr, setManualErr] = useState('');

  const [editTitle, setEditTitle] = useState('');
  const [editCompany, setEditCompany] = useState('');
  const [editLocation, setEditLocation] = useState('');
  const [editApplyUrl, setEditApplyUrl] = useState('');
  const [editingJobId, setEditingJobId] = useState<number | null>(null);

  const activePendingJob =
    pendingCaptureEditId !== null
      ? jobs.find((j) => j.id === pendingCaptureEditId) ?? null
      : null;

  function startEditJob(job: JobRecord) {
    if (job.id === undefined) return;
    setEditingJobId(job.id);
    setEditTitle(job.title);
    setEditCompany(job.company);
    setEditLocation(job.location);
    setEditApplyUrl(job.applyUrl ?? '');
  }

  async function saveEditJob(jobId: number) {
    try {
      await updateJobDetails(jobId, {
        title: editTitle.trim() || 'Untitled Role',
        company: editCompany.trim() || 'Unknown Company',
        location: editLocation.trim(),
        applyUrl: editApplyUrl.trim() || null,
      });
      setEditingJobId(null);
      if (jobId === pendingCaptureEditId) {
        await onClearPendingCapture();
      }
      await onRefresh();
    } catch (err) {
      onQuotaError(err);
    }
  }

  async function handleAddManualJob(e: React.FormEvent) {
    e.preventDefault();
    setManualErr('');
    try {
      const canonical = canonicalizeUrl(manualUrl);
      const urlHash = await sha256Hex(canonical);
      await upsertJob({
        canonicalUrl: canonical,
        urlHash,
        source: 'manual_url',
        subscriptionId: null,
        externalId: null,
        applyUrl: canonical,
        atsPlatform: detectAtsPlatform(canonical),
        title: manualTitle.trim() || 'Saved Role',
        company: manualCompany.trim() || new URL(canonical).hostname.replace(/^www\./, ''),
        location: '',
        isRemote: null,
        department: null,
        salaryText: null,
        descriptionText: '',
      });
      setManualUrl('');
      setManualTitle('');
      setManualCompany('');
      setShowManualForm(false);
      await onRefresh();
    } catch (err) {
      onQuotaError(err);
      setManualErr(err instanceof Error ? err.message : String(err));
    }
  }

  const defaultResumeId =
    resumes.find((r) => r.isDefault)?.id ?? resumes[0]?.id ?? null;

  const filtered = jobs.filter((j) => {
    if (statusFilter !== 'all' && j.status !== statusFilter) return false;
    if (search.trim()) {
      const q = search.toLowerCase();
      return (
        j.title.toLowerCase().includes(q) ||
        j.company.toLowerCase().includes(q) ||
        j.location.toLowerCase().includes(q)
      );
    }
    return true;
  });

  return (
    <div className="stack">
      {activePendingJob && activePendingJob.id !== undefined && (
        <section className="panel" data-testid="partial-capture-editor">
          <div className="between">
            <h3>Complete Captured Job</h3>
            <button
              type="button"
              className="secondary compact"
              onClick={() => void onClearPendingCapture()}
            >
              Dismiss
            </button>
          </div>
          <p className="muted small">
            Some fields were missing during capture. Edit and save below.
          </p>
          {editingJobId !== activePendingJob.id ? (
            <button
              type="button"
              className="compact"
              onClick={() => startEditJob(activePendingJob)}
            >
              Edit Captured Details
            </button>
          ) : (
            <div className="stack">
              <input value={editTitle} onChange={(e) => setEditTitle(e.target.value)} placeholder="Job Title" />
              <input value={editCompany} onChange={(e) => setEditCompany(e.target.value)} placeholder="Company" />
              <input value={editLocation} onChange={(e) => setEditLocation(e.target.value)} placeholder="Location" />
              <input value={editApplyUrl} onChange={(e) => setEditApplyUrl(e.target.value)} placeholder="Apply URL (optional)" />
              <button type="button" onClick={() => void saveEditJob(activePendingJob.id!)}>
                Save Details
              </button>
            </div>
          )}
        </section>
      )}

      <section className="panel">
        <div className="between">
          <h3>Saved Jobs ({filtered.length})</h3>
          <button
            type="button"
            className="secondary compact"
            onClick={() => setShowManualForm((v) => !v)}
          >
            {showManualForm ? 'Close' : '+ Manual URL'}
          </button>
        </div>

        {showManualForm && (
          <form className="stack" onSubmit={(e) => void handleAddManualJob(e)}>
            <input
              type="url"
              required
              value={manualUrl}
              onChange={(e) => setManualUrl(e.target.value)}
              placeholder="https://boards.greenhouse.io/..."
            />
            <div className="row">
              <input
                style={{ flex: 1 }}
                value={manualTitle}
                onChange={(e) => setManualTitle(e.target.value)}
                placeholder="Role title"
              />
              <input
                style={{ flex: 1 }}
                value={manualCompany}
                onChange={(e) => setManualCompany(e.target.value)}
                placeholder="Company"
              />
            </div>
            {manualErr && <div className="err small">{manualErr}</div>}
            <button type="submit">Save Job</button>
          </form>
        )}

        <div className="row">
          <input
            style={{ flex: 1 }}
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search title, company, location..."
          />
          <select
            style={{ width: 'auto' }}
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'all' | JobStatus)}
          >
            <option value="pending">Pending</option>
            <option value="applied">Applied</option>
            <option value="skipped">Skipped</option>
            <option value="archived">Archived</option>
            <option value="all">All</option>
          </select>
        </div>

        {filtered.length === 0 ? (
          <p className="muted">
            No jobs here yet. Subscribe to boards in the Boards tab or press Alt+Shift+L on any LinkedIn job page.
          </p>
        ) : (
          filtered.slice(0, 60).map((job) => {
            const isHostedGhEmbed = Boolean(
              job.applyUrl && job.applyUrl.includes('job-boards.greenhouse.io/embed/job_app')
            );
            const targetUrl = job.applyUrl ?? job.canonicalUrl;
            const isExpanded = expandedId === job.id;

            return (
              <article key={job.id} className="item">
                <div className="between">
                  <div>
                    <strong>{job.title}</strong>
                    <div className="muted small">
                      {job.company}
                      {job.location ? ` | ${job.location}` : ''}
                      {job.salaryText ? ` | ${job.salaryText}` : ''}
                    </div>
                  </div>
                  <span className={`badge ${job.status === 'applied' ? 'ok' : ''}`}>
                    {job.status}
                  </span>
                </div>

                <div className="row small">
                  <span className="badge">{job.source}</span>
                  {isHostedGhEmbed && (
                    <span className="badge ok">Hosted Greenhouse Form</span>
                  )}
                </div>

                <div className="row">
                  <button
                    type="button"
                    className="compact"
                    onClick={() => void chrome.tabs.create({ url: targetUrl })}
                  >
                    {isHostedGhEmbed ? 'Open Hosted Form' : 'Open Apply Page'}
                  </button>
                  {isHostedGhEmbed && (
                    <button
                      type="button"
                      className="secondary compact"
                      onClick={() => void chrome.tabs.create({ url: job.canonicalUrl })}
                    >
                      Company Page
                    </button>
                  )}
                  {job.status !== 'applied' && job.id !== undefined && (
                    <button
                      type="button"
                      className="secondary compact"
                      onClick={async () => {
                        try {
                          await updateJobStatus(job.id!, 'applied', defaultResumeId);
                          await onRefresh();
                        } catch (err) {
                          onQuotaError(err);
                        }
                      }}
                    >
                      Mark Applied
                    </button>
                  )}
                  {job.status === 'pending' && job.id !== undefined && (
                    <button
                      type="button"
                      className="secondary compact"
                      onClick={async () => {
                        try {
                          await updateJobStatus(job.id!, 'skipped');
                          await onRefresh();
                        } catch (err) {
                          onQuotaError(err);
                        }
                      }}
                    >
                      Skip
                    </button>
                  )}
                  {job.descriptionText && job.id !== undefined && (
                    <button
                      type="button"
                      className="secondary compact"
                      onClick={() => setExpandedId(isExpanded ? null : job.id!)}
                    >
                      {isExpanded ? 'Hide JD' : 'JD'}
                    </button>
                  )}
                </div>

                {isExpanded && job.descriptionText && (
                  <div
                    className="small muted"
                    style={{
                      whiteSpace: 'pre-wrap',
                      maxHeight: 180,
                      overflowY: 'auto',
                      padding: 6,
                      background: 'var(--bg)',
                      borderRadius: 4,
                    }}
                  >
                    {job.descriptionText}
                  </div>
                )}
              </article>
            );
          })
        )}
      </section>
    </div>
  );
}
