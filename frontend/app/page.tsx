'use client';

import { useCallback, useEffect, useState } from 'react';

type Counts = {
  pending: number;
  processing: number;
  completed: number;
  failed: number;
};

type EventRow = {
  eventId: string;
  type: string;
  status: string;
  attemptCount: number;
  maxAttempts: number;
  lastError: string | null;
  lockedBy: string | null;
  nextAttemptAt: string;
  createdAt: string;
  updatedAt: string;
};

type Attempt = {
  attemptNumber: number;
  workerId: string;
  startedAt: string;
  finishedAt: string | null;
  result: string;
  error: string | null;
};

type EventDetail = EventRow & {
  payload?: unknown;
  attempts?: Attempt[];
  lockedUntil: string | null;
  completedAt: string | null;
};

const LIMIT = 50;
const EMPTY_COUNTS: Counts = { pending: 0, processing: 0, completed: 0, failed: 0 };

export default function OperationsPage() {
  const [counts, setCounts] = useState<Counts>(EMPTY_COUNTS);
  const [events, setEvents] = useState<EventRow[]>([]);
  const [total, setTotal] = useState(0);
  const [status, setStatus] = useState('');
  const [offset, setOffset] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<EventDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [auto, setAuto] = useState(true);
  const [retrying, setRetrying] = useState(false);

  const loadList = useCallback(async () => {
    const params = new URLSearchParams({
      limit: String(LIMIT),
      offset: String(offset),
    });
    if (status) params.set('status', status);
    const response = await fetch(`/api/events?${params}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`Could not load events (${response.status})`);
    const body = (await response.json()) as {
      total: number;
      counts: Counts;
      events: EventRow[];
    };
    setCounts(body.counts);
    setEvents(body.events);
    setTotal(body.total);
  }, [offset, status]);

  const loadDetail = useCallback(async (eventId: string) => {
    const response = await fetch(`/api/events/${encodeURIComponent(eventId)}`, {
      cache: 'no-store',
    });
    if (!response.ok) throw new Error(`Could not load ${eventId}`);
    setDetail((await response.json()) as EventDetail);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const run = () => {
      loadList()
        .then(() => {
          if (!cancelled) setError(null);
        })
        .catch((cause: unknown) => {
          if (!cancelled) setError(cause instanceof Error ? cause.message : 'Failed to load events');
        });
    };
    run();
    if (!auto) return undefined;
    const timer = setInterval(run, 2000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [auto, loadList]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return undefined;
    }
    let cancelled = false;
    const run = () => {
      loadDetail(selectedId).catch((cause: unknown) => {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : 'Failed to load event');
        }
      });
    };
    run();
    if (!auto) return undefined;
    const timer = setInterval(run, 2000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [auto, loadDetail, selectedId]);

  async function retry(eventId: string) {
    setRetrying(true);
    try {
      const response = await fetch(`/api/events/${encodeURIComponent(eventId)}/retry`, {
        method: 'POST',
      });
      const body = (await response.json().catch(() => ({}))) as { message?: string };
      if (!response.ok) {
        setError(body.message ?? `Retry failed (${response.status})`);
        return;
      }
      await Promise.all([loadList(), loadDetail(eventId)]);
    } finally {
      setRetrying(false);
    }
  }

  const received = counts.pending + counts.processing + counts.completed + counts.failed;
  const terminal = counts.completed + counts.failed;

  function selectStatus(next: string) {
    setStatus(next);
    setOffset(0);
  }

  return (
    <main className="page">
      <header>
        <h1>Webhook operations</h1>
        <p>
          {terminal} of {received} events are in a terminal state. The page reads the API; ingestion
          is <span className="mono">POST /webhooks</span>.
        </p>
      </header>

      <div className="counts">
        <FilterButton current={status} value="" label={`All ${received}`} onSelect={selectStatus} />
        <FilterButton current={status} value="pending" label={`Pending ${counts.pending}`} onSelect={selectStatus} />
        <FilterButton current={status} value="processing" label={`Processing ${counts.processing}`} onSelect={selectStatus} />
        <FilterButton current={status} value="completed" label={`Completed ${counts.completed}`} onSelect={selectStatus} />
        <FilterButton current={status} value="failed" label={`Failed ${counts.failed}`} onSelect={selectStatus} />
      </div>

      <div className="toolbar">
        <button type="button" onClick={() => void loadList()}>Refresh</button>
        <button type="button" onClick={() => setAuto((value) => !value)}>
          {auto ? 'Pause auto-refresh' : 'Resume auto-refresh'}
        </button>
        <span className="muted">
          Showing {events.length === 0 ? 0 : offset + 1}–{offset + events.length} of {total}
        </span>
      </div>

      {error ? <div className="banner">{error}</div> : null}

      <div className="table-wrap">
        {events.length === 0 ? (
          <div className="empty">No events in this view yet.</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Event</th>
                <th>Type</th>
                <th>State</th>
                <th>Attempts</th>
                <th>Locked by</th>
                <th>Last error</th>
                <th>Updated</th>
              </tr>
            </thead>
            <tbody>
              {events.map((event) => (
                <tr
                  key={event.eventId}
                  data-selected={event.eventId === selectedId}
                  onClick={() => setSelectedId(event.eventId)}
                >
                  <td className="mono">{event.eventId}</td>
                  <td>{event.type}</td>
                  <td><Status value={event.status} /></td>
                  <td>{event.attemptCount}/{event.maxAttempts}</td>
                  <td className="mono">{event.lockedBy ?? '—'}</td>
                  <td className="clip" title={event.lastError ?? ''}>{event.lastError ?? '—'}</td>
                  <td>{formatTime(event.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="pager">
        <button type="button" disabled={offset === 0} onClick={() => setOffset((value) => Math.max(0, value - LIMIT))}>
          Previous
        </button>
        <button
          type="button"
          disabled={offset + LIMIT >= total}
          onClick={() => setOffset((value) => value + LIMIT)}
        >
          Next
        </button>
      </div>

      {detail ? (
        <section className="detail">
          <div className="detail-head">
            <h2 className="mono">{detail.eventId}</h2>
            <Status value={detail.status} />
            {detail.status === 'failed' ? (
              <button className="retry" type="button" disabled={retrying} onClick={() => void retry(detail.eventId)}>
                {retrying ? 'Retrying…' : 'Retry'}
              </button>
            ) : null}
          </div>
          <p className="muted">
            Attempt {detail.attemptCount} of {detail.maxAttempts}
            {detail.lockedBy ? ` · locked by ${detail.lockedBy} until ${formatTime(detail.lockedUntil)}` : ''}
            {detail.completedAt ? ` · completed ${formatTime(detail.completedAt)}` : ''}
          </p>
          {detail.lastError ? <p>{detail.lastError}</p> : null}
          <h3>Payload</h3>
          <pre>{JSON.stringify(detail.payload, null, 2)}</pre>
          <h3>Attempts</h3>
          {detail.attempts && detail.attempts.length > 0 ? (
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>Worker</th>
                  <th>Result</th>
                  <th>Started</th>
                  <th>Finished</th>
                  <th>Error</th>
                </tr>
              </thead>
              <tbody>
                {detail.attempts.map((attempt) => (
                  <tr key={attempt.attemptNumber}>
                    <td>{attempt.attemptNumber}</td>
                    <td className="mono">{attempt.workerId}</td>
                    <td><Status value={attempt.result} /></td>
                    <td>{formatTime(attempt.startedAt)}</td>
                    <td>{formatTime(attempt.finishedAt)}</td>
                    <td>{attempt.error ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="muted">No attempts yet.</p>
          )}
        </section>
      ) : null}
    </main>
  );
}

function FilterButton({
  current,
  value,
  label,
  onSelect,
}: {
  current: string;
  value: string;
  label: string;
  onSelect: (value: string) => void;
}) {
  return (
    <button type="button" data-active={current === value} onClick={() => onSelect(value)}>
      {label}
    </button>
  );
}

function Status({ value }: { value: string }) {
  return <span className="pill" data-status={value}>{value}</span>;
}

function formatTime(value: string | null): string {
  if (!value) return '—';
  return new Date(value).toLocaleString();
}
