"use client";
import { PlayerQuizScreen } from "@/components/PlayerQuizScreen";
import { useState, useEffect, useRef } from "react";
import { createSupabaseBrowserClient } from "@/lib/supabase/client";
import { playShowAudio, stopShowAudio, victorySongAudioFile } from "@/lib/audio/showAudio";
import { prepareParticipantPhoto } from "@/lib/images/prepareParticipantPhoto";
import { BrandMark } from "@/components/BrandMark";

const STORAGE_KEY = "quizit_player_session";

// The victory song list used to be hardcoded here, with several garbled
// legacy-filename titles (e.g. "CC American GIrls SQS") and no way to fix a
// title or add a new track without a code change. It now lives in the
// victory_songs table, managed from the Victory Songs page in Host tools -
// see app/host/victory-songs/page.tsx. `file_ref` is what actually gets
// played/stored on the team row; `title` is what the player sees.
type VictorySong = { id: string; title: string; file_ref: string };

// Live bug: an iPad's join attempt (with AND without a photo, ruling out the
// image pipeline) showed the bare generic fallback below instead of any real
// error text. `error instanceof Error` misses this whenever the thrown value
// isn't a true instance of the SAME Error constructor this bundle holds a
// reference to - which a Supabase client error, or an error thrown from a
// different bundled chunk/realm, is not guaranteed to be, even when it has a
// perfectly good `.message`. Duck-typing on the property itself works
// regardless of prototype chain, and is what actually reveals what's failing
// for this device next time instead of masking it as "something went wrong."
function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error && typeof (error as { message: unknown }).message === "string" && (error as { message: string }).message) {
    return (error as { message: string }).message;
  }
  return fallback;
}

async function createPlayerToken(): Promise<{ token: string; tokenHash: string }> {
  const response = await fetch("/api/player-token", { method: "POST", cache: "no-store" });
  if (!response.ok) throw new Error("Could not secure this handset. Please try again.");
  return response.json() as Promise<{ token: string; tokenHash: string }>;
}

export function JoinForm() {
  const [step, setStep] = useState<"pin" | "name" | "song" | "photo">("pin");
  const [pin, setPin] = useState("");
  const [pinError, setPinError] = useState("");
  const [pinLoading, setPinLoading] = useState(false);
  const [teamName, setTeamName] = useState("");
  const [selectedSong, setSelectedSong] = useState("");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);
  const [sessionPin, setSessionPin] = useState("");
  const [playerToken, setPlayerToken] = useState("");
  const previewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [restoring, setRestoring] = useState(true);
  const [reconnecting, setReconnecting] = useState(false);
  const [reconnectName, setReconnectName] = useState("");
  const [reconnectError, setReconnectError] = useState("");
  const [reconnectLoading, setReconnectLoading] = useState(false);
  const [photoFile, setPhotoFile] = useState<File | null>(null);
  const [photoPreviewUrl, setPhotoPreviewUrl] = useState<string | null>(null);
  const [takenSongs, setTakenSongs] = useState<string[]>([]);
  const [songs, setSongs] = useState<VictorySong[]>([]);
  // Host, live tonight (repeat report): "power cards are partially covered
  // on ipads/tablets" - persisted after bumping the reserved padding-bottom
  // to a hand-calculated 64px, twice. Rather than guess a THIRD static
  // number against font metrics/safe-area combinations we can't test on
  // every real device, this measures the brand bar's actual rendered
  // height and publishes it as a CSS variable every screen's padding-
  // bottom reads from - correct on any device, any font-metric quirk,
  // any safe-area value, without another guess.
  const brandBarRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = brandBarRef.current;
    if (!el) return;
    const publish = () => document.documentElement.style.setProperty("--qi-player-brand-bar-height", `${el.offsetHeight}px`);
    publish();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(publish) : null;
    observer?.observe(el);
    window.addEventListener("resize", publish);
    return () => { observer?.disconnect(); window.removeEventListener("resize", publish); };
  }, [done]);

  useEffect(() => {
    (async () => {
      const { data } = await createSupabaseBrowserClient()
        .from("victory_songs")
        .select("id,title,file_ref")
        .eq("is_active", true)
        .order("sort_order", { ascending: true });
      setSongs((data || []) as VictorySong[]);
    })();
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const fragment = new URLSearchParams(window.location.hash.slice(1));
        const replacementToken = fragment.get("handset");
        if (replacementToken !== null) {
          const replacementPin = fragment.get("pin");
          const replacementTeam = fragment.get("team");
          if (!replacementPin || !replacementTeam || !/^\d{4}$/.test(replacementPin)) {
            setPinError("Ask the host for a new handset link.");
            return;
          }
          const supabase = createSupabaseBrowserClient(replacementToken);
          const controller = new AbortController();
          const timeout = window.setTimeout(() => controller.abort(), 8000);
          const [session, handset] = await Promise.all([
            supabase.from("player_sessions").select("status").eq("pin", replacementPin).abortSignal(controller.signal).single(),
            supabase.rpc("player_heartbeat", { p_session_pin: replacementPin, p_team_name: replacementTeam }).abortSignal(controller.signal),
          ]).finally(() => window.clearTimeout(timeout));
          if (session.error || handset.error || !["waiting", "active"].includes(session.data?.status)) {
            setPinError("Could not recover this handset. Reload to retry or ask the host for a new link.");
            return;
          }
          try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify({
              teamName: replacementTeam, sessionPin: replacementPin, playerToken: replacementToken, savedAt: Date.now(),
            }));
            window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
          } catch { /* Keep the link usable on refresh if storage is unavailable. */ }
          setTeamName(replacementTeam);
          setSessionPin(replacementPin);
          setPlayerToken(replacementToken);
          setDone(true);
          return;
        }
        // localStorage, not sessionStorage: live incident - an older phone on
        // mobile Safari couldn't submit Hard Deck/Match Made attempts (both
        // require the private handset token), and the player screen showed
        // "name-only reconnect". sessionStorage is tied to that specific
        // browsing-context instance - iOS Safari routinely discards a
        // backgrounded tab's process under memory pressure (far more
        // aggressively on older/lower-RAM devices) and reloads it fresh from
        // the network, wiping sessionStorage even though the tab itself never
        // visibly closed. The real token was still generated at join time and
        // never actually lost - only sessionStorage's fragile per-context
        // scope was. localStorage survives that reload, so a returning player
        // restores with their real token instead of falling back to the
        // name-only path (which has no token by design, since it can't verify
        // the person retyping a team name is actually that team).
        const saved = localStorage.getItem(STORAGE_KEY);
        if (!saved) return;
        const parsed = JSON.parse(saved);
        if (!parsed?.teamName || !parsed?.sessionPin) { setRestoring(false); return; }
        const MAX_SESSION_AGE_MS = 8 * 60 * 60 * 1000; // 8 hours - a quiz night is a bounded event
        const isStale = !parsed.savedAt || (Date.now() - parsed.savedAt) > MAX_SESSION_AGE_MS;
        if (isStale) {
          localStorage.removeItem(STORAGE_KEY);
          setRestoring(false);
          return;
        }
        const supabase = createSupabaseBrowserClient();
        // Host, live: "when the quiz is running in a browser it goes black
        // and times out" - this restore check has no timeout of its own,
        // so a stalled/degraded connection (backgrounded tab reloaded by
        // the OS, venue wifi hiccup, network handoff) left the black
        // "Reconnecting..." screen up indefinitely, waiting on a network
        // call that might never resolve rather than one that fails fast.
        // Racing it against a hard timeout means a bad connection now falls
        // through to the normal join/reconnect screen within a few
        // seconds instead of hanging on a black screen forever.
        const withTimeout = <T,>(p: PromiseLike<T>, ms: number): Promise<T> =>
          Promise.race([
            Promise.resolve(p),
            new Promise<T>((_, reject) => setTimeout(() => reject(new Error("restore-timeout")), ms)),
          ]);
        const [{ data: session }, { data: team }] = await withTimeout(
          Promise.all([
            supabase.from("player_sessions").select("status").eq("pin", parsed.sessionPin).single(),
            supabase.from("player_teams").select("team_name").eq("session_pin", parsed.sessionPin).eq("team_name", parsed.teamName).maybeSingle(),
          ]),
          8000
        );
        if (session && session.status !== "finished" && team) {
          setTeamName(parsed.teamName);
          setSessionPin(parsed.sessionPin);
          setPlayerToken(parsed.playerToken || "");
          setDone(true);
        } else {
          localStorage.removeItem(STORAGE_KEY);
        }
      } catch {
        if (new URLSearchParams(window.location.hash.slice(1)).has("handset")) {
          setPinError("Could not recover this handset. Reload to retry or ask the host for a new link.");
        }
      } finally {
        setRestoring(false);
      }
    })();
  }, []);

  const filtered = songs.filter(s => !takenSongs.includes(s.file_ref) && s.title.toLowerCase().includes(search.toLowerCase()));

  async function handlePinNext(value: string = pin) {
    if (!value.trim() || value.length !== 4) { setPinError("Please enter a 4-digit PIN"); return; }
    setPinLoading(true);
    setPinError("");
    try {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase
        .from("player_sessions")
        .select("id, status")
        .eq("pin", value.trim())
        .single();
      // Dignified wrong-PIN per the design: empty the slots, one soft line, no red/shake.
      if (error || !data) {
        setPin("");
        setPinError(error && error.code !== "PGRST116"
          ? "Could not reach the quiz. Check your connection and try again."
          : "That PIN isn't live. Check the big screen.");
        return;
      }
      if (data.status === "finished") { setPin(""); setPinError("This quiz has already ended."); return; }
      setStep("name");
    } catch { setPin(""); setPinError("Something went wrong. Try again."); }
    finally { setPinLoading(false); }
  }

  function pinPress(d: string) {
    if (pinLoading || pin.length >= 4) return;
    if (pinError) setPinError("");
    const next = pin + d;
    setPin(next);
    if (next.length === 4) setTimeout(() => handlePinNext(next), 140); // auto-submit on 4th digit
  }
  function pinBack() { if (pinError) setPinError(""); setPin(prev => prev.slice(0, -1)); }

  async function handleReconnect() {
    if (!reconnectName.trim()) { setReconnectError("Enter your team name"); return; }
    setReconnectError("");
    setReconnectLoading(true);
    try {
      const supabase = createSupabaseBrowserClient();
      const normalised = reconnectName.trim().toLowerCase();
      const { data } = await supabase.from("player_teams").select("team_name").eq("session_pin", pin);
      const match = data?.find(t => (t.team_name || "").trim().toLowerCase() === normalised);
      if (!match) {
        setReconnectError("Team not found for this PIN - check the spelling, or register as a new team below.");
        setReconnectLoading(false);
        return;
      }
      setTeamName(match.team_name);
      setSessionPin(pin);
      // A name-only reconnect deliberately does not inherit the private handset
      // token. It can watch, but cannot answer or spend cards for another team.
      setPlayerToken("");
      // Watching must not overwrite a saved answering handset.
      setDone(true);
    } catch (error) {
      console.error("RECONNECT FAILED:", error);
      setReconnectError(errorMessage(error, "Something went wrong. Please try again."));
    } finally {
      setReconnectLoading(false);
    }
  }

  async function handleNameNext() {
    if (!teamName.trim()) { setError("Please enter your team name"); return; }
    if (Array.from(teamName.trim()).length > 100) { setError("Use a team name of 100 characters or fewer."); return; }
    setError("");
    try {
      const supabase = createSupabaseBrowserClient();
      const { data } = await supabase.from("player_teams").select("victory_song").eq("session_pin", pin);
      if (data) setTakenSongs(data.map(t => t.victory_song).filter(Boolean));
    } catch {}
    setStep("song");
  }

  function playPreview(fileRef: string) {
    if (previewTimerRef.current) clearTimeout(previewTimerRef.current);
    playShowAudio(victorySongAudioFile(fileRef), { channel: "music", volume: 0.5 });
    previewTimerRef.current = setTimeout(() => stopShowAudio("music"), 8000);
  }

  useEffect(() => () => {
    if (previewTimerRef.current) clearTimeout(previewTimerRef.current);
    stopShowAudio("music");
  }, []);

  useEffect(() => () => {
    if (photoPreviewUrl) URL.revokeObjectURL(photoPreviewUrl);
  }, [photoPreviewUrl]);

  function handleSongNext() {
    setError("");
    setStep("photo");
  }

  function handlePhotoSelect(file: File) {
    setPhotoFile(file);
    setPhotoPreviewUrl(URL.createObjectURL(file));
  }

  async function handleJoin() {
    setLoading(true);
    setError("");
    try {
      const supabase = createSupabaseBrowserClient();
      const normalisedName = teamName.trim().toLowerCase();
      const { data: existingTeams } = await supabase.from("player_teams").select("team_name").eq("session_pin", pin);
      if (existingTeams && existingTeams.some(t => (t.team_name || "").trim().toLowerCase() === normalisedName)) {
        setError("That team name is already taken in this quiz! Please pick a different one.");
        setStep("name");
        setLoading(false);
        return;
      }
      const { data: existingSongs } = await supabase.from("player_teams").select("victory_song").eq("session_pin", pin);
      if (selectedSong && existingSongs?.some(t => t.victory_song === selectedSong)) {
        setError("That song was just taken by another team! Please pick a different one.");
        setSelectedSong("");
        setStep("song");
        setLoading(false);
        return;
      }
      let photoUrl: string | null = null;
      if (photoFile) {
        // Live bug: an iPad's photo (large, HEIC-derived, or an orientation
        // canvas.drawImage doesn't like) threw here - and because this whole
        // step sat inside the same try/catch as team creation, one bad photo
        // blocked the entire join even though the photo is explicitly
        // optional. Isolated so a photo failure only ever drops the photo,
        // never the join itself.
        try {
          const preparedPhoto = await prepareParticipantPhoto(photoFile);
          const path = pin + "-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".jpg";
          const { error: uploadError } = await supabase.storage.from("team-photos").upload(path, preparedPhoto, {
            contentType: "image/jpeg",
            cacheControl: "3600",
          });
          if (!uploadError) {
            const { data: urlData } = supabase.storage.from("team-photos").getPublicUrl(path);
            photoUrl = urlData?.publicUrl || null;
          }
        } catch { /* photo is optional - continue joining without it */ }
      }
      // Generate and hash on the server. Web Crypto is unavailable on phones
      // opening the LAN test address over plain HTTP, which previously made
      // the otherwise optional photo step an unexpected join blocker.
      const { token: handsetToken } = await createPlayerToken();
      const { error: dbError } = await createSupabaseBrowserClient(handsetToken).rpc("join_player_team", {
        p_team_name: teamName.trim(),
        p_victory_song: selectedSong || null,
        p_session_pin: pin,
        p_photo_url: photoUrl,
        p_player_token: handsetToken,
      });
      if (dbError) {
        // Postgres unique_violation (23505) means another team's insert won
        // the race for this song (or name) between our pre-check and now —
        // the pre-check above is only a fast UX filter, this DB constraint
        // is the real guarantee. Send the team back to pick again instead
        // of silently creating a duplicate.
        if (dbError.code === "23505") {
          const songCollision = dbError.message.includes("teams_session_song_uidx");
          setError(songCollision ? "That song was just taken. Pick another or continue without one." : "That team name is already taken. Choose a different name.");
          if (songCollision) setSelectedSong("");
          setStep(songCollision ? "song" : "name");
          setLoading(false);
          return;
        }
        throw dbError;
      }
      setSessionPin(pin);
      setPlayerToken(handsetToken);
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ teamName: teamName.trim(), sessionPin: pin, playerToken: handsetToken, savedAt: Date.now() })); } catch { /* In-memory state still has the authorised token. */ }
      setDone(true);
    } catch (error) {
      // eslint-disable-next-line no-console -- deliberate: this is currently
      // the only way to see what's actually failing for a device we can't
      // remote-debug live, at a venue, mid-event.
      console.error("JOIN FAILED:", error);
      setError(errorMessage(error, "Something went wrong. Please try again."));
    } finally {
      setLoading(false);
    }
  }

    if (restoring) {
      return <div className="qi-player-loading" role="status"><span aria-hidden="true" />Reconnecting…</div>;
    }
    if (done) {
      return (
        <div className="qi-player-live-root">
          {/* Trim here to match how team_name is written everywhere else
              (join insert, localStorage restore) - an untrimmed name here
              caused answers to be written under a slightly different string
              than the team's DB row, so the host's per-team "waiting..."
              status silently never matched even though the aggregate
              answered-count (which doesn't compare names) looked correct. */}
          <PlayerQuizScreen teamName={teamName.trim()} sessionPin={sessionPin} playerToken={playerToken} />
          {/* Persistent branding overlay - sits on top of every phase screen
              PlayerQuizScreen renders internally, instead of needing to be
              threaded through each of its many separate return branches. */}
          {/* Tried spreading the letters out to fill the full width
              (BrandMark's `stretch` prop, real letter-spacing) - "no - it
              looks stupid." Host's actual spec, given explicitly after
              that: "Quiz IT - Half the screen width. Powered by/
              MacEntertainment/by sonya Mac - 3 separate lines. these 3
              lines will equal the same size as the words Quiz-It [and]
              will take up the other half of the width of the screen." So
              a two-column lockup, not a stretched single line: QUIZ-IT on
              the left sized (via font-size, scaling with the viewport
              through vw units - never a distorting transform or letter-
              spacing hack) to fill roughly half the bar's width, and the
              three supporting lines stacked in the right half, sized so
              their combined stacked height matches QUIZ-IT's own height. */}
          {/* Host, again: "the QUiz-It bar is tooooooo deep!!!!" - the
              colored bar and the safe-area buffer (the strip that keeps
              content clear of an iPhone's home-indicator gesture area)
              were the SAME background-filled block, so on any notched
              phone that ~34px safe-area inset visually became part of the
              "bar" - the text inside was thin, but the colored rectangle
              behind it wasn't.
              Host, live, again: "the bottom branding bar is too high -
              change it so it's locked to the very bottom of the screen
              and takes up less room." The transparent spacer below the
              bar (added for the reason above) reads as a gap between the
              bar and the actual bottom edge - it LOOKS like the bar is
              floating above the bottom rather than sitting flush at it,
              even though it's already position:fixed;bottom:0. Giving the
              spacer the SAME background as the bar removes that seam so
              it reads as one continuous bar flush to the bottom, and the
              text itself is smaller so the whole thing takes up less
              room overall. */}
          <div style={{ position: "fixed", bottom: 0, left: 0, right: 0, zIndex: 9999, pointerEvents: "none" as const }}>
            <div ref={brandBarRef} style={{
              display: "flex", alignItems: "center",
              padding: "2px 14px", background: "rgba(13,2,37,0.9)", borderTop: "1px solid rgba(190,38,193,0.3)",
              boxSizing: "border-box" as const,
            }}>
              <div style={{ flex: "0 0 50%", minWidth: 0, fontFamily: "var(--font-bruno-ace-sc,'Bruno Ace SC'),cursive", fontSize: "clamp(14px,6.5vw,24px)", lineHeight: 1.1, whiteSpace: "nowrap", overflow: "hidden" }}>
                <span style={{ color: "#BE26C1" }}>QUIZ-</span><span style={{ color: "#fff" }}>IT</span>
              </div>
              <div style={{ flex: "0 0 50%", minWidth: 0, display: "flex", flexDirection: "column", gap: 0, fontFamily: "var(--font-bruno-ace-sc,'Bruno Ace SC'),cursive", color: "#fff", overflow: "hidden" }}>
                <span style={{ fontSize: "clamp(6px,1.8vw,9px)", lineHeight: 1.1, opacity: 0.6, whiteSpace: "nowrap" }}>Powered by</span>
                <span style={{ fontSize: "clamp(8px,2.6vw,12px)", lineHeight: 1.1, opacity: 0.6, whiteSpace: "nowrap" }}>Mac Entertainment</span>
                <span style={{ fontSize: "clamp(7px,2.2vw,10px)", lineHeight: 1.1, opacity: 0.5, whiteSpace: "nowrap" }}>by Sonya Mac</span>
              </div>
            </div>
            <div style={{ height: "env(safe-area-inset-bottom)", background: "rgba(13,2,37,0.9)" }} />
          </div>
        </div>
      );
    }

  if (step === "pin") {
    return (
      <div className="fbl qi-player-join-card qi-player-pin" style={{ width: "100%", maxWidth: 420, display: "flex", flexDirection: "column" }}>
        {/* Host, live, again: "you've put quiz-it at the top of the join
            screen - it's obscured by the phone camera etc." This card's
            own QUIZ-IT wordmark sat right at its top edge, and the page
            centers this card - on a tall card (bigger PIN keypad, see
            other fixes tonight) that top edge lands right up against the
            notch/camera the SAME way the page-level header did before it
            was removed for exactly this reason. The full brand lockup
            already lives in the page's own footer now - no need for a
            second, smaller QUIZ-IT at the top of the card too. */}
        <div className="pj-title">Enter the quiz PIN</div>
        <div className="pj-slots">
          {[0, 1, 2, 3].map(i => (
            <div key={i} className={"pj-slot" + (i < pin.length ? " filled" : i === pin.length && !pinLoading ? " next" : "")}>{pin[i] ?? ""}</div>
          ))}
        </div>
        {pinError
          ? <div className="pj-err" role="alert">{pinError}</div>
          : <div className="pj-hint">{pinLoading ? "Checking…" : "It's the big number on the screen."}</div>}
        <div className="pj-pad">
          {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map(k => (
            <button key={k} type="button" className="pj-key" onClick={() => pinPress(k)} aria-label={`Enter ${k}`}>{k}</button>
          ))}
          <button type="button" className="pj-key ghost" onClick={pinBack} aria-label="Delete last digit">⌫</button>
          <button type="button" className="pj-key" onClick={() => pinPress("0")} aria-label="Enter 0">0</button>
          <span className="pj-key ghost" aria-hidden="true" />
        </div>
      </div>
    );
  }

  if (step === "name") {
    return (
      <div className="qi-player-join-card qi-player-form-card" style={{ display:"flex", flexDirection:"column", gap:16, width:"100%", maxWidth:440 }}>
        <label htmlFor="quiz-team-name" style={{ fontFamily:"'Inter',sans-serif", fontSize:16, letterSpacing:2, color:"rgba(190,38,193,0.9)" }}>Team Name</label>
        <input
          id="quiz-team-name"
          value={teamName}
          onChange={e => setTeamName(e.target.value)}
          onKeyDown={e => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) void handleNameNext();
          }}
          dir="auto"
          placeholder="Enter your team name..."
          autoFocus
          style={{ padding:"14px 18px", borderRadius:12, background:"rgba(255,255,255,0.1)", color:"#fff", border:"1.5px solid rgba(190,38,193,0.6)", fontSize:22, fontFamily:"'Inter',sans-serif", letterSpacing:1 }}
        />
        {error && <p style={{ color:"#FF5555", fontSize:15, fontFamily:"'Inter',sans-serif", letterSpacing:1 }}>{error}</p>}
        <button
          type="button"
          onClick={handleNameNext}
          style={{ padding:"14px", borderRadius:12, background:"#BE26C1", color:"#fff", border:"none", fontSize:16, fontFamily:"'Inter',sans-serif", letterSpacing:3, cursor:"pointer", boxShadow:"0 2px 12px rgba(0,0,0,0.3)" }}
        >
          Next
        </button>

        <div style={{ textAlign:"center", marginTop:4 }}>
          <button
            type="button"
            onClick={() => { setReconnecting(r => !r); setReconnectError(""); }}
            style={{ background:"none", border:"none", color:"rgba(255,255,255,0.45)", fontSize:13, textDecoration:"underline", cursor:"pointer", fontFamily:"'Inter',sans-serif" }}
          >
            Already joined? Watch or ask the host to replace your handset
          </button>
        </div>

        {reconnecting && (
          <div style={{ display:"flex", flexDirection:"column", gap:10, padding:16, borderRadius:12, background:"rgba(255,255,255,0.05)", border:"1.5px solid rgba(190,38,193,0.4)" }}>
            <label style={{ fontFamily:"'Inter',sans-serif", fontSize:13, letterSpacing:1, color:"rgba(255,255,255,0.6)" }}>Your existing team name</label>
            <input
              value={reconnectName}
              onChange={e => setReconnectName(e.target.value)}
              onKeyDown={e => e.key === "Enter" && handleReconnect()}
              placeholder="Enter your team name..."
              style={{ padding:"12px 16px", borderRadius:10, background:"rgba(255,255,255,0.1)", color:"#fff", border:"1.5px solid rgba(190,38,193,0.5)", fontSize:18, fontFamily:"'Inter',sans-serif", outline:"none" }}
            />
            {reconnectError && <p style={{ color:"#FF5555", fontSize:13, fontFamily:"'Inter',sans-serif", letterSpacing:0.5 }}>{reconnectError}</p>}
            <button
              type="button"
              onClick={handleReconnect}
              disabled={reconnectLoading}
              style={{ padding:"12px", borderRadius:10, background:"rgba(190,38,193,0.3)", color:"#fff", border:"1px solid #BE26C1", fontSize:14, fontFamily:"'Inter',sans-serif", letterSpacing:2, cursor:"pointer" }}
            >
              {reconnectLoading ? "Finding team…" : "Watch this team"}
            </button>
          </div>
        )}
      </div>
    );
  }

  if (step === "song") {
  return (
    <div className="qi-player-join-card qi-player-form-card" style={{ display:"flex", flexDirection:"column", gap:12, width:"100%", maxWidth:520 }}>
      <div style={{ fontFamily:"'Inter',sans-serif", fontSize:16, letterSpacing:2, color:"rgba(190,38,193,0.9)" }}>Choose an optional victory song</div>
      <div style={{ fontFamily:"'Inter',sans-serif", fontSize:14, letterSpacing:1, color:"rgba(255,255,255,0.7)" }}>This plays when you win! Tap to preview.</div>

      <input
        value={search}
        onChange={e => setSearch(e.target.value)}
        placeholder="Search songs..."
        style={{ padding:"10px 14px", borderRadius:10, background:"rgba(255,255,255,0.1)", color:"#fff", border:"1.5px solid rgba(190,38,193,0.5)", fontSize:20, fontFamily:"'Inter',sans-serif", outline:"none" }}
      />

      <div style={{ maxHeight:340, overflowY:"auto", display:"flex", flexDirection:"column", gap:6, paddingRight:4 }}>
        {filtered.map(song => (
          <button
            type="button"
            key={song.id}
            onClick={() => { setSelectedSong(song.file_ref); playPreview(song.file_ref); }}
            aria-pressed={selectedSong === song.file_ref}
            style={{
              width:"100%",
              textAlign:"left",
              padding:"12px 16px",
              borderRadius:10,
              background: selectedSong === song.file_ref ? "rgba(190,38,193,0.2)" : "#0f0f1a",
              border: selectedSong === song.file_ref ? "1px solid #BE26C1" : "1px solid rgba(255,255,255,0.07)",
              color: selectedSong === song.file_ref ? "#fff" : "rgba(255,255,255,0.6)",
              fontFamily:"'Inter',sans-serif",
              fontSize:16,
              letterSpacing:1,
              cursor:"pointer",
              display:"flex",
              alignItems:"center",
              justifyContent:"space-between",
              boxShadow: selectedSong === song.file_ref ? "0 0 12px rgba(190,38,193,0.3)" : "none",
              transition:"all 0.15s",
            }}
          >
            <span>{song.title}</span>
            {selectedSong === song.file_ref && <span style={{ color:"#BE26C1", fontSize:14 }}>♪</span>}
          </button>
        ))}
      </div>

      {error && <p style={{ color:"#FF5555", fontSize:16, fontFamily:"'Inter',sans-serif", letterSpacing:1 }}>{error}</p>}

      <button
        type="button"
        onClick={handleSongNext}
        style={{ padding: "14px", borderRadius: 12, background: "#BE26C1", color: "#fff", border: "none", fontSize: 15, cursor: "pointer" }}
      >
        {selectedSong ? "Next" : "Continue without a song"}
      </button>
    </div>
  );
  }

  return (
    <div className="qi-player-join-card qi-player-form-card" style={{ display:"flex", flexDirection:"column", gap:16, width:"100%", maxWidth:440, alignItems:"center" }}>
      <div style={{ fontFamily:"'Inter',sans-serif", fontSize:16, letterSpacing:2, color:"rgba(190,38,193,0.9)" }}>Add a Team Photo</div>
      <div style={{ fontFamily:"'Inter',sans-serif", fontSize:13, letterSpacing:1, color:"rgba(255,255,255,0.6)", textAlign:"center" as const }}>Optional — shown when you win, and on the shareable results graphic!</div>

      {photoPreviewUrl ? (
        <img src={photoPreviewUrl} alt="Team" style={{ width:160, height:160, borderRadius:"50%", objectFit:"cover", border:"3px solid #BE26C1" }} />
      ) : (
        <div style={{ width:160, height:160, borderRadius:"50%", background:"rgba(255,2,255,0.06)", border:"2px dashed rgba(190,38,193,0.5)", display:"flex", alignItems:"center", justifyContent:"center", color:"rgba(255,255,255,0.3)", fontSize:13, textAlign:"center" as const, fontFamily:"'Inter',sans-serif" }}>No photo yet</div>
      )}

      <div style={{ width:"100%", display:"grid", gridTemplateColumns:"1fr 1fr", gap:10 }}>
      <label style={{ padding:"12px", borderRadius:12, background:"rgba(190,38,193,0.2)", border:"1.5px solid #BE26C1", color:"#fff", fontSize:14, fontFamily:"'Inter',sans-serif", letterSpacing:1, cursor:"pointer", textAlign:"center" }}>
        Take Photo
        <input type="file" accept="image/*" capture="environment" style={{ display:"none" }}
          onChange={e => { const f = e.target.files?.[0]; if (f) handlePhotoSelect(f); }} />
      </label>
      <label style={{ padding:"12px", borderRadius:12, background:"rgba(190,38,193,0.2)", border:"1.5px solid #BE26C1", color:"#fff", fontSize:14, fontFamily:"'Inter',sans-serif", letterSpacing:1, cursor:"pointer", textAlign:"center" }}>
        Camera Roll
        <input type="file" accept="image/*" style={{ display:"none" }}
          onChange={e => { const f = e.target.files?.[0]; if (f) handlePhotoSelect(f); }} />
      </label>
      </div>

      {error && <p style={{ color:"#FF5555", fontSize:15, fontFamily:"'Inter',sans-serif", letterSpacing:1 }}>{error}</p>}

      <button
        type="button"
        onClick={handleJoin}
        disabled={loading}
        style={{ width:"100%", padding:"14px", borderRadius:12, background:"#BE26C1", color:"#fff", border:"none", fontSize:15, fontFamily:"'Inter',sans-serif", letterSpacing:3, cursor:"pointer", boxShadow:"0 2px 12px rgba(0,0,0,0.3)" }}
      >
        {loading ? "Joining..." : "Join Game"}
      </button>
      <button
        type="button"
        onClick={handleJoin}
        disabled={loading}
        style={{ width:"100%", padding:"10px", borderRadius:12, background:"transparent", border:"1px solid rgba(255,255,255,0.15)", color:"rgba(255,255,255,0.5)", fontSize:13, fontFamily:"'Inter',sans-serif", letterSpacing:2, cursor:"pointer" }}
      >
        Skip Photo
      </button>
    </div>
  );
}
