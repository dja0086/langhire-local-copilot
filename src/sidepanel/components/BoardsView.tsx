import React, { useEffect, useState } from 'react';
import type {
  BoardSubscription,
  StarterBoardEntry,
  StarterBoardsCatalog,
  SyncRun,
} from '../../shared/types.js';
import { DEFAULT_BOARD_FILTERS } from '../../shared/types.js';
import type {
  ApiResponse,
  DetectBoardResponse,
  SyncBoardsResponse,
} from '../../shared/messages.js';
import {
  deleteSubscription,
  listSyncRuns,
  upsertSubscription,
} from '../../shared/db.js';

interface BoardsViewProps {
  subscriptions: BoardSubscription[];
  onRefresh: () => Promise<void>;
  onQuotaError: (err: unknown) => void;
}

export function BoardsView({ subscriptions, onRefresh, onQuotaError }: BoardsViewProps) {
  const [catalog, setCatalog] = useState<StarterBoardEntry[]>([]);
  const [runs, setRuns] = useState<SyncRun[]>([]);
  const [search, setSearch] = useState('');
  const [adapterFilter, setAdapterFilter] = useState<'all' | 'greenhouse' | 'lever' | 'ashby'>('all');
  const [boardInput, setBoardInput] = useState('');
  const [editingSubId, setEditingSubId] = useState<number | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    void (async () => {
      try {
        const res = await fetch(chrome.runtime.getURL('assets/starter_boards.json'));
        const data = (await res.json()) as StarterBoardsCatalog;
        setCatalog(data.boards ?? []);
      } catch {
        setCatalog([]);
      }
      setRuns(await listSyncRuns());
    })();
  }, [subscriptions.length]);

  async function handleDetectAndAdd() {
    setErrorMsg('');
    setStatusMsg('');
    if (!boardInput.trim()) return;
    const resp = (await chrome.runtime.sendMessage({
      type: 'DETECT_BOARD',
      payload: { input: boardInput.trim() },
    })) as ApiResponse<DetectBoardResponse>;

    if (!resp.ok) {
      setErrorMsg(`${resp.error.code}: ${resp.error.message}`);
      return;
    }
    try {
      await upsertSubscription({
        adapter: resp.data.adapter,
        boardSlug: resp.data.boardSlug,
        displayName: resp.data.displayName,
        filters: { ...DEFAULT_BOARD_FILTERS },
        enabled: true,
      });
      setBoardInput('');
      setStatusMsg(
        `Added ${resp.data.displayName} (${resp.data.adapter}, ${resp.data.sampleJobCount} open roles).`
      );
      await onRefresh();
    } catch (err) {
      onQuotaError(err);
    }
  }

  async function handleToggleCatalogBoard(entry: StarterBoardEntry) {
    setErrorMsg('');
    try {
      const existing = subscriptions.find(
        (s) =>
          s.adapter === entry.adapter &&
          s.boardSlug.toLowerCase() === entry.boardSlug.toLowerCase()
      );
      if (existing && existing.id !== undefined) {
        await deleteSubscription(existing.id);
      } else {
        await upsertSubscription({
          adapter: entry.adapter,
          boardSlug: entry.boardSlug,
          displayName: entry.displayName,
          filters: { ...DEFAULT_BOARD_FILTERS },
          enabled: true,
        });
      }
      await onRefresh();
    } catch (err) {
      onQuotaError(err);
    }
  }

  async function handleSyncNow(subscriptionIds?: number[]) {
    setSyncing(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const resp = (await chrome.runtime.sendMessage({
        type: 'SYNC_BOARDS',
        payload: subscriptionIds ? { subscriptionIds } : {},
      })) as ApiResponse<SyncBoardsResponse>;
      if (!resp.ok) {
        setErrorMsg(`${resp.error.code}: ${resp.error.message}`);
      } else {
        const d = resp.data;
        setStatusMsg(
          `Checked ${d.boardsChecked} boards, added ${d.jobsAdded} new jobs.${
            d.hasMore ? ' Remaining boards scheduled in next batch.' : ''
          }${d.errors.length ? ` Errors: ${d.errors.map((e) => e.boardSlug).join(', ')}.` : ''}`
        );
      }
      setRuns(await listSyncRuns());
      await onRefresh();
    } finally {
      setSyncing(false);
    }
  }

  async function handleUpdateFilters(sub: BoardSubscription, patch: Partial<BoardSubscription['filters']>) {
    try {
      await upsertSubscription({
        adapter: sub.adapter,
        boardSlug: sub.boardSlug,
        displayName: sub.displayName,
        enabled: sub.enabled,
        filters: { ...sub.filters, ...patch },
      });
      await onRefresh();
    } catch (err) {
      onQuotaError(err);
    }
  }

  const subscribedKeys = new Set(
    subscriptions.map((s) => `${s.adapter}:${s.boardSlug.toLowerCase()}`)
  );

  const filteredCatalog = catalog
    .filter((b) => (adapterFilter === 'all' ? true : b.adapter === adapterFilter))
    .filter((b) =>
      search.trim()
        ? `${b.displayName} ${b.category} ${b.boardSlug}`
            .toLowerCase()
            .includes(search.toLowerCase())
        : true
    )
    .slice(0, 40);

  return (
    <div className="stack">
      <section className="panel">
        <div className="between">
          <h3>Subscribed Boards ({subscriptions.length})</h3>
          <button
            type="button"
            disabled={syncing || subscriptions.length === 0}
            data-testid="sync-now-btn"
            onClick={() => void handleSyncNow()}
          >
            {syncing ? 'Syncing...' : 'Sync Now'}
          </button>
        </div>

        <div className="row">
          <input
            style={{ flex: 1 }}
            value={boardInput}
            onChange={(e) => setBoardInput(e.target.value)}
            placeholder="Paste Greenhouse/Lever/Ashby URL or slug"
          />
          <button type="button" className="secondary" onClick={() => void handleDetectAndAdd()}>
            Add Board
          </button>
        </div>

        {statusMsg && <div className="ok">{statusMsg}</div>}
        {errorMsg && <div className="err">{errorMsg}</div>}

        {subscriptions.length === 0 ? (
          <p className="muted">Subscribe to companies below or paste any Greenhouse, Lever, or Ashby URL.</p>
        ) : (
          subscriptions.map((sub) => (
            <div key={sub.id} className="item">
              <div className="between">
                <div>
                  <strong>{sub.displayName}</strong>{' '}
                  <span className="badge">{sub.adapter}</span>
                  {sub.consecutiveFailures >= 3 && (
                    <span className="badge err" style={{ marginLeft: 4 }}>
                      {sub.consecutiveFailures} failures
                    </span>
                  )}
                </div>
                <div className="row">
                  <button
                    type="button"
                    className="secondary compact"
                    onClick={() =>
                      setEditingSubId(editingSubId === sub.id ? null : sub.id ?? null)
                    }
                  >
                    Filters
                  </button>
                  <button
                    type="button"
                    className="secondary compact"
                    onClick={() => {
                      if (sub.id !== undefined) {
                        void deleteSubscription(sub.id).then(() => onRefresh());
                      }
                    }}
                  >
                    Remove
                  </button>
                </div>
              </div>
              {sub.lastError && <div className="err small">{sub.lastError}</div>}
              {editingSubId === sub.id && (
                <div className="stack" style={{ paddingTop: 4 }}>
                  <label className="field">
                    Title includes (comma-separated)
                    <input
                      defaultValue={sub.filters.titleInclude.join(', ')}
                      onBlur={(e) =>
                        void handleUpdateFilters(sub, {
                          titleInclude: e.target.value
                            .split(',')
                            .map((s) => s.trim())
                            .filter(Boolean),
                        })
                      }
                    />
                  </label>
                  <label className="field">
                    Title excludes (comma-separated)
                    <input
                      defaultValue={sub.filters.titleExclude.join(', ')}
                      onBlur={(e) =>
                        void handleUpdateFilters(sub, {
                          titleExclude: e.target.value
                            .split(',')
                            .map((s) => s.trim())
                            .filter(Boolean),
                        })
                      }
                    />
                  </label>
                  <label className="field">
                    Locations (comma-separated)
                    <input
                      defaultValue={sub.filters.locations.join(', ')}
                      onBlur={(e) =>
                        void handleUpdateFilters(sub, {
                          locations: e.target.value
                            .split(',')
                            .map((s) => s.trim())
                            .filter(Boolean),
                        })
                      }
                    />
                  </label>
                  <div className="between">
                    <label className="row small">
                      <input
                        type="checkbox"
                        checked={sub.filters.remoteOnly}
                        onChange={(e) =>
                          void handleUpdateFilters(sub, { remoteOnly: e.target.checked })
                        }
                      />
                      Remote only
                    </label>
                    <label className="row small">
                      Max/board:
                      <input
                        type="number"
                        min={1}
                        max={200}
                        style={{ width: 64 }}
                        defaultValue={sub.filters.maxPerBoard}
                        onBlur={(e) =>
                          void handleUpdateFilters(sub, {
                            maxPerBoard: Math.min(200, Math.max(1, Number(e.target.value) || 50)),
                          })
                        }
                      />
                    </label>
                  </div>
                </div>
              )}
            </div>
          ))
        )}
      </section>

      <section className="panel">
        <div className="between">
          <h3>Starter Catalog ({catalog.length} Verified Boards)</h3>
          <select
            style={{ width: 'auto' }}
            value={adapterFilter}
            onChange={(e) =>
              setAdapterFilter(e.target.value as 'all' | 'greenhouse' | 'lever' | 'ashby')
            }
          >
            <option value="all">All ATS</option>
            <option value="greenhouse">Greenhouse</option>
            <option value="lever">Lever</option>
            <option value="ashby">Ashby</option>
          </select>
        </div>
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search company or category offline..."
        />
        <div className="stack" style={{ maxHeight: 260, overflowY: 'auto' }}>
          {filteredCatalog.map((b) => {
            const key = `${b.adapter}:${b.boardSlug.toLowerCase()}`;
            const isSub = subscribedKeys.has(key);
            return (
              <div key={key} className="between small">
                <div>
                  <strong>{b.displayName}</strong>{' '}
                  <span className="muted">
                    ({b.adapter} / {b.category})
                  </span>
                </div>
                <button
                  type="button"
                  className={isSub ? 'secondary compact' : 'compact'}
                  onClick={() => void handleToggleCatalogBoard(b)}
                >
                  {isSub ? 'Following' : 'Follow'}
                </button>
              </div>
            );
          })}
        </div>
      </section>

      {runs.length > 0 && (
        <section className="panel">
          <h3>Recent Sync Runs</h3>
          {runs.slice(0, 5).map((r) => (
            <div key={r.id} className="small muted">
              {r.startedAt.slice(0, 16).replace('T', ' ')}: {r.status} ({r.boardsChecked} boards, +{r.jobsAdded} jobs
              {r.errors.length ? `, ${r.errors.length} errors` : ''})
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
