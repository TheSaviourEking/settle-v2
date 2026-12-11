import { JoinView } from "./JoinView";

/**
 * Runs as the page is parsed, before the app's scripts (and so before any error reporting) load: takes the invite
 * token out of the address bar at once (from the fragment, `#t=`, or an older `?t=` link), keeping it only in memory
 * for the join view. The same rule as `joinTokenOf` (lib/admin/join.ts), which the view falls back to.
 */
const TAKE_TOKEN = `(function(){try{var u=new URL(location.href),t=new URLSearchParams(u.hash.slice(1)).get("t");if(t===null)t=u.searchParams.get("t");if(u.hash||u.search){history.replaceState(null,"",u.pathname)}if(t!==null){window.__settleJoin=t}}catch(e){}})();`;

export default function AdminJoin() {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: TAKE_TOKEN }} />
      <JoinView />
    </>
  );
}
