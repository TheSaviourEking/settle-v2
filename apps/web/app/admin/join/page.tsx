import { JoinView } from "./JoinView";

/**
 * Runs as the page is parsed, before the app's scripts (and so before any error reporting) load: takes the invite
 * token out of the address bar at once, keeping it only in memory for the join view.
 */
const TAKE_TOKEN = `(function(){try{var u=new URL(location.href),t=u.searchParams.get("t");if(t!==null){window.__settleJoin=t;history.replaceState(null,"",u.pathname)}}catch(e){}})();`;

export default function AdminJoin() {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: TAKE_TOKEN }} />
      <JoinView />
    </>
  );
}
