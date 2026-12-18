"use client";
import { useEffect, useState, useCallback, useRef } from "react";
import { useRouter } from "next/navigation";
import { createSupabaseBrowserClient } from "@/lib/supabase/client";
import { HostShell, HostButton, HostInput, HostLabel, HostFrame, HostBody, HostPad, HostCrest, HostLoading, TopSpacer, Pill } from "@/components/fable/HostConsole";
import { useConfirmDialog, BrandLockup } from "@/components/ui/quiz-it-ui";
import { getQuizPreflight } from "@/lib/quiz/planStatus";

const STAGE_BG = "radial-gradient(ellipse 55% 45% at 50% 45%, rgba(190,38,193,0.12), transparent 70%), #0A0118";

type Team = {
  id: string;
  team_name: string;
  victory_song: string;
  session_pin: string;
  created_at: string;
};

type QuizOption = { id: string; name: string; quiz_rounds: { id: string; name: string; round_type: string; questions: unknown[] }[] };
type PreparedEvent = { id: string; event_name: string; event_date: string; start_time: string; end_time: string | null; venue_record_id: string | null; quiz_definition_id: string; brand_kit: string | null; music_pack: string | null; sponsors: string[]; prizes: string | null; notes: string | null; special_offers: string | null; overrides: Record<string, unknown>; venue: { venue_name: string; venue_logo_url: string | null; address: string | null; hero_image_url?: string | null; hero_video_url?: string | null; gallery_images?: string[]; google_maps_url?: string | null; contact_name?: string | null; contact_email?: string | null; contact_phone?: string | null; website?: string | null; social_links?: Record<string,string>; food_offers?: string | null; drink_offers?: string | null; happy_hour?: string | null; prize_information?: string | null; whatsapp_link?: string | null; other_quizzes_text?: string | null; sponsors?: string[]; brand_colours?: Record<string,string>; display_slides?: string[]; display_adverts?: string[]; default_brand_kit?: string | null; default_music_pack?: string | null } | null };

function generatePin(): string {
  return String(Math.floor(1000 + Math.random() * 9000));
}

const HOST_STORAGE_KEY = "quizit_host_session";

export default function SessionPage() {
  const router = useRouter();
  const { confirm: confirmDialog, dialog: confirmDialogEl } = useConfirmDialog();
  const [pin, setPin] = useState<string | null>(null);
  const [teams, setTeams] = useState<Team[]>([]);
  const [status, setStatus] = useState<"waiting" | "active" | "finished">("waiting");
  const [creating, setCreating] = useState(false);
  const sessionActionPending = useRef(false);
  const [reconnectPin, setReconnectPin] = useState("");
  const [reconnectError, setReconnectError] = useState("");
  const [reconnecting, setReconnecting] = useState(false);
  const [recentSessions, setRecentSessions] = useState<{ pin: string; status: string; created_at: string; teamCount: number }[]>([]);
  const [loadingRecent, setLoadingRecent] = useState(false);
  const [showRecent, setShowRecent] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [restoringHost, setRestoringHost] = useState(true);
  // Explicit venue picker for sessions started directly from this page
  // (no Calendar event) - previously the venue was silently guessed from
  // today's day-of-week with no way to see or override that guess, so the
  // display screen could show the wrong venue's branding entirely.
  const [venues, setVenues] = useState<{ id: string; venue_name: string; day_of_week: number }[]>([]);
  const [selectedVenueId, setSelectedVenueId] = useState("");
  const [venueName, setVenueName] = useState("");
  const [venueLogoUrl, setVenueLogoUrl] = useState<string | null>(null);
  const [quizzes, setQuizzes] = useState<QuizOption[]>([]);
  const [selectedQuizId, setSelectedQuizId] = useState("");
  const [sessionQuizName, setSessionQuizName] = useState("");
  const [createError, setCreateError] = useState("");
  const [preparedEvent, setPreparedEvent] = useState<PreparedEvent | null>(null);

  // If a Quiz Plan's name matches a venue's name (e.g. a "The Club" quiz
  // plan and a "The Club" venue), auto-select that venue - a host picking
  // venue-named content reasonably expects that venue to show on the
  // display, not whatever today's day-of-week happened to default to.
  // Still fully overridable via the Venue dropdown itself.
  useEffect(() => {
    if (preparedEvent || !selectedQuizId || !quizzes.length || !venues.length) return;
    const quizName = quizzes.find(q => q.id === selectedQuizId)?.name?.trim().toLowerCase();
    if (!quizName) return;
    const match = venues.find(v => v.venue_name.trim().toLowerCase() === quizName || quizName.startsWith(v.venue_name.trim().toLowerCase()));
    if (match) setSelectedVenueId(match.id);
  }, [selectedQuizId, quizzes, venues, preparedEvent]);

  useEffect(() => {
    createSupabaseBrowserClient().from("quizzes").select("id,name,quiz_rounds(id,name,round_type,questions,target_count)").eq("archived", false).order("updated_at", { ascending: false }).then(({ data }) => {
      const list = (data ?? []) as QuizOption[];
      setQuizzes(list);
      // The normal host path is tonight's latest prepared plan. Keep the
      // selector available for changing it, but remove one decision from the
      // first screen by selecting the most recently updated plan.
      if (list.length > 0) setSelectedQuizId(list[0].id);
    });
    createSupabaseBrowserClient().from("venues").select("id,venue_name,day_of_week").order("venue_name").then(({ data }) => {
      const list = (data ?? []) as { id: string; venue_name: string; day_of_week: number }[];
      setVenues(list);
      const today = new Date().getDay();
      const todaysVenue = list.find(v => v.day_of_week === today);
      if (todaysVenue) setSelectedVenueId(todaysVenue.id);
    });
  }, []);

  useEffect(() => {
    const eventId = new URLSearchParams(window.location.search).get("event");
    if (!eventId) return;
    createSupabaseBrowserClient().from("events").select("id,event_name,event_date,start_time,end_time,venue_record_id,quiz_definition_id,brand_kit,music_pack,sponsors,prizes,notes,special_offers,overrides,venue:venues!events_venue_record_id_fkey(*)").eq("id", eventId).maybeSingle().then(({ data, error }) => {
      // A Calendar Event only schedules a quiz - it does not require one to
      // exist. This is the point where a valid assigned quiz actually becomes
      // mandatory, since a live session cannot run without round content.
      if (error || !data?.quiz_definition_id) { setCreateError(error?.message || "This event doesn't have a Quiz Plan assigned yet. Go back to the Calendar and attach one before launching."); return; }
      const venue = Array.isArray(data.venue) ? data.venue[0] : data.venue;
      const prepared = { ...data, venue: venue || null } as PreparedEvent;
      setPreparedEvent(prepared); setSelectedQuizId(prepared.quiz_definition_id); setVenueName(prepared.venue?.venue_name || ""); setVenueLogoUrl(prepared.venue?.venue_logo_url || null);
    });
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const saved = localStorage.getItem(HOST_STORAGE_KEY);
        if (!saved) { setRestoringHost(false); return; }
        const parsed = JSON.parse(saved);
        if (!parsed?.pin || !parsed?.sessionId) { setRestoringHost(false); return; }
        // Same staleness guard as the player join page - a quiz night is a bounded
        // event, so don't silently restore a session from hours/days ago just
        // because nobody explicitly marked it "finished".
        const MAX_HOST_SESSION_AGE_MS = 8 * 60 * 60 * 1000; // 8 hours
        if (!parsed.savedAt || (Date.now() - parsed.savedAt) > MAX_HOST_SESSION_AGE_MS) {
          localStorage.removeItem(HOST_STORAGE_KEY);
          setRestoringHost(false);
          return;
        }
        const supabase = createSupabaseBrowserClient();
        const { data } = await supabase.from("sessions").select("*").eq("id", parsed.sessionId).single();
        // Opening this page for a SPECIFIC Calendar event (?event=...) must
        // always show THAT event's own Quiz Plan - this restore used to run
        // unconditionally, regardless of which event (if any) was open, and
        // raced the separate ?event= effect above. Whichever one happened to
        // resolve last silently won: if an old unfinished session from
        // earlier (a different event, or leftover test data) restored AFTER
        // the correct event/quiz had loaded, its quiz_id overwrote the
        // correct one with no error or indication anything had changed - a
        // host would set and save the right Quiz Plan on the Calendar, open
        // "go live" for that event, and see a completely different plan
        // already selected (in the worst case, an emptied-out test round
        // with zero questions in it). Restoring is now only allowed when
        // there's no specific event being opened, OR the saved session
        // genuinely belongs to it.
        const eventId = new URLSearchParams(window.location.search).get("event");
        const belongsToThisEvent = !eventId || data?.event_id === eventId;
        if (data && data.status !== "finished" && belongsToThisEvent) {
          setPin(parsed.pin);
          setSessionId(parsed.sessionId);
          setStatus(data.status);
          setVenueName(data.venue_name || "");
          setVenueLogoUrl(data.venue_logo_url || null);
          setSelectedQuizId(data.quiz_id || "");
          const { data: teamData } = await supabase.from("teams").select("*").eq("session_pin", parsed.pin).order("created_at", { ascending: true });
          if (teamData) setTeams(teamData);
        } else if (!belongsToThisEvent) {
          // Leave the stored session alone (it may still be a live quiz
          // running for its OWN event elsewhere) - just don't let it hijack
          // a different event's "go live" screen.
        } else {
          localStorage.removeItem(HOST_STORAGE_KEY);
        }
      } catch {
      } finally {
        setRestoringHost(false);
      }
    })();
  }, []);
  const loadTeams = useCallback(async (sessionPin: string) => {
    const supabase = createSupabaseBrowserClient();
    const { data } = await supabase
      .from("teams")
      .select("*")
      .eq("session_pin", sessionPin)
      .order("created_at", { ascending: true });
    if (data) setTeams(data);
  }, []);

  useEffect(() => {
    if (!pin) return;
    const supabase = createSupabaseBrowserClient();
    const channel = supabase
      .channel("teams-" + pin)
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "teams" }, (payload) => {
        const newTeam = payload.new as Team;
        if (newTeam.session_pin === pin) {
          setTeams(prev => prev.some(t => t.id === newTeam.id) ? prev : [...prev, newTeam]);
        }
      })
      .subscribe();
    // Safety-net polling in case realtime delivery is missed
    const pollInterval = setInterval(() => { loadTeams(pin); }, 4000);
    return () => { supabase.removeChannel(channel); clearInterval(pollInterval); };
  }, [pin, loadTeams]);

  async function createSession() {
    if (!selectedQuizId) { setCreateError("Select a quiz before creating the live session."); return; }
    const plan = quizzes.find(quiz => quiz.id === selectedQuizId);
    const preflight = getQuizPreflight(plan);
    if (!preflight.ready) { setCreateError("This Quiz Plan is not ready: " + preflight.blockers.map(issue => issue.message).join(" ")); return; }
    if (sessionActionPending.current) return;
    sessionActionPending.current = true;
    setCreating(true);
    setCreateError("");
    try {
      await prepareSession(plan);
    } catch {
      setCreateError("Could not confirm session setup. Check the connection before retrying.");
    } finally {
      sessionActionPending.current = false;
      setCreating(false);
    }
  }

  async function prepareSession(plan: QuizOption | undefined) {
    if (plan?.quiz_rounds?.some(round => round.round_type === "where_in_world")) {
      const { data: ready, error } = await createSupabaseBrowserClient().rpc("country_round_ready");
      if (error || !ready) { setCreateError("Where in the World? is awaiting its database update. Please contact support before starting this quiz."); return; }
    }
    // Host-reported bug: "duplicate key value violates unique constraint
    // sessions_pin_key" surfaced raw to the host, killing session creation
    // outright. generatePin() only ever picked ONE random 4-digit pin
    // (1000-9999) with no check that it wasn't already taken by an older
    // session row (including cancelled/ended ones, which never free their
    // pin) - on a busy testing day with many past sessions accumulated,
    // a collision becomes a real, not just theoretical, possibility.
    // `let` so the retry loop below can swap in a fresh pin and just
    // re-run the same insert, which reads `newPin` fresh each time.
    let newPin = generatePin();
    const supabase = createSupabaseBrowserClient();
    // venueData and upcomingEvents don't depend on each other - previously
    // awaited one after another, adding a full extra round-trip to every
    // session start. Fired together instead; each Promise still resolves
    // to the same shape as before.
    const todayKey = new Date().toISOString().slice(0, 10);
    // quizRounds only ever depends on selectedQuizId, which is already known
    // here - it used to be fetched AFTER the session insert below (which it
    // doesn't depend on at all), adding a fully serialized extra round-trip
    // to every session start. Folded into this same parallel batch instead.
    const [{ data: venueData }, { data: upcomingEvents }, { data: quizRounds, error: roundsError }, { data: hostSettings }] = await Promise.all([
      preparedEvent
        ? Promise.resolve({ data: preparedEvent.venue })
        : selectedVenueId
          ? supabase.from("venues").select("*").eq("id", selectedVenueId).maybeSingle()
          : Promise.resolve({ data: null }),
      // Auto-built from the host's own Calendar - the next few scheduled
      // events (soonest first), excluding tonight's own event. RLS already
      // scopes "events" to this host, so no extra owner filter is needed here.
      // Snapshotted once now rather than looked up live from the handset,
      // matching every other intermission_* field's pattern.
      supabase
        .from("events")
        .select("event_date, start_time, venue:venues!events_venue_record_id_fkey(venue_name)")
        .gte("event_date", todayKey)
        .neq("status", "cancelled")
        .neq("id", preparedEvent?.id || "")
        .order("event_date", { ascending: true })
        .order("start_time", { ascending: true })
        .limit(5),
      supabase.from("quiz_rounds").select("*").eq("quiz_id", selectedQuizId).order("position"),
      // One WhatsApp group link per HOST ACCOUNT, not per venue (see
      // 202609230002_venue_whatsapp_and_other_quizzes.sql) - RLS on
      // host_settings already scopes this to the signed-in host's own row,
      // so no explicit owner filter is needed here.
      supabase.from("host_settings").select("whatsapp_link").maybeSingle(),
    ]);
    if (roundsError || !quizRounds?.length) {
      setCreateError(roundsError?.message || "This quiz has no rounds. Add rounds in Quiz Builder first.");
      return;
    }
    const freshPreflight = getQuizPreflight({ quiz_rounds: quizRounds });
    if (!freshPreflight.ready) {
      setCreateError("This Quiz Plan is not ready: " + freshPreflight.blockers.map(issue => issue.message).join(" "));
      return;
    }
    const quizName = quizzes.find(quiz => quiz.id === selectedQuizId)?.name || "";
    const offersVenue = preparedEvent?.venue || (venueData as { food_offers?: string | null; drink_offers?: string | null; happy_hour?: string | null; other_quizzes_text?: string | null } | null);
    const inheritedOffers = preparedEvent?.special_offers || [offersVenue?.food_offers, offersVenue?.drink_offers, offersVenue?.happy_hour].filter(Boolean).join("\n");
    const upcomingQuizzes = (upcomingEvents || [])
      .map(row => ({ venue_name: (Array.isArray(row.venue) ? row.venue[0] : row.venue)?.venue_name as string | undefined, event_date: row.event_date, start_time: row.start_time }))
      .filter((row): row is { venue_name: string; event_date: string; start_time: string } => !!row.venue_name);
    // Pulled into a closure (reads the outer `newPin`/`quizName`/etc.
    // fresh each call) so the retry loop below can just call it again
    // after swapping in a new pin, instead of duplicating this whole
    // payload a second time.
    const buildSessionPayload = () => ({
        pin: newPin,
        status: "waiting",
        quiz_id: selectedQuizId,
        event_id: preparedEvent?.id || null,
        // Previously only set when launched via a Calendar event - a session
        // started the everyday way (picking a venue directly from the
        // dropdown below, no preparedEvent) always left this null even
        // though venueData (including its id) was already fetched and used
        // for venue_name/venue_logo_url just below. Venue-specific offer
        // images rotate on player handsets by matching THIS column
        // (fetchActiveVenueOffers), so a direct-venue-pick session could
        // never resolve its own venue's offers there - only venue_id=null
        // "generic" offers, or nothing at all if the offer wasn't generic.
        venue_record_id: preparedEvent?.venue_record_id || venueData?.id || null,
        quiz_plan_name: quizName,
        // Previously, launching a session WITHOUT going via a Calendar event
        // (picking a venue directly from the dropdown below - the host's
        // actual everyday workflow, not an edge case) wrote an event_snapshot
        // with no venue data in it at all, even though the full venue row
        // (venueData, including hero_image_url/hero_video_url) was already
        // being fetched and used for venue_name/venue_logo_url/offers/photos
        // just below. That's why the display screen's venue showreel never
        // had a video or photo to show for sessions started this way - it
        // reads venueHeroVideoUrl/venueHeroImageUrl straight out of
        // event_snapshot.venue, which was always empty. Now both paths
        // always populate venue the same way.
        event_snapshot: preparedEvent
          ? { event_name: preparedEvent.event_name, event_date: preparedEvent.event_date, start_time: preparedEvent.start_time, end_time: preparedEvent.end_time, venue: preparedEvent.venue, brand_kit: preparedEvent.brand_kit || preparedEvent.venue?.default_brand_kit, music_pack: preparedEvent.music_pack || preparedEvent.venue?.default_music_pack, sponsors: preparedEvent.sponsors.length ? preparedEvent.sponsors : preparedEvent.venue?.sponsors, prizes: preparedEvent.prizes || preparedEvent.venue?.prize_information, offers: inheritedOffers, notes: preparedEvent.notes, overrides: preparedEvent.overrides, quiz_plan_id: selectedQuizId, quiz_plan_name: quizName }
          : { venue: venueData || null, brand_kit: (venueData as { default_brand_kit?: string | null } | null)?.default_brand_kit, music_pack: (venueData as { default_music_pack?: string | null } | null)?.default_music_pack, sponsors: (venueData as { sponsors?: string[] } | null)?.sponsors, prizes: (venueData as { prize_information?: string | null } | null)?.prize_information, offers: inheritedOffers, quiz_plan_id: selectedQuizId, quiz_plan_name: quizName },
        venue_name: venueData?.venue_name || null,
        venue_logo_url: venueData?.venue_logo_url || null,
        intermission_offers: inheritedOffers || null,
        // whatsapp_link is one setting per host account (host_settings,
        // fetched above), not per venue - the same community group is used
        // at every venue this host runs. intermission_other_quizzes still
        // follows the venue's own inheritance path, same as
        // intermission_offers just above. Both columns were already read and
        // rendered on the Display screen and player handset (the WhatsApp
        // QR/tap-link and "more quiz nights" cards), but nothing ever wrote
        // them until their source fields existed, so both cards were
        // permanently dead.
        intermission_whatsapp: hostSettings?.whatsapp_link || null,
        intermission_other_quizzes: offersVenue?.other_quizzes_text || null,
        intermission_photos: venueData?.gallery_images || [],
        upcoming_quizzes: upcomingQuizzes,
    });
    let { data, error } = await supabase.from("sessions").insert(buildSessionPayload()).select().single();
    // Retry on a pin collision only (23505 on sessions_pin_key) - anything
    // else is a real error and should surface normally. Capped at 5 tries;
    // 9000 possible 4-digit pins makes a second collision astronomically
    // unlikely, this is just a safety net, not an expected hot path.
    let pinRetries = 0;
    while (error?.message.includes("sessions_pin_key") && pinRetries < 5) {
      pinRetries += 1;
      newPin = generatePin();
      ({ data, error } = await supabase.from("sessions").insert(buildSessionPayload()).select().single());
    }
    if (!error && data) {
      const { data: snapshots, error: snapshotError } = await supabase.from("session_rounds").insert(quizRounds.map(round => ({ session_id: data.id, source_quiz_round_id: round.id, source_round_id: round.source_round_id, position: round.position, name: round.name, round_type: round.round_type, difficulty: round.difficulty, questions: round.questions, hide_leaderboard: round.hide_leaderboard, allow_power_cards: round.allow_power_cards, points_per_question: round.points_per_question ?? null, notes: round.notes, sponsor: round.sponsor, danger_zone_enabled: round.danger_zone_enabled ?? false, danger_zone_penalty: round.danger_zone_penalty ?? 5, max_time_bonus: round.max_time_bonus ?? 5 }))).select("id,position").order("position");
      if (snapshotError || !snapshots?.length) {
        await supabase.from("sessions").delete().eq("id", data.id);
        setCreateError(snapshotError?.message || "Could not snapshot this quiz.");
        return;
      }
      const { error: setupError } = await supabase.from("sessions")
        .update({ current_session_round_id: snapshots[0].id }).eq("id", data.id).select("id").single();
      if (setupError) {
        const { error: cleanupError } = await supabase.from("sessions").delete().eq("id", data.id);
        setCreateError(cleanupError
          ? "Could not confirm the first round or clean up the session. Check Recent Sessions before retrying."
          : "Could not prepare the first round. Check the connection and retry.");
        return;
      }
      if (preparedEvent) {
        const { error: eventError } = await supabase.from("events").update({ status: "live", updated_at: new Date().toISOString() }).eq("id", preparedEvent.id).select("id").single();
        if (eventError) setCreateError("The lobby is ready. The calendar status could not be updated.");
      }
      setPin(newPin);
      setSessionId(data.id);
      try { localStorage.setItem(HOST_STORAGE_KEY, JSON.stringify({ pin: newPin, sessionId: data.id, savedAt: Date.now() })); } catch { /* The lobby is usable without browser storage. */ }
      setTeams([]);
      setStatus("waiting");
      setVenueName(data.venue_name || "");
      setVenueLogoUrl(data.venue_logo_url || null);
      setSessionQuizName(quizzes.find(quiz => quiz.id === selectedQuizId)?.name || "");
    }
    if (error) setCreateError(error.message);
  }

  async function startQuiz() {
    if (!sessionId || !pin || sessionActionPending.current) return;
    sessionActionPending.current = true;
    setCreating(true);
    setCreateError("");
    try {
      const { error } = await createSupabaseBrowserClient().from("sessions")
        .update({ status: "active" }).eq("id", sessionId).in("status", ["waiting", "active"]).select("id").single();
      if (error) throw error;
      setStatus("active");
      router.push("/host/quiz?pin=" + pin);
    } catch {
      setCreateError("Could not start the quiz. Check the connection and try Start Quiz again.");
    } finally {
      sessionActionPending.current = false;
      setCreating(false);
    }
  }

  async function loadRecentSessions() {
    setLoadingRecent(true);
    setShowRecent(true);
    const supabase = createSupabaseBrowserClient();
    const { data } = await supabase
      .from("sessions")
      .select("pin, status, created_at")
      .neq("status", "finished")
      .order("created_at", { ascending: false })
      .limit(8);
    if (data) {
      const withCounts = await Promise.all(
        data.map(async (s) => {
          const { count } = await supabase.from("teams").select("*", { count: "exact", head: true }).eq("session_pin", s.pin);
          return { pin: s.pin, status: s.status, created_at: s.created_at, teamCount: count || 0 };
        })
      );
      setRecentSessions(withCounts);
    }
    setLoadingRecent(false);
  }

  async function reconnectToSession() {
    if (reconnectPin.trim().length !== 4 || reconnecting) return;
    setReconnecting(true);
    setReconnectError("");
    const supabase = createSupabaseBrowserClient();
    const { data, error } = await supabase.from("sessions").select("*").eq("pin", reconnectPin.trim()).single();
    if (error || !data) {
      setReconnecting(false);
      setReconnectError("No session found with that PIN.");
      return;
    }
    setPin(data.pin);
    setSessionId(data.id);
    localStorage.setItem(HOST_STORAGE_KEY, JSON.stringify({ pin: data.pin, sessionId: data.id, savedAt: Date.now() }));
    setStatus(data.status);
    setVenueName(data.venue_name || "");
    setVenueLogoUrl(data.venue_logo_url || null);
    setSelectedQuizId(data.quiz_id || "");
    const { data: teamData } = await supabase.from("teams").select("*").eq("session_pin", data.pin).order("created_at", { ascending: true });
    if (teamData) setTeams(teamData);
    setReconnecting(false);
    setReconnectPin("");
  }

  async function endQuiz() {
    if (!sessionId) return;
    const supabase = createSupabaseBrowserClient();
    await supabase.from("sessions").update({ status: "finished" }).eq("id", sessionId);
    if (preparedEvent) await supabase.from("events").update({ status: "completed", updated_at: new Date().toISOString() }).eq("id", preparedEvent.id);
    setStatus("finished");
  }

  // Lets the host back out of a session that hasn't actually started -
  // no team has joined yet, so there's nothing to score or reveal.
  // Previously the only way to close a session was Start Quiz -> End Quiz,
  // both of which require (or expect) a team, so an accidentally-started or
  // test session had no exit. session_rounds cascades on sessions.id
  // (on delete cascade, see 202607180002_quiz_builder.sql), so deleting the
  // session row alone is enough - same cleanup the failed-creation rollback
  // above already relies on. If this came from a Calendar event, revert it
  // from "live" back to "scheduled" so it isn't stuck showing as in progress.
  async function cancelSession() {
    if (!sessionId) return;
    const supabase = createSupabaseBrowserClient();
    await supabase.from("sessions").delete().eq("id", sessionId);
    if (preparedEvent) await supabase.from("events").update({ status: "scheduled", updated_at: new Date().toISOString() }).eq("id", preparedEvent.id);
    localStorage.removeItem(HOST_STORAGE_KEY);
    setPin(null);
    setSessionId(null);
    setTeams([]);
    setStatus("waiting");
  }

  async function launchDisplay() {
    if (!pin) return;
    try {
      if ("getScreenDetails" in window) {
        const details = await (window as unknown as { getScreenDetails: () => Promise<{ screens: { isPrimary: boolean; left: number; top: number; width: number; height: number }[] }> }).getScreenDetails();
        const screens = details.screens;
        const target = screens.find((s) => !s.isPrimary) || screens[screens.length - 1];
        if (target && screens.length > 1) {
          window.open("/host/display?pin=" + pin, "display", "left=" + target.left + ",top=" + target.top + ",width=" + target.width + ",height=" + target.height);
          return;
        }
      }
    } catch {}
    window.open("/host/display?pin=" + pin, "display", "width=1920,height=1080");
  }

  const textareaStyle: React.CSSProperties = { width: "100%", padding: "11px 14px", borderRadius: 14, background: "#150A2E", color: "#fff", border: "1px solid #2E1A52", fontSize: 13, fontFamily: "'Inter',sans-serif", marginBottom: 10, outline: "none", resize: "vertical" };
  const host = typeof window !== "undefined" ? window.location.host : "quiz-it.macentertainmentuae.com";
  const selectedQuiz = quizzes.find(quiz => quiz.id === selectedQuizId);
  const selectedQuizPreflight = selectedQuizId ? getQuizPreflight(selectedQuiz) : null;

  if (restoringHost) {
    return (
      <HostShell>
        <div style={{ minHeight: "100vh", background: STAGE_BG, display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
          <HostLoading title="Session Recovery" note="Restoring your show — everything is safe." />
        </div>
      </HostShell>
    );
  }

  return (
    <HostShell>
      {confirmDialogEl}
      <div style={{ minHeight: "100vh", background: STAGE_BG, color: "#fff", padding: "24px 32px" }}>
        {/* TOP BAR — wordmark · breadcrumb · fixed nav */}
        <div className="fbh-top" style={{ border: "1px solid #2E1A52", borderRadius: 16, marginBottom: 24 }}>
          {/* Host request: "this is the logo I want on ALL pages, screens" -
              pointing at the plain BrandLockup mark (no icon) exactly as it
              renders in Mission Control's own header. This used to render
              BrandMark, a different component with its own letter-spacing
              treatment that never quite matched Mission Control pixel for
              pixel even at a similar size - switched to BrandLockup
              compact, the same component/size Mission Control and Back
              Office use, so this is the literal same mark everywhere. */}
          <BrandLockup compact align="left" />
          <span className="fbh-bc">Live Preparation</span>
          <TopSpacer />
          <a className="fbh-btn" href="/host/events">Events</a>
          <a className="fbh-btn" href="/host/quizzes">Quiz Plans</a>
          {pin && <a className="fbh-btn pri" href={"/host/quiz?pin=" + pin}>Open live quiz</a>}
          <HostButton onClick={launchDisplay} disabled={!pin}>Launch Display</HostButton>
        </div>

        {/* EMPTY STATE — no session yet: create + recover */}
        {!pin && (
          <HostFrame>
            <HostBody>
        {createError && <div role="alert" style={{ color: "#D94FDC", marginTop: 10 }}>{createError}</div>}
              <HostPad>
                <div className="fbh-center" style={{ minHeight: 220 }}>
                  <div className="fbh-stage-title" style={{ fontSize: 26 }}>{preparedEvent ? "Prepare Tonight’s Quiz" : "Prepare A Live Quiz"}</div>
                  <div style={{ font: "400 16px 'Inter'", color: "#B9A8D9", margin: "8px 0 18px", lineHeight: 1.6, maxWidth: 420 }}>
                    {preparedEvent ? `${preparedEvent.event_name} · ${preparedEvent.venue?.venue_name || "Venue not assigned"}` : `Your first quiz night is one decision away. Teams join at ${host}/join`}
                  </div>
                  {preparedEvent ? (
                    <div className="qi-live-prep-summary" aria-label="Live quiz details">
                      <div><span>Venue</span><strong>{preparedEvent.venue?.venue_name || "Venue not assigned"}</strong></div>
                      <div><span>Starts</span><strong>{new Date(`${preparedEvent.event_date}T12:00:00`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })} · {preparedEvent.start_time.slice(0, 5)}</strong></div>
                      <div><span>Quiz Plan</span><strong>{quizzes.find(quiz => quiz.id === selectedQuizId)?.name || "Loading Quiz Plan…"}</strong></div>
                    </div>
                  ) : <div style={{ width: "100%", maxWidth: 420, marginBottom: 14, textAlign: "left" }}>
                      <div className="fbh-lbl" style={{ fontSize: 14 }}>Venue</div>
                      <select value={selectedVenueId} onChange={e => setSelectedVenueId(e.target.value)} className="fbh-input" style={{ width: "100%", minHeight: 52, fontSize: 16, marginBottom: 14 }}>
                        <option value="">No venue - display screen will show generic branding only</option>
                        {venues.map(v => <option key={v.id} value={v.id}>{v.venue_name}</option>)}
                      </select>
                      <div className="fbh-lbl" style={{ fontSize: 14 }}>Quiz Plan</div>
                      <select value={selectedQuizId} onChange={e => { setSelectedQuizId(e.target.value); setCreateError(""); }} className="fbh-input" style={{ width: "100%", minHeight: 52, fontSize: 16 }}><option value="">Select a prepared Quiz Plan…</option>{quizzes.map(quiz => { const check = getQuizPreflight(quiz); return <option key={quiz.id} value={quiz.id}>{quiz.name} ({quiz.quiz_rounds.length} rounds){check.ready ? " — ready" : " — needs prep"}</option>; })}</select>
                    </div>}
                  {selectedQuizPreflight && !selectedQuizPreflight.ready && (
                    <div className="qi-bo-alert" role="alert" style={{ width: "100%", maxWidth: 620, marginBottom: 14, textAlign: "left" }}>
                      <strong>Complete before launch</strong>
                      <ul style={{ margin: "8px 0 0", paddingLeft: 20 }}>{selectedQuizPreflight.blockers.slice(0, 8).map((issue, index) => <li key={`${issue.code}-${issue.roundId || index}-${index}`}>{issue.message}</li>)}</ul>
                      {selectedQuizPreflight.blockers.length > 8 && <div style={{ marginTop: 6 }}>And {selectedQuizPreflight.blockers.length - 8} more issue{selectedQuizPreflight.blockers.length - 8 === 1 ? "" : "s"}.</div>}
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}><a className="fbh-btn" href="/host/quizzes">Open Quiz Plan</a>{selectedQuizPreflight.blockers.some(issue => issue.code === "music-unprepped") && <a className="fbh-btn" href="/host/music-prep">Open Music Prep</a>}</div>
                    </div>
                  )}
                  <HostButton variant="pri" big onClick={createSession} disabled={creating || !selectedQuizId || selectedQuizPreflight?.ready === false}>
                    {creating ? "STARTING…" : "START TONIGHT’S QUIZ"}
                  </HostButton>
                  {!quizzes.length && <a className="fbh-btn" href="/host/quizzes" style={{ marginTop: 12 }}>Build your first quiz</a>}
                </div>

                <details style={{ marginTop: 28, paddingTop: 18, borderTop: "1px solid #2E1A52", maxWidth: 460, marginInline: "auto", textAlign: "left" }}>
                  <summary style={{ cursor: "pointer", color: "#B9A8D9", font: "700 13px 'Inter'" }}>Recover an existing session</summary>
                  <div style={{ paddingTop: 14 }}>
                  <HostLabel>Enter the host PIN</HostLabel>
                  <div style={{ display: "flex", gap: 8 }}>
                    <HostInput
                      value={reconnectPin}
                      onChange={e => setReconnectPin(e.target.value.replace(/\D/g, "").slice(0, 4))}
                      onKeyDown={e => e.key === "Enter" && reconnectToSession()}
                      placeholder="PIN"
                      maxLength={4}
                      style={{ width: 140, textAlign: "center", letterSpacing: "0.4em", fontVariantNumeric: "tabular-nums", fontSize: 18 }}
                    />
                    <HostButton onClick={reconnectToSession} disabled={reconnectPin.length !== 4 || reconnecting}>
                      {reconnecting ? "RECONNECTING…" : "RECONNECT"}
                    </HostButton>
                  </div>
                  {reconnectError && <div style={{ marginTop: 10, font: "600 12px 'Inter'", color: "#D94FDC" }}>{reconnectError}</div>}

                  {!showRecent ? (
                    <button onClick={loadRecentSessions} style={{ marginTop: 14, background: "transparent", border: "none", color: "#D94FDC", font: "600 12px 'Inter'", textDecoration: "underline", cursor: "pointer" }}>
                      Don&apos;t know the PIN? Show recent sessions
                    </button>
                  ) : (
                    <div style={{ marginTop: 16 }}>
                      {loadingRecent ? (
                        <div style={{ font: "400 12px 'Inter'", color: "#6B5A8E", textAlign: "center" }}>Loading…</div>
                      ) : recentSessions.length === 0 ? (
                        <div style={{ font: "400 12px 'Inter'", color: "#6B5A8E", textAlign: "center" }}>No recent active sessions found.</div>
                      ) : (
                        recentSessions.map(s => (
                          <button key={s.pin} onClick={() => { setReconnectPin(s.pin); reconnectToSession(); }}
                            style={{ width: "100%", display: "flex", justifyContent: "space-between", alignItems: "center", padding: "10px 14px", marginBottom: 6, borderRadius: 12, background: "#150A2E", border: "1px solid #2E1A52", color: "#fff", cursor: "pointer" }}>
                            <span style={{ font: "700 15px 'Inter'", letterSpacing: "0.16em", fontVariantNumeric: "tabular-nums" }}>{s.pin}</span>
                            <span style={{ font: "400 12px 'Inter'", color: "#B9A8D9" }}>{s.teamCount} team{s.teamCount === 1 ? "" : "s"} &middot; {s.status} &middot; {new Date(s.created_at).toLocaleString()}</span>
                          </button>
                        ))
                      )}
                    </div>
                  )}
                  </div>
                </details>
              </HostPad>
            </HostBody>
          </HostFrame>
        )}

        {/* ACTIVE SESSION */}
        {pin && (
          <div>
            {/* PIN HERO */}
            <div style={{ background: "#150A2E", border: "1px solid #8A1B8D", borderRadius: 24, padding: 28, marginBottom: 20, textAlign: "center", boxShadow: "0 0 40px rgba(190,38,193,0.25)" }}>
              <div style={{ font: "600 13px 'Inter'", letterSpacing: "0.24em", color: "#B9A8D9", marginBottom: 10 }}>TEAMS JOIN AT {host}/join WITH PIN</div>
              <div style={{ font: "800 clamp(56px,10vw,96px)/1 'Inter'", letterSpacing: "0.14em", color: "#fff", textShadow: "0 0 46px rgba(190,38,193,0.55)", fontVariantNumeric: "tabular-nums" }}>{pin}</div>
              <div style={{ marginTop: 16, display: "flex", justifyContent: "center", alignItems: "center", gap: 10 }}>
                <span style={{ font: "600 12px 'Inter'", color: "#6B5A8E", letterSpacing: "0.16em" }}>STATUS</span>
                <Pill live={status === "active"}>{status.toUpperCase()}</Pill>
              </div>
              {sessionQuizName && <div style={{ marginTop: 10, color: "#B9A8D9", font: "600 13px 'Inter'" }}>{sessionQuizName}</div>}
            </div>

            {/* TEAMS PANEL */}
            <div className="fbh-panel">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 16 }}>
                <h4 style={{ font: "800 15px 'Inter'", margin: 0 }}>Teams Joined <span style={{ color: "#D94FDC" }}>{teams.length}</span></h4>
                <HostButton onClick={() => loadTeams(pin)} style={{ height: 36 }}>Refresh</HostButton>
              </div>
              {teams.length === 0 ? (
                <div style={{ textAlign: "center", color: "#6B5A8E", padding: "28px 0", font: "400 14px 'Inter'" }}>Waiting for teams to join…</div>
              ) : (
                teams.map((team, i) => (
                  <div key={team.id} className="fbh-answer-row">
                    <span className="ord">{i + 1}</span>
                    <HostCrest initials={team.team_name.split(/\s+/).map(w => w[0]).join("").slice(0, 2).toUpperCase()} size={22} />
                    <span className="nm">{team.team_name}</span>
                    <span className="ans">{team.victory_song?.replace(/\s*SQS\s*$/i, "").replace(/[-_]+$/, "").replace(/[-_]/g, " ").trim()}</span>
                  </div>
                ))
              )}
            </div>

            {/* ACTIONS */}
            <div style={{ display: "flex", gap: 12 }}>
              {status === "waiting" && (
                <HostButton variant="pri" big onClick={startQuiz} disabled={creating || teams.length === 0} style={{ flex: 1 }}>
                  START QUIZ ({teams.length} TEAMS)
                </HostButton>
              )}
              {status === "waiting" && teams.length === 0 && (
                <HostButton
                  big
                  onClick={async () => { if (await confirmDialog("Cancel this session? No team has joined yet, so nothing will be lost. You'll go back to picking a quiz/venue.", { tone: "destructive", confirmLabel: "Cancel Session" })) cancelSession(); }}
                  style={{ flex: 1 }}
                >
                  CANCEL SESSION
                </HostButton>
              )}
              {status === "active" && (
                <HostButton big onClick={async () => { if (await confirmDialog("End the quiz for everyone? This closes the live session and cannot be undone.", { tone: "destructive", confirmLabel: "End Quiz" })) endQuiz(); }} style={{ flex: 1 }}>END QUIZ</HostButton>
              )}
            </div>
          </div>
        )}
      </div>
    </HostShell>
  );
}
