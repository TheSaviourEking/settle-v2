/** A failed read or change: what failed, what it means, and a retry when there is one (`.banner` in the drawing). */
export function ErrorBanner({ title, body, onRetry }: { title: string; body: string; onRetry?: () => void }) {
  return (
    <div className="banner" role="alert">
      <b>{title}</b>
      <p>{body}</p>
      {onRetry ? (
        <div className="acts">
          <button type="button" className="btn sm btn-line" onClick={onRetry}>
            Retry now
          </button>
        </div>
      ) : null}
    </div>
  );
}
