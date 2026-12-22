"use client";

import { Screen } from "@settle/ui";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { useAppActivity } from "../../../components/ActivityProvider";
import { CopyButton } from "../../../components/CopyButton";
import { useLinkOrigin } from "../../../components/Origins";
import { TopBar } from "../../../components/TopBar";
import { api } from "../../../lib/api";
import { linkText, linkUrl } from "../../../lib/config";
import { SHARE } from "../../../lib/copy";
import { loadPicture, PICTURE_SIZES, pictureFile, picturePath, pictureVersion, shareData, type PictureFormat } from "../../../lib/share";

const PICTURES = [
  { format: "square", name: "Square", use: "For chats and posts", ...PICTURE_SIZES.square },
  { format: "story", name: "Story", use: "For Instagram and WhatsApp", ...PICTURE_SIZES.story },
] as const;

/** How long Share waits for the picture before it gives the link alone. */
const SHARE_WAIT_MS = 5000;

/** `file` and `src` are the same bytes: what is shown is what is saved and shared. */
type Picture = { state: "loading" } | { state: "failed" } | { state: "ready"; src: string; file: File };

/** Fetches a picture ahead of any press: a browser lets the share sheet open only straight after one. */
function usePicture(username: string, format: PictureFormat, version: string | undefined): [Picture, () => void] {
  const [picture, setPicture] = useState<Picture>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (version === undefined) return;
    let gone = false;
    let src: string | undefined;
    setPicture({ state: "loading" });
    // A retry asks the server again, past any plain card the browser kept from the failed try.
    loadPicture(picturePath(username, format, version), (url) => fetch(url, attempt ? { cache: "reload" } : {}))
      .then((blob) => {
        if (gone) return;
        src = URL.createObjectURL(blob);
        setPicture({ state: "ready", src, file: new File([blob], pictureFile(username, format), { type: "image/png" }) });
      })
      .catch(() => {
        if (!gone) setPicture({ state: "failed" });
      });
    return () => {
      gone = true;
      if (src) URL.revokeObjectURL(src);
    };
  }, [username, format, version, attempt]);
  return [picture, useCallback(() => setAttempt((n) => n + 1), [])];
}

function Figure({ shape, picture, retry, alt }: { shape: (typeof PICTURES)[number]; picture: Picture; retry: () => void; alt: string }) {
  return (
    <figure>
      <div className="shbox" style={{ aspectRatio: `${shape.width} / ${shape.height}` }}>
        {picture.state === "ready" ? <img src={picture.src} width={shape.width} height={shape.height} alt={alt} /> : null}
      </div>
      <figcaption>
        <b>{shape.name}</b>
        {shape.use}
      </figcaption>
      {picture.state === "ready" ? (
        <a className="stl-btn stl-btn-line stl-btn-block" href={picture.src} download={picture.file.name} aria-label={`Save ${shape.name.toLowerCase()} picture`}>
          Save
        </a>
      ) : picture.state === "loading" ? (
        <button type="button" className="stl-btn stl-btn-line stl-btn-block" disabled aria-label={`Save ${shape.name.toLowerCase()} picture`}>
          Save
        </button>
      ) : (
        <>
          <p className="small" role="alert">
            {SHARE.pictureFailed}
          </p>
          <button type="button" className="stl-btn stl-btn-line stl-btn-block" onClick={retry}>
            Try again
          </button>
        </>
      )}
    </figure>
  );
}

/**
 * The `?v=` of the pictures. It takes what they show beyond the account (whether the bank is verified) from the public
 * profile; after a failed read there is none, so nothing is fetched or cached under a guess.
 */
function useVersion(username: string): [{ version?: string; failed: boolean }, () => void] {
  const [read, setRead] = useState<{ version?: string; failed: boolean }>({ failed: false });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let gone = false;
    setRead({ failed: false });
    api<{ displayName: string; verifiedBank: boolean }>(`/public/${username}`)
      .then((p) => {
        if (!gone) setRead({ version: pictureVersion(username, p.displayName, p.verifiedBank), failed: false });
      })
      .catch(() => {
        if (!gone) setRead({ failed: true });
      });
    return () => {
      gone = true;
    };
  }, [username, attempt]);
  return [read, useCallback(() => setAttempt((n) => n + 1), [])];
}

function ShareYourLink({ username, displayName }: { username: string; displayName: string }) {
  const site = useLinkOrigin();
  const url = linkUrl(site, username);

  const [{ version, failed }, readAgain] = useVersion(username);
  const [squareFetch, retrySquare] = usePicture(username, "square", version);
  const [storyFetch, retryStory] = usePicture(username, "story", version);
  const square: Picture = failed ? { state: "failed" } : squareFetch;
  const story: Picture = failed ? { state: "failed" } : storyFetch;

  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setWaited(true), SHARE_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  // A press while the picture is on its way would send the link alone.
  const preparing = square.state === "loading" && !waited;
  const [sheet] = useState(() => typeof navigator.share === "function");
  const [sheetFailed, setSheetFailed] = useState(false);

  async function share() {
    setSheetFailed(false);
    const file = square.state === "ready" ? square.file : null;
    try {
      // Nothing is awaited before this call: the press is what allows it.
      await navigator.share(shareData(file, url, navigator.canShare?.bind(navigator)));
    } catch (e) {
      // Closing the sheet is a choice, not a failure; so is a second press while it is open (InvalidStateError).
      if (!(e instanceof Error && (e.name === "AbortError" || e.name === "InvalidStateError"))) setSheetFailed(true);
    }
  }

  const alt = `${displayName}'s Mark, with ${linkText(site, username)}`;
  return (
    <div className="app-viewin sharegrid">
      <div className="flowhead">
        <h1>{SHARE.title}</h1>
        <Link href="/home" className="stl-btn stl-btn-quiet">
          Done
        </Link>
      </div>
      <div>
        <p className="sharelk">
          <span>{linkText(site, "")}</span>
          <wbr />
          {username}
        </p>
        <div className="btns sharebtns">
          <CopyButton text={url} className={sheet ? "stl-btn stl-btn-line" : "stl-btn stl-btn-primary"} />
          {sheet ? (
            <button type="button" className="stl-btn stl-btn-primary" disabled={preparing} onClick={() => void share()}>
              Share
            </button>
          ) : null}
        </div>
        {sheetFailed ? (
          <p className="small" role="alert">
            {SHARE.sheetFailed}
          </p>
        ) : null}
        <p className="small share-note">
          Anyone can pay you with it, from anywhere. To ask for a set amount,{" "}
          <Link href="/requests/new" className="linkish">
            make a request
          </Link>
          .
        </p>
      </div>
      <div className="shimgs">
        <Figure shape={PICTURES[0]} picture={square} retry={failed ? readAgain : retrySquare} alt={alt} />
        <Figure shape={PICTURES[1]} picture={story} retry={failed ? readAgain : retryStory} alt={alt} />
      </div>
    </div>
  );
}

/** Your link, to copy or share, and the two pictures of it to save (`share.share` in the design). */
export default function Share() {
  const { me, error, retry } = useAppActivity();
  return (
    <Screen className="app-col is-list is-share">
      <TopBar />
      {me ? (
        <ShareYourLink username={me.username} displayName={me.displayName} />
      ) : error ? (
        <div className="home-err">
          <p role="alert" className="app-warn">
            {error}
          </p>
          <div className="btns">
            <button type="button" className="stl-btn stl-btn-line" onClick={retry}>
              Try again
            </button>
          </div>
        </div>
      ) : (
        <p aria-live="polite" className="home-err">
          Loading
        </p>
      )}
    </Screen>
  );
}
