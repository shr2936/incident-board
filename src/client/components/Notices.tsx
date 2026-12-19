import type { BoardClient } from '../sync/boardClient';
import { isSaving, type BoardState, type Notice } from '../sync/store';

export function Notices({ state, client }: { state: BoardState; client: BoardClient }) {
  function retry(notice: Notice) {
    client.update(notice.retry!.incidentId, notice.retry!.patch);
    client.dismiss(notice.id);
  }

  return (
    <div className="notices" aria-live="polite">
      {state.notices.map((notice) => (
        <div key={notice.id} className="notice">
          <span>{notice.message}</span>
          {notice.retry && (
            <button type="button" disabled={isSaving(state, notice.retry.incidentId)} onClick={() => retry(notice)}>
              Apply my change anyway
            </button>
          )}
          <button type="button" onClick={() => client.dismiss(notice.id)}>
            Dismiss
          </button>
        </div>
      ))}
    </div>
  );
}
