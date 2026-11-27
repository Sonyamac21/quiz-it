"use client";
import { createRefreshQueue, hostPerformance } from "@/lib/diagnostics/hostPerformance";
import { leaderboardVisibilityUpdate } from "@/lib/quiz/leaderboardVisibility";
import { useEffect, useState, useCallback, Suspense, useRef } from "react";
import { createPortal } from "react-dom";
import Image from "next/image";
import { SlotReels, SLOT_REVEAL_MS, SLOT_SEGS } from "@/components/SlotReels";
import { useSearchParams } from "next/navigation";
import { createSupabaseBrowserClient } from "@/lib/supabase/client";
import { HardDeckPanel } from "@/components/HardDeckPanel";
import { PursuitPanel } from "@/components/PursuitPanel";
import { ShowAudioMixer } from "@/components/ShowAudioMixer";
import { PairsPanel } from "@/components/PairsRound";
import { PhotoApprovalPanel } from "@/components/PhotoApprovalPanel";
import { downloadWinnerCard } from "@/components/SocialShareCard";
import { initTeamScore, initTeamScores, applyScoreDelta, setScoreAbsolute, resetRoundPoints as resetRoundPointsSvc, getScores as getScoresSvc, syncScoreboardData } from "@/lib/quiz/scoreService";
import { TeamBadge } from "@/components/TeamBadge";
import { IconBlock, IconShuffle, IconBolt } from "@/components/icons";
import { BrandLockup, Button, Field, Input, StatusPill, useConfirmDialog, usePromptDialog, useToastQueue } from "@/components/ui/quiz-it-ui";
import { getShowAudioVolume, setShowAudioMix, playShowAudio, stopShowAudio, victorySongAudioFile } from "@/lib/audio/showAudio";
import { HostDiagnostics } from "@/components/HostDiagnostics";
import { useDisplayHealth } from "@/lib/diagnostics/useDisplayHealth";
import { diagnosticTimestamp } from "@/lib/diagnostics/time";
import { PLATFORM_CONFIG } from "@/lib/platform/config";
import { FEATURE_FLAGS } from "@/lib/platform/featureFlags";
import { platformLogger } from "@/lib/platform/logger";
import { HOT_SEAT_ANSWER_SECONDS, readHotSeatState, type HotSeatStatus } from "@/lib/quiz/hotSeat";
import { calculateMultiTapScore, isAnswerCorrect as sharedIsAnswerCorrect, getCorrectAnswerText as sharedGetCorrectAnswerText, latestAnswerForTeam as sharedLatestAnswerForTeam, rankNearestWins } from "@/lib/quiz/answerScoring";
import { getTimerForQuestion } from "@/lib/quiz/questionTimer";
import { clearPendingManualAdjustment, loadPendingManualAdjustment, savePendingManualAdjustment, type PendingManualAdjustment } from "@/lib/quiz/manualAdjustment";
import { calculateSpinPayout, type SpinPayoutLabel } from "@/lib/quiz/spinPayout";
import { clearHostPreviewRecovery, loadHostPreviewRecovery, saveHostPreviewRecovery } from "@/lib/quiz/hostPreviewRecovery";
import { FitBlockText } from "@/components/FitBlockText";
import { FitScaleBlock } from "@/components/FitScaleBlock";
import { speedBonusForRank, type FinalBonusMode } from "@/lib/quiz/speedBonus";

import { COUNTRY_ROUND, countryAnswerPoints, countryPoints, isCountryQuestion, type CountryQuestionFields } from "@/lib/quiz/countryRound";
import { CountryClues } from "@/components/CountryClues";

type HostRealtimeChannel = ReturnType<ReturnType<typeof createSupabaseBrowserClient>["channel"]>;

type Question = CountryQuestionFields & {
  id?: number;
  question_text: string;
  question_type: string;
  option_a: string | null;
  option_b: string | null;
  option_c: string | null;
  option_d: string | null;
  // Multi Tap questions use up to 6 options (a-f), not just a-d - needed so
  // autoScore's multi_tap branch can enumerate every option on the board,
  // not just the first four, when working out which decoys were correctly
  // left untapped.
  option_e?: string | null;
  option_f?: string | null;
  correct_answer: string;
  explanation?: string;
  difficulty: string;
  round_type: string;
  playback_mode?: string;
  replay_mode?: string;
  fade_in?: boolean;
  fade_out?: boolean;
};
type Round = { id: string; name: string; questions: Question[]; round_type?: string; hide_leaderboard?: boolean; allow_power_cards?: boolean; points_per_question?: number | null; position?: number; completed_at?: string | null; source_round_id?: string | null; danger_zone_enabled?: boolean; danger_zone_penalty?: number; max_time_bonus?: number; };
// photo_url/photo_approved already exist on the teams table (upload flow at
// join, approval queue) and TeamBadge already supports rendering an avatar -
// this type just didn't carry them through to where the host dashboard
// renders each team's crest, so it always fell back to plain initials.
type Team = { id: string; team_name: string; victory_song: string; session_pin: string; photo_url?: string | null; photo_approved?: boolean | null; };
const DEFAULT_POINTS_PER_QUESTION = 10;
type Answer = { session_pin: string; id: string; team_name: string; round_number?: number | null; question_index: number; answer_text: string; submitted_at: string; country_clue_index?: number | null; };
type UnoCard = { id: string; team_name: string; card_type: string; played_at: string; round_number?: number | null; };
type Score = { team_name: string; total_points: number; round_points: number; correct_count: number; fastest_count: number; };

// Distinct per-type colors so the host can tell question types apart at a
// glance in the live answers/question list - these used to all be the same
// brand pink, making every type badge visually identical.
const typeColor: Record<string,string> = { multiple_choice:"#D94FDC", multi_tap:"#38A8FF", text_answer:"#22c55e", number:"#FFC533", sequence:"#a78bfa", picture:"#fb923c", audio:"#2dd4bf", nearest_wins:"#FF3B4E" };
const typeLabel: Record<string,string> = { multiple_choice:"Multiple Choice", multi_tap:"Multi Tap", text_answer:"Text Answer", number:"Number", sequence:"Sequence", picture:"Picture Round", audio:"Name That Tune", nearest_wins:"Nearest Wins" };
const cardColor: Record<string,string> = { block:"#38A8FF", reverse:"#FF3B4E", x2:"#FFC533" };
const cardLabel: Record<string,string> = { block:"Time-Out", reverse:"Reverse", x2:"Boost" };

// Rules text depends on this round's actual configured timer/points/bonus
// (all host-adjustable, per round) rather than a hardcoded guess, so what's
// shown here always matches what will actually happen once play starts.
function buildRules(opts: { timerSeconds: number; timerRange?: [number, number]; pointsPerQ: number; timeBonus: number; wipeoutMode?: boolean }): Record<string, string[]> {
  const { timerSeconds, timerRange, pointsPerQ, timeBonus, wipeoutMode } = opts;
  // Regular rounds mix question types with DIFFERENT timers (Multiple
  // Choice/Sequence/Number get 15s, Text Answer gets 30s - see
  // TIMER_BY_TYPE), so quoting a single number here would be wrong for
  // whichever type isn't the first question. Show a range whenever this
  // round's questions don't all share one timer.
  const timerLine = timerRange && timerRange[0] !== timerRange[1]
    ? `${timerRange[0]}\u2013${timerRange[1]} seconds per question depending on question type \u2014 watch the on-screen clock. No answers accepted once time's up.`
    : `${timerSeconds} seconds per question. No answers accepted once the timer hits zero.`;
  return {
    house: [
      "Welcome to Quiz-It! Get your team ready on your phones \u2014 join with the PIN on screen.",
      "Answers lock in the moment you submit \u2014 no changing your mind after.",
      `You've got ${timerSeconds} seconds per question, so don't overthink it.`,
      "Each Power Card (Time-Out, Boost, Reverse) can be played once per quiz — use them wisely!",
      "Reverse can only be played in Rounds 1 and 2 — don't save it too long.",
      "Have fun, play fair, and good luck!",
    ],
    where_in_world: ["Five countries. Five clues per country, revealed one at a time.", "A correct answer after clue 1, 2, 3, 4 or 5 earns 10, 8, 6, 4 or 2 points.", "One locked guess per team per country. Wait for another clue or submit your answer.", "No speed bonuses, penalties or Power Cards. Maximum round score: 50."],
    regular: [
      // Regular rounds draw from multiple_choice, text_answer, number, and
      // sequence only \u2014 multi_tap ("tap-all-that-apply") is its own
      // separate round type with its own rules (see below), never mixed in
      // here (lib/quiz/generateRound.ts's regular type pool).
      "Standard quiz questions \u2014 multiple choice, type-in text, numbers, or put-in-order sequence.",
      `${pointsPerQ} points for a correct answer. Fastest correct answer each question gets up to +${timeBonus} extra for speed.`,
      timerLine,
    ],
    multi_tap: [
      "Each question has several correct answers hidden among decoys.",
      "Tap every option you think is correct \u2014 leaving a wrong option untapped scores exactly the same as tapping a correct one.",
      "Earn 2 points for every option you judge correctly — both a correct tap and correctly leaving a decoy untapped score.",
      "With six choices, that means up to 12 base points per question.",
      `Fastest team to find ALL correct answers gets up to +${timeBonus} extra for speed.`,
      ...(wipeoutMode ? ["Watch out \u2014 in the last 5 questions of this round, a single wrong tap zeroes that question's score (Wipeout Mode)."] : []),
    ],
    music: [
      "Listen to the track, then answer the question about it.",
      `Same scoring as a normal round \u2014 ${pointsPerQ} points for a correct answer, plus up to +${timeBonus} for the fastest.`,
    ],
    nearest_wins: [
      "Closest guess wins \u2014 there's no exact right answer to type in, just your best estimate.",
      `The team whose guess is closest to the true number scores the most; 2nd and 3rd closest still score a share of the points. Everyone else gets zero for that question.`,
      "Ties are broken by whoever submitted first, so don't wait around once you've settled on a number.",
      timerLine,
    ],
    hard_deck: [
      "One team gets picked by the wheel to play.",
      "Every other team predicts Higher or Lower privately for a share of the playing team's live gamble.",
      "Guess Higher or Lower than the card shown \u2014 get it right, score points and keep going.",
      "After the first card, you can Stick with your points or Gamble for more.",
      "If the playing team misses, the amount they gambled is shared between every other team with the correct prediction. A tie has no correct prediction.",
    ],
    spin_to_win: [
      "A bonus feature the host can offer manually after any correct answer \u2014 usually saved for the final question, giving the fastest team one last chance to steal a prize!",
      "Spin for a shot at big points... or a big penalty. Your choice \u2014 spin or pass!",
    ],
    pursuit: [
      "Every team races through seven questions at the same time \u2014 each correct answer moves your runner forward one stage.",
      "Wrong answers do not eliminate anyone; every team plays all seven questions.",
      "Questions 1–6 are worth 10 points each. Completing all seven brings the round total to 100 points.",
    ],
    pairs: [
      "Every handset has the same six pictures in its own shuffled order.",
      "Tap two pictures that go together. A correct pair locks in; a wrong pair resets with no point penalty.",
      "Each of the three pairs is worth 1 point. Repeated taps and reconnects cannot award a pair twice.",
      "The round is complete when every team has matched all three pairs, or you end it early.",
    ],
    bonus: [
      "This is a bonus round — explain the theme before starting.",
      `${pointsPerQ} points for a correct answer, with up to +${timeBonus} extra for speed unless the round settings say otherwise.`,
      timerLine,
    ],
    hot_seat: [
      "Every team starts with one large buzz button.",
      `The first team to buzz takes the Hot Seat and has ${HOT_SEAT_ANSWER_SECONDS} seconds to answer on its handset.`,
      "A wrong answer or timeout locks that team out and reopens the buzz to the remaining teams.",
      "A correct answer earns the full question points and ends the question.",
    ],
  };
}

// Labels match the Quiz Plan builder's own ROUND_TYPE_LABELS (app/host/quizzes/page.tsx)
// so a round the host named/typed as "Regular" doesn't get relabelled "General
// Knowledge" once it's live - same round, same name, everywhere the host sees it.
const ROUND_TYPE_LABEL: Record<string,string> = { where_in_world: "Where in the World?", regular: "Regular", multi_tap: "Multi Tap", music: "Music Round", hot_seat: "Hot Seat", pursuit: "The Pursuit", bonus: "Bonus Round", hard_deck: "The Hard Deck", nearest_wins: "Nearest Wins", pairs: "Match Made" };



type HostPhase = "waiting" | "round_start" | "preview" | "question" | "timer" | "hot_seat" | "pairs" | "answer" | "celebration" | "round_end" | "quiz_end";

function playSound(file: string, volume = 1.0) {
  return playShowAudio(file, { channel: file.includes("countdown") || file === "lock.mp3" ? "timer" : "cue", volume });
}

function QuizControllerInner() {
  const searchParams = useSearchParams();
  // Codex #13: replaces window.confirm() for Skip Round/Skip Question/End
  // Quiz/Close Session, which used to be able to block the whole tab if a
  // host didn't immediately notice the native dialog.
  const { confirm: confirmDialog, dialog: confirmDialogEl } = useConfirmDialog();
  const { promptDialog, dialog: promptDialogEl } = usePromptDialog();
  const { showToast, toastEl } = useToastQueue();
  const [sessionPin, setSessionPin] = useState("");
  const [sessionId, setSessionId] = useState<string|null>(null);
  const [connected, setConnected] = useState(false);
  const [rounds, setRounds] = useState<Round[]>([]);
  const [selectedRound, setSelectedRound] = useState<Round|null>(null);
  const [qIdx, setQIdx] = useState(0);
  const [countryClueIndex, setCountryClueIndex] = useState(0);
  const countryCluePending = useRef(false);
  const [hostPhase, setHostPhase] = useState<HostPhase>("waiting");
  const [teams, setTeams] = useState<Team[]>([]);
  const [answers, setAnswers] = useState<Answer[]>([]);
  const [unoCards, setUnoCards] = useState<UnoCard[]>([]);
  const [scores, setScores] = useState<Score[]>([]);
  const [scoringError, setScoringError] = useState<string | null>(null);
  const [scoringInProgress, setScoringInProgress] = useState(false);
  const [pointsPerQ, setPointsPerQ] = useState(DEFAULT_POINTS_PER_QUESTION);
  const [timeBonus, setTimeBonus] = useState(5);
  const [finalBonusMode, setFinalBonusMode] = useState<FinalBonusMode>("sliding_all");
  const [timerDuration, setTimerDuration] = useState<number>(PLATFORM_CONFIG.timers.defaultSeconds);
  // True while The Pursuit overlay is running — the global spacebar handler stands
  // down so the Pursuit panel drives Space itself (no double-handling).
  const [pursuitActive, setPursuitActive] = useState(false);
  const [dangerZone, setDangerZone] = useState(false);
  const [dangerPenalty, setDangerPenalty] = useState(5);
  const [wipeoutMode, setWipeoutMode] = useState(false);
  // Round settings + the team-list display toggles used to live permanently
  // in the rail, above the team list itself - eating into the one thing
  // that panel exists to show live: team names and scores. Both now live
  // behind this single "Controls" drawer instead (see the qi-mc-rail JSX),
  // so the team section gets the rail's full height.
  const [controlsOpen, setControlsOpen] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [showControlsOpen, setShowControlsOpen] = useState(false);
  // Toggle for the team list: normally sorted/shown by TOTAL points (the
  // running game score), but a host running a live show often wants "who's
  // winning THIS round" at a glance instead - e.g. to call out a round
  // winner before moving on. Purely a display re-sort of the existing
  // `scores` data (round_points is already tracked and reset per round);
  // doesn't touch scoring logic or any other consumer of `scores`.
  const [showRoundLeaders, setShowRoundLeaders] = useState(false);
  // Two-column team list (item f of the bundled host-console request): matches
  // SpeedQuizzing's toggle that switches the team roster from one to two
  // columns and widens the rail to fit up to 50 teams on screen without each
  // card getting cramped. Purely a display toggle - `scores` itself is never
  // touched, same pattern as showRoundLeaders above.
  const [teamColumns, setTeamColumns] = useState<"auto" | 1 | 2 | 3 | 4>(1);
  // Manual drag-to-resize for the team rail (long team names get cut off in a
  // narrow rail, and the auto-width the two-column toggle picks isn't always
  // enough) - lets the host click-drag the divider between the question desk
  // and the team panel to claim extra screen width, on top of the toggle
  // above. null means "use the CSS/toggle default width"; once the host drags
  // it, that pixel width sticks (surviving a toggle flip) until they drag
  // again. Not persisted across a page reload - a fresh page just goes back
  // to the default, which is fine since this is a per-session screen layout
  // preference, not data.
  const [railWidthPx, setRailWidthPx] = useState<number | null>(null);
  const railDraggingRef = useRef(false);

  // Host-only manual tool (item c of the bundled request): tap a team to
  // block them from answering the CURRENT question only. Written to
  // sessions.blocked_teams (see supabase/migrations/202609090002_blocked_teams.sql)
  // so the player handset can gate its own submit button in near-real-time -
  // the host is the sole writer, so this is plain local state rather than
  // something read back over realtime. Cleared automatically every time a
  // new question goes out (doSendQuestion/doPreviewQuestion), same as
  // fastest_team/fastest_song above it.
  const [blockedTeams, setBlockedTeams] = useState<string[]>([]);
  async function toggleTeamBlocked(teamName: string) {
    if (!sessionId) return;
    const prev = blockedTeams;
    const next = prev.includes(teamName) ? prev.filter(t => t !== teamName) : [...prev, teamName];
    setBlockedTeams(next);
    const supabase = createSupabaseBrowserClient();
    const { error } = await supabase.from("sessions").update({ blocked_teams: next }).eq("id", sessionId);
    if (error) {
      console.error("SESSION UPDATE FAILED [toggleTeamBlocked]:", error);
      setBlockedTeams(prev);
      showToast(`Could not update block status for ${teamName} (${error.message || "connection issue"}). Check your connection and tap again.`, "error", 6000);
    }
  }

  // Host-only manual tool (item d): tap a team to scramble their on-screen
  // keyboard for the CURRENT question only. Same shape/lifecycle as
  // blockedTeams above - written to sessions.scrambled_teams (see
  // supabase/migrations/202609090003_scrambled_teams.sql), cleared whenever
  // a new question goes out.
  const [scrambledTeams, setScrambledTeams] = useState<string[]>([]);
  async function toggleTeamScrambled(teamName: string) {
    if (!sessionId) return;
    const prev = scrambledTeams;
    const next = prev.includes(teamName) ? prev.filter(t => t !== teamName) : [...prev, teamName];
    setScrambledTeams(next);
    const supabase = createSupabaseBrowserClient();
    const { error } = await supabase.from("sessions").update({ scrambled_teams: next }).eq("id", sessionId);
    if (error) {
      console.error("SESSION UPDATE FAILED [toggleTeamScrambled]:", error);
      setScrambledTeams(prev);
      showToast(`Could not update scramble status for ${teamName} (${error.message || "connection issue"}). Check your connection and tap again.`, "error", 6000);
    }
  }

  const startRailDrag = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    railDraggingRef.current = true;
    document.body.style.cursor = "col-resize";
  }, []);

  useEffect(() => {
    function onMove(e: MouseEvent) {
      if (!railDraggingRef.current) return;
      // Rail width = distance from the cursor to the right edge of the
      // viewport, clamped so it can never get so narrow team names truncate
      // nor so wide the question desk has no room left.
      const next = Math.min(900, Math.max(320, window.innerWidth - e.clientX));
      setRailWidthPx(next);
    }
    function onUp() {
      if (!railDraggingRef.current) return;
      railDraggingRef.current = false;
      document.body.style.cursor = "";
    }
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);
  // Tap a team in the panel to open a small stats popup (victory song,
  // correct-answer count, times fastest) - null when closed.
  const [statsTeam, setStatsTeam] = useState<string | null>(null);
  const [adjustTeam, setAdjustTeam] = useState<string|null>(null);
  const [adjustAmount, setAdjustAmount] = useState("");
  const pendingAdjustmentRef = useRef<PendingManualAdjustment | null>(null);
  const [pendingAdjustment, setPendingAdjustment] = useState<PendingManualAdjustment | null>(null);
  const adjustmentBusyRef = useRef(false);

  useEffect(() => {
    const pending = loadPendingManualAdjustment(window.sessionStorage);
    pendingAdjustmentRef.current = pending;
    setPendingAdjustment(pending);
  }, []);

  const [showScoreboard, setShowScoreboard] = useState(false);
  const [showScoreboardOnHandsets, setShowScoreboardOnHandsets] = useState(false);
  const [pinInput, setPinInput] = useState("");
  const [timeLeft, setTimeLeft] = useState(30);
  const [hotSeatStatus, setHotSeatStatus] = useState<HotSeatStatus>("idle");
  const [hotSeatTeam, setHotSeatTeam] = useState<string | null>(null);
  const [hotSeatLockedTeams, setHotSeatLockedTeams] = useState<string[]>([]);
  const [hotSeatAnswerStartedAt, setHotSeatAnswerStartedAt] = useState<string | null>(null);
  const [hotSeatAnswerDuration, setHotSeatAnswerDuration] = useState(HOT_SEAT_ANSWER_SECONDS);
  const [fastestTeam, setFastestTeam] = useState<string|null>(null);
  const fastestTeamRef = useRef<string | null>(null);
  // sessionIdRef: always current sessionId without stale closure risk,
  // used inside triggerSpinIfChosen so spin DB writes use .eq("id") like
  // every other host function (Hard Deck, scoreboard, questions etc).
  // Using .eq("pin", pin) in a closure was silently hitting 0 rows.
  const sessionIdRef = useRef<string | null>(null);
  const [fastestSong, setFastestSong] = useState<string|null>(null);
  // Set when the host picks a Pursuit round from the main running-order list -
  // passed into PursuitPanel to launch it directly, instead of the host having
  // to separately reach for the always-visible header button.
  const [pursuitAutoStartId, setPursuitAutoStartId] = useState<string | null>(null);
  // Same pattern as Pursuit above - Hard Deck used to have its own always-
  // visible floating "Start The Hard Deck" button, on screen for the whole
  // quiz regardless of round and sitting directly on top of the toolbar.
  // It now launches only from the round_start screen of an actual Hard Deck
  // round, exactly like every other round type.
  const [hardDeckAutoStartId, setHardDeckAutoStartId] = useState<string | null>(null);
  const [hardDeckActive, setHardDeckActive] = useState(false);
  const [pairsAutoStartId, setPairsAutoStartId] = useState<string | null>(null);
  const [pairsActive, setPairsActive] = useState(false);
  const [spinOffered, setSpinOffered] = useState(false);
  const [spinChoice, setSpinChoice] = useState<string|null>(null);
  const [spinTargetIdx, setSpinTargetIdx] = useState<number | null>(null);
  const [spinNonce, setSpinNonce] = useState<number | null>(null);
  const [spinFeedback, setSpinFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const [spinPayoutRetrying, setSpinPayoutRetrying] = useState(false);
  const [decisionMade, setDecisionMade] = useState(false);
  const [roundNumber, setRoundNumber] = useState(1);
  const timerRef = useRef<ReturnType<typeof setInterval>|null>(null);
  const hostPhaseRef = useRef<HostPhase>("waiting");
  const [spaceActionPending, setSpaceActionPending] = useState(false);
  const timerStartPendingRef = useRef(false);
  const timerRevealAllowedAtRef = useRef(0);
  // Guards doRevealAnswer against firing twice in quick succession (double
  // click, or a realtime echo re-triggering the handler) - overlapping
  // autoScore runs were the likely cause of a team's correct/fastest points
  // silently landing as 0: two runs read the same pre-update score and the
  // second write clobbered the first's correct total.
  const revealingRef = useRef(false);
  // The answer screen becomes visible before its asynchronous database scoring
  // has necessarily finished. Keep a synchronous guard as well as UI state so
  // Space/double-clicks cannot publish a celebration with fastest_points=0
  // while the real award is still being committed.
  const scoringInProgressRef = useRef(false);
  const tickAudioRef = useRef<AudioContext|null>(null);
  const tickIntervalRef = useRef<ReturnType<typeof setInterval>|null>(null);
  const victorySongRef = useRef<HTMLAudioElement|null>(null);
  const advancingRef = useRef(false);
  const spinTriggeredRef = useRef(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [audienceControlsOpen, setAudienceControlsOpen] = useState(false);
  const [roundRunDownOpen, setRoundRunDownOpen] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const displayHealth = useDisplayHealth(sessionPin, connected && FEATURE_FLAGS.diagnostics);
  const [connectedAt, setConnectedAt] = useState<number | null>(null);
  const [sessionEventName, setSessionEventName] = useState<string | null>(null);
  const [sessionQuizPlan, setSessionQuizPlan] = useState<string | null>(null);
  const [hostIdentity, setHostIdentity] = useState<string | null>(null);
  const [realtimeStatus, setRealtimeStatus] = useState("CLOSED");
  const [realtimeLastSync, setRealtimeLastSync] = useState<number | null>(null);
  const [realtimeLastReconnect, setRealtimeLastReconnect] = useState<number | null>(null);
  const [realtimeErrors, setRealtimeErrors] = useState(0);
  // Tracks whether the channel is coming back from a drop (CHANNEL_ERROR/
  // TIMED_OUT) rather than subscribing for the first time, so reconnecting
  // after a blip can auto-resync full session state instead of leaving the
  // host silently behind until the next poll tick or a manual click.
  const hadRealtimeDropRef = useRef(false);
  const hostChannelRef = useRef<HostRealtimeChannel | null>(null);
  const roundStartedRef = useRef<number>(0);
  const quizEndRevealedRef = useRef<number>(0);
  const [venueName, setVenueName] = useState<string | null>(null);
  const [venueLogoUrl, setVenueLogoUrl] = useState<string | null>(null);
  const [buildingReel, setBuildingReel] = useState(false);
  const [reelProgress, setReelProgress] = useState(0);
  const [reelError, setReelError] = useState<string | null>(null);
  const [reelTip, setReelTip] = useState<string | null>(null);
  const lastDeltasRef = useRef<Record<string, number>>({});
  // The team actually credited the speed bonus by autoScore, for THIS question.
  // doCelebrate previously re-derived "fastest" from its own fresh answers
  // query, run at a different moment (when the host clicks to celebrate,
  // not when scoring happened at reveal). Any answer landing in that gap
  // could flip who reads as fastest in that second query - so the "FASTEST
  // CORRECT ANSWER" badge/song on screen could name a different team than
  // the one who actually got the bonus points, or the badge itself could
  // flip between two teams across a reveal/re-celebrate. Storing exactly
  // who autoScore ranked #1 removes the second, independently-timed query
  // entirely - the badge and the points now always come from the same
  // determination, made once, at scoring time.
  const scoredFastestTeamRef = useRef<string | null>(null);
  const roundQuestionsRef = useRef<Question[]>([]);
  // Always-current question index for the realtime answers handler, whose
  // channel callback otherwise closes over qIdx=0 from subscribe time. Without
  // it, a late INSERT for a *different* question index would be appended to the
  // current `answers` array and could be picked as "fastest correct".
  const qIdxRef = useRef(0);
  const roundNumberRef = useRef(1);
  useEffect(() => { qIdxRef.current = qIdx; }, [qIdx]);
  useEffect(() => { roundNumberRef.current = roundNumber; }, [roundNumber]);
  useEffect(() => { hostPhaseRef.current = hostPhase; }, [hostPhase]);
  useEffect(() => {
    createSupabaseBrowserClient().auth.getUser().then(({ data }) => setHostIdentity(data.user?.email || data.user?.id || null));
  }, []);

  const currentQ = selectedRound?.questions[qIdx] || null;
  const isLastQ = selectedRound ? qIdx >= selectedRound.questions.length - 1 : false;
  const [picSubPhase, setPicSubPhase] = useState<"image_only"|"question_visible">("image_only");

  // Polling fallback for Spin to Win - the realtime listener in subscribeToUpdates
  // is the normal path, but unlike every other piece of synced state in this app
  // (answers, questions, scores all have a polling safety net), this had NONE -
  // it relied solely on a realtime UPDATE event ever reaching the host's browser.
  // If that websocket event is ever dropped or delayed, the host would never learn
  // the player chose to spin, and nothing downstream (display, handsets) would
  // ever fire either - this poll guarantees it gets picked up within ~1.5s either way.
  useEffect(() => {
    if (!spinOffered || !sessionPin) return;
    const interval = setInterval(async () => {
      const supabase = createSupabaseBrowserClient();
      const { data } = await supabase.from("sessions").select("spin_choice, fastest_team, spin_target_idx, spin_nonce").eq("pin", sessionPin).single();
      if (data) {
        setSpinChoice((data.spin_choice as string) || null);
        triggerSpinIfChosen(
          (data.spin_choice as string) || null,
          sessionPin,
          (data.fastest_team as string) || null,
          typeof data.spin_target_idx === "number" ? data.spin_target_idx : null,
          typeof data.spin_nonce === "number" ? data.spin_nonce : null,
        );
      }
    }, PLATFORM_CONFIG.polling.hostSpinSafetyMilliseconds);
    return () => clearInterval(interval);
  }, [spinOffered, sessionPin]);

  useEffect(() => {
    if (selectedRound) roundQuestionsRef.current = [...selectedRound.questions];
  }, [selectedRound]);
  useEffect(() => {
    if (!sessionPin) return;
    const saved = window.localStorage.getItem(`quizit:final-bonus-mode:${sessionPin}`);
    if (saved === "winner_only" || saved === "sliding_all") setFinalBonusMode(saved);
  }, [sessionPin]);
  useEffect(() => {
    const pinFromUrl = searchParams.get("pin");
    if (pinFromUrl && pinFromUrl.length === 4 && !connected) {
      setPinInput(pinFromUrl);
      // Was `setTimeout(..., 500)` - an unexplained artificial delay sitting
      // directly on the "start quiz" critical path. connectToSession (the
      // manual pin-entry path just below) calls this exact same sequence
      // with no delay at all, confirming nothing here actually needs one.
      connectWithPin(pinFromUrl);
    }
  }, [searchParams]);

  useEffect(() => {
    function handleKey(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "d") {
        e.preventDefault();
        if (FEATURE_FLAGS.diagnostics) setDiagnosticsOpen(value => !value);
        return;
      }
      if (e.code !== "Space" && e.key !== " ") return;
      if (e.repeat) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      e.preventDefault();
      void handleSpacebar();
    }
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [hostPhase, selectedRound, qIdx, countryClueIndex, connected, answers, teams, currentQ, sessionId, sessionPin, pointsPerQ, timeBonus, finalBonusMode, timerDuration, dangerZone, dangerPenalty, wipeoutMode, timeLeft, isLastQ, pursuitActive, hardDeckActive, pairsActive]);

  async function handleSpacebar() {
    if (pursuitActive) return; // The Pursuit panel owns Space while it's running.
    if (hardDeckActive) return; // The Hard Deck panel owns Space while it's running.
    if (pairsActive) return; // Pairs owns Space while its full-screen controller is running.
    if (!connected || !selectedRound) return;
    if (scoringInProgressRef.current) {
      showToast("Scoring is still being confirmed. Please wait a moment.", "warning", 3500);
      return;
    }
    const activePhase = hostPhaseRef.current;
    if (scoringError && (activePhase === "answer" || activePhase === "celebration")) {
      showToast("Scoring is not confirmed. Retry scoring before continuing.", "error", 7000);
      return;
    }
    if (advancingRef.current) {
      showToast("Already moving to the next step…", "warning", 1400);
      return;
    }
    advancingRef.current = true;
    setSpaceActionPending(true);
    const startedAt = Date.now();
    try {
    if (activePhase === "waiting") { await doStartRound(); }
    else if (activePhase === "round_start") {
      // A round with zero questions (e.g. a Hard Deck / Pursuit placeholder in
      // the running order that's meant to be played through its own overlay
      // button, not the normal question flow) has no question to preview -
      // doPreviewQuestion/doSendQuestion would push through with an undefined
      // question, and later doRevealAnswer's `if (!currentQ) return;` guard
      // then silently no-ops forever on "Reveal Answer" with no way out. Skip
      // straight to ending the round instead of walking into that dead end.
      if (selectedRound?.round_type === "pursuit") {
        // The Pursuit's rules were already read off the screen we're leaving
        // (this "round_start" announcement, styled identically to every
        // other round). This Space press is what actually launches it -
        // matching "SPACE to preview Q1" for a normal round.
        setPursuitAutoStartId(selectedRound.id);
      }
      else if (selectedRound?.round_type === "hard_deck") {
        // Same reasoning as Pursuit above - launch from here, not from an
        // always-visible button floating over the rest of the host UI.
        setHardDeckAutoStartId(selectedRound.id);
      }
      else if (selectedRound?.round_type === "pairs") setPairsAutoStartId(selectedRound.id);
      else if ((selectedRound?.questions.length ?? 0) === 0) await doEndRound();
      else await doPreviewQuestion(qIdx);
    }
    else if (activePhase === "preview") { await doSendQuestion(); }
    else if (activePhase === "question") {
      if (isCountryQuestion(currentQ)) {
        if (countryClueIndex < 4) await doNextCountryClue();
        else await doRevealAnswer();
      } else if (currentQ?.question_type === "picture" && picSubPhase === "image_only") {
        await doRevealPictureQuestion();
        setPicSubPhase("question_visible");
      } else {
        await doStartTimer();
      }
    }
    else if (activePhase === "timer") {
      // A second Space arriving while Start Timer is still being persisted (or
      // from an accidental rapid double tap) must not collapse straight into
      // Reveal Answer. The timer phase is made authoritative synchronously,
      // before React rerenders or the key listener can be resubscribed.
      if (timerStartPendingRef.current || Date.now() < timerRevealAllowedAtRef.current) return;
      await doRevealAnswer();
    }
    else if (activePhase === "hot_seat") {
      if (hotSeatCurrentAnswer && currentQ && isAnswerCorrect(hotSeatCurrentAnswer, currentQ)) await resolveHotSeatCorrect();
      else if (hotSeatCurrentAnswer || (hotSeatStatus === "claimed" && timeLeft <= 0)) await reopenHotSeat(hotSeatCurrentAnswer ? "wrong" : "no-answer");
      else if (hotSeatStatus === "idle" || teams.length - hotSeatLockedTeams.length <= 0) await doRevealAnswer();
    }
    else if (activePhase === "answer") { await doCelebrate(); }
    else if (activePhase === "celebration") {
      if (isLastQ) { await doEndRound(); }
      else { await doPreviewQuestion(qIdx + 1); }
    }
    else if (activePhase === "round_end") { await chooseRound(rounds.find(r => (r.position ?? 0) === (selectedRound?.position ?? -1) + 1) || null); }
    else if (activePhase === "quiz_end") { await doRevealNextTeam(); }
    } finally {
      const visibleFor = Date.now() - startedAt;
      if (visibleFor < 180) await new Promise(resolve => setTimeout(resolve, 180 - visibleFor));
      advancingRef.current = false;
      setSpaceActionPending(false);
    }
  }

  async function loadRounds(liveSessionId: string) {
    const supabase = createSupabaseBrowserClient();
    const { data, error } = await supabase.from("session_rounds").select("id,name,questions,round_type,hide_leaderboard,allow_power_cards,points_per_question,position,completed_at,source_round_id,danger_zone_enabled,danger_zone_penalty,max_time_bonus").eq("session_id", liveSessionId).order("position");
    if (error) platformLogger.error("host", "Live quiz order unavailable", { error });
    setRounds((data ?? []) as Round[]);
  }

  // Restores the host's local UI state from the session row in the database -
  // previously a host browser refresh reconnected to the right session but
  // showed a blank "Select round..." panel with no question/phase/timer state,
  // even though the live game (display screen, player phones) was still
  // running fine off the same session row the whole time. This is what makes
  // "refresh the host laptop mid-show" actually safe instead of disorienting.
  async function restoreSessionState(data: Record<string, unknown>) {
    setShowAudioMix(data.audio_mix);
    const supabase = createSupabaseBrowserClient();
    if (data.current_session_round_id || data.round_id) {
      const { data: roundData } = data.current_session_round_id
        ? await supabase.from("session_rounds").select("*").eq("id", data.current_session_round_id as string).maybeSingle()
        : await supabase.from("rounds").select("*").eq("id", data.round_id as string).maybeSingle();
      if (roundData) {
        const restoredRound = roundData as Round;
        setSelectedRound(restoredRound);
        applyRoundConfiguration(restoredRound);
        roundQuestionsRef.current = [...restoredRound.questions];
      }
    }
    if (typeof data.current_question_index === "number") setQIdx(data.current_question_index);
    setCountryClueIndex(Number((data.current_question as CountryQuestionFields | null)?.country_clue_index) || 0);
    if (typeof data.round_number === "number") {
      setRoundNumber(data.round_number);
      roundNumberRef.current = data.round_number;
    }
    if (typeof data.quiz_end_revealed_count === "number") {
      quizEndRevealedRef.current = data.quiz_end_revealed_count;
    }
    // Restore the round-boundary timestamp so a refresh mid-round doesn't
    // reset roundStartedRef back to 0, which would otherwise let an old
    // answer from a previous round (same question index, since indexes
    // restart each round) get pulled into current scoring/boost queries.
    if (data.round_started_at) roundStartedRef.current = new Date(data.round_started_at as string).getTime();
    if (Array.isArray(data.blocked_teams)) setBlockedTeams(data.blocked_teams as string[]);
    if (Array.isArray(data.scrambled_teams)) setScrambledTeams(data.scrambled_teams as string[]);
    if (data.fastest_team) { setFastestTeam(data.fastest_team as string); fastestTeamRef.current = data.fastest_team as string; }
    if (data.fastest_song) setFastestSong(data.fastest_song as string);
    const hotSeat = readHotSeatState(data);
    setHotSeatStatus(hotSeat.status);
    setHotSeatTeam(hotSeat.team);
    setHotSeatLockedTeams(hotSeat.lockedTeams);
    setHotSeatAnswerStartedAt(hotSeat.answerStartedAt);
    setHotSeatAnswerDuration(hotSeat.answerDuration);
    if (hotSeat.status === "claimed" && hotSeat.answerStartedAt) {
      const elapsed = (diagnosticTimestamp() - new Date(hotSeat.answerStartedAt).getTime()) / 1000;
      setTimeLeft(Math.max(0, Math.ceil(hotSeat.answerDuration - elapsed)));
    }
    let restoredPhase = (data.phase as string) || "waiting";
    // The public display/handsets call the between-round state
    // "intermission", while the host console calls the same step
    // "round_end" and uses it to expose the next-round action. Never restore
    // the public name directly into HostPhase: it is intentionally not a host
    // phase and would leave the spacebar/action rail with no valid transition.
    if (restoredPhase === "intermission") restoredPhase = "round_end";
    // "spin_to_win" only exists as a Display/handset screen - the host's own
    // console still shows its celebration panel (with the spin controls) the
    // whole time the spin is offered/running, so a refresh mid-spin must land
    // back on "celebration", not an unhandled host phase.
    if (restoredPhase === "spin_to_win") restoredPhase = "celebration";
    const preview = loadHostPreviewRecovery(window.sessionStorage);
    const hasMatchingPreview = restoredPhase === "waiting"
      && !!preview
      && preview.sessionId === data.id
      && preview.roundId === data.current_session_round_id
      && preview.questionIndex === data.current_question_index;
    const recoveredHostPhase = hasMatchingPreview ? "preview" : restoredPhase as HostPhase;
    hostPhaseRef.current = recoveredHostPhase;
    setHostPhase(recoveredHostPhase);
    if (data.spin_offered) { setSpinOffered(true); setDecisionMade(true); }
    if (data.spin_choice) setSpinChoice(data.spin_choice as string);
    const restoredSpinTarget = typeof data.spin_target_idx === "number" ? data.spin_target_idx : null;
    const restoredSpinNonce = typeof data.spin_nonce === "number" ? data.spin_nonce : null;
    setSpinTargetIdx(restoredSpinTarget);
    setSpinNonce(restoredSpinNonce);
    if (data.spin_choice === "spin") {
      triggerSpinIfChosen(
        "spin",
        (data.pin as string) || sessionPin,
        (data.fastest_team as string) || null,
        restoredSpinTarget,
        restoredSpinNonce,
      );
    }

    // If a timer was actively running when the refresh happened, resume the
    // countdown from elapsed wall-clock time instead of either losing it
    // entirely or showing a frozen stale number.
    if (restoredPhase === "timer" && data.timer_started_at && data.timer_duration) {
      const elapsed = (Date.now() - new Date(data.timer_started_at as string).getTime()) / 1000;
      const remaining = Math.max(0, Math.ceil((data.timer_duration as number) - elapsed));
      setTimeLeft(remaining);
      if (remaining > 0) {
        if (timerRef.current) clearInterval(timerRef.current);
        timerRef.current = setInterval(() => {
          setTimeLeft(prev => {
            if (prev <= 1) { if (timerRef.current) clearInterval(timerRef.current); stopTickAudio(); return 0; }
            return prev - 1;
          });
        }, PLATFORM_CONFIG.timers.tickMilliseconds);
      }
    }
  }

  useEffect(() => {
    if (hostPhase !== "hot_seat" || hotSeatStatus !== "claimed" || !hotSeatAnswerStartedAt) return;
    const updateRemaining = () => {
      const elapsed = (Date.now() - new Date(hotSeatAnswerStartedAt).getTime()) / 1000;
      setTimeLeft(Math.max(0, Math.ceil(hotSeatAnswerDuration - elapsed)));
    };
    const interval = setInterval(updateRemaining, PLATFORM_CONFIG.timers.tickMilliseconds);
    return () => clearInterval(interval);
  }, [hostPhase, hotSeatStatus, hotSeatAnswerStartedAt, hotSeatAnswerDuration]);

  // Handsets can only lock in answers while the session is 'active'
  // (enforced by the check_answer_window DB trigger). Entering the live
  // controller via "Open live quiz" or a refresh skipped Start Quiz and
  // left the session 'waiting', so every answer was rejected.
  async function activateWaitingSession(id: string, status: unknown) {
    if (status !== "waiting") return;
    const supabase = createSupabaseBrowserClient();
    const { error } = await supabase.from("sessions").update({ status: "active" }).eq("id", id).eq("status", "waiting");
    if (error) showToast(`Could not open this session for answers (${error.message}). Press Start Quiz on the session screen.`, "error", 8000);
  }

  async function connectWithPin(p: string) {
    const supabase = createSupabaseBrowserClient();
    const { data } = await supabase.from("sessions").select("*").eq("pin", p.trim()).single();
    if (!data) return;
    setSessionPin(p.trim());
    setShowScoreboard(!!data.show_scoreboard_on_display);
    setShowScoreboardOnHandsets(!!data.show_scoreboard);
    setSessionId(data.id); sessionIdRef.current = data.id;
    void activateWaitingSession(data.id, data.status);
    setConnectedAt(data.created_at ? new Date(data.created_at as string).getTime() : diagnosticTimestamp());
    setSessionEventName((data.event_name as string) || null);
    setSessionQuizPlan((data.quiz_plan_name as string) || null);
    await loadRounds(data.id);
    setVenueName(data.venue_name || null);
    setVenueLogoUrl(data.venue_logo_url || null);
    setConnected(true);
    loadTeams(p.trim());
    loadAnswers(p.trim(), (data.current_question_index as number) || 0);
    loadUnoCards(p.trim());
    loadScores(p.trim());
    subscribeToUpdates(p.trim());
    restoreSessionState(data);
  }

  async function connectToSession() {
    if (!pinInput.trim()) return;
    const supabase = createSupabaseBrowserClient();
    const { data } = await supabase.from("sessions").select("*").eq("pin", pinInput.trim()).single();
    if (!data) { showToast("Session not found!", "error"); return; }
    setSessionPin(pinInput.trim());
    setShowScoreboard(!!data.show_scoreboard_on_display);
    setShowScoreboardOnHandsets(!!data.show_scoreboard);
    setSessionId(data.id); sessionIdRef.current = data.id;
    void activateWaitingSession(data.id, data.status);
    setConnectedAt(data.created_at ? new Date(data.created_at as string).getTime() : diagnosticTimestamp());
    setSessionEventName((data.event_name as string) || null);
    setSessionQuizPlan((data.quiz_plan_name as string) || null);
    await loadRounds(data.id);
    setVenueName(data.venue_name || null);
    setVenueLogoUrl(data.venue_logo_url || null);
    setConnected(true);
    loadTeams(pinInput.trim());
    loadAnswers(pinInput.trim(), (data.current_question_index as number) || 0);
    loadUnoCards(pinInput.trim());
    loadScores(pinInput.trim());
    subscribeToUpdates(pinInput.trim());
    restoreSessionState(data);
  }

  async function loadTeams(pin: string) {
    const supabase = createSupabaseBrowserClient();
    const { data } = await supabase.from("teams").select("*").eq("session_pin", pin).order("created_at", { ascending: true });
    if (data) {
      setTeams(data);
      if (data.length > 0) ensureScores(pin, data);
    }
  }

  // Renames a team mid-quiz. team_name is the join key used across teams,
  // scores, answers, and uno_cards (all also scoped by session_pin, since
  // the same team name can exist in different live sessions) - so a rename
  // has to be cascaded to all four tables in one go, or the team would
  // silently lose its score/answer history/power-card history the moment
  // any of those tables next got read back keyed on the old name.
  async function renameTeam(oldName: string) {
    if (!sessionPin) return;
    // The team's own handset (components/PlayerQuizScreen.tsx) is handed
    // teamName once, as a prop set at join time, and reuses that same
    // value for every answer submission and retry for the rest of the
    // session - it has no live subscription that would pick up a
    // server-side rename. So renaming here updates every past record
    // (teams/scores/answers/uno_cards) but can't reach that team's phone;
    // it will keep submitting under the OLD name until it's refreshed,
    // which would then not match this new name when scoring reads answers
    // back by team_name. Warned here rather than silently risking a team's
    // answers going unscored mid-round.
    const entered = await promptDialog(
      `Rename "${oldName}" to: (their handset won't see the new name until they refresh the join page - safest between rounds, or tell them to refresh right after)`,
      oldName,
      { title: "Rename team", confirmLabel: "Rename" }
    );
    if (entered === null) return;
    const newName = entered.trim();
    if (!newName) { showToast("Team name can't be empty.", "error", 4000); return; }
    if (newName === oldName) return;
    if (teams.some(t => t.team_name.trim().toLowerCase() === newName.toLowerCase() && t.team_name !== oldName)) {
      showToast(`"${newName}" is already in use by another team in this session.`, "error", 5000);
      return;
    }
    const supabase = createSupabaseBrowserClient();
    const { error: teamsErr } = await supabase.from("teams").update({ team_name: newName }).eq("session_pin", sessionPin).eq("team_name", oldName);
    if (teamsErr) { showToast("Could not rename the team: " + teamsErr.message, "error", 6000); return; }
    const [scoresRes, answersRes, unoRes] = await Promise.all([
      supabase.from("scores").update({ team_name: newName }).eq("session_pin", sessionPin).eq("team_name", oldName),
      supabase.from("answers").update({ team_name: newName }).eq("session_pin", sessionPin).eq("team_name", oldName),
      supabase.from("uno_cards").update({ team_name: newName }).eq("session_pin", sessionPin).eq("team_name", oldName),
    ]);
    const followUpError = scoresRes.error || answersRes.error || unoRes.error;
    if (followUpError) {
      showToast("Team renamed, but some history (scores/answers/power cards) may still reference the old name: " + followUpError.message, "error", 8000);
    } else {
      showToast(`Renamed to "${newName}".`, "success", 3500);
    }
    setStatsTeam(newName);
    await Promise.all([loadTeams(sessionPin), loadScores(sessionPin), loadAnswers(sessionPin, qIdx), loadUnoCards(sessionPin)]);
  }

  // answers.question_index resets to 0 every round, so filtering by index alone
  // returns rows from ALL rounds at that index. Scope to the CURRENT round by
  // only accepting answers submitted at/after this round started. Used by every
  // host answer read so the host, scoring, and "fastest" all see the same
  // current-round-only set.
  function scopedAnswersQuery(pin: string, idx: number) {
    const supabase = createSupabaseBrowserClient();
    let q = supabase.from("answers").select("*").eq("session_pin", pin).eq("question_index", idx)
      .or(`round_number.eq.${roundNumber},round_number.is.null`);
    if (roundStartedRef.current) q = q.gte("submitted_at", new Date(roundStartedRef.current).toISOString());
    return q.order("submitted_at", { ascending: true });
  }
  async function loadAnswers(pin: string, idx: number) {
    const { data } = await scopedAnswersQuery(pin, idx);
    if (data) setAnswers(data);
  }
  // Safety-net polling in case a realtime answer INSERT event is missed.
  // Previously skipped the "timer" phase entirely - the exact window when the
  // countdown is running and players are actively submitting, which is almost
  // certainly the real cause of "can't see player answers consistently" on the
  // host screen, since the poll only ever ran before the timer started or after
  // it had already ended.
  useEffect(() => {
    if (!sessionPin || !["question", "timer", "hot_seat", "answer"].includes(hostPhase)) return;
    const interval = setInterval(() => { loadAnswers(sessionPin, qIdx); }, PLATFORM_CONFIG.polling.hostAnswerSafetyMilliseconds);
    return () => clearInterval(interval);
  }, [sessionPin, qIdx, hostPhase]);

  async function loadUnoCards(pin?: string) {
    const supabase = createSupabaseBrowserClient();
    let q = supabase.from("uno_cards").select("*").order("played_at", { ascending: false });
    if (pin) q = (q as any).eq("session_pin", pin);
    const { data } = await q;
    if (data) setUnoCards(data);
  }

  const scoreRefreshQueue = useRef(createRefreshQueue());
  async function loadScores(pin: string) {
    return scoreRefreshQueue.current(async () => {
    const started = performance.now();
    hostPerformance.scoreReads++;
    hostPerformance.scorePending++;
    const supabase = createSupabaseBrowserClient();
    try {
      const data = await getScoresSvc(supabase, pin);
      setScores(data);
    } catch (error) {
      console.error("Could not refresh host scores:", error);
      hostPerformance.scoreErrors++;
      showToast("Could not refresh scores. Keeping the last confirmed totals.", "error", 7000);
    } finally {
      hostPerformance.scorePending--;
      hostPerformance.scoreLastMs = Math.round(performance.now() - started);
    }
    });
  }

  async function ensureScores(pin: string, teamList: Team[]) {
    const supabase = createSupabaseBrowserClient();
    const result = await initTeamScores(supabase, pin, teamList.map(team => team.team_name));
    if (result.error) {
      showToast("Could not initialise team scores. Check the connection and retry.", "error", 7000);
      return;
    }
    if (result.scoreboardSyncError) {
      showToast("Teams were initialised, but the leaderboard did not refresh. Retry before scoring.", "warning", 7000);
      return;
    }
    if (result.scores) setScores(result.scores);
  }

  // Codex #12/#10: the actual matching logic now lives in
  // lib/quiz/answerScoring.ts, shared with the player handset
  // (components/PlayerQuizScreen.tsx) so the "did this team get it right"
  // verdict shown to players can never disagree with what autoScore below
  // actually used to award points. These wrappers just keep every call site
  // in this file unchanged.
  function getCorrectAnswerText(q: Question): string {
    return sharedGetCorrectAnswerText(q);
  }
  function isAnswerCorrect(ans: Answer, q: Question): boolean {
    return sharedIsAnswerCorrect(ans, q);
  }

  async function autoScore(teamList: Team[], q: Question, currentAnswers: Answer[]) {
    if (!sessionPin) return;
    setScoringError(null);
    lastDeltasRef.current = {};
    const supabase = createSupabaseBrowserClient();
    const failedTeams: string[] = [];
    let scoreboardSyncFailed = false;
    // The handset records the round number with the Boost play. Use that as
    // the primary scope so a team that taps Boost on the Round 1 waiting
    // screen (just before the host starts the round) still receives it. The
    // timestamp fallback keeps older rows without round_number compatible.
    const hasBoost = (teamName: string) => unoCards.some(c => sameTeam(c.team_name, teamName) && c.card_type === "x2" && (c.round_number === roundNumber || (c.round_number == null && new Date(c.played_at).getTime() >= roundStartedRef.current)));
    // If a network retry ever creates more than one answer row for the same
    // team+question, always treat the most recently submitted one as authoritative -
    // picking whichever row happened to come first in array order could silently
    // score against a stale/earlier answer while a different part of the app (e.g.
    // "fastest correct" determination) looked at a different row, disagreeing with
    // each other for no visible reason.
    function getLatestAnswer(teamName: string): Answer | undefined {
      return sharedLatestAnswerForTeam(currentAnswers, teamName);
    }

    // Determine rank order of correct answers (by submission time) for rank-based bonus:
    // 1st correct = full bonus, 2nd = bonus-1, 3rd = bonus-2, etc., floored at 0.
    const correctEntries = teamList
      .map(team => {
        const ans = getLatestAnswer(team.team_name);
        if (!ans) return null;
        return isAnswerCorrect(ans, q) ? { teamName: team.team_name, submittedAt: new Date(ans.submitted_at).getTime() } : null;
      })
      .filter((e): e is { teamName: string; submittedAt: number } => e !== null)
      .sort((a, b) => a.submittedAt - b.submittedAt);

    const rankBonus: Record<string, number> = {};
    const selectedIsFinalRound = rounds.length > 0 && selectedRound?.position === rounds[rounds.length - 1]?.position;
    correctEntries.forEach((entry, idx) => {
      const availableBonus = q.question_type === "multi_tap" ? 4 : timeBonus;
      rankBonus[entry.teamName] = isCountryQuestion(q) || selectedRound?.round_type === "hot_seat"
        ? 0
        : speedBonusForRank(idx, availableBonus, selectedIsFinalRound, finalBonusMode);
    });
    // Record whoever actually ranked #1 here - this IS the fastest-correct
    // determination that decides the bonus points above, so it's also the
    // only correct source for the celebration badge/song (see the comment on
    // scoredFastestTeamRef's declaration).
    scoredFastestTeamRef.current = correctEntries[0]?.teamName || null;

    // Wipeout Mode: the host has confirmed this is a WHOLE-QUESTION wipe, not
    // a per-team one - if ANY team taps even one wrong option, NO team scores
    // anything for this question, not just the team that tapped wrong.
    // Previously each team's wipeout was judged only against its OWN taps, so
    // one team's mistake left every other team's points untouched - that's
    // the exact bug being fixed here. Computed once, up front, from every
    // team's latest answer, so every team in the loop below is judged by the
    // same single determination.
    // Nearest Wins: no fixed right/wrong, every team's numeric guess is ranked
    // against every other team's, by distance from the correct number. Only
    // the closest valid guess(es) score.
    //
    // Host-reported bug: two teams guessed the identical closest number
    // (same distance from the correct answer) and only the one who happened
    // to submit first was awarded the points, with the other getting 0 -
    // "in this instance each team should share the points". A genuine tie
    // on distance is a tie, full stop; whoever typed faster isn't a more
    // correct guess. So every team tied at the minimum distance now shares
    // the round's points evenly between them, instead of the old
    // submission-time tiebreak awarding the lot to just one.
    const teamNames = new Set(teamList.map(team => team.team_name.trim().toLowerCase()));
    const nwEntries = q.question_type === "nearest_wins"
      ? rankNearestWins(currentAnswers.filter(answer => teamNames.has(answer.team_name.trim().toLowerCase())), q)
          .map(entry => ({
            ...entry,
            teamName: teamList.find(team => sameTeam(team.team_name, entry.teamName))?.team_name ?? entry.teamName,
          }))
      : [];
    const nwWinningDistance = nwEntries[0]?.distance;
    const nwWinners = nwWinningDistance === undefined ? [] : nwEntries.filter(e => e.distance === nwWinningDistance);
    if (q.question_type === "nearest_wins") {
      // The closest guess is this question's "winner" - reuse the same
      // celebration/badge slot the speed bonus uses for every other type.
      // On a tie, credit the one who actually submitted first for the
      // badge/song (nwEntries is still sorted submittedAt-first within a
      // tied distance) - only the points are shared, not the celebration.
      scoredFastestTeamRef.current = nwEntries[0]?.teamName || null;
    }

    const anyTeamWipedOutThisQuestion = q.question_type === "multi_tap" && wipeoutMode && qIdx >= 5 && teamList.some(team => {
      const ans = getLatestAnswer(team.team_name);
      if (!ans) return false;
      const correctKeys = (q.correct_answer||"").split(",").map(s=>s.trim().toLowerCase()).filter(Boolean);
      const tappedKeys = (ans.answer_text||"").split(",").map(s=>s.trim().toLowerCase()).filter(Boolean);
      return tappedKeys.some(k => !correctKeys.includes(k));
    });

    for (const team of teamList) {
      const ans = getLatestAnswer(team.team_name);
      if (!ans) continue;
      if (isCountryQuestion(q)) {
        const correct = isAnswerCorrect(ans, q);
        const delta = countryAnswerPoints(ans, q);
        lastDeltasRef.current[team.team_name] = delta;
        if (!delta) continue;
        const result = await applyScoreDelta(supabase, sessionPin, team.team_name, delta, { eventKey: `autoscore:${sessionPin}:r${roundNumber}:${qIdx}:${team.team_name}:country`, isCorrect: correct, syncScoreboard: false });
        if (result.error) failedTeams.push(team.team_name);
        if (result.scoreboardSyncError) scoreboardSyncFailed = true;
        continue;
      }
      if (q.question_type === "nearest_wins") {
        const isWinner = nwWinners.some(e => e.teamName === team.team_name);
        if (!isWinner) {
          if (nwEntries.some(e => e.teamName === team.team_name)) lastDeltasRef.current[team.team_name] = 0;
          continue; // no numeric guess submitted, or not tied for closest - scores nothing
        }
        // Shared evenly across every team tied at the winning distance - see
        // the comment above nwWinners for why a genuine distance-tie splits
        // the points instead of going entirely to whoever typed fastest.
        const nwDelta = Math.round((pointsPerQ / nwWinners.length) * (hasBoost(team.team_name) ? 2 : 1));
        lastDeltasRef.current[team.team_name] = nwDelta;
        if (nwDelta === 0) continue;
        const nwResult = await applyScoreDelta(supabase, sessionPin, team.team_name, nwDelta, { eventKey: `autoscore:${sessionPin}:r${roundNumber}:${qIdx}:${team.team_name}:nearestwins`, isFastest: team.team_name === scoredFastestTeamRef.current, syncScoreboard: false });
        if (nwResult.error) failedTeams.push(team.team_name);
        if (nwResult.scoreboardSyncError) scoreboardSyncFailed = true;
        if (nwResult.scoreboardSyncError) console.error(`autoScore (nearest wins, ${team.team_name}): score updated but scoreboard_data sync failed:`, nwResult.scoreboardSyncError);
        continue;
      }
      if (q.question_type === "multi_tap") {
        const mtDelta = calculateMultiTapScore(ans, q, {
          timeBonus: rankBonus[team.team_name] ?? 0,
          boosted: hasBoost(team.team_name),
          wipedOut: anyTeamWipedOutThisQuestion,
        }).totalPoints;
        lastDeltasRef.current[team.team_name] = mtDelta;
        if (mtDelta === 0) continue;
        const mtResult = await applyScoreDelta(supabase, sessionPin, team.team_name, mtDelta, { eventKey: `autoscore:${sessionPin}:r${roundNumber}:${qIdx}:${team.team_name}:multitap`, isCorrect: isAnswerCorrect(ans, q), isFastest: team.team_name === scoredFastestTeamRef.current, syncScoreboard: false });
        if (mtResult.error) failedTeams.push(team.team_name);
        if (mtResult.scoreboardSyncError) scoreboardSyncFailed = true;
        if (mtResult.scoreboardSyncError) console.error(`autoScore (multi tap, ${team.team_name}): score updated but scoreboard_data sync failed:`, mtResult.scoreboardSyncError);
        continue;
      }
      const isCorrect = isAnswerCorrect(ans, q);
      const isWrong = !isCorrect && ans.answer_text.trim() !== "";
      if (!isCorrect && !(isWrong && dangerZone)) continue;
      const timeBonusPts = rankBonus[team.team_name] ?? 0;
      const basePts = isCorrect ? pointsPerQ : 0;
      const penalty = isWrong && dangerZone && selectedRound?.round_type !== "hot_seat" ? -dangerPenalty : 0;
      const delta = (basePts + timeBonusPts) * (hasBoost(team.team_name) ? 2 : 1) + penalty;
      lastDeltasRef.current[team.team_name] = delta;
      if (delta === 0) continue;
      const scoreResult = await applyScoreDelta(supabase, sessionPin, team.team_name, delta, { eventKey: `autoscore:${sessionPin}:r${roundNumber}:${qIdx}:${team.team_name}`, isCorrect, isFastest: team.team_name === scoredFastestTeamRef.current, syncScoreboard: false });
      if (scoreResult.error) failedTeams.push(team.team_name);
      if (scoreResult.scoreboardSyncError) scoreboardSyncFailed = true;
      if (scoreResult.scoreboardSyncError) console.error(`autoScore (${team.team_name}): score updated but scoreboard_data sync failed:`, scoreResult.scoreboardSyncError);
    }
    // Always finish with one authoritative refresh. On an idempotent retry
    // every score event may correctly return applied:false, so relying only
    // on per-write refreshes would leave a previously failed read-cache sync
    // with no route to recovery.
    const finalSync = await syncScoreboardData(supabase, sessionPin);
    scoreboardSyncFailed = Boolean(finalSync.error);
    await loadScores(sessionPin);
    if (failedTeams.length > 0) {
      const message = `Score NOT saved for ${failedTeams.join(", ")}. Retry scoring before continuing.`;
      setScoringError(message);
      showToast(message, "error", 10000);
      return;
    }
    if (scoreboardSyncFailed) {
      const message = "Scores were saved, but the display and handsets may show old totals. Retry scoreboard sync before continuing.";
      setScoringError(message);
      showToast(message, "warning", 10000);
    }
  }

  async function retryAutomaticScoring() {
    if (!currentQ || !sessionPin) return;
    if (scoringInProgressRef.current) return;
    scoringInProgressRef.current = true;
    setScoringInProgress(true);
    const { data, error } = await scopedAnswersQuery(sessionPin, qIdx);
    if (error) {
      showToast("Could not reload answers. Check the connection and retry.", "error", 7000);
      scoringInProgressRef.current = false;
      setScoringInProgress(false);
      return;
    }
    try {
      await autoScore(teams, currentQ, data ?? answers);
    } finally {
      scoringInProgressRef.current = false;
      setScoringInProgress(false);
    }
  }

  async function adjustScore(teamName: string, delta: number) {
    if (!sessionPin || isNaN(delta) || delta === 0) return;
    if (adjustmentBusyRef.current) return;
    const pending = pendingAdjustmentRef.current;
    if (pending && (pending.pin !== sessionPin || pending.team !== teamName || pending.delta !== delta)) {
      showToast(`Resolve the pending ${pending.delta}-point adjustment for ${pending.team} before making another adjustment.`, "error", 10000);
      return;
    }
    const operation = pending || { pin: sessionPin, team: teamName, delta, eventKey: `manual:${sessionPin}:${crypto.randomUUID()}` };
    pendingAdjustmentRef.current = operation;
    setPendingAdjustment(operation);
    savePendingManualAdjustment(window.sessionStorage, operation);
    adjustmentBusyRef.current = true;
    const supabase = createSupabaseBrowserClient();
    try {
    const result = await applyScoreDelta(supabase, sessionPin, teamName, delta, { eventKey: operation.eventKey });
    if (result.error) {
      showToast(`Score change for ${teamName} is unconfirmed. Retry the same adjustment in this tab; do not reload or enter a replacement adjustment.`, "error", 10000);
      return;
    }
    const syncError = result.applied ? result.scoreboardSyncError : (await syncScoreboardData(supabase, sessionPin)).error;
    if (syncError) {
      showToast(`Score for ${teamName} was processed, but the scoreboard failed to refresh. Retry this same adjustment to refresh it without adding points again.`, "warning", 10000);
      return;
    }
    pendingAdjustmentRef.current = null;
    setPendingAdjustment(null);
    clearPendingManualAdjustment(window.sessionStorage);
    loadScores(sessionPin);
    setAdjustTeam(null);
    setAdjustAmount("");
    } catch {
      showToast("Score change is unconfirmed. Retry the same adjustment in this tab; do not reload or enter a replacement adjustment.", "error", 10000);
    } finally {
      adjustmentBusyRef.current = false;
    }
  }

  async function resetRoundPoints() {
    if (!sessionPin) return;
    const supabase = createSupabaseBrowserClient();
    const result = await resetRoundPointsSvc(supabase, sessionPin);
    if (result.scoreboardSyncError) console.error("resetRoundPoints: round points reset but scoreboard_data sync failed:", result.scoreboardSyncError);
    loadScores(sessionPin);
  }

  async function setAudienceLeaderboard(target: 'display' | 'handsets', visible: boolean) {
    if (!sessionId || (visible && selectedRound?.hide_leaderboard)) return;
    const supabase = createSupabaseBrowserClient();
    const { data, error } = await supabase.from("sessions")
      .update(leaderboardVisibilityUpdate(target, visible)).eq("id", sessionId).select("id");
    if (error || !data?.length) {
      showToast("Could not change leaderboard visibility: " + (error?.message || "No session update confirmed"), "error");
      return;
    }
    if (target === 'display') setShowScoreboard(visible);
    else setShowScoreboardOnHandsets(visible);
  }

  async function pushScoreboardToScreen() {
    if (!sessionId) return;
    if (selectedRound?.hide_leaderboard) return;
    // scoreboard_data is kept fresh by the score service after every score
    // mutation - no need to recompute or embed it here, just toggle visibility.
    await setAudienceLeaderboard('display', true);
  }

  async function hideScoreboard() {
    if (!sessionId) return;
    await setAudienceLeaderboard('display', false);
  }

  async function pushScoreboardToHandsets() {
    if (!sessionId) return;
    if (selectedRound?.hide_leaderboard) return;
    // scoreboard_data is kept fresh by the score service after every score
    // mutation - no need to recompute or embed it here, just toggle visibility.
    await setAudienceLeaderboard('handsets', true);
  }

  async function hideScoreboardFromHandsets() {
    if (!sessionId) return;
    await setAudienceLeaderboard('handsets', false);
  }

  async function doEndOfQuiz() {
    if (!sessionId) { showToast("Not connected to a session - cannot end quiz.", "error"); return; }
    quizEndRevealedRef.current = 0;
    const supabase = createSupabaseBrowserClient();
    // "End quiz" needs to do two different things depending on where the
    // show already is: if it hasn't reached the leaderboard reveal yet,
    // trigger that phase first (unchanged from before). But if it's
    // clicked again once already on the reveal screen, that used to be a
    // silent no-op - phase was already "quiz_end" so nothing visibly
    // changed, even though the button says "End quiz" and just asked for
    // confirmation. Now a second click (or first click while already on
    // the reveal) actually closes the session out - same status:"finished"
    // + event completion the Session Prep page's own End Quiz does - so
    // this one button reliably finishes the night regardless of phase.
    if (hostPhase === "quiz_end") {
      const { data: sessionRow } = await supabase.from("sessions").select("event_id").eq("id", sessionId).maybeSingle();
      const { error } = await supabase.from("sessions").update({ status: "finished" }).eq("id", sessionId);
      if (error) {
        console.error("Closing session failed:", error);
        showToast("Failed to close the session: " + error.message, "error", 7000);
        return;
      }
      if (sessionRow?.event_id) {
        await supabase.from("events").update({ status: "completed", updated_at: new Date().toISOString() }).eq("id", sessionRow.event_id);
      }
      showToast("Session closed. It'll now show up under Reports as completed.", "success");
      // Was an alert() before - navigation only happened once the host
      // dismissed the blocking dialog, which guaranteed they saw the
      // message. A brief delay here keeps that same guarantee with the
      // non-blocking toast instead of navigating away before it's visible.
      setTimeout(() => { window.location.href = "/host/session"; }, 1200);
      return;
    }
    // Publish one fresh authoritative snapshot before changing phase. The
    // display builds the finale from sessions.scoreboard_data; relying on the
    // last mutation's cache left the reveal empty when a preceding sync had
    // failed or a late team had only just joined.
    const scoreboard = await syncScoreboardData(supabase, sessionPin);
    if (scoreboard.error) {
      showToast("Final scores could not be confirmed. Retry End Quiz before starting the reveal.", "error", 10000);
      return;
    }
    setScores(scoreboard.scores);
    const { data, error } = await supabase.from("sessions").update({
      phase: "quiz_end",
      quiz_end_revealed_count: 0,
      quiz_end_trophy_visible: false,
      allow_power_cards: false,
      show_scoreboard: false,
      show_scoreboard_on_display: false,
    }).eq("id", sessionId).select();
    if (error) {
      console.error("doEndOfQuiz failed:", error);
      showToast("Failed to end quiz: " + error.message, "error", 7000);
      return;
    }
    if (!data || data.length === 0) {
      console.error("doEndOfQuiz matched zero rows for sessionId:", sessionId);
      showToast("End Quiz didn't update - the session link may be stale. Try refreshing the host page.", "error", 7000);
      return;
    }
    setShowScoreboard(false);
    setShowScoreboardOnHandsets(false);
    hostPhaseRef.current = "quiz_end";
    setHostPhase("quiz_end");
  }
  // Shared by the main header's own End quiz button AND every full-screen
  // round overlay (Hard Deck, Pursuit) via MissionControlTopBar, so a host
  // never loses access to ending the quiz just because a mini-game is
  // running - see that component's own comment for the fuller context.
  async function endQuizWithConfirm() {
    const closing = hostPhase === "quiz_end";
    if (await confirmDialog(closing ? "Close this session for good? It'll be marked completed in Reports and cannot be reopened." : "End the quiz for everyone? This closes the live session and cannot be undone.", { tone: "destructive", confirmLabel: closing ? "Close Session" : "End Quiz" })) doEndOfQuiz();
  }
  async function doBuildReel() {
    if (!sessionPin || buildingReel) return;
    setBuildingReel(true);
    setReelProgress(0);
    setReelError(null);
    try {
      const supabase = createSupabaseBrowserClient();
      const { data: approved, error: fetchError } = await supabase.from("session_photos").select("photo_url").eq("session_pin", sessionPin).eq("approved", true).order("created_at", { ascending: true });
      if (fetchError) throw fetchError;
      if (!approved || approved.length === 0) throw new Error("No approved photos yet - approve some in the Photos panel first.");
      const { buildAndDownloadReel } = await import("@/lib/reel/buildReel");
      const result = await buildAndDownloadReel({
        photos: approved.map(row => ({ url: row.photo_url as string })),
        venueName,
        venueLogoUrl,
        onProgress: setReelProgress,
      });
      if (venueLogoUrl && !result.venueLogoIncluded) {
        setReelError("Reel downloaded, but the venue logo couldn't be loaded for the closing card - it's still in the file.");
      }
      setReelTip(`This one used the "${result.variantName}" look. For even more variety: ${result.capcutTip}`);
    } catch (err) {
      setReelError(err instanceof Error ? err.message : "Could not build the reel");
    } finally {
      setBuildingReel(false);
    }
  }

  async function doRevealNextTeam() {
    if (!sessionId || !sessionPin) return;
    const supabase = createSupabaseBrowserClient();
    let finalScores: Score[];
    try {
      finalScores = await getScoresSvc(supabase, sessionPin);
    } catch {
      showToast("Could not verify the final scores. Check the connection and retry the reveal.", "error", 8000);
      return;
    }
    setScores(finalScores);
    const total = finalScores.length;
    if (total === 0) {
      showToast("There are no confirmed team scores to reveal.", "warning", 6000);
      return;
    }
    const nextCount = Math.min(quizEndRevealedRef.current + 1, total);
    const { data, error } = await supabase.from("sessions").update({ quiz_end_revealed_count: nextCount, scoreboard_data: finalScores, quiz_end_trophy_visible: nextCount >= total }).eq("id", sessionId).select("id");
    if (error || !data?.length) {
      showToast("That result was not sent to the display. Check the connection and retry.", "error", 8000);
      return;
    }
    quizEndRevealedRef.current = nextCount;

  }

  async function revealAllFinalResults() {
    if (!sessionId || !sessionPin) return;
    const supabase = createSupabaseBrowserClient();
    const scoreboard = await syncScoreboardData(supabase, sessionPin);
    if (scoreboard.error || scoreboard.scores.length === 0) {
      showToast("Final scores could not be confirmed. Check the connection and retry.", "error", 9000);
      return;
    }
    const total = scoreboard.scores.length;
    const { data, error } = await supabase.from("sessions").update({
      phase: "quiz_end",
      quiz_end_revealed_count: total,
      quiz_end_trophy_visible: true,
      allow_power_cards: false,
      show_scoreboard: false,
      show_scoreboard_on_display: false,
    }).eq("id", sessionId).select("id");
    if (error || !data?.length) {
      showToast("Final results were not sent to the display. Check the connection and retry.", "error", 9000);
      return;
    }
    quizEndRevealedRef.current = total;
    setScores(scoreboard.scores);
    setShowScoreboard(false);
    setShowScoreboardOnHandsets(false);
    hostPhaseRef.current = "quiz_end";
    setHostPhase("quiz_end");
  }

  // teamNameOverride: the spin payout used to read ONLY fastestTeamRef.current
  // at the moment this fires - but that ref gets reset to null the instant the
  // host previews the next question (doPreviewQuestion/doStartRound), which can
  // easily happen before a slow-to-respond player actually taps "Spin" on their
  // handset. The visual spin (Display's SlotReels) doesn't depend on this ref at
  // all, so the spin still played out and showed a result (e.g. "-20 Points")
  // while the actual scoring silently no-op'd underneath with zero error shown -
  // exactly the "spin didn't deduct any points" report. Passing the team name
  // straight from the same sessions-row payload that carries spin_choice (which
  // is NOT cleared by advancing to the next question) means the payout no
  // longer depends on that fragile, easily-stale local ref.
  function triggerSpinIfChosen(
    choice: string | null,
    pin: string,
    teamNameOverride?: string | null,
    existingTargetIdx?: number | null,
    existingNonce?: number | null,
  ) {
    if (choice === "spin" && !spinTriggeredRef.current) {
      const payoutTeam = teamNameOverride ?? fastestTeamRef.current;
      spinTriggeredRef.current = true;
      // A reconnect during a spin must resume the exact outcome already stored
      // on the session. Generating a fresh target here would let the Display
      // show one result while scoring another.
      const hasStoredIdentity = Number.isInteger(existingTargetIdx) && existingTargetIdx! >= 0 && existingTargetIdx! < SLOT_SEGS.length && Number.isInteger(existingNonce);
      const winIdx = hasStoredIdentity ? existingTargetIdx! : Math.floor(Math.random() * SLOT_SEGS.length);
      const nonce = hasStoredIdentity ? existingNonce! : Date.now() % 1000000; // Keep within integer column range
      // Set host-local state directly here rather than waiting on the realtime
      // subscription's echo of this same write - the 1500ms safety poll only
      // ever re-fetches the spin_choice column, so if the realtime UPDATE event
      // carrying spin_target_idx/spin_nonce is ever dropped or delayed, the
      // host's own compact SlotReels preview would otherwise never receive a
      // non-null targetIdx and would silently never animate.
      setSpinTargetIdx(winIdx);
      setSpinNonce(nonce);
      setSpinFeedback(null);
      // Host animation is now triggered by the subscription echo of the DB write below,
      // same source as display and handset - achieving visual synchronisation.
      // Use pin (already verified above) rather than sessionId, which can be a stale
      // closure value if this listener was set up before sessionId finished loading -
      // that stale value was silently breaking the spin_to_win transition.
      // Use sessionIdRef.current (.eq("id")) not .eq("pin") - matches Hard Deck
      // and every other host function. .eq("pin") in a closure was silently
      // updating 0 rows, so only the host (using local state) saw the spin.
      const sid = sessionIdRef.current || sessionId;
      if (!sid) {
        console.error("triggerSpinIfChosen: no session ID available");
        setSpinFeedback({ ok: false, message: "Spin could not start: the session is not connected. Reconnect the host before continuing." });
        return;
      }
      if (!hasStoredIdentity) {
        createSupabaseBrowserClient().from("sessions")
          .update({ phase: "spin_to_win", spin_target_idx: winIdx, spin_nonce: nonce })
          .eq("id", sid)
          .then(({ error }) => {
            if (error) {
              console.error("Failed to write spin_to_win phase:", error);
              setSpinFeedback({ ok: false, message: "Spin could not start on the display. Check the connection and retry." });
            }
          });
      }
      // Previously scored the instant the spin was triggered - the reel
      // animation (SlotReels: 3 reels landing over ~8.2s, then a ~2s "rebel
      // reel" correction and pause) takes about 11.4s to settle, so the
      // leaderboard/handset totals were updating up to 10 seconds before the
      // room could actually see the result, spoiling it. Delayed to land
      // together with the animation instead of ahead of it.
      if (payoutTeam) setTimeout(async () => {
        const confirmed = await applySpinResult(winIdx, payoutTeam, nonce, pin);
        // Keep the stored target, nonce and team intact when scoring is
        // unconfirmed. A reconnect or the host retry control can then safely
        // repeat the same idempotent payout instead of losing the result.
        if (confirmed) setTimeout(() => finalizeSpinSession(pin), 9800);
      }, SLOT_REVEAL_MS);
      else {
        console.error("triggerSpinIfChosen: no fastest-team name available (ref cleared and no override passed) - spin payout skipped.");
        setSpinFeedback({ ok: false, message: "Spin points were not awarded: no winning team was identified. Check the team's score before continuing." });
      }
    }
  }

  async function finalizeSpinSession(pin: string): Promise<boolean> {
    const finalSid = sessionIdRef.current || sessionId;
    if (!finalSid) return false;
    const { error } = await createSupabaseBrowserClient().from("sessions")
      .update({ phase: "celebration", spin_offered: false, spin_choice: null, spin_nonce: null, spin_target_idx: null })
      .eq("id", finalSid)
      .eq("pin", pin)
      .eq("phase", "spin_to_win");
    if (error) {
      console.error("SESSION UPDATE FAILED [finalizeSpinSession]:", error);
      setSpinFeedback({ ok: false, message: "Points are confirmed, but the display could not leave the spin screen. Retry to reconnect it safely." });
      return false;
    }
    setSpinOffered(false);
    setSpinChoice(null);
    setSpinTargetIdx(null);
    setSpinNonce(null);
    return true;
  }

  function subscribeToUpdates(pin: string) {
    const supabase = createSupabaseBrowserClient();
    if (hostChannelRef.current) hostChannelRef.current.unsubscribe();
    setRealtimeStatus("CONNECTING");
    const channel = supabase.channel("quiz-host-" + pin)
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "answers", filter: "session_pin=eq." + pin }, (payload) => {
        const a = payload.new as Answer;
        // Scope strictly to this session AND the current question index. A stale
        // or retried insert for a previous question must never leak into the
        // live `answers` array (it would otherwise be eligible as "fastest
        // correct" even though it belongs to a different question).
        if (a.session_pin === pin && a.question_index === qIdxRef.current && (a.round_number == null || a.round_number === roundNumberRef.current)) {
          setRealtimeLastSync(diagnosticTimestamp());
          setAnswers(prev => prev.some(x => x.id === a.id) ? prev : [...prev, a]);
          createSupabaseBrowserClient().from("sessions")
            .update({ hot_seat_status: "submitted" })
            .eq("pin", pin)
            .eq("phase", "hot_seat")
            .eq("hot_seat_team", a.team_name)
            .then(({ error }) => { if (error) console.error("SESSION UPDATE FAILED [hotSeatSubmitted]:", error); });
        }
      })
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "teams", filter: "session_pin=eq." + pin }, (payload) => {
        const t = payload.new as Team;
        if (t.session_pin === pin) {
          setRealtimeLastSync(diagnosticTimestamp());
          setTeams(prev => [...prev, t]);
          // Create the score row immediately on join, not on first correct answer -
          // otherwise a team that joined after "Initialise Scores" was clicked, or
          // simply hasn't answered correctly yet, was invisible on the leaderboard
          // entirely (it only ever showed teams that already had a scores row).
          initTeamScore(createSupabaseBrowserClient(), pin, t.team_name).then(result => {
            if (result.error) {
              showToast(`${t.team_name} joined, but their score row was not created. Use Initialise Scores before continuing.`, "error", 10000);
            } else if (result.scoreboardSyncError) {
              showToast(`${t.team_name} joined, but the leaderboard did not refresh. Use Initialise Scores before continuing.`, "warning", 10000);
            } else if (result.scores) {
              setScores(result.scores);
            }
          });
        }
      })
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "uno_cards", filter: "session_pin=eq." + pin }, (payload) => {
        const c = payload.new as UnoCard & { session_pin?: string };
        // Scope to this session - the INSERT event is table-wide, so without
        // this check a power card played in a different concurrent session would
        // be appended to this host's list and leaderboard.
        if (c.session_pin && c.session_pin !== pin) return;
        setUnoCards(prev => prev.some(x => x.id === c.id) ? prev : [c, ...prev]);
      })
      .on("postgres_changes", { event: "UPDATE", schema: "public", table: "scores", filter: "session_pin=eq." + pin }, () => {
        hostPerformance.scoreEvents++;
        setRealtimeLastSync(diagnosticTimestamp());
        loadScores(pin);
      })
      .on("postgres_changes", { event: "UPDATE", schema: "public", table: "sessions", filter: "pin=eq." + pin }, (payload) => {
        const s = payload.new as Record<string, unknown>;
        if (s.pin !== pin) return;
        setShowAudioMix(s.audio_mix);
        setShowScoreboard(!!s.show_scoreboard_on_display);
        setShowScoreboardOnHandsets(!!s.show_scoreboard);
        setRealtimeLastSync(diagnosticTimestamp());
        const hotSeat = readHotSeatState(s);
        setHotSeatStatus(hotSeat.status);
        setHotSeatTeam(hotSeat.team);
        setHotSeatLockedTeams(hotSeat.lockedTeams);
        setHotSeatAnswerStartedAt(hotSeat.answerStartedAt);
        setHotSeatAnswerDuration(hotSeat.answerDuration);
        if (hotSeat.status === "claimed" && hotSeat.answerStartedAt) {
          const elapsed = (diagnosticTimestamp() - new Date(hotSeat.answerStartedAt).getTime()) / 1000;
          setTimeLeft(Math.max(0, Math.ceil(hotSeat.answerDuration - elapsed)));
        }
        const choice = (s.spin_choice as string) || null;
        setSpinChoice(choice);
        setSpinTargetIdx((s.spin_target_idx as number) ?? null);
        setSpinNonce((s.spin_nonce as number) ?? null);
        setSpinOffered(!!s.spin_offered);
        triggerSpinIfChosen(
          choice,
          pin,
          (s.fastest_team as string) || null,
          typeof s.spin_target_idx === "number" ? s.spin_target_idx : null,
          typeof s.spin_nonce === "number" ? s.spin_nonce : null,
        );
      })
      .subscribe(status => {
        setRealtimeStatus(status);
        if (status === "SUBSCRIBED") {
          setRealtimeLastReconnect(diagnosticTimestamp());
          if (hadRealtimeDropRef.current) {
            // Coming back from a drop, not the initial subscribe - anything
            // that changed while disconnected (an answer locked in, a card
            // played, a hot seat update) was missed by the stream. Pull full
            // state instead of waiting on the next poll tick.
            hadRealtimeDropRef.current = false;
            diagnosticsResyncSession().catch(() => { /* poll safety-net still covers this */ });
          } else {
            setRealtimeLastSync(diagnosticTimestamp());
          }
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          hadRealtimeDropRef.current = true;
          setRealtimeErrors(value => value + 1);
        }
      });
    hostChannelRef.current = channel;
  }

  useEffect(() => () => { hostChannelRef.current?.unsubscribe(); }, []);

  async function diagnosticsResyncSession() {
    if (!sessionPin) return;
    const supabase = createSupabaseBrowserClient();
    const { data, error } = await supabase.from("sessions").select("*").eq("pin", sessionPin).single();
    if (error || !data) throw error || new Error("Session unavailable");
    await restoreSessionState(data as Record<string, unknown>);
    await Promise.all([loadRounds(data.id), loadTeams(sessionPin), loadAnswers(sessionPin, qIdxRef.current), loadUnoCards(sessionPin), loadScores(sessionPin)]);
    setRealtimeLastSync(diagnosticTimestamp());
  }

  async function diagnosticsRefreshPlayers() {
    if (!sessionPin) return;
    await Promise.all([loadTeams(sessionPin), loadAnswers(sessionPin, qIdxRef.current), loadUnoCards(sessionPin)]);
    setRealtimeLastSync(diagnosticTimestamp());
  }

  function stopTickAudio() {
    if (tickIntervalRef.current) { clearInterval(tickIntervalRef.current); tickIntervalRef.current = null; }
    if (tickAudioRef.current) { try { tickAudioRef.current.close(); } catch {} tickAudioRef.current = null; }
  }

  function startTickAudio(duration: number) {
    stopTickAudio();
    try {
      const ctx = tickAudioRef.current && tickAudioRef.current.state !== "closed" ? tickAudioRef.current : new AudioContext();
      tickAudioRef.current = ctx;
      ctx.resume();
      let tick = 0;
      tickIntervalRef.current = setInterval(() => {
        tick++;
        if (tick > duration) { stopTickAudio(); return; }
        const volume = getShowAudioVolume("timer", 0.3);
        if (volume === 0) return;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain); gain.connect(ctx.destination);
        const progress = tick / duration;
        osc.frequency.value = progress > 0.7 ? 880 : 440;
        gain.gain.setValueAtTime(volume, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.00001, ctx.currentTime + 0.08);
        osc.start(ctx.currentTime); osc.stop(ctx.currentTime + 0.08);
      }, PLATFORM_CONFIG.timers.tickMilliseconds);
    } catch {}
  }

  useEffect(() => {
    if (hostPhase !== "timer") stopTickAudio();
    // Audio lifecycle follows the live phase; the timer starter owns creation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostPhase]);
  useEffect(() => () => stopTickAudio(), []); // unmount / recovery cleanup

  function stopVictorySong() {
    stopShowAudio("music");
    victorySongRef.current = null;
  }

  function playVictorySong(songFile: string) {
    stopVictorySong();
    const audio = playShowAudio(victorySongAudioFile(songFile), { channel: "music", volume: 0.8 });
    victorySongRef.current = audio;
  }

  async function restartQuiz() {
    if (!sessionId || restarting) return;
    if (scoringInProgressRef.current || advancingRef.current || pendingAdjustment) { showToast("Wait for the current action or score adjustment to finish before restarting.", "warning"); return; }
    if (!await confirmDialog("Restart from round 1? This clears this session’s answers, scores and used power cards. Teams, photos, songs and the PIN stay connected. Use this after a sound check.", { tone: "destructive", confirmLabel: "Restart quiz" })) return;
    setRestarting(true);
    try {
      const { error } = await createSupabaseBrowserClient().rpc("restart_quiz_session", { p_session_id: sessionId });
      if (error) { showToast("Restart failed: " + error.message, "error", 9000); return; }
      if (timerRef.current) clearInterval(timerRef.current);
      stopTickAudio(); stopVictorySong();
      clearHostPreviewRecovery(window.sessionStorage);
      // Recreate all round-specific controllers and their idempotency guards.
      window.location.reload();
    } finally { setRestarting(false); }
  }

  // PHASE ACTIONS
  async function doStartRound() {
    if (!selectedRound || !sessionId) return;
    if (selectedRound.round_type === COUNTRY_ROUND) {
      const { data, error } = await createSupabaseBrowserClient().rpc("country_round_ready");
      if (error || !data) { showToast("The country round database update is not installed yet.", "error", 7000); return; }
    }
    clearHostPreviewRecovery(window.sessionStorage);
    stopVictorySong();
    stopTickAudio();
    setQIdx(0);
    setAnswers([]);
    setFastestTeam(null); fastestTeamRef.current = null; scoredFastestTeamRef.current = null;
    setFastestSong(null);
    setHotSeatStatus("idle");
    setHotSeatTeam(null);
    setHotSeatLockedTeams([]);
    setHotSeatAnswerStartedAt(null);
    setTimeLeft(getTimerForQuestion(selectedRound.questions[0], timerDuration));
    hostPhaseRef.current = "round_start";
    setHostPhase("round_start");
    const roundStartedAt = Date.now();
    roundStartedRef.current = roundStartedAt;
    // Not played here - app/host/display/page.tsx already plays round-start.mp3
    // for the room off the same "intro" status change. Playing it again here
    // meant the host's own laptop speakers doubled up with the venue TV/
    // speakers on every single round start.
    const supabase = createSupabaseBrowserClient();
    // round_started_at is persisted here (not just kept in roundStartedRef,
    // a plain useRef) so a host browser refresh mid-round can restore it -
    // see restoreSessionState below. Without this, a refresh reset the ref
    // back to 0, which made every answer-scoping query below effectively
    // unfiltered (submitted_at >= epoch matches everything), letting a
    // leftover answer from an earlier round - with the same question index,
    // since indexes restart at 0 each round - get pulled into the current
    // round's scoring.
    await supabase.from("sessions").update({
      phase: "round_start",
      round_name: selectedRound.name,
      round_number: roundNumber,
      round_started_at: new Date(roundStartedAt).toISOString(),
      fastest_team: null,
      fastest_song: null,
      hide_leaderboard: selectedRound.hide_leaderboard ?? false,
      allow_power_cards: selectedRound.round_type === COUNTRY_ROUND ? false : selectedRound.allow_power_cards ?? true,
      hot_seat_status: "idle",
      hot_seat_team: null,
      hot_seat_locked_teams: [],
      hot_seat_answer_started_at: null,
      ...(selectedRound.hide_leaderboard ? { show_scoreboard: false } : {}),
    }).eq("id", sessionId);
    // Reset round_points for the new round - previously this only happened if the
    // host remembered to click "Reset Round Points" manually, so the leaderboard's
    // "Rd: +X" figure could carry over and keep accumulating across the whole game
    // instead of reflecting just the round in progress.
    if (sessionPin) await resetRoundPoints();
    // Round Settings (points/timer/danger zone/wipeout) lives at the top of
    // the team rail, above the team cards. Reported directly: team names
    // "don't start until at least 1/3 or 1/2 down the screen" - a host
    // opening the Controls drawer once mid-show (e.g. to flip Danger Zone on
    // for one round) and not remembering to close it again would otherwise
    // leave it sitting over the team list. Force it closed at the start of
    // every round so it can never silently cover the rail through a whole
    // round of live play - the host can still reopen it with one tap.
    setControlsOpen(false);
  }

  async function doPreviewQuestion(idx: number) {
    if (!selectedRound || !sessionId) return;
    setQIdx(idx);
    setCountryClueIndex(0);
    setAnswers([]);
    setFastestTeam(null); fastestTeamRef.current = null; scoredFastestTeamRef.current = null;
    setFastestSong(null);
    setTimeLeft(getTimerForQuestion(selectedRound.questions[idx], timerDuration));
    hostPhaseRef.current = "preview";
    setHostPhase("preview");
    setPicSubPhase("image_only");
    // Display screen stays on holding/waiting visually on the host side, but we
    // push phase: "waiting" to Supabase so player handsets reset off the
    // celebration screen back to the Quiz-It idle/logo screen during preview.
    const supabase = createSupabaseBrowserClient();
    setBlockedTeams([]);
    setScrambledTeams([]);
    const { error: prevErr } = await supabase.from("sessions").update({ phase: "waiting", timer_started_at: null, fastest_team: null, fastest_song: null, spin_offered: false, spin_nonce: null, spin_target_idx: null, spin_choice: null, hot_seat_status: "idle", hot_seat_team: null, hot_seat_locked_teams: [], hot_seat_answer_started_at: null, blocked_teams: [], scrambled_teams: [] }).eq("id", sessionId);
    if (prevErr) console.error("SESSION UPDATE FAILED [doPreviewQuestion]:", prevErr);
    else saveHostPreviewRecovery(window.sessionStorage, { sessionId, roundId: selectedRound.id, questionIndex: idx });
    if (sessionPin) loadAnswers(sessionPin, idx);
  }

  async function doSendQuestion() {
    if (!selectedRound || !sessionId) return;
    clearHostPreviewRecovery(window.sessionStorage);
    // Same reasoning as doStartRound: if the host reopened the Controls
    // drawer between questions (checking the timer, say), close it again
    // the moment the next question goes live so it never sits open over
    // the team list while teams are actively answering.
    setControlsOpen(false);
    const q = selectedRound.questions[qIdx];
    if (isCountryQuestion(q)) setCountryClueIndex(0);
    const isHotSeat = selectedRound.round_type === "hot_seat";
    hostPhaseRef.current = isHotSeat ? "hot_seat" : "question";
    setHostPhase(hostPhaseRef.current);
    if (isHotSeat) {
      setHotSeatStatus("open");
      setHotSeatTeam(null);
      setHotSeatLockedTeams([]);
      setHotSeatAnswerStartedAt(null);
      setTimeLeft(HOT_SEAT_ANSWER_SECONDS);
    }
    const isPicture = q.question_type === "picture";
    const supabase = createSupabaseBrowserClient();
    setBlockedTeams([]);
    setScrambledTeams([]);
    const { error: sendErr } = await supabase.from("sessions").update({
      phase: isHotSeat ? "hot_seat" : "question",
      current_question: isCountryQuestion(q) ? { ...q, country_clue_index: 0 } : q,
      current_question_index: qIdx,
      timer_started_at: null,
      fastest_team: null,
      fastest_song: null,
      picture_sub_phase: isPicture ? "image_only" : null,
      hot_seat_status: isHotSeat ? "open" : "idle",
      hot_seat_team: null,
      hot_seat_locked_teams: [],
      hot_seat_answer_started_at: null,
      hot_seat_answer_duration: HOT_SEAT_ANSWER_SECONDS,
      blocked_teams: [],
      scrambled_teams: [],
    }).eq("id", sessionId);
    if (sendErr) {
      console.error("SESSION UPDATE FAILED [doSendQuestion]:", sendErr);
      if (isCountryQuestion(q)) {
        hostPhaseRef.current = "preview"; setHostPhase("preview");
        showToast("The country did not go live. Please retry Send Live.", "error", 7000); return;
      }
    }
    // Record actual play-time usage for repeat-prevention - this only fires for
    // questions that came from (or were saved into) the library, i.e. have an id.
    // Older rounds generated before the library existed simply won't have one,
    // and are silently skipped here rather than causing an error.
    if (q.id) {
      supabase.from("game_history").insert({
        question_id: q.id,
        session_pin: sessionPin,
        venue_name: venueName || null,
        round_number: roundNumber,
      }).then(({ error }) => { if (error) console.error("Failed to log game_history:", error); });
      supabase.from("questions").select("times_used").eq("id", q.id).maybeSingle().then(({ data }) => {
        supabase.from("questions").update({
          times_used: ((data?.times_used as number) || 0) + 1,
          last_used_at: new Date().toISOString(),
        }).eq("id", q.id).then(({ error }) => { if (error) console.error("Failed to update question usage:", error); });
      });
    }
    // Questions added from the Question Library carry a bank_question_id -
    // mark that row as used so it drops out of future library picks.
    const bankQuestionId = (q as Record<string, unknown>).bank_question_id as string | undefined;
    if (bankQuestionId) {
      supabase.from("question_bank").select("times_used").eq("id", bankQuestionId).maybeSingle().then(({ data }) => {
        supabase.from("question_bank").update({
          times_used: ((data?.times_used as number) || 0) + 1,
          last_used_at: new Date().toISOString(),
        }).eq("id", bankQuestionId).then(({ error }) => { if (error) console.error("Failed to update library question usage:", error); });
      });
    }
  }

  async function doRevealPictureQuestion() {
    if (!sessionId || !currentQ) return;
    const supabase = createSupabaseBrowserClient();
    await supabase.from("sessions").update({ picture_sub_phase: "question_visible" }).eq("id", sessionId);
  }

  async function doNextCountryClue() {
    if (!sessionId || !currentQ || !isCountryQuestion(currentQ) || hostPhaseRef.current !== "question" || countryClueIndex >= 4 || countryCluePending.current) return;
    countryCluePending.current = true;
    try {
      const next = countryClueIndex + 1;
      const { data, error } = await createSupabaseBrowserClient().from("sessions").update({ current_question: { ...currentQ, country_clue_index: next } })
        .eq("id", sessionId).eq("phase", "question").eq("round_number", roundNumber).eq("current_question_index", qIdx).eq("current_question->>country_clue_index", String(countryClueIndex)).select("id").maybeSingle();
      if (error || !data) { showToast("The clue could not be advanced. Refresh to check the live clue before retrying.", "error", 7000); return; }
      setCountryClueIndex(next);
    } finally { countryCluePending.current = false; }
  }

  async function doStartTimer() {
    if (isCountryQuestion(currentQ)) return;
    if (!sessionId || timerStartPendingRef.current) return;
    timerStartPendingRef.current = true;
    stopTickAudio();
    hostPhaseRef.current = "timer";
    setHostPhase("timer");
    const dur = getTimerForQuestion(currentQ, timerDuration);
    const startedAtMs = Date.now();
    const deadlineMs = startedAtMs + dur * 1000;
    timerRevealAllowedAtRef.current = startedAtMs + 800;
    setTimeLeft(Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000)));
    startTickAudio(dur);
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = setInterval(() => {
      const remaining = Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000));
      setTimeLeft(remaining);
      if (remaining === 0) {
        if (timerRef.current) clearInterval(timerRef.current);
        stopTickAudio();
      }
    }, PLATFORM_CONFIG.timers.tickMilliseconds);
    const supabase = createSupabaseBrowserClient();
    const now = new Date(startedAtMs).toISOString();
    // Publish the timer first. Previously a Supabase read happened before this
    // write, so phones counted from `now` while the host did not start ticking
    // until two network operations later. Every screen now derives from this
    // one fixed start/deadline.
    const { error: timerError } = await supabase.from("sessions").update({
      timer_started_at: now,
      timer_duration: dur,
    }).eq("id", sessionId);
    if (timerError) {
      if (timerRef.current) clearInterval(timerRef.current);
      stopTickAudio();
      hostPhaseRef.current = "question";
      setHostPhase("question");
      setTimeLeft(dur);
      showToast("Timer did not reach the player screens. Check the connection and press Space again.", "error", 7000);
      timerStartPendingRef.current = false;
      return;
    }
    // Check if a TIME-OUT card is pending — if so, activate the 10-second
    // lockout now (from timer start). On a 15-second question, other teams
    // are locked out for the first 10 seconds and only have 5 seconds left.
    const { data: sessionData } = await supabase
      .from("sessions").select("block_pending, block_team").eq("id", sessionId).single();
    if (sessionData?.block_pending) {
      await supabase.from("sessions").update({
        block_until: new Date(startedAtMs + 10000).toISOString(),
        block_pending: false,
      }).eq("id", sessionId);
    }
    timerStartPendingRef.current = false;
  }

  // wasWrongAnswer distinguishes an actual incorrect submission from simply
  // running out the clock with no answer at all - only a genuinely wrong
  // answer costs the team points.
  async function reopenHotSeat(outcome: "wrong" | "no-answer" = "wrong") {
    if (!sessionId || !hotSeatTeam) return;
    const penalizedTeam = hotSeatTeam;
    const lockedTeams = Array.from(new Set([...hotSeatLockedTeams, hotSeatTeam]));
    const remainingTeams = teams.filter(team => !lockedTeams.includes(team.team_name));
    const supabase = createSupabaseBrowserClient();
    const nextStatus: HotSeatStatus = remainingTeams.length > 0 ? "open" : "idle";
    const { error } = await supabase.from("sessions").update({
      hot_seat_status: nextStatus,
      hot_seat_team: null,
      hot_seat_locked_teams: lockedTeams,
      hot_seat_answer_started_at: null,
    }).eq("id", sessionId);
    if (error) {
      showToast("Hot Seat could not reopen. Check the connection and try again.", "error", 7000);
      return;
    }
    // A team that buzzes in but runs out of time without submitting anything
    // at all ("no-answer") costs them more than one that answered and got it
    // wrong ("wrong") - per the host's explicit request, -10 vs -5. Buzzing
    // in commits a team to the question ahead of everyone else, so failing
    // to even attempt an answer is treated as the worse outcome.
    const penalty = outcome === "wrong" ? -5 : -10;
    const result = await applyScoreDelta(supabase, sessionPin, penalizedTeam, penalty, {
      roundDelta: penalty,
      eventKey: `hotseat-${outcome}:${sessionId}:r${roundNumber}:${qIdx}:${penalizedTeam}`,
    });
    if (result.scoreboardSyncError) console.error(`Hot Seat ${outcome} penalty landed but scoreboard sync failed:`, result.scoreboardSyncError);
    setHotSeatStatus(nextStatus);
    setHotSeatTeam(null);
    setHotSeatLockedTeams(lockedTeams);
    setHotSeatAnswerStartedAt(null);
    setTimeLeft(HOT_SEAT_ANSWER_SECONDS);
  }

  async function resolveHotSeatCorrect() {
    if (!hotSeatTeam || !currentQ) return;
    const answer = sharedLatestAnswerForTeam(answers, hotSeatTeam);
    if (!answer || !isAnswerCorrect(answer, currentQ)) return;
    await doRevealAnswer();
  }

  async function doRevealAnswer() {
    if (!currentQ || !sessionId || !sessionPin) return;
    if (revealingRef.current) return;
    revealingRef.current = true;
    scoringInProgressRef.current = true;
    setScoringInProgress(true);
    setTimeout(() => { revealingRef.current = false; }, 2000);
    if (timerRef.current) clearInterval(timerRef.current);
    stopTickAudio();
    hostPhaseRef.current = "answer";
    setHostPhase("answer");
    const supabase = createSupabaseBrowserClient();
    const { error: revealError } = await supabase.from("sessions").update({ phase: "answer" }).eq("id", sessionId);
    if (revealError) {
      hostPhaseRef.current = "question"; setHostPhase("question");
      scoringInProgressRef.current = false; setScoringInProgress(false); revealingRef.current = false;
      showToast("Could not close answering. Retry Reveal before scoring.", "error", 7000); return;
    }
    // Fetch answers fresh from the DB right before scoring instead of trusting
    // the `answers` React state, which is fed by a realtime subscription plus a
    // 2.5s safety-net poll - if the host hits Reveal right after the last team
    // submits, that state can still be lagging the database by up to ~2.5s,
    // which silently scored against incomplete/stale data (missed points,
    // leaderboard reflecting an earlier question's submissions).
    const { data: freshAnswers, error: freshAnswerError } = await scopedAnswersQuery(sessionPin, qIdx);
    if (isCountryQuestion(currentQ) && freshAnswerError) {
      setScoringError("Could not confirm country guesses. Retry scoring to award the correct clue points.");
      scoringInProgressRef.current = false; setScoringInProgress(false); revealingRef.current = false;
      return;
    }
    const answersToScore = freshAnswers ?? answers;
    setAnswers(answersToScore);
    try {
      await autoScore(teams, currentQ, answersToScore);
    } finally {
      scoringInProgressRef.current = false;
      setScoringInProgress(false);
    }
    // Every team that got this question right should hear their own theme
    // song, not just the single "fastest correct" team the celebration/spin
    // flow already handles - record the full list here so the Display can
    // play each one in turn. Multi_tap has no single correct/incorrect
    // answer_text to compare, so it's excluded (matches autoScore's own
    // per-question-type handling above).
    if (currentQ.question_type !== "multi_tap") {
      const correctTeamNames = answersToScore
        .filter(a => isAnswerCorrect(a, currentQ))
        .map(a => a.team_name);
      await supabase.from("sessions").update({ reveal_correct_teams: correctTeamNames }).eq("id", sessionId);
    }
  }

  async function doCelebrate() {
    if (!sessionId || !sessionPin) return;
    if (scoringInProgressRef.current) {
      showToast("Scoring is still being confirmed. Please wait a moment.", "warning", 3500);
      return;
    }
    if (scoringError) {
      showToast("Scoring is not confirmed. Retry scoring before celebrating.", "error", 7000);
      return;
    }
    // "Fastest correct" comes from scoredFastestTeamRef - whoever autoScore
    // actually ranked #1 and paid the speed bonus to - NOT a fresh re-query
    // here. A fresh query run at celebrate-time (whenever the host clicks,
    // which can be seconds after the reveal actually scored) used to be able
    // to pick up a late-arriving answer that wasn't part of scoring at all,
    // making the on-screen "FASTEST CORRECT ANSWER" name a DIFFERENT team
    // than the one who was actually paid the bonus - the exact "fastest
    // answer played twice for two different teams" report. Reusing the
    // ref makes the badge/song and the points provably the same
    // determination, computed once, at the moment scoring happened.
    let fastestTeamName = scoredFastestTeamRef.current;
    // Realtime/React timing must never be the final authority for a "nobody
    // correct" announcement. If the winner ref is unexpectedly empty, read
    // the submitted rows that were persisted for this round/question and
    // derive the earliest correct team again. This is a display safety net;
    // normal scoring still sets the ref in autoScore above.
    if (!fastestTeamName && currentQ) {
      const { data: persistedAnswers, error: answerReadError } = await scopedAnswersQuery(sessionPin, qIdx);
      if (answerReadError) {
        showToast("Could not verify the correct teams. Please retry Celebrate.", "error", 7000);
        return;
      }
      const latestByTeam = new Map<string, Answer>();
      for (const answer of persistedAnswers || []) {
        const key = answer.team_name.trim().toLowerCase();
        const previous = latestByTeam.get(key);
        if (!previous || new Date(answer.submitted_at).getTime() > new Date(previous.submitted_at).getTime()) latestByTeam.set(key, answer);
      }
      const verifiedCorrect = [...latestByTeam.values()]
        .filter(answer => isAnswerCorrect(answer, currentQ))
        .sort((a,b) => new Date(a.submitted_at).getTime() - new Date(b.submitted_at).getTime());
      fastestTeamName = verifiedCorrect[0]?.team_name || null;
      scoredFastestTeamRef.current = fastestTeamName;
      if (verifiedCorrect.length) {
        const correctNames = verifiedCorrect.map(answer => answer.team_name);
        await createSupabaseBrowserClient().from("sessions").update({ reveal_correct_teams: correctNames }).eq("id", sessionId);
      }
    }
    const team = teams.find(t => fastestTeamName && sameTeam(t.team_name, fastestTeamName));
    const song = team?.victory_song || null;
    // Exact-key lookup first (the normal path - autoScore keys lastDeltasRef
    // with the same team_name string used here). Falls back to a
    // case/whitespace-insensitive match for the safety-net branch above,
    // where fastestTeamName can come from a raw DB row (persistedAnswers)
    // instead of the host's canonical teamList entry - a team recorded as
    // e.g. "Mama " vs "Mama" would otherwise silently miss the exact key and
    // report 0 points despite genuinely being paid, showing "FASTEST
    // CORRECT ANSWER" next to "No points this time" on the handset.
    const fastestPoints = fastestTeamName
      ? (lastDeltasRef.current[fastestTeamName]
          ?? Object.entries(lastDeltasRef.current).find(([name]) => sameTeam(name, fastestTeamName))?.[1]
          ?? 0)
      : 0;
    setFastestTeam(fastestTeamName); fastestTeamRef.current = fastestTeamName;
    setFastestSong(song);
    setSpinOffered(false);
    setSpinChoice(null);
    setDecisionMade(false);
    // Clear any leftover result message from a previous question's spin - without
    // this, the "<team>: <label> applied — <total> points." banner from the last
    // spin stayed on screen and reappeared under THIS question's Just
    // Celebrate/Offer Spin to Win buttons, making a spin's points look like they
    // landed a question late instead of immediately when the spin resolved.
    setSpinFeedback(null);
    hostPhaseRef.current = "celebration";
    setHostPhase("celebration");
    const supabase = createSupabaseBrowserClient();
    const { error: celebErr } = await supabase.from("sessions").update({ phase: "celebration", fastest_team: fastestTeamName, fastest_song: song, fastest_points: fastestPoints, spin_offered: false, spin_choice: null }).eq("id", sessionId);
    if (celebErr) console.error("SESSION UPDATE FAILED [doCelebrate]:", celebErr);
    // Victory song now plays only on the display screen to avoid duplicate/echoing audio
  }

  async function applySpinResult(winIdx: number, teamName: string, spinNonce: number | undefined, pin: string): Promise<boolean> {
    // `pin` is passed explicitly rather than read from the `sessionPin` state:
    // this function is reached from the realtime sessions-UPDATE handler, whose
    // callback closes over the render at channel-subscribe time (when sessionPin
    // was still "") and never updates. Using that stale "" meant getScores("")
    // returned no rows and the whole spin payout silently no-opped, while
    // spinTriggeredRef was already set - blocking the correctly-scoped 1.5s poll
    // path from ever retrying. The verified pin threads through cleanly here.
    if (!pin) { console.error("applySpinResult: no session pin available"); return false; }
    const supabase = createSupabaseBrowserClient();
    let allScores: Score[];
    try {
      allScores = await getScoresSvc(supabase, pin);
    } catch (error) {
      console.error("Could not load Spin scores:", error);
      setSpinFeedback({ ok: false, message: "Spin score could not be loaded. No points were changed." });
      return false;
    }
    if (!allScores.length) {
      setSpinFeedback({ ok: false, message: "Spin score could not be loaded. No points were changed." });
      return false;
    }
    const label = SLOT_SEGS[winIdx]?.label;
    const newTotal = label ? calculateSpinPayout(allScores, teamName, label as SpinPayoutLabel) : null;
    if (newTotal == null) {
      setSpinFeedback({ ok: false, message: "Spin score could not be calculated. No points were changed." });
      return false;
    }
    // eventKey keyed on the spin_nonce written to the session row for this
    // spin - guards against applySpinResult ever being invoked twice for the
    // same spin (e.g. a future direct call plus a realtime-triggered call).
    // setScoreAbsolute refreshes sessions.scoreboard_data itself as part of
    // this call - no separate sync step needed here. If that refresh fails,
    // the score write still succeeded but Display/Player may show a stale
    // scoreboard until the next mutation; report it rather than pretend the
    // spin fully succeeded.
    const result = await setScoreAbsolute(supabase, pin, teamName, newTotal, {
      eventKey: spinNonce != null ? `spin:${pin}:${spinNonce}` : undefined,
    });
    if (result.error) {
      setSpinFeedback({ ok: false, message: "Spin score is unconfirmed. Check the connection and retry this payout safely." });
      return false;
    }
    const syncError = result.applied ? result.scoreboardSyncError : (await syncScoreboardData(supabase, pin)).error;
    if (syncError) {
      console.error("applySpinResult: scoreboard_data sync failed:", syncError);
      setSpinFeedback({ ok: false, message: "Spin points may be saved, but the leaderboard is unconfirmed. Retry this payout safely." });
      return false;
    }
    const { data: verified, error: verifyError } = await supabase.from("scores").select("total_points").eq("session_pin", pin).eq("team_name", teamName).maybeSingle();
    // On a duplicate retry, the event ledger proves the original payout was
    // already applied. The team's total may since have changed for another
    // legitimate reason, so only require exact equality on the first apply.
    if (verifyError || !verified || (result.applied && verified.total_points !== newTotal)) {
      setSpinFeedback({ ok: false, message: "Spin score update failed. No result has been confirmed." });
      return false;
    }
    setSpinFeedback({ ok: true, message: `${teamName}: ${label} confirmed — ${verified.total_points} points.` });
    loadScores(pin);
    return true;
  }

  async function retrySpinPayout() {
    if (spinPayoutRetrying || spinTargetIdx == null || spinNonce == null || !fastestTeam || !sessionPin) return;
    setSpinPayoutRetrying(true);
    try {
      if (await applySpinResult(spinTargetIdx, fastestTeam, spinNonce, sessionPin)) await finalizeSpinSession(sessionPin);
    } finally {
      setSpinPayoutRetrying(false);
    }
  }

  async function doOfferSpinToWin() {
    if (!sessionId || isCountryQuestion(currentQ)) return;
    spinTriggeredRef.current = false;
    setSpinOffered(true);
    setDecisionMade(true);
    const supabase = createSupabaseBrowserClient();
    // Move the Display into the spin_to_win screen as soon as the host offers -
    // previously phase stayed "celebration" until spin_choice="spin" arrived,
    // so the wheel only appeared once the participant actually pressed Spin,
    // not when the host offered it. The Display already renders SlotReels with
    // targetIdx/nonce still null at this point (idle machine, no scoring), and
    // triggerSpinIfChosen's later write of the real target/nonce is what
    // starts the animation - this only changes when the screen switches over.
    await supabase.from("sessions").update({ phase: "spin_to_win", spin_offered: true, spin_choice: null }).eq("id", sessionId);
  }

  // Escape hatch for "I already moved on and forgot to offer the spin" - the
  // celebration screen (where Offer Spin to Win lives) is transient, and
  // once the host previews the next question there was previously no way
  // back to it at all. Re-derives the fastest correct team for the PREVIOUS
  // question from persisted answers (not React state, which has moved on)
  // and re-enters celebration for it, exactly as if the host had never left.
  async function goBackToOfferSpin() {
    if (!selectedRound || qIdx <= 0 || !sessionId || !sessionPin) return;
    const targetIdx = qIdx - 1;
    const q = selectedRound.questions[targetIdx];
    if (!q) return;
    if (timerRef.current) clearInterval(timerRef.current);
    stopTickAudio();
    const supabase = createSupabaseBrowserClient();
    const { data: persistedAnswers, error } = await scopedAnswersQuery(sessionPin, targetIdx);
    if (error) {
      showToast("Could not load that question's answers. Please retry.", "error", 7000);
      return;
    }
    const latestByTeam = new Map<string, Answer>();
    for (const a of persistedAnswers || []) {
      const key = a.team_name.trim().toLowerCase();
      const prev = latestByTeam.get(key);
      if (!prev || new Date(a.submitted_at).getTime() > new Date(prev.submitted_at).getTime()) latestByTeam.set(key, a);
    }
    const verifiedCorrect = [...latestByTeam.values()]
      .filter(a => isAnswerCorrect(a, q))
      .sort((a, b) => new Date(a.submitted_at).getTime() - new Date(b.submitted_at).getTime());
    const winner = verifiedCorrect[0]?.team_name || null;
    scoredFastestTeamRef.current = winner;
    fastestTeamRef.current = winner;
    setFastestTeam(winner);
    setDecisionMade(false);
    setSpinOffered(false);
    setSpinChoice(null);
    setQIdx(targetIdx);
    hostPhaseRef.current = "celebration";
    setHostPhase("celebration");
    await supabase.from("sessions").update({
      phase: "celebration",
      current_question: q,
      current_question_index: targetIdx,
      fastest_team: winner,
      spin_offered: false,
      spin_choice: null,
    }).eq("id", sessionId);
  }

  async function doEndRound() {
    if (!sessionId) return;
    stopVictorySong();
    stopTickAudio();
    hostPhaseRef.current = "round_end";
    setHostPhase("round_end");
    // Unlike round-start, the display screen has NO round-end cue of its own
    // (checked app/host/display/page.tsx - only "round_start" triggers a
    // sound on the "intro" status), so this one genuinely needs to stay here
    // to be heard by the room at all.
    playSound("round-end.mp3");
    const supabase = createSupabaseBrowserClient();
    if (selectedRound) {
      const completedAt = new Date().toISOString();
      await supabase.from("session_rounds").update({ completed_at: completedAt }).eq("id", selectedRound.id);
      setRounds(previous => previous.map(round => round.id === selectedRound.id ? { ...round, completed_at: completedAt } : round));
    }
    await supabase.from("sessions").update({ phase: "intermission" }).eq("id", sessionId);
    setRoundNumber(prev => prev + 1);
  }

  async function doDumpQuestion() {
    if (!await confirmDialog("Skip this question without scoring it? It stays in the round for next time - it just won't be played tonight.")) return;
    if (!selectedRound || !sessionId) return;
    const nextIdx = qIdx + 1;
    if (nextIdx >= selectedRound.questions.length) {
      doEndRound();
      return;
    }
    await doPreviewQuestion(nextIdx);
  }

  // Defensive normalization for the team_name join key used throughout this
  // page - whitespace/case drift between the `teams` row and an `answers`
  // row (e.g. from historical data written before join-form trimmed
  // consistently) previously made a team's row silently stick on
  // "waiting..." while the aggregate "answered" count, which never compares
  // names, looked correct.
  const sameTeam = (a: string | null | undefined, b: string | null | undefined) =>
    (a || "").trim().toLowerCase() === (b || "").trim().toLowerCase();
  const teamHasAnswered = (teamName: string) => answers.some(a => sameTeam(a.team_name, teamName));
  const teamAnswer = (teamName: string) => answers.find(a => sameTeam(a.team_name, teamName))?.answer_text || "";
  const teamCardsUsed = (teamName: string) => new Set(unoCards.filter(c => sameTeam(c.team_name, teamName)).map(c => c.card_type));
  // Mission Control control-console requirement: submission order + badge +
  // real answer + correct/incorrect after reveal. Derived from the same
  // `answers` array and `isAnswerCorrect` helper scoring already uses — no
  // gameplay/scoring/state change.
  // If a network retry ever creates more than one answer row for the same
  // team+question (autoScore already guards against this for scoring - see
  // getLatestAnswer there), this list must dedupe the SAME way: one row per
  // team, the most recently submitted one. Without this, a team with two
  // rows inflates the array beyond the actual number of teams who've
  // answered, and submissionOrder's array-position badge (#N) can land on 6
  // or 8 with only 3 teams in the room - the exact wrong-order-number report.
  const latestAnswerForTeam = (teamName: string): Answer | undefined => {
    return sharedLatestAnswerForTeam(answers, teamName);
  };
  const dedupedAnswers = Array.from(new Set(answers.map(a => a.team_name)))
    .map(latestAnswerForTeam)
    .filter((a): a is Answer => !!a);
  const orderedAnswers = dedupedAnswers.sort((a, b) => (a.submitted_at || "").localeCompare(b.submitted_at || ""));
  const submissionOrder = (teamName: string) => { const i = orderedAnswers.findIndex(a => sameTeam(a.team_name, teamName)); return i >= 0 ? i + 1 : null; };
  const teamAnswerObj = (teamName: string) => latestAnswerForTeam(teamName) || null;
  const hotSeatCurrentAnswer = hotSeatTeam ? teamAnswerObj(hotSeatTeam) : null;
  const hotSeatAnswerIsCorrect = !!(hotSeatCurrentAnswer && currentQ && isAnswerCorrect(hotSeatCurrentAnswer, currentQ));
  const answersRevealed = hostPhase === "answer" || hostPhase === "celebration";
  const PowerCardDots = ({ teamName }: { teamName: string }) => {
    const used = teamCardsUsed(teamName);
    return (
      <div style={{ display:"flex", gap:4 }}>
        {(["block","reverse","x2"] as const).map(ct => (
          <span key={ct} title={cardLabel[ct] + (used.has(ct) ? " (played)" : " (available)")}
            style={{ width:9, height:9, borderRadius:"50%",
              background: used.has(ct) ? cardColor[ct] : "transparent",
              border: used.has(ct) ? "none" : "1px solid rgba(255,255,255,0.2)",
              boxShadow: used.has(ct) ? "0 0 6px " + cardColor[ct] : "none" }} />
        ))}
      </div>
    );
  };
  // The host owns the layout: a joining team must never override it.
  // Keep a single readable roster through 25 teams. Automatic mode only
  // starts compacting once that limit is exceeded; the host's manual 1–4
  // column choices remain available at every team count.
  const automaticTeamColumns = teams.length > 50 ? 4 : teams.length > 35 ? 3 : teams.length > 25 ? 2 : 1;
  const teamColumnCount = teamColumns === "auto" ? automaticTeamColumns : teamColumns;
  const highCapacityTeams = teamColumnCount >= 3;

  // Single place to choose tonight's round (used by the header dropdown and the
  // big desk picker). Behaviour identical to the original inline handler.
  function applyRoundConfiguration(round: Round | null) {
    setPointsPerQ(round?.points_per_question ?? DEFAULT_POINTS_PER_QUESTION);
    setDangerZone(round?.round_type === COUNTRY_ROUND ? false : round?.danger_zone_enabled ?? false);
    setDangerPenalty(round?.danger_zone_penalty ?? 5);
    setTimeBonus(round?.round_type === COUNTRY_ROUND ? 0 : round?.max_time_bonus ?? 5);
  }

  async function chooseRound(r: (typeof rounds)[number] | null) {
    if (!sessionId) return;
    clearHostPreviewRecovery(window.sessionStorage);
    // Supabase builders are lazy: await the write before changing local rounds.
    const isFinalRound = !!r && rounds.length > 0 && r.position === rounds[rounds.length - 1].position;
    try {
      const { data, error } = await createSupabaseBrowserClient().from("sessions").update({
        round_id: r?.source_round_id || null,
        current_session_round_id: r?.id || null,
        hide_leaderboard: r?.hide_leaderboard ?? false,
        allow_power_cards: r?.allow_power_cards ?? true,
        round_number: (r?.position ?? 0) + 1,
        is_final_round: isFinalRound,
        phase: "waiting",
        current_question_index: 0,
        current_question: null,
        ...(r?.hide_leaderboard ? { show_scoreboard: false } : {}),
      }).eq("id", sessionId).select("id").single();
      if (error || !data) throw error || new Error("Round update was not confirmed");
    } catch {
      showToast("Could not change round. Check the connection and try again.", "error", 7000);
      return;
    }
    setSelectedRound(r || null); setQIdx(0); setAnswers([]); hostPhaseRef.current = "waiting"; setHostPhase("waiting");
    setRoundNumber((r?.position ?? 0) + 1);
    // Use the immutable session-round snapshot for both a normal selection and
    // host recovery, so a refresh cannot silently revert planned scoring to
    // platform defaults midway through a live quiz.
    applyRoundConfiguration(r);
    // The Pursuit no longer auto-launches the instant it's selected here -
    // that used to pop its overlay up immediately, covering the shared
    // "waiting"/"round_start" announcement screens (rules, question count)
    // before the host ever saw them. It now launches from the round_start
    // branch of handleSpacebar, exactly where every other round type's first
    // question would appear, so clear any stale id from a previous round.
    setPursuitAutoStartId(null);
    setHardDeckAutoStartId(null);
    setPairsAutoStartId(null);
    if (r?.hide_leaderboard) { setShowScoreboard(false); setShowScoreboardOnHandsets(false); }
    roundQuestionsRef.current = r ? [...r.questions] : [];
  }

  const spacebarHint =
    hostPhase === "waiting" ? (roundNumber === 1 ? "SPACE: Start Quiz" : "SPACE: Start Round") :
    hostPhase === "round_start" ? (selectedRound?.round_type === "pursuit" ? "SPACE: Start The Pursuit" : selectedRound?.round_type === "hard_deck" ? "SPACE: Start The Hard Deck" : selectedRound?.round_type === "pairs" ? "SPACE: Start Match Made" : "SPACE: Preview First Question") :
    hostPhase === "preview" ? "SPACE: Send Question Live" :
    hostPhase === "question" && currentQ?.question_type === "picture" && picSubPhase === "image_only" ? "SPACE: Reveal Question Text" :
    hostPhase === "question" && isCountryQuestion(currentQ) ? (countryClueIndex < 4 ? `SPACE: Reveal Clue ${countryClueIndex + 2}` : "SPACE: Reveal Country") :
    hostPhase === "question" ? "SPACE: Start Timer" :
    hostPhase === "timer" ? "SPACE: Reveal Answer" :
    hostPhase === "hot_seat" && hotSeatAnswerIsCorrect ? "SPACE: Award Points & Reveal" :
    hostPhase === "hot_seat" && (hotSeatCurrentAnswer || (hotSeatStatus === "claimed" && timeLeft <= 0)) ? "SPACE: Lock Out & Reopen Buzz" :
    hostPhase === "hot_seat" && (hotSeatStatus === "idle" || teams.length - hotSeatLockedTeams.length <= 0) ? "SPACE: Reveal Answer" :
    hostPhase === "hot_seat" ? "Waiting for the buzz" :
    hostPhase === "answer" && scoringInProgress ? "SCORING: Confirming points…" :
    hostPhase === "answer" ? "SPACE: Celebrate Fastest Team" :
    hostPhase === "celebration" ? (isLastQ ? "SPACE: End Round" : "SPACE: Preview Next Question") :
    hostPhase === "round_end" ? "SPACE: Start Next Round" :
    hostPhase === "quiz_end" ? "Leaderboard reveal active" : "";

  // The single next beat, as a plain verb — surfaced as the dominant control so
  // the host never hunts and can drive the whole show from peripheral vision.
  const nextActionLabel =
    hostPhase === "waiting" ? (roundNumber === 1 ? "Start Quiz" : "Start Round") :
    hostPhase === "round_start" ? (selectedRound?.round_type === "pursuit" ? "Start The Pursuit" : selectedRound?.round_type === "hard_deck" ? "Start The Hard Deck" : selectedRound?.round_type === "pairs" ? "Start Match Made" : "Preview First Question") :
    hostPhase === "preview" ? "Send Question Live" :
    hostPhase === "question" && currentQ?.question_type === "picture" && picSubPhase === "image_only" ? "Reveal Question Text" :
    hostPhase === "question" && isCountryQuestion(currentQ) ? (countryClueIndex < 4 ? `Reveal Clue ${countryClueIndex + 2} · ${countryPoints(countryClueIndex + 1)} points` : "Reveal Country & Score") :
    hostPhase === "question" ? "Start Timer" :
    hostPhase === "timer" ? "Reveal Answer" :
    hostPhase === "hot_seat" && hotSeatAnswerIsCorrect ? "Award Points & Reveal" :
    hostPhase === "hot_seat" && (hotSeatCurrentAnswer || (hotSeatStatus === "claimed" && timeLeft <= 0)) ? "Lock Out & Reopen Buzz" :
    hostPhase === "hot_seat" && (hotSeatStatus === "idle" || teams.length - hotSeatLockedTeams.length <= 0) ? "Reveal Answer" :
    hostPhase === "answer" && scoringInProgress ? "Confirming scores…" :
    hostPhase === "answer" ? "Celebrate Fastest Team" :
    hostPhase === "celebration" ? (isLastQ ? "End Round" : "Next Question") :
    hostPhase === "round_end" ? "Start Next Round" : "";
  // The round coming up after this one, if any - shown as a preview on the
  // Next Action bar during round_end so the host (and, glancing at their
  // screen, anyone standing behind them) knows what's about to start before
  // committing to it, instead of finding out only once it loads.
  const upcomingRound = hostPhase === "round_end"
    ? rounds.find(r => (r.position ?? 0) === (selectedRound?.position ?? -1) + 1) || null
    : null;

  if (!connected) {
    return (
      <main className="qi-app-shell qi-auth-shell">
        <div className="qi-panel qi-panel--elevated qi-mc-connect">
          <BrandLockup />
          <div className="qi-mc-connect__copy">
            <p className="qi-eyebrow">Live quiz</p>
            <h1>Connect to tonight&apos;s quiz</h1>
            <p>Enter the four-digit session PIN.</p>
          </div>
          <Field label="Session PIN">
            {({ id, describedBy }) => <Input id={id} aria-describedby={describedBy} value={pinInput} onChange={e => setPinInput(e.target.value.replace(/\D/g,"").slice(0,4))} onKeyDown={e => e.key==="Enter" && connectToSession()} inputMode="numeric" autoComplete="one-time-code" placeholder="0000" maxLength={4} className="qi-mc-pin-input" />}
          </Field>
          <Button onClick={connectToSession} disabled={pinInput.length!==4} className="qi-mc-connect__action">Connect to quiz</Button>
        </div>
      </main>
    );
  }

  // Fable law: the console phase indicator speaks in purple (green reserved for
  // "correct" only). Live phases glow purple; idle phases sit neutral.
  const phaseLive = hostPhase!=="waiting" && hostPhase!=="quiz_end";
  // Built fresh from this round's actual live settings so the on-screen rules
  // text always matches what's really configured, not a hardcoded guess.
  const roundTimerValues = selectedRound ? selectedRound.questions.map(q => getTimerForQuestion(q, timerDuration)) : [];
  const rules = buildRules({
    timerSeconds: selectedRound ? getTimerForQuestion(selectedRound.questions[qIdx] || selectedRound.questions[0], timerDuration) : timerDuration,
    timerRange: roundTimerValues.length ? [Math.min(...roundTimerValues), Math.max(...roundTimerValues)] : undefined,
    pointsPerQ: selectedRound?.points_per_question ?? pointsPerQ,
    timeBonus: selectedRound?.max_time_bonus ?? timeBonus,
    wipeoutMode,
  });

  return (
    <div
      className="fbh qi-mc-shell"
      style={
        railWidthPx != null
          ? { gridTemplateColumns: `minmax(0, 1fr) ${railWidthPx}px` }
          : teamColumns !== "auto" && teamColumnCount >= 3
          ? { gridTemplateColumns: `minmax(0, 1fr) minmax(${teamColumnCount === 4 ? 760 : 620}px, ${teamColumnCount === 4 ? 62 : 52}vw)` }
          : teamColumns !== "auto" && teamColumnCount === 2
          ? { gridTemplateColumns: "minmax(0, 1fr) minmax(640px, 46vw)" }
          : undefined
      }
    >
      {sessionId && <div style={{ position: "fixed", right: 16, bottom: 12, zIndex: 500 }}>
        <button type="button" className="fbh-btn" aria-expanded={showControlsOpen} onClick={() => setShowControlsOpen(open => !open)}>Audio & restart</button>
        {showControlsOpen && <div role="dialog" aria-label="Show audio and restart" onKeyDown={event => event.stopPropagation()} style={{ position: "absolute", bottom: 44, right: 0, width: "min(340px,calc(100vw - 32px))", maxHeight: "75vh", overflowY: "auto", background: "#150A2E", color: "white", padding: 18, border: "1px solid #BE26C1", borderRadius: 14, boxShadow: "0 8px 40px #000" }}>
          <ShowAudioMixer sessionId={sessionId} />
          <button className="fbh-btn" disabled={restarting} onClick={() => void restartQuiz()}>{restarting ? "Restarting…" : "Restart quiz from round 1"}</button>
          <button className="fbh-btn" onClick={() => setShowControlsOpen(false)} style={{ marginTop: 10 }}>Done</button>
        </div>}
      </div>}
      {confirmDialogEl}
      {promptDialogEl}
      {toastEl}
      {scoringError && (
        <div role="alert" style={{ position:"fixed", zIndex:1000, top:16, left:"50%", transform:"translateX(-50%)", width:"min(760px,calc(100vw - 32px))", padding:"14px 16px", borderRadius:14, border:"2px solid #FF3B4E", background:"#260713", color:"#fff", boxShadow:"0 16px 50px rgba(0,0,0,.55)", display:"flex", alignItems:"center", gap:14 }}>
          <strong style={{ flex:1 }}>{scoringError}</strong>
          <Button onClick={retryAutomaticScoring}>Retry scoring</Button>
        </div>
      )}
      {pendingAdjustment && (
        <div role="alert" style={{ position:"fixed", zIndex:999, top:scoringError?92:16, left:"50%", transform:"translateX(-50%)", width:"min(760px,calc(100vw - 32px))", padding:"14px 16px", borderRadius:14, border:"2px solid #FFC533", background:"#211702", color:"#fff", boxShadow:"0 16px 50px rgba(0,0,0,.55)", display:"flex", alignItems:"center", gap:14 }}>
          <strong style={{ flex:1 }}>
            {pendingAdjustment.delta > 0 ? "+" : ""}{pendingAdjustment.delta} points for {pendingAdjustment.team} is unconfirmed.
            {pendingAdjustment.pin !== sessionPin ? ` Reconnect to quiz ${pendingAdjustment.pin} to resolve it.` : ""}
          </strong>
          {pendingAdjustment.pin === sessionPin && <Button onClick={() => adjustScore(pendingAdjustment.team, pendingAdjustment.delta)}>Retry safely</Button>}
        </div>
      )}
      {statsTeam && (() => {
        const statTeamRow = teams.find(t => t.team_name === statsTeam);
        const statScore = scores.find(s => s.team_name === statsTeam);
        const song = statTeamRow?.victory_song ? statTeamRow.victory_song.replace(/\s*SQS\s*$/i, "").replace(/[-_]+$/, "").replace(/[-_]/g, " ").trim() : "";
        // "Where they're sitting" - overall standings position, always by
        // running total regardless of the rail's own SHOW ROUND LEADERS
        // toggle, since that's what a team actually wants to know when they
        // ask a host "what place are we in?".
        const rankedByTotal = [...scores].sort((a, b) => b.total_points - a.total_points);
        const statRankIdx = rankedByTotal.findIndex(sc => sc.team_name === statsTeam);
        const statRank = statRankIdx === -1 ? null : statRankIdx + 1;
        const statIsBlocked = blockedTeams.includes(statsTeam);
        const statIsScrambled = scrambledTeams.includes(statsTeam);
        return (
          <div
            onClick={() => setStatsTeam(null)}
            style={{ position: "fixed", inset: 0, zIndex: 200, background: "rgba(0,0,0,0.6)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}
          >
            {/* Host: "too small - make it bigger" - this was sized like a
                mobile bottom-sheet (maxWidth 360, 10-22px type) even though
                it's opened from the wide desktop/TV-scale host console, not
                a phone. Scaled the whole card and its contents up roughly
                1.3-1.4x across the board rather than tweaking one element. */}
            <div onClick={e => e.stopPropagation()} style={{ width: "100%", maxWidth: 480, background: "#150A2E", border: "1px solid #2E1A52", borderRadius: 20, padding: 28, boxShadow: "0 20px 60px rgba(0,0,0,0.5)" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 14, marginBottom: 6 }}>
                <TeamBadge name={statsTeam} size={44} avatarUrl={statTeamRow?.photo_approved ? statTeamRow.photo_url : null} style={{ fontSize: 15, flexShrink: 0 }} />
                <div style={{ fontWeight: 800, fontSize: 25, color: "#fff", flex: 1 }}>{statsTeam}</div>
                <button onClick={() => renameTeam(statsTeam)} title="Rename team" style={{ background: "transparent", border: "1px solid #2E1A52", borderRadius: 10, color: "#B9A8D9", fontSize: 14, fontWeight: 700, cursor: "pointer", padding: "6px 12px" }}>RENAME</button>
                <button onClick={() => setStatsTeam(null)} style={{ background: "transparent", border: "none", color: "#6B5A8E", fontSize: 28, cursor: "pointer", padding: 4 }}>×</button>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 14, marginBottom: 18, flexWrap: "wrap" }}>
                {statRank !== null && (
                  <span style={{ fontSize: 16, fontWeight: 700, color: "#B9A8D9" }}>
                    {statRank === 1 ? "1st place" : statRank === 2 ? "2nd place" : statRank === 3 ? "3rd place" : `${statRank}th place`}
                    <span style={{ color: "#6B5A8E", fontWeight: 500 }}> of {rankedByTotal.length}</span>
                  </span>
                )}
                {song && <span style={{ fontSize: 16, color: "rgba(255,255,255,0.5)" }}>♪ {song}</span>}
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14, marginBottom: 18 }}>
                <div style={{ background: "#0A0118", border: "1px solid #2E1A52", borderRadius: 14, padding: "14px 16px" }}>
                  <div style={{ fontSize: 30, fontWeight: 800, color: "#BE26C1" }}>{statScore?.total_points ?? 0}</div>
                  <div style={{ fontSize: 13, color: "#6B5A8E", fontWeight: 700, letterSpacing: ".04em", textTransform: "uppercase" }}>Total points</div>
                </div>
                <div style={{ background: "#0A0118", border: "1px solid #2E1A52", borderRadius: 14, padding: "14px 16px" }}>
                  <div style={{ fontSize: 30, fontWeight: 800, color: "#2EE06E" }}>+{statScore?.round_points ?? 0}</div>
                  <div style={{ fontSize: 13, color: "#6B5A8E", fontWeight: 700, letterSpacing: ".04em", textTransform: "uppercase" }}>This round</div>
                </div>
                <div style={{ background: "#0A0118", border: "1px solid #2E1A52", borderRadius: 14, padding: "14px 16px" }}>
                  <div style={{ fontSize: 30, fontWeight: 800, color: "#fff" }}>{statScore?.correct_count ?? 0}</div>
                  <div style={{ fontSize: 13, color: "#6B5A8E", fontWeight: 700, letterSpacing: ".04em", textTransform: "uppercase" }}>Correct answers</div>
                </div>
                <div style={{ background: "#0A0118", border: "1px solid #2E1A52", borderRadius: 14, padding: "14px 16px" }}>
                  <div style={{ fontSize: 30, fontWeight: 800, color: "#FFC533" }}>{statScore?.fastest_count ?? 0}</div>
                  <div style={{ fontSize: 13, color: "#6B5A8E", fontWeight: 700, letterSpacing: ".04em", textTransform: "uppercase" }}>Times fastest</div>
                </div>
              </div>
              {/* Block, shuffle and the score correction control used to sit
                  inline on every team card whether you needed them or not -
                  the actual reason 3-4 column mode ate so much screen width.
                  They live here now, one tap into the team you actually want
                  to act on, matching how SpeedQuizzing keeps its row down to
                  name/score/answer and puts every other action behind a tap. */}
              <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 14 }}>
                <PowerCardDots teamName={statsTeam} />
              </div>
              <div style={{ display: "flex", gap: 10, marginBottom: 14 }}>
                <button
                  onClick={() => toggleTeamBlocked(statsTeam)}
                  title={statIsBlocked ? "Unblock - let them answer this question" : "Block this team from answering the current question"}
                  style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", gap: 8, padding: "12px 0", borderRadius: 12, background: statIsBlocked ? "rgba(255,59,78,0.25)" : "#0A0118", border: "1px solid " + (statIsBlocked ? "#FF3B4E" : "#2E1A52"), color: statIsBlocked ? "#fff" : "#B9A8D9", fontSize: 15, fontWeight: 700, cursor: "pointer" }}
                ><IconBlock />{statIsBlocked ? "Unblock" : "Block"}</button>
                <button
                  onClick={() => toggleTeamScrambled(statsTeam)}
                  title={statIsScrambled ? "Unscramble their keypad" : "Scramble this team's keypad for the current question"}
                  style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", gap: 8, padding: "12px 0", borderRadius: 12, background: statIsScrambled ? "rgba(217,79,220,0.25)" : "#0A0118", border: "1px solid " + (statIsScrambled ? "#D94FDC" : "#2E1A52"), color: statIsScrambled ? "#fff" : "#B9A8D9", fontSize: 15, fontWeight: 700, cursor: "pointer" }}
                ><IconShuffle />{statIsScrambled ? "Unshuffle" : "Shuffle keypad"}</button>
              </div>
              {adjustTeam === statsTeam ? (
                <div style={{ display: "flex", gap: 8 }}>
                  <input type="number" value={adjustAmount} onChange={e => setAdjustAmount(e.target.value)} placeholder="+/-" style={{ flex: 1, padding: "11px", borderRadius: 10, background: "rgba(255,255,255,0.1)", color: "#fff", border: "1px solid rgba(190,38,193,0.4)", fontSize: 16, textAlign: "center" as const }} />
                  <button onClick={() => adjustScore(statsTeam, Number(adjustAmount))} style={{ padding: "0 20px", borderRadius: 10, background: "#BE26C1", border: "none", color: "#fff", fontSize: 15, fontWeight: 700, cursor: "pointer" }}>OK</button>
                  <button onClick={() => { setAdjustTeam(null); setAdjustAmount(""); }} aria-label="Cancel score adjustment" style={{ padding: "0 16px", borderRadius: 10, background: "rgba(255,255,255,0.08)", border: "none", color: "#aaa", fontSize: 15, cursor: "pointer" }}>X</button>
                </div>
              ) : (
                <button onClick={() => setAdjustTeam(statsTeam)} style={{ width: "100%", padding: "12px 0", borderRadius: 12, background: "rgba(255,255,255,0.06)", border: "1px solid rgba(255,255,255,0.15)", color: "rgba(255,255,255,0.6)", fontSize: 15, fontWeight: 700, cursor: "pointer" }}>Adjust score (+/-)</button>
              )}
              <div style={{ fontSize: 13, color: "rgba(255,255,255,0.25)", marginTop: 14 }}>Counts every question scored this session, live from the start of the quiz.</div>
            </div>
          </div>
        );
      })()}
      <div className="qi-mc-main-column">
      {/* HEADER */}
      <header className="qi-mc-header">
        {/* Identical structure/order to DisplayCornerMark on the display
            screen (logo on top, wordmark/producer/attribution centered
            underneath) - was a row (logo beside text) here instead of a
            column, a genuinely different layout that just happened to use
            the same component, which is why the two never actually looked
            the same no matter how the sizes were tuned. */}
        <div className="qi-mc-brand">
          <BrandLockup compact />
          <span className="qi-mc-brand__section">Live quiz</span>
        </div>
        {/* Host request: "top - logo (taking 2 lines), session pin, tv, open
            display, end quiz. Next line - logo, leaderboard, round
            description, photos, skip round" - the flowing flex-wrap row
            wrapped wherever width ran out, not in any particular grouping.
            Now the logo spans both rows on the left (grid-row: 1 / span 2)
            and the rest is two explicit stacked rows matching exactly what
            was asked for: top = Session PIN/TV/Open Display/End quiz,
            bottom = Leaderboard controls/round name/Photos/Skip Round
            (grouped with its own recovery buttons). */}
        <div className="qi-mc-header__content">
          <div className="qi-mc-header__top">
            <div className="qi-mc-session" aria-label="Live session information">
              <div><span>Session PIN</span><strong>{sessionPin}</strong></div>
              {/* Host request: "Question at top bar isn't needed" - this pill
                  just echoed hostPhase ("question"/"timer"/etc), which is
                  already obvious from the Next Action bar and the question
                  card below; removed rather than relocated. */}
            </div>
            {FEATURE_FLAGS.diagnostics && <button className="qi-health-trigger" aria-label="Open host diagnostics" title="Diagnostics · Ctrl/Cmd + Shift + D" onClick={() => setDiagnosticsOpen(true)}>●</button>}
            {FEATURE_FLAGS.diagnostics && connected && <button className={`qi-button qi-button--secondary qi-mc-tv-status${displayHealth.health.level !== "healthy" ? " qi-mc-tv-status--warn" : ""}`} onClick={() => setDiagnosticsOpen(true)} title={displayHealth.health.level === "healthy" ? "TV: up to date" : displayHealth.health.summary} aria-live="polite">TV</button>}
            <a href={sessionPin ? `/host/display?pin=${encodeURIComponent(sessionPin)}` : "/host/display"} target="_blank" rel="noopener noreferrer" className="qi-button qi-button--primary">Open Display</a>
            {/* Host: "the back to spin button is partially hidden. Move the
                round name into the top row - in the space, then move the
                buttons along the second line to give the spin-back button
                more space." The top row's own layout (Session PIN/TV/Open
                Display flex-shrink:0, packed left, End quiz pushed hard
                right by margin-left:auto) already leaves a gap in the
                middle on most screens - the round name now sits in
                exactly that gap instead of eating width on the bottom row,
                where Photos/Skip Round/Back-Offer Spin were competing for
                the same space and losing the rightmost button off-screen. */}
            <div className="qi-mc-round-select" aria-label="Current quiz round">{selectedRound ? `${(selectedRound.position ?? 0) + 1}. ${selectedRound.name}` : "Quiz not loaded"}</div>
            <Button variant="destructive" className="qi-mc-toolbar__end" onClick={endQuizWithConfirm}>{hostPhase === "quiz_end" ? "Close Session" : "End quiz"}</Button>
          </div>
          <div className="qi-mc-header__bottom">
            <div style={{ position: "relative" }}>
              <button type="button" className="qi-mc-toolbar__toggle" aria-expanded={roundRunDownOpen} aria-controls="live-round-rundown" onClick={() => setRoundRunDownOpen(open => !open)}>
                <span>Running order</span>
                <strong>{selectedRound ? `Round ${(selectedRound.position ?? 0) + 1} of ${rounds.length}` : `${rounds.length} rounds`}</strong>
                <i>{roundRunDownOpen ? "Hide" : "Show"}</i>
              </button>
              {roundRunDownOpen && <div id="live-round-rundown" role="dialog" aria-label="Live round running order" style={{ position: "fixed", zIndex: 200, top: 112, left: 24, width: "min(360px, 86vw)", maxHeight: "min(70vh, 620px)", overflowY: "auto", padding: 14, borderRadius: 14, background: "#16072d", border: "1px solid rgba(255,255,255,0.16)", boxShadow: "0 18px 45px rgba(0,0,0,0.4)" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
                  <strong style={{ color: "#fff" }}>Tonight’s rounds</strong>
                  {selectedRound && hostPhase !== "round_end" && hostPhase !== "quiz_end" && <button type="button" onClick={async () => { if (await confirmDialog("Skip the rest of this round and move on?")) { setRoundRunDownOpen(false); doEndRound(); } }} style={{ border: "0", borderRadius: 8, padding: "7px 10px", background: "rgba(217,79,220,0.22)", color: "#f3b8f2", fontWeight: 700, cursor: "pointer" }}>Skip this round</button>}
                </div>
                <div style={{ display: "grid", gap: 6 }}>
                  {rounds.map(round => {
                    const isCurrent = round.id === selectedRound?.id;
                    const isPassed = !!round.completed_at || (selectedRound?.position != null && (round.position ?? 0) < selectedRound.position);
                    const statusColor = isCurrent ? "#f3b8f2" : isPassed ? "#ff6678" : "#52e889";
                    return <button key={round.id} type="button" onClick={() => { if (!isCurrent) { setRoundRunDownOpen(false); void chooseRound(round); } }} aria-current={isCurrent ? "step" : undefined} style={{ display: "flex", alignItems: "center", gap: 9, width: "100%", padding: "9px 10px", borderRadius: 9, background: isCurrent ? "rgba(190,38,193,0.2)" : "rgba(255,255,255,0.045)", border: isCurrent ? "1px solid rgba(231,133,230,0.55)" : "1px solid transparent", opacity: 1, color: "#fff", textAlign: "left", cursor: isCurrent ? "default" : "pointer" }}>
                      <span style={{ minWidth: 24, color: statusColor, fontWeight: 800 }}>{(round.position ?? 0) + 1}.</span>
                      <span style={{ flex: 1, color: "#fff" }}>{round.name}</span>
                      <span style={{ color: statusColor, fontSize: 12, fontWeight: 800 }}>{isCurrent ? "LIVE" : isPassed ? "DONE" : "UP NEXT"}</span>
                    </button>;
                  })}
                </div>
              </div>}
            </div>
            <button type="button" className="qi-mc-toolbar__toggle" aria-expanded={audienceControlsOpen} onClick={() => setAudienceControlsOpen(open => !open)}><span>Audience</span><strong>{selectedRound?.hide_leaderboard ? "Leaderboards hidden for this round" : showScoreboard || showScoreboardOnHandsets ? "Leaderboard showing" : "Leaderboard controls"}</strong><i>{audienceControlsOpen ? "Hide" : "Show"}</i></button>
            {audienceControlsOpen && <div className="qi-mc-toolbar__controls">
              <Button variant={showScoreboardOnHandsets ? "primary" : "secondary"} disabled={!!selectedRound?.hide_leaderboard} onClick={showScoreboardOnHandsets ? hideScoreboardFromHandsets : pushScoreboardToHandsets}>{selectedRound?.hide_leaderboard ? "Handsets hidden" : showScoreboardOnHandsets ? "Hide on handsets" : "Show on handsets"}</Button>
              <Button variant={showScoreboard ? "primary" : "secondary"} disabled={!!selectedRound?.hide_leaderboard} onClick={showScoreboard ? hideScoreboard : pushScoreboardToScreen}>{selectedRound?.hide_leaderboard ? "Display hidden" : showScoreboard ? "Hide on display" : "Show on display"}</Button>
            </div>}
            {sessionId && <PhotoApprovalPanel sessionId={sessionId} sessionPin={sessionPin} />}
            {selectedRound && hostPhase !== "round_end" && hostPhase !== "quiz_end" && (
              <Button variant="secondary" onClick={async () => {
                if (await confirmDialog("Skip the rest of this round and move on?")) await doEndRound();
              }}>Skip Round</Button>
            )}
            {!nextActionLabel && spacebarHint ? <span className="qi-mc-toolbar__hint">{spacebarHint}</span> : null}
            <div className="qi-mc-toolbar__group">
              {/* Escape hatch for a round that's stuck with no question to
                  reveal - e.g. a Hard Deck/Pursuit placeholder round with 0
                  questions in the running order, walked into via the normal
                  question flow instead of its own overlay. doRevealAnswer's
                  `if (!currentQ) return;` guard then leaves "Reveal
                  Answer"/Space doing nothing forever with no other way
                  forward. Always visible during a round (not just when
                  stuck) so the host never has to hunt for it mid-show. */}
              {/* Escape hatch for "nobody's going to buzz in" - previously the
                  only way to end a Hot Seat question was to let every
                  remaining team individually claim it, answer wrong, and get
                  locked out one by one, which is slow with a full room and
                  has no quick way out when the room's just stuck on a hard
                  question. */}
              {hostPhase === "hot_seat" && hotSeatStatus !== "claimed" && (
                <Button variant="secondary" onClick={async () => { if (await confirmDialog("Nobody's buzzing in - end this question with no one scoring and reveal the answer?")) doRevealAnswer(); }}>Nobody Knows It — Reveal Answer</Button>
              )}
              {/* "I forgot to offer the spin" escape hatch - available on
                  every normal question screen once there's a previous
                  question to go back to. Hot Seat/Pursuit/Hard Deck don't
                  use Spin to Win, so this only needs to appear during the
                  regular question flow. */}
              {!isCountryQuestion(currentQ) && qIdx > 0 && ["preview", "question", "timer", "answer", "celebration"].includes(hostPhase) && (
                <Button variant="secondary" onClick={async () => { if (await confirmDialog("Go back and re-offer the spin for the previous question's fastest correct team?")) goBackToOfferSpin(); }}>Back — Offer Spin</Button>
              )}
            </div>
          </div>
        </div>
        {/* Host request (repeated twice): "remove events, rules and question
            number... and move all up" - Events and Rules ate header width
            every single question, for something a host needs to check at
            most once at the top of a round. Rules content is still fully
            reachable via the round-start briefing screen. These panels
            render their own overlays/modals when active, so their position
            here (outside the two visible rows above) doesn't affect layout. */}
        {rulesOpen && typeof document !== "undefined" && createPortal(
          // Rendered as a portal to document.body rather than inline here.
          // The header this button lives in has backdrop-filter:blur() for
          // its glass effect - that CSS property (like filter/perspective)
          // creates a new containing block for any position:fixed descendant,
          // so this modal's "cover the whole viewport" inset:0 was instead
          // only covering the header's own small box. That's what made the
          // rules panel appear squashed into the top-left corner, and why
          // clicking anywhere on the actual screen (all of it outside that
          // tiny box) never reached the backdrop's onClick to close it.
          // Portaling to document.body sidesteps the ancestor entirely.
          <div onClick={() => setRulesOpen(false)} style={{ position:"fixed", inset:0, background:"rgba(0,0,0,0.75)", zIndex:9999, display:"flex", alignItems:"center", justifyContent:"center", padding:24 }}>
            <div onClick={e => e.stopPropagation()} style={{ background:"#1a0535", border:"2px solid #BE26C1", borderRadius:16, padding:28, maxWidth:560, maxHeight:"80vh", overflowY:"auto" as const, color:"#fff" }}>
              <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", marginBottom:16 }}>
                <div style={{ fontSize:20, fontWeight:700, color:"#BE26C1", letterSpacing:2 }}>Rules</div>
                <button onClick={() => setRulesOpen(false)} style={{ background:"transparent", border:"none", color:"rgba(255,255,255,0.5)", fontSize:20, cursor:"pointer" }}>{"\u00D7"}</button>
              </div>

              <div style={{ marginBottom:20 }}>
                <div style={{ fontSize:13, fontWeight:700, color:"#D94FDC", letterSpacing:2, marginBottom:8 }}>HOUSE RULES</div>
                <ul style={{ margin:0, paddingLeft:20, fontSize:14, lineHeight:1.6 }}>
                  {rules.house.map((r,i) => <li key={i}>{r}</li>)}
                </ul>
              </div>

              {selectedRound && (() => {
                const rt = selectedRound.questions[0]?.round_type || "regular";
                const key = (rt === "multi_tap" || rt === "music" || rt === "nearest_wins" || rt === "pairs") ? rt : "regular";
                return (
                  <div style={{ marginBottom:20 }}>
                    <div style={{ fontSize:13, fontWeight:700, color:"#D94FDC", letterSpacing:2, marginBottom:8 }}>{(ROUND_TYPE_LABEL[key]||"Regular").toUpperCase()} — CURRENT ROUND</div>
                    <ul style={{ margin:0, paddingLeft:20, fontSize:14, lineHeight:1.6 }}>
                      {rules[key as keyof typeof rules].map((r,i) => <li key={i}>{r}</li>)}
                    </ul>
                  </div>
                );
              })()}

              {selectedRound && (
                <div style={{ marginBottom:20 }}>
                  <div style={{ fontSize:13, fontWeight:700, color:"#D94FDC", letterSpacing:2, marginBottom:8 }}>THE HARD DECK</div>
                  <ul style={{ margin:0, paddingLeft:20, fontSize:14, lineHeight:1.6 }}>
                    {rules.hard_deck.map((r,i) => <li key={i}>{r}</li>)}
                  </ul>
                </div>
              )}

              {selectedRound && (
                <div style={{ marginBottom:20 }}>
                  <div style={{ fontSize:13, fontWeight:700, color:"#D94FDC", letterSpacing:2, marginBottom:8 }}>SPIN TO WIN</div>
                  <ul style={{ margin:0, paddingLeft:20, fontSize:14, lineHeight:1.6 }}>
                    {rules.spin_to_win.map((r,i) => <li key={i}>{r}</li>)}
                  </ul>
                </div>
              )}

              {selectedRound && (
                <div>
                  <div style={{ fontSize:13, fontWeight:700, color:"#D94FDC", letterSpacing:2, marginBottom:8 }}>THE PURSUIT</div>
                  <ul style={{ margin:0, paddingLeft:20, fontSize:14, lineHeight:1.6 }}>
                    {rules.pursuit.map((r,i) => <li key={i}>{r}</li>)}
                  </ul>
                </div>
              )}
            </div>
          </div>,
          document.body
        )}
        {FEATURE_FLAGS.hardDeck && sessionId && <HardDeckPanel sessionId={sessionId} sessionPin={sessionPin} teams={teams} scores={scores} onScoreChange={() => loadScores(sessionPin)} onActiveChange={(active) => { setHardDeckActive(active); if (!active) setHardDeckAutoStartId(null); }} onRoundComplete={doEndRound} autoStartRoundId={hardDeckAutoStartId} tvStatus={FEATURE_FLAGS.diagnostics && connected ? displayHealth.health : null} onOpenDiagnostics={() => setDiagnosticsOpen(true)} endQuizLabel={hostPhase === "quiz_end" ? "Close Session" : "End quiz"} onEndQuiz={endQuizWithConfirm} />}
        {FEATURE_FLAGS.pursuit && sessionId && <PursuitPanel sessionId={sessionId} sessionPin={sessionPin} teams={teams} rounds={rounds.filter(r => r.round_type === "pursuit").map(r => ({ id: r.id, name: r.name, questions: r.questions }))} timerDuration={timerDuration} onScoreChange={() => loadScores(sessionPin)} onActiveChange={(active) => { setPursuitActive(active); if (!active) setPursuitAutoStartId(null); }} onRoundComplete={doEndRound} autoStartRoundId={pursuitAutoStartId} tvStatus={FEATURE_FLAGS.diagnostics && connected ? displayHealth.health : null} onOpenDiagnostics={() => setDiagnosticsOpen(true)} endQuizLabel={hostPhase === "quiz_end" ? "Close Session" : "End quiz"} onEndQuiz={endQuizWithConfirm} />}
        {sessionId && <PairsPanel sessionId={sessionId} sessionPin={sessionPin} teams={teams} rounds={rounds.filter(r => r.round_type === "pairs").map(r => ({ id: r.id, name: r.name, questions: r.questions }))} onScoreChange={() => loadScores(sessionPin)} onActiveChange={(active) => { setPairsActive(active); if (!active) setPairsAutoStartId(null); }} onRoundComplete={doEndRound} autoStartRoundId={pairsAutoStartId} tvStatus={FEATURE_FLAGS.diagnostics && connected ? displayHealth.health : null} onOpenDiagnostics={() => setDiagnosticsOpen(true)} endQuizLabel={hostPhase === "quiz_end" ? "Close Session" : "End quiz"} onEndQuiz={endQuizWithConfirm} />}
      </header>

      {/* DOMINANT NEXT-ACTION BAR — the one thing the host acts on next, huge and
          clickable (same as pressing Space). Readable from across the room / at a
          glance while talking. Timer phase shows the live countdown instead. */}
      {selectedRound && nextActionLabel && (
        <button onClick={() => void handleSpacebar()} disabled={scoringInProgress || spaceActionPending} aria-busy={spaceActionPending} className={`qi-mc-next${hostPhase==="timer" ? " qi-mc-next--timer" : ""}${spaceActionPending ? " is-advancing" : ""}`}>
          <span className="qi-mc-next__eyebrow">{upcomingRound ? `Up next: ${upcomingRound.name} (${upcomingRound.round_type})` : "Next action"}</span>
          <span className="qi-mc-next__label">{spaceActionPending ? "Working…" : nextActionLabel}</span>
          {hostPhase==="timer" && <span className={`qi-mc-next__timer${(timeLeft ?? 0)<=5 ? " qi-mc-next__timer--urgent" : ""}`}>{timeLeft}s</span>}
          <span className="qi-mc-next__key">Space ↵</span>
        </button>
      )}

      {/* MAIN CONTENT - the column-width logic that used to live on this
          div's style now lives on .qi-mc-shell itself (see the outermost
          div above), since the desk/rail split is a shell-level grid now,
          not something this workspace div controls on its own. */}
      <div className="qi-mc-workspace">
        <main className="qi-mc-desk">
          {/* Host-reported bug: this ternary used to check `!selectedRound`
              FIRST, before any hostPhase check - so if selectedRound was
              null for any reason (e.g. a refresh restored the session's
              phase as "quiz_end" but didn't repopulate a current-round
              pointer) while the leaderboard reveal was already live, the
              host saw this Running Order picker INSTEAD of the reveal
              screen. Its "Finish Quiz · Start Leaderboard" button then
              called doEndOfQuiz() again - which, since hostPhase was
              already "quiz_end", took the OTHER branch of that function
              (permanently closing the session and redirecting away) rather
              than starting anything. That's exactly "no leaderboard
              sequence and you cannot go back". The leaderboard-reveal
              phase must always win over the round picker regardless of
              selectedRound, so the real reveal screen (with Reveal Next
              Team / Show Full Leaderboard) is what's shown once the quiz
              has actually ended. */}
          {hostPhase === "quiz_end" ? (
            <div style={{ textAlign:"center", marginTop:60 }}>
              <div style={{ fontFamily:"'Bruno Ace SC',var(--font-logo),cursive", fontSize:32, color:"#E8C36A", letterSpacing:".08em", marginBottom:8, textShadow:"0 0 34px rgba(232,195,106,0.5)" }}>Quiz Complete</div>
              <div style={{ font:"600 16px 'Inter'", color:"#B9A8D9", marginBottom:24 }}>Leaderboard reveal is live on the display screen</div>
              <button onClick={doRevealNextTeam} style={{ padding:"16px 40px", borderRadius:14, background:"#BE26C1", border:"none", color:"#fff", font:"700 18px 'Inter'", letterSpacing:".08em", cursor:"pointer", marginBottom:12, boxShadow:"0 0 24px rgba(190,38,193,0.5)" }}>Reveal Next Team</button>
              <button onClick={revealAllFinalResults} style={{ display:"block", margin:"0 auto 12px", padding:"11px 24px", borderRadius:12, background:"rgba(232,195,106,.14)", border:"1px solid #E8C36A", color:"#E8C36A", font:"700 14px 'Inter'", cursor:"pointer" }}>Show Full Leaderboard &amp; Winner Now</button>
              <div style={{ fontSize:13, color:"rgba(255,255,255,0.3)", letterSpacing:2, marginBottom:24 }}>or press SPACE</div>
              <div style={{ display:"flex", gap:12, justifyContent:"center", flexWrap:"wrap" as const, marginBottom: 12 }}>
                <button onClick={() => downloadWinnerCard(scores, teams, venueName, "vertical")} style={{ padding:"10px 20px", borderRadius:10, background:"rgba(190,38,193,0.25)", border:"1px solid #BE26C1", color:"#fff", fontSize:13, cursor:"pointer" }}>Download Share Card (Story)</button>
                <button onClick={() => downloadWinnerCard(scores, teams, venueName, "square")} style={{ padding:"10px 20px", borderRadius:10, background:"rgba(190,38,193,0.25)", border:"1px solid #BE26C1", color:"#fff", fontSize:13, cursor:"pointer" }}>Download Share Card (Post)</button>
                <button onClick={doBuildReel} disabled={buildingReel} style={{ padding:"10px 20px", borderRadius:10, background:"rgba(217,79,220,0.25)", border:"1px solid #D94FDC", color:"#fff", fontSize:13, cursor: buildingReel ? "default" : "pointer", opacity: buildingReel ? 0.7 : 1 }}>
                  {buildingReel ? `Building reel… ${Math.round(reelProgress * 100)}%` : "Download Instagram Reel"}
                </button>
              </div>
              {reelError && <div style={{ fontSize:12, color:"#ff8290", maxWidth:420, margin:"0 auto 12px" }}>{reelError}</div>}
              {!reelError && reelTip && !buildingReel && (
                <div style={{ fontSize:12, color:"#d9b3ff", maxWidth:420, margin:"0 auto 8px" }}>{reelTip}</div>
              )}
              {!reelError && !buildingReel && (
                <div style={{ fontSize:11, color:"rgba(255,255,255,0.3)", maxWidth:420, margin:"0 auto" }}>Built from tonight&apos;s approved photos. No music included - add a track in Instagram before posting.</div>
              )}
            </div>
          ) : !selectedRound ? (
            <div className="qi-mc-round-picker">
              <div className="qi-mc-round-picker__title">Tonight&rsquo;s Running Order</div>
              <div className="qi-mc-round-picker__description">Only rounds prepared in this quiz are available. Completed rounds remain visible.</div>
              {/* Previously "Finish Quiz" only appeared on the round_end screen
                  right after a round completed - a host who backed out to this
                  running-order view (e.g. to check what's left, or because the
                  last round was skipped rather than ending naturally) had no
                  way to start the leaderboard reveal from here at all. Shown
                  whenever at least one round is complete, so it's available
                  from this screen without forcing the host back into a
                  specific round first. */}
              {rounds.some(r => r.completed_at) && (
                <div style={{ textAlign: "center", marginBottom: 24 }}>
                  <button onClick={async () => { if (await confirmDialog("Finish the quiz and start the leaderboard reveal? Any rounds not yet played will be skipped.", { confirmLabel: "Finish Quiz" })) doEndOfQuiz(); }} style={{ padding: "14px 28px", borderRadius: 14, background: "#BE26C1", border: "1px solid #D94FDC", color: "#fff", font: "800 15px 'Inter'", cursor: "pointer", boxShadow: "0 0 22px rgba(190,38,193,.4)" }}>Finish Quiz · Start Leaderboard &amp; Winners</button>
                </div>
              )}
              {rounds.length === 0 ? (
                <div style={{ font:"600 15px 'Inter'", color:"#B9A8D9", textAlign:"center" }}>This session has no quiz snapshot. Create a new session from Quiz Builder.</div>
              ) : (
                <div className="qi-mc-round-grid">
                  {rounds.map(r => (
                    <button
                      key={r.id}
                      onClick={() => chooseRound(r)}
                      className="qi-mc-round-card"
                    >
                      <strong>{(r.position ?? 0) + 1}. {r.name}</strong>
                      <span>{r.completed_at ? "✓ Completed" : "Upcoming"} · {r.round_type === "pursuit" ? "The Pursuit" : r.round_type === "hot_seat" ? `Hot Seat · ${r.questions?.length || 0} questions` : r.round_type === "pairs" ? `${r.questions?.length || 0} pairs · Match Made` : `${r.questions?.length || 0} questions${r.round_type && r.round_type !== "regular" ? " · " + r.round_type : ""}`}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : hostPhase === "round_start" ? (
            <div className="qi-mc-round-start">
              <div className="qi-mc-round-start__eyebrow">ROUND {roundNumber} · HOST BRIEFING</div>
              <FitBlockText as="h1" className="qi-mc-round-start__title" maxViewportHeight={0.12} minFontSize={22}>{selectedRound.name}</FitBlockText>
              <div className="qi-mc-round-start__meta">{selectedRound.questions.length} questions · {(selectedRound.round_type && ROUND_TYPE_LABEL[selectedRound.round_type]) || selectedRound.round_type || "Regular"}</div>
              <div className="qi-mc-round-start__rules" aria-label={`${selectedRound.name} rules`}>
                <strong>RULES TO ANNOUNCE</strong>
                <ol>
                  {((selectedRound.round_type ? rules[selectedRound.round_type] : undefined) || rules.regular).map((rule, index) => <li key={`${selectedRound.id}-rule-${index}`}>{rule}</li>)}
                </ol>
              </div>
              <div className="qi-mc-round-start__action">{selectedRound.round_type === "pursuit" || selectedRound.round_type === "hard_deck" || selectedRound.round_type === "pairs" ? "Announce the rules · SPACE to begin" : "Announce the rules · SPACE to preview Q1"}</div>
            </div>
          ) : hostPhase === "round_end" ? (
            <div style={{ textAlign:"center", marginTop:60 }}>
              <div style={{ fontFamily:"'Bruno Ace SC',var(--font-logo),cursive", fontSize:32, color:"#fff", letterSpacing:".08em", marginBottom:8, textShadow:"0 0 30px rgba(190,38,193,0.5)" }}>Round Complete</div>
              <div style={{ font:"600 16px 'Inter'", color:"#B9A8D9", marginBottom:24 }}>SPACE to start the next round</div>
              <button onClick={doEndOfQuiz} style={{ padding:"16px 32px", borderRadius:14, background:"#BE26C1", border:"1px solid #D94FDC", color:"#fff", font:"800 16px 'Inter'", cursor:"pointer", boxShadow:"0 0 22px rgba(190,38,193,.4)" }}>Finish Quiz · Start Leaderboard &amp; Winners</button>
            </div>
          ) : hostPhase === "celebration" ? (
            <div className="qi-mc-celebration">
              {currentQ && (
                <div style={{ padding:"16px 20px", borderRadius:12, background:"rgba(34,197,94,0.15)", border:"1px solid rgba(34,197,94,0.4)", marginBottom:24, maxWidth:480, marginLeft:"auto", marginRight:"auto", textAlign:"left" as const }}>
                  <div style={{ fontSize:12, color:"rgba(34,197,94,0.7)", marginBottom:4, letterSpacing:2 }}>ANSWER</div>
                  <FitBlockText className="qi-mc-celebration__answer" maxViewportHeight={0.12} minFontSize={15}>{getCorrectAnswerText(currentQ)}</FitBlockText>
                  {currentQ.explanation && <div className="qi-mc-celebration__explanation">{currentQ.explanation}</div>}
                </div>
              )}
              {fastestTeam && <div style={{ fontSize:14, letterSpacing:3, color:"rgba(255,255,255,0.4)", marginBottom:12 }}>{currentQ?.question_type === "nearest_wins" ? "CLOSEST GUESS" : "FASTEST CORRECT ANSWER"}</div>}
              {fastestTeam ? (
                <>
                  <FitBlockText className="qi-mc-celebration__team" maxViewportHeight={0.12} minFontSize={20}>{fastestTeam || ""}</FitBlockText>
                  <div style={{ fontSize:16, color:"rgba(255,255,255,0.5)", marginBottom:32 }}>Victory song playing...</div>
                  {!decisionMade && !isCountryQuestion(currentQ) && (
                    <div style={{ display:"flex", gap:12, justifyContent:"center", marginBottom:24 }}>
                      <button onClick={doOfferSpinToWin} style={{ padding:"10px 20px", borderRadius:10, background:"rgba(190,38,193,0.3)", border:"1px solid #BE26C1", color:"#fff", fontSize:14, fontWeight:700, cursor:"pointer" }}>Offer Spin to Win</button>
                    </div>
                  )}
                  {spinOffered && !spinChoice && (
                    <div style={{ marginBottom:24 }}>
                      <div style={{ fontSize:18, color:"#D94FDC", fontWeight:700, marginBottom:10 }}>{fastestTeam}, Spin to Win?</div>
                      {/* Host override: runs the identical path the handset's "Spin" button
                          uses (triggerSpinIfChosen writes phase="spin_to_win" and scores the
                          result via applySpinResult) rather than a separate code path, so a
                          slow/unresponsive handset never blocks the wheel from appearing. */}
                      <button onClick={() => triggerSpinIfChosen("spin", sessionPin)} style={{ padding:"8px 16px", borderRadius:10, background:"rgba(255,255,255,0.08)", border:"1px solid rgba(255,255,255,0.25)", color:"#fff", fontSize:13, cursor:"pointer" }}>Spin Now (Host Override)</button>
                    </div>
                  )}
                  {spinChoice === "spin" && (
                    <div style={{ width:"100%", maxWidth:420, margin:"0 auto 16px" }}>
                      <SlotReels targetIdx={spinTargetIdx} spinNonce={spinNonce} teamName={fastestTeam || "Team"} size="compact" audioEnabled={false} />
                    </div>
                  )}
                  {spinFeedback && (
                    <div role="status" style={{ maxWidth:520, margin:"0 auto 16px", padding:"12px 16px", borderRadius:12, background: spinFeedback.ok ? "rgba(46,224,110,.12)" : "rgba(255,59,78,.14)", border:`1px solid ${spinFeedback.ok ? "rgba(46,224,110,.45)" : "rgba(255,59,78,.5)"}`, color:spinFeedback.ok ? "#2EE06E" : "#ff8290", fontWeight:800 }}>
                      <div>{spinFeedback.message}</div>
                      {!spinFeedback.ok && spinChoice === "spin" && spinTargetIdx != null && spinNonce != null && <Button onClick={retrySpinPayout} disabled={spinPayoutRetrying} style={{ marginTop:10 }}>{spinPayoutRetrying ? "Retrying…" : "Retry Spin Payout"}</Button>}
                    </div>
                  )}
                  {/* Was a small grey afterthought BELOW the Continue button -
                      easy to miss entirely, and easy to mistake for "nothing
                      happened" rather than a deliberate pass. Styled like the
                      spin result banner above (bordered, colored, its own
                      line) and moved ahead of Continue so it reads as the
                      actual outcome of this moment, not a footnote. */}
                  {spinChoice === "pass" && (
                    <div role="status" style={{ maxWidth:420, margin:"0 auto 20px", padding:"12px 20px", borderRadius:12, background:"rgba(251,191,36,0.14)", border:"1px solid rgba(251,191,36,0.5)", color:"#fbbf24", fontSize:18, fontWeight:800, letterSpacing:1 }}>{fastestTeam} passed on the spin</div>
                  )}
                  <button onClick={() => { if (isLastQ) doEndRound(); else doPreviewQuestion(qIdx + 1); }} style={{ padding:"12px 32px", borderRadius:10, background:"rgba(190,38,193,0.3)", border:"1px solid #BE26C1", color:"#fff", fontSize:15, fontWeight:700, cursor:"pointer", marginBottom:24, marginTop:16 }}>Continue ▶</button>
                </>
              ) : (
                <div style={{ fontSize:24, color:"rgba(255,255,255,0.4)", marginBottom:32 }}>{currentQ?.question_type === "multi_tap" ? "Nobody got all answers correct." : "No correct answers for this question"}</div>
              )}
              <div style={{ fontSize:13, color:"rgba(255,255,255,0.3)", letterSpacing:2 }}>{isLastQ ? "SPACE: End Round" : "SPACE: Preview Next Question"}</div>
            </div>
          ) : hostPhase === "waiting" ? (
            <div style={{ textAlign:"center", marginTop:32, maxWidth:760, marginLeft:"auto", marginRight:"auto" }}>
              <div style={{ fontSize:16, letterSpacing:3, color:"#8A7AB0", marginBottom:10 }}>ROUND {roundNumber}</div>
              <div style={{ fontFamily:"'Bruno Ace SC',var(--font-logo),cursive", fontSize:48, color:"#fff", letterSpacing:".06em", marginBottom:12, textShadow:"0 0 30px rgba(190,38,193,0.5)" }}>{selectedRound.name}</div>
              <div style={{ font:"700 22px 'Inter'", color:"#B9A8D9", marginBottom:28 }}>{selectedRound.round_type === "pursuit" ? "The Pursuit" : `${selectedRound.questions.length} question${selectedRound.questions.length===1?"":"s"}`}{selectedRound.round_type ? " · " + (ROUND_TYPE_LABEL[selectedRound.round_type] || selectedRound.round_type) : ""}</div>
              {rules[selectedRound.round_type as keyof typeof rules] && (
                <ul style={{ textAlign:"left" as const, margin:"0 auto 32px", paddingLeft:26, maxWidth:640, fontSize:20, lineHeight:1.8, color:"rgba(255,255,255,0.85)" }}>
                  {rules[selectedRound.round_type as keyof typeof rules].map((r,i) => <li key={i} style={{ marginBottom:6 }}>{r}</li>)}
                </ul>
              )}
              <div style={{ display:"flex", gap:14, justifyContent:"center", flexWrap:"wrap" as const, marginBottom:12 }}>
                <span style={{ padding:"10px 20px", borderRadius:999, background:"rgba(255,255,255,0.06)", border:"1px solid rgba(255,255,255,0.15)", fontSize:16, fontWeight:700, color:selectedRound.hide_leaderboard ? "#ff8290" : "#2EE06E" }}>{selectedRound.hide_leaderboard ? "Leaderboard hidden this round" : "Leaderboard visible"}</span>
                {(() => {
                  // Power cards are hard-disabled in the final round regardless
                  // of this round's own toggle (per the host's explicit
                  // request) - the status pill and the setup-tips panel below
                  // both need to reflect that override, not just the raw
                  // per-round flag, or they'd mislead the host into thinking
                  // cards are live when the handset has actually shut them off.
                  const isLastRound = rounds.length > 0 && selectedRound.position === rounds[rounds.length - 1].position;
                  const cardsActuallyAllowed = (selectedRound.allow_power_cards ?? true) && !isLastRound;
                  return (
                    <span style={{ padding:"10px 20px", borderRadius:999, background:"rgba(255,255,255,0.06)", border:"1px solid rgba(255,255,255,0.15)", fontSize:16, fontWeight:700, color:cardsActuallyAllowed ? "#2EE06E" : "#ff8290" }}>{cardsActuallyAllowed ? "Power cards allowed" : isLastRound ? "Power cards disabled (final round)" : "Power cards disabled"}</span>
                  );
                })()}
                <span style={{ padding:"10px 20px", borderRadius:999, background:"rgba(255,255,255,0.06)", border:"1px solid rgba(255,255,255,0.15)", fontSize:16, fontWeight:700, color:dangerZone ? "#D94FDC" : "#6B5A8E" }}>{dangerZone ? `Danger Zone ON — -${dangerPenalty}pts for wrong answers` : "Danger Zone off"}</span>
              </div>
              {roundNumber === 1 && (selectedRound.allow_power_cards ?? true) && (
                <div style={{ maxWidth:640, margin:"0 auto 12px", padding:"16px 22px", borderRadius:14, background:"rgba(190,38,193,0.08)", border:"1px solid rgba(190,38,193,0.3)", textAlign:"left" as const }}>
                  <div style={{ fontSize:15, fontWeight:800, letterSpacing:2, color:"#D94FDC", marginBottom:10 }}>POWER CARDS — EACH TEAM GETS ONE OF EACH, ONCE PER QUIZ</div>
                  <div style={{ fontSize:17, lineHeight:1.7, color:"rgba(255,255,255,0.85)" }}>
                    <div><strong style={{ color:"#38A8FF" }}>⏸ Time-Out</strong> — freezes every other team for 10 seconds once the host starts the timer.</div>
                    <div><strong style={{ color:"#FF7280" }}>↻ Reverse</strong> — reverses the digits of the team&rsquo;s own score (19 becomes 91).</div>
                    <div><strong style={{ color:"#FFC533" }}>⚡ Boost</strong> — doubles that team&rsquo;s points for every correct answer for the rest of the round.</div>
                  </div>
                </div>
              )}
              <div style={{ font:"600 15px 'Inter'", color:"#8A7AB0", letterSpacing:".16em", marginTop:24 }}>SPACE: {roundNumber === 1 ? "Start Quiz" : "Start Round"}</div>
            </div>
          ) : !currentQ ? (
            <div style={{ textAlign:"center", marginTop:80, color:"rgba(255,255,255,0.4)", fontSize:18 }}>No questions in this round</div>
          ) : (
            <div className={`qi-mc-question${hostPhase === "hot_seat" ? " qi-mc-question--hot-seat" : ""}`}>
            {/* Host request, repeated several times: "ALL MUST FIT IN THE
                AVAILABLE AREA - SIZE IT TO FIT." Hand-tuning each piece's
                own max-height/min-height/line-clamp budget kept breaking on
                whatever combination of question length + option count +
                explanation length it wasn't tuned for. FitScaleBlock
                measures this whole block's real natural height against
                what's actually available and scales the lot down together
                if (and only if) it doesn't fit - so it's always guaranteed
                to fit, for any content, not just the cases already seen. */}
            <FitScaleBlock className="qi-mc-question__inner">
              <div className="qi-mc-question__meta">
                <span style={{ background:"rgba(190,38,193,0.2)", border:"1px solid rgba(190,38,193,0.4)", color:"#BE26C1", padding:"5px 16px", borderRadius:999, fontSize:13, fontWeight:700 }}>Q{qIdx+1} of {selectedRound.questions.length}</span>
                <span style={{ background:"rgba(255,255,255,0.1)", border:"1px solid rgba(255,255,255,0.15)", color:typeColor[currentQ.question_type]||"#aaa", padding:"5px 16px", borderRadius:999, fontSize:13, fontWeight:600 }}>{typeLabel[currentQ.question_type]||currentQ.question_type}</span>
                <span style={{ fontSize:13, color:"rgba(255,255,255,0.5)" }}>{currentQ.difficulty}</span>
                {hostPhase === "preview" && <span style={{ padding:"5px 16px", borderRadius:999, background:"rgba(190,38,193,0.18)", border:"1px solid #8A1B8D", fontSize:12, color:"#D94FDC" }}>HOST PREVIEW — not sent yet</span>}
                {/* Host request: "I don't need two timers - keep the one
                    only in the Next Action banner." This circular countdown
                    badge duplicated qi-mc-next__timer above it. */}
              </div>

              {/* Was FitBlockText (its own independent JS font-shrink, capped
                  at max-height:22vh with overflow:hidden) - stacking that on
                  top of FitScaleBlock (which now owns fitting the WHOLE
                  block) meant two separate systems disagreed about the
                  title's size, and FitBlockText's own hard clip could cut
                  off text before FitScaleBlock ever got a chance to shrink
                  it into view - exactly the missing-mid-sentence-text bug
                  reported. Plain heading now: it just wraps normally at its
                  natural size, and FitScaleBlock scales that real height
                  (whatever it turns out to be) down to fit. */}
              <h1 className="qi-mc-question__title">
                {currentQ.question_text.replace(/^Play this track:\s*/i, "").replace(/^Show teams this image:\s*/i, "")}
              </h1>

              {isCountryQuestion(currentQ) && <CountryClues question={currentQ} index={countryClueIndex} preview={hostPhase === "preview"} compact />}
              {hostPhase === "hot_seat" && (
                <div className={`qi-hot-seat-host${hotSeatCurrentAnswer ? " qi-hot-seat-host--answered" : hotSeatStatus === "claimed" ? " qi-hot-seat-host--claimed" : ""}`} role="status" aria-live="assertive">
                  <div className="qi-hot-seat-host__label">HOT SEAT · QUESTION {qIdx + 1} OF {selectedRound.questions.length}</div>
                  {hotSeatStatus === "open" ? (
                    <><strong>Buzzers open</strong><span>{teams.length - hotSeatLockedTeams.length} teams eligible · waiting for the first buzz</span></>
                  ) : hotSeatTeam ? (
                    <>
                      <strong>{hotSeatCurrentAnswer ? "ANSWER LOCKED IN" : `${hotSeatTeam} is answering`}</strong>
                      <span className="qi-hot-seat-host__team">{hotSeatTeam}</span>
                      {hotSeatCurrentAnswer ? (
                        <div className="qi-hot-seat-host__answer"><small>PLAYER ANSWER</small><b>{hotSeatCurrentAnswer.answer_text}</b><em>Press SPACE to mark and continue</em></div>
                      ) : (
                        <span>{timeLeft}s remaining</span>
                      )}
                    </>
                  ) : (
                    <><strong>No teams remaining</strong><span>Reveal the answer or move to the next question.</span></>
                  )}
                </div>
              )}

              {currentQ.question_type==="multiple_choice" && (
              <div className="qi-mc-options">
                  {(["a","b","c","d"] as const).map(l => {
                    const opt = currentQ[("option_"+l) as keyof Question] as string;
                    const isCorrect = l===currentQ.correct_answer.toLowerCase();
                    const showCorrect = isCorrect;
                    return opt ? (
                      <div key={l} className={`qi-mc-option${showCorrect ? " qi-mc-option--correct" : ""}`}>
                        <span style={{ color:"#BE26C1", fontWeight:800, marginRight:8 }}>{l.toUpperCase()}.</span>
                        <span style={{ color:"#fff", fontWeight:600 }}>{opt}</span>
                      </div>
                    ) : null;
                  })}
                </div>
              )}

              {currentQ.question_type==="multi_tap" && (
                <div className="qi-mc-options qi-mc-options--multi-tap">
                  {(["a","b","c","d","e","f"] as const).map(l => {
                    const opt = currentQ[("option_"+l) as keyof Question] as string | null;
                    if (!opt) return null;
                    const isCorrect = (currentQ.correct_answer||"").split(",").map(s=>s.trim().toLowerCase()).includes(l);
                    const showCorrect = isCorrect;
                    return (
                      <div key={l} className="qi-mc-option" style={{ background:showCorrect?"rgba(34,197,94,0.2)":"rgba(255,255,255,0.06)", borderColor:showCorrect?"#22c55e":"rgba(255,255,255,0.15)", boxShadow:showCorrect?"0 0 16px rgba(34,197,94,0.3)":"none" }}>
                        <span style={{ color:"#BE26C1", fontWeight:800, marginRight:8 }}>{l.toUpperCase()}.</span>
                        <span style={{ color:"#fff", fontWeight:600 }}>{opt}</span>
                      </div>
                    );
                  })}
                </div>
              )}

              {currentQ.question_type==="sequence" && (
                <div className="qi-mc-sequence">
                  {[currentQ.option_a,currentQ.option_b,currentQ.option_c,currentQ.option_d].filter(Boolean).map((item,i) => (
                    <div key={i} className="qi-mc-sequence__option">
                      <span>{i+1}.</span>{item}
                    </div>
                  ))}
                </div>
              )}

              {currentQ.question_type==="audio" && currentQ.option_b && (
                <div style={{ marginBottom:20 }}>
                  {currentQ.option_b.includes("youtube.com") ? (
                    <a href={currentQ.option_b} target="_blank" rel="noopener noreferrer"
                      style={{ display:"inline-flex", alignItems:"center", gap:8, padding:"14px 26px", borderRadius:14, background:"#150A2E", border:"1px solid #2E1A52", color:"#D94FDC", textDecoration:"none", fontSize:16, fontWeight:600 }}>
                      Play on YouTube
                    </a>
                  ) : (
                    <div style={{ display:"inline-flex", alignItems:"center", gap:8, padding:"14px 26px", borderRadius:14, background:"rgba(190,38,193,0.12)", border:"1px solid #8A1B8D", color:"#D94FDC", fontSize:14, fontWeight:600 }}>
                      ♪ Auto-playing on display screen ({currentQ.playback_mode === "manual" ? "manual play button" : "auto-play"})
                    </div>
                  )}
                </div>
              )}

              {(
                <div className="qi-mc-answer-key">
                  <div style={{ fontSize:12, color:"rgba(34,197,94,0.7)", marginBottom:4, letterSpacing:2 }}>ANSWER</div>
                  {/* Was FitBlockText (its own independent 11vh shrink cap) -
                      same conflict as the title had with FitScaleBlock, now
                      that --qi-fit-scale covers this element's font-size too. */}
                  <div className="qi-mc-answer-key__answer">{getCorrectAnswerText(currentQ)}</div>
                  {currentQ.explanation && <div className="qi-mc-answer-key__explanation">{currentQ.explanation}</div>}
                </div>
              )}
            </FitScaleBlock>

            {/* Manual overrides only — the NEXT bar above is the primary flow, so
                this row is deliberately small and secondary (jump out of sequence,
                dump a question, skip ahead). Reduces the screen to one dominant action.
                Moved OUT of FitScaleBlock: that block measures its own content's
                NATURAL height and only shrinks (never stretches) to fit the space
                available, so on a short question (few options, short answer) the
                whole scaled block came out shorter than .qi-mc-desk and this bar
                sat right after it - "floating" with a dead gap of purple below it
                instead of glued to the real screen bottom. As a sibling instead,
                with .qi-mc-question now a flex column and FitScaleBlock's own
                wrapper taking flex:1 (see globals.css), the scaled content simply
                fills whatever's left above this bar and this bar is always exactly
                at the bottom, regardless of how short the content is. */}
            <div className="qi-mc-manual">
              <span className="qi-mc-manual__label">Manual recovery controls</span>
              {/* Host request: "give me a back button in here - so I can
                  return to a question, if there's an issue" - Next Q
                  already jumps forward via doPreviewQuestion(qIdx+1); this
                  is the same escape hatch in reverse, so a host who's
                  advanced too far (or needs to redo a question) isn't
                  stuck going only forward. Disabled on the round's first
                  question, since there's nothing before it to go back to. */}
              <button className="qi-button qi-button--quiet qi-mc-manual__button" onClick={() => doPreviewQuestion(qIdx-1)} disabled={qIdx <= 0} title="Go back to the previous question">Back Q</button>
              <button className="qi-button qi-button--quiet qi-mc-manual__button" onClick={doStartRound}>Start Round</button>
              <button className="qi-button qi-button--quiet qi-mc-manual__button" onClick={() => doPreviewQuestion(qIdx)} disabled={hostPhase==="preview"}>Preview Q</button>
              <button className="qi-button qi-button--quiet qi-mc-manual__button" onClick={doSendQuestion} disabled={hostPhase!=="preview"}>Send Live</button>
              <button className="qi-button qi-button--quiet qi-mc-manual__button" onClick={isCountryQuestion(currentQ) ? doNextCountryClue : doStartTimer} disabled={hostPhase==="timer" || (isCountryQuestion(currentQ) && (hostPhase !== "question" || countryClueIndex >= 4))}>{isCountryQuestion(currentQ) ? "Next clue" : hostPhase==="timer" ? timeLeft+"s" : "Timer"}</button>
              <button className="qi-button qi-button--quiet qi-mc-manual__button" onClick={doRevealAnswer} disabled={hostPhase==="answer"}>Reveal</button>
              <button className="qi-button qi-button--quiet qi-mc-manual__button" disabled={scoringInProgress} onClick={doCelebrate}>{scoringInProgress ? "Confirming scores…" : "Celebrate"}</button>
              <button className="qi-button qi-button--quiet qi-mc-manual__button" onClick={doDumpQuestion} title="Skip this question without scoring it - stays in the round for next time">Dump Q</button>
              {isLastQ ? (
                <button className="qi-button qi-button--secondary qi-mc-manual__last" onClick={doEndRound}>End Round</button>
              ) : (
                <button className="qi-button qi-button--secondary qi-mc-manual__last" onClick={() => doPreviewQuestion(qIdx+1)}>Next Q</button>
              )}
            </div>
            </div>
          )}
        </main>
      </div>
      </div>

      {/* RIGHT PANEL - a direct sibling of .qi-mc-main-column now, not
          nested inside .qi-mc-workspace, so it spans the full height of
          .qi-mc-shell's grid row (see that class's own comment) instead of
          only the space left below the header/toolbar/next-action bar. */}
      <aside className="qi-mc-rail" aria-label="Teams, answers and round settings" style={{ position: "relative" }}>
          <div
            onMouseDown={startRailDrag}
            title="Drag to resize - give the team panel more room if names are getting cut off"
            style={{ position: "absolute", left: -6, top: 0, bottom: 0, width: 12, cursor: "col-resize", zIndex: 60, touchAction: "none" }}
            onDoubleClick={() => setRailWidthPx(null)}
          >
            <div style={{ position: "absolute", left: 5, top: "50%", transform: "translateY(-50%)", width: 2, height: 40, borderRadius: 2, background: "rgba(255,255,255,0.18)" }} />
          </div>
          {/* Host request: "use the full RHS for team names, move the rest
              of the function buttons etc that were placed there." Round
              Settings used to be a permanently-expanded block sitting above
              the team list, and the 1-COL/SHOW ROUND LEADERS toggles lived
              in the team list's own sticky header - both ate real vertical
              space from the one thing the rail exists to show during a
              live round: team names and scores. Everything host-config
              (round settings + the two toggles) now lives behind a single
              "Controls" button and opens as a floating drawer that overlays
              the rail instead of pushing the team list down, so the team
              section's own header is back to just a title and the answered
              count, and the list itself gets the entire remaining height. */}
          {controlsOpen && (
            <div
              role="dialog"
              aria-label="Round settings and team list controls"
              style={{ position: "absolute", inset: 0, zIndex: 70, background: "rgba(10,1,24,0.94)", overflowY: "auto", padding: "var(--qi-space-4) var(--qi-space-5)" }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
                <div className="fbh-lbl" style={{ margin: 0 }}>Controls</div>
                <button className="fbh-btn" style={{ height: 30, padding: "0 14px", fontSize: 12 }} onClick={() => setControlsOpen(false)}>Done</button>
              </div>

              <div className="fbh-lbl" style={{ margin: "0 0 10px" }}>Team list</div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 22 }}>
                <label>Columns <select aria-label="Team list columns" value={teamColumns} onChange={event => setTeamColumns(event.target.value === "auto" ? "auto" : Number(event.target.value) as 1 | 2 | 3 | 4)} style={{ background: "#150A2E", color: "white", padding: 8 }}>
                  <option value="1">1 column</option><option value="2">2 columns</option><option value="3">3 columns</option><option value="4">4 columns</option><option value="auto">Automatic</option>
                </select></label>
                <button
                  onClick={() => setShowRoundLeaders(v => !v)}
                  title="Sort and highlight by points scored in THIS round instead of the running total"
                  style={{ padding: "5px 10px", borderRadius: 8, background: showRoundLeaders ? "rgba(190,38,193,0.25)" : "#150A2E", border: "1px solid " + (showRoundLeaders ? "#D94FDC" : "#2E1A52"), color: showRoundLeaders ? "#fff" : "#6B5A8E", font: "700 11px 'Inter'", letterSpacing: ".04em", cursor: "pointer", whiteSpace: "nowrap" }}
                >{showRoundLeaders ? "SHOWING: THIS ROUND" : "SHOW ROUND LEADERS"}</button>
              </div>

              <div className="fbh-lbl" style={{ margin: "0 0 10px" }}>Round settings</div>
              <div style={{ display:"flex", flexDirection:"column" as const, gap:10 }}>
                <div style={{ display:"flex", alignItems:"center", gap:8 }}>
                  <label style={{ font:"600 12px 'Inter'", color:"#B9A8D9", minWidth:110 }}>Points/question</label>
                  <input type="number" value={pointsPerQ} onChange={e => setPointsPerQ(Number(e.target.value))} style={{ width:60, padding:"6px 8px", borderRadius:10, background:"#0A0118", color:"#fff", border:"1px solid #2E1A52", font:"600 14px 'Inter'", textAlign:"center" as const }} />
                </div>
                <div style={{ display:"flex", alignItems:"center", gap:8 }}>
                  <label style={{ font:"600 12px 'Inter'", color:"#B9A8D9", minWidth:110 }}>Timer - Picture/Audio (s)</label>
                  <input type="number" value={timerDuration} onChange={e => setTimerDuration(Number(e.target.value))} style={{ width:60, padding:"6px 8px", borderRadius:10, background:"#0A0118", color:"#fff", border:"1px solid #2E1A52", font:"600 14px 'Inter'", textAlign:"center" as const }} />
                </div>
                <div style={{ font:"400 11px 'Inter'", color:"#6B5A8E" }}>Multiple Choice/Sequence/Multi Tap/Number = 15s, written answers = 30s (fixed)</div>
                <div style={{ display:"flex", alignItems:"center", gap:8 }}>
                  <label style={{ font:"600 12px 'Inter'", color:"#B9A8D9", minWidth:110 }}>Max time bonus</label>
                  <input type="number" value={timeBonus} onChange={e => setTimeBonus(Number(e.target.value))} style={{ width:60, padding:"6px 8px", borderRadius:10, background:"#0A0118", color:"#fff", border:"1px solid #2E1A52", font:"600 14px 'Inter'", textAlign:"center" as const }} />
                </div>
                {rounds.length > 0 && selectedRound?.position === rounds[rounds.length - 1]?.position && (
                  <div style={{ display:"grid", gap:6 }}>
                    <label style={{ font:"600 12px 'Inter'", color:"#B9A8D9" }}>Final-round speed bonus</label>
                    <div role="group" aria-label="Final-round speed bonus mode" style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:6 }}>
                      {(["winner_only", "sliding_all"] as FinalBonusMode[]).map(mode => {
                        const active = finalBonusMode === mode;
                        return <button key={mode} type="button" aria-pressed={active} onClick={() => {
                          setFinalBonusMode(mode);
                          if (sessionPin) window.localStorage.setItem(`quizit:final-bonus-mode:${sessionPin}`, mode);
                        }} style={{ minHeight:38, padding:"6px 8px", borderRadius:10, background:active?"rgba(190,38,193,.28)":"#150A2E", border:`1px solid ${active?"#D94FDC":"#2E1A52"}`, color:active?"#fff":"#8A7AB0", font:"700 11px 'Inter'", cursor:"pointer" }}>{mode === "winner_only" ? "WINNER ONLY" : "ALL CORRECT"}</button>;
                      })}
                    </div>
                    <span style={{ font:"400 10px 'Inter'", color:"#8A7AB0", lineHeight:1.35 }}>{finalBonusMode === "winner_only" ? `Only the fastest correct team gets +${timeBonus}.` : `Every correct team gets a ranked bonus, from +${timeBonus} down to +1.`}</span>
                  </div>
                )}
                <div style={{ display:"flex", alignItems:"center", gap:8 }}>
                  <label style={{ font:"600 12px 'Inter'", color:"#B9A8D9", minWidth:110 }}>Danger Zone</label>
                  <button onClick={() => setDangerZone((p: boolean) => !p)} style={{ padding:"6px 16px", borderRadius:10, background:dangerZone?"rgba(190,38,193,0.25)":"#150A2E", border:"1px solid "+(dangerZone?"#D94FDC":"#2E1A52"), color:dangerZone?"#fff":"#6B5A8E", font:"700 12px 'Inter'", letterSpacing:".08em", cursor:"pointer" }}>{dangerZone ? "ON" : "OFF"}</button>
                </div>
                {dangerZone && (
                  <div style={{ display:"flex", alignItems:"center", gap:8 }}>
                    <label style={{ font:"600 12px 'Inter'", color:"#B9A8D9", minWidth:110 }}>Penalty pts</label>
                    <input type="number" value={dangerPenalty} onChange={e => setDangerPenalty(Number(e.target.value))} style={{ width:60, padding:"6px 8px", borderRadius:10, background:"#0A0118", color:"#fff", border:"1px solid #2E1A52", font:"600 14px 'Inter'", textAlign:"center" as const }} />
                  </div>
                )}
                {currentQ?.question_type === "multi_tap" && (
                  <div style={{ display:"flex", alignItems:"center", gap:8 }}>
                    <label style={{ font:"600 12px 'Inter'", color:"#B9A8D9", minWidth:110 }}>Wipeout Mode</label>
                    <button onClick={() => setWipeoutMode((p: boolean) => !p)} style={{ padding:"6px 16px", borderRadius:10, background:wipeoutMode?"rgba(190,38,193,0.25)":"#150A2E", border:"1px solid "+(wipeoutMode?"#D94FDC":"#2E1A52"), color:wipeoutMode?"#fff":"#6B5A8E", font:"700 12px 'Inter'", letterSpacing:".08em", cursor:"pointer" }}>{wipeoutMode ? "ON" : "OFF"}</button>
                    <span style={{ font:"400 11px 'Inter'", color:"#6B5A8E" }}>Q6-10 only: wrong tap zeroes that question</span>
                  </div>
                )}
                <button className="fbh-btn" style={{ height:34, marginTop:4 }} onClick={resetRoundPoints}>Reset Round Points</button>
              </div>
            </div>
          )}

          <section className={`qi-mc-teams${highCapacityTeams ? " qi-mc-teams--capacity" : ""}`} aria-label="Team standings list" style={teamColumnCount > 1 ? { display: "grid", gridTemplateColumns: `repeat(${teamColumnCount}, minmax(0, 1fr))`, gap: highCapacityTeams ? "0 5px" : "0 12px", minWidth: 0 } : { display: "block", minWidth: 0 }}>
            <div className="qi-mc-teams__header" style={{ flexWrap: "wrap", rowGap: 8, gridColumn: teamColumnCount > 1 ? "1 / -1" : undefined }}>
              <div><span>Live answers</span><strong>Teams & scores</strong></div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", justifyContent: "flex-end", minWidth: 0, maxWidth: "100%" }}>
                <StatusPill tone="live">{new Set(answers.map(a => a.team_name)).size}/{teams.length} answered</StatusPill>
                <button
                  onClick={() => setControlsOpen(true)}
                  title="Round settings, columns, and sort"
                  style={{ padding: "5px 10px", borderRadius: 8, background: "#150A2E", border: "1px solid #2E1A52", color: "#B9A8D9", font: "700 11px 'Inter'", letterSpacing: ".04em", cursor: "pointer", whiteSpace: "nowrap" }}
                >⚙ Controls</button>
              </div>
            </div>
            {scores.length === 0 && teams.length > 0 && (
              <>
                <button onClick={() => ensureScores(sessionPin, teams)} style={{ width:"100%", padding:"9px", borderRadius:10, background:"rgba(190,38,193,0.2)", border:"1px solid rgba(190,38,193,0.4)", color:"#BE26C1", fontSize:13, fontWeight:600, cursor:"pointer", marginBottom:12 }}>Initialise Scores</button>
                {teams.map(t => (
                  <div key={t.id} className="qi-mc-team-card" style={{ width: "100%", boxSizing: "border-box" }}>
                    <div style={{ display:"flex", alignItems:"center", gap:6 }}>
                      <TeamBadge name={t.team_name} size={20} avatarUrl={t.photo_approved ? t.photo_url : null} style={{ fontSize:7, flexShrink:0 }} />
                      <span dir="auto" title={t.team_name} style={{ fontWeight:700, fontSize:13, flex:1, minWidth:0, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap", color:"#fff" }}>{t.team_name}</span>
                      <PowerCardDots teamName={t.team_name} />
                    </div>
                    {t.victory_song && (
                      <div style={{ fontSize:11, color:"rgba(255,255,255,0.35)", paddingLeft:13, marginTop:3, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>♪ {t.victory_song.replace(/\s*SQS\s*$/i,"").replace(/[-_]+$/,"").replace(/[-_]/g," ").trim()}</div>
                    )}
                  </div>
                ))}
              </>
            )}
            {(showRoundLeaders ? [...scores].sort((a, b) => b.round_points - a.round_points) : scores).map((s, i) => {
              const answered = teamHasAnswered(s.team_name);
              const ans = teamAnswer(s.team_name);
              const medal = i===0 ? "gold" : i===1 ? "silver" : i===2 ? "#cd7f32" : null;
              const isFastest = s.team_name === fastestTeam;
              const isBlocked = blockedTeams.includes(s.team_name);
              const isScrambled = scrambledTeams.includes(s.team_name);
              const questionAward = answersRevealed ? Object.entries(lastDeltasRef.current).find(([name]) => name.trim().toLowerCase() === s.team_name.trim().toLowerCase())?.[1] : undefined;
              // Host request: fit up to 25 teams in one column with zero
              // scrolling, at the SAME font sizes as before (the existing
              // 2-COL button in the header above remains the manual option
              // for genuinely larger rooms). The old layout stacked a full
              // second line under every team purely for the live-answer
              // preview/points-just-scored badge, doubling each team's
              // height - the single biggest thing standing between "a
              // handful visible" and "25 visible at once." Folded onto one
              // row: nothing removed, same text at the same sizes, just
              // packed side by side instead of stacked. Live-answer text
              // still shows (ellipsis-truncated if long) whenever a team
              // has actually answered; otherwise that space is simply empty.
              // Host, live tonight: "when the answers come in - colour the
              // answers right or wrong - red or green on the host screen -
              // rather than grey." This correct/incorrect computation used
              // to live entirely inside liveAnswer's own IIFE, so only the
              // answer TEXT got the green/red treatment - the little 8px
              // "has answered" dot at the end of the row (rendered
              // separately, below) stayed hardcoded to purple-if-answered/
              // grey-if-not regardless of whether the answer revealed as
              // right or wrong. Pulled the correctness check up a level so
              // both the text and the dot share one answer.
              const ord = answered ? submissionOrder(s.team_name) : null;
              const ansObj = answered ? teamAnswerObj(s.team_name) : null;
              const isNearestWins = currentQ?.question_type === "nearest_wins";
              // Host, live tonight: "if a team gets a correct answer, place
              // their answer in green in the team list, if they get it
              // wrong, indicate the answer in red." The previous version of
              // this fix gated correct/incorrect on answersRevealed, so the
              // colour only appeared AFTER the host clicked Reveal - while
              // answers were still coming in ("LIVE ANSWERS"/"X/X ANSWERED")
              // every row stayed the same grey regardless of right or
              // wrong, which is exactly the screenshot this was reported
              // against. The host already has the correct answer in front
              // of her on the question card the whole time a question is
              // live - unlike the players, seeing it early isn't a spoiler
              // for her - so this no longer waits for the reveal click.
              // nearest_wins has no live "correct" concept (fastestTeam is
              // only computed for the CURRENT question inside doCelebrate,
              // and would otherwise still be showing the PREVIOUS
              // question's closest team here) - that one stays gated on
              // answersRevealed. Every other question type's correct/
              // incorrect is a fixed fact the moment the answer is in.
              const nwIsClosest = isNearestWins && answersRevealed && s.team_name === fastestTeam;
              const correct = answered && !isNearestWins && ansObj && currentQ ? isAnswerCorrect(ansObj, currentQ) : null;
              const ansColor = nwIsClosest ? "#2EE06E" : correct === true ? "#2EE06E" : correct === false ? "#FF3B4E" : "rgba(255,255,255,0.72)";
              const dotColor = !answered ? "rgba(185,168,217,0.2)" : (nwIsClosest || correct === true) ? "#2EE06E" : correct === false ? "#FF3B4E" : "#D94FDC";
              // Host request: "colour code my fastest teams each answer" -
              // isFastest already put a border on the whole card and a
              // small bolt icon by the name, but the answer itself (the
              // thing a host is actually scanning down the list to
              // compare) looked identical to every other correct answer.
              // A gold highlight behind just this team's answer/points
              // makes the fastest team's row pop out at a glance among a
              // column of otherwise-identical green "correct" text.
              const liveAnswer = answered ? (
                <span style={{ display:"inline-flex", alignItems:"center", gap:5, minWidth:0, maxWidth:150, overflow:"hidden", ...(isFastest ? { background:"rgba(255,197,51,0.16)", border:"1px solid rgba(255,197,51,0.4)", borderRadius:7, padding:"2px 6px" } : {}) }}>
                  {ord !== null && <span style={{ fontSize:13, fontWeight:800, color:"rgba(255,255,255,0.5)", flexShrink:0 }}>#{ord}</span>}
                  <span style={{ fontSize:15, color:ansColor, fontWeight:600, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" as const }}>{ans}</span>
                  {questionAward !== undefined && <strong title="Points earned on this question" style={{ color: questionAward < 0 ? "#FF7D87" : "#2EE06E", fontSize: 15, whiteSpace: "nowrap", flexShrink:0 }}>{questionAward >= 0 ? "+" : ""}{questionAward}</strong>}
                </span>
              ) : null;
              // Host request: "change the small indication of a power card
              // being used to a larger coloured square on the teamname
              // section." The only power-card indicator previously shown
              // during live play was a separate "ACTIVE POWER CARDS THIS
              // ROUND" text list at the very bottom of the rail, disconnected
              // from the team's own row - a host scanning team names had
              // nothing there telling them a card was in play. Squares next
              // to the name itself, sized to actually read at a glance
              // (12px, not the old 9px PowerCardDots), fix both problems at
              // once - visible, and in the right place.
              const cardsUsedThisRound = unoCards.filter(c => sameTeam(c.team_name, s.team_name) && c.round_number === roundNumber);
              return (
                <div
                  key={s.team_name}
                  className={`qi-mc-team-card${isFastest ? " qi-mc-team-card--fastest" : ""}`}
                  onClick={() => setStatsTeam(s.team_name)}
                  title="Tap for this team's stats, block/shuffle and score controls"
                  style={{ width: "100%", boxSizing: "border-box", cursor: "pointer", display: "grid", gridTemplateColumns: "30px 32px minmax(0, 1fr) auto 8px auto", alignItems: "center", gap: 8, borderColor:isBlocked?"#FF3B4E":isFastest?"#BE26C1":medal||"rgba(255,255,255,0.12)" }}
                >
                  <span style={{ fontSize:18, fontWeight:800, color:medal||"rgba(255,255,255,0.45)", minWidth:26 }}>{i+1}.</span>
                  <TeamBadge name={s.team_name} size={24} avatarUrl={(() => { const t = teams.find(tm => tm.team_name === s.team_name); return t?.photo_approved ? t.photo_url : null; })()} style={{ fontSize:9, flexShrink:0 }} />
                  <span style={{ fontWeight:700, fontSize:16, minWidth:0, color:"#fff", display:"inline-flex", alignItems:"center", gap:5, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" as const }}>
                    <span dir="auto" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>{s.team_name}</span>
                    {isFastest && <IconBolt style={{ color:"#FFC533" }} />}
                    {isBlocked && <IconBlock style={{ color:"#FF3B4E" }} />}
                    {isScrambled && <IconShuffle style={{ color:"#D94FDC" }} />}
                    {cardsUsedThisRound.map(card => (
                      <span key={card.id} title={cardLabel[card.card_type] + " - played this round"} style={{ width:12, height:12, borderRadius:3, background:cardColor[card.card_type], boxShadow:"0 0 5px " + cardColor[card.card_type], flexShrink:0 }} />
                    ))}
                  </span>
                  {/* Always render this grid cell, even with nothing in it -
                      grid-template-columns has a fixed slot count, and a
                      conditionally-SKIPPED child (not just an empty one)
                      shifts every column after it over by one instead of
                      leaving a gap. */}
                  <span style={{ minWidth: 0 }}>{liveAnswer}</span>
                  <div style={{ width:8, height:8, borderRadius:"50%", background:dotColor, flexShrink:0 }} />
                  {showRoundLeaders ? (
                    <span style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", minWidth: 46 }}>
                      <span style={{ fontSize:21, fontWeight:800, color:"#2EE06E", textAlign:"right" as const, fontVariantNumeric:"tabular-nums", lineHeight: 1 }}>+{s.round_points}</span>
                      <span style={{ fontSize:11, fontWeight:600, color:"rgba(255,255,255,0.4)", lineHeight: 1.3 }}>{s.total_points} total</span>
                    </span>
                  ) : (
                    <span style={{ fontSize:21, fontWeight:800, color:"#BE26C1", minWidth:46, textAlign:"right" as const, fontVariantNumeric:"tabular-nums" }}>{s.total_points}</span>
                  )}
                </div>
              );
            })}
            {(() => {
              // Host: "i changed team name and hit boost. No need for
              // previous team name to be on the screen." A rename updates
              // every EXISTING uno_cards row to the new name, but a card
              // played from a handset that hasn't refreshed since the
              // rename still writes a brand-new row under the OLD name
              // (the rename dialog itself warns about this - the handset
              // has no live subscription to pick up a server-side rename).
              // That orphaned old name is exactly the ghost showing up
              // here. The colored square on the team's own row (added for
              // the same request, above) already covers every card played
              // under a name that still matches someone on the roster, so
              // this list is filtered down to genuinely orphaned cards
              // instead of ever printing a name nobody on the team list
              // recognizes.
              const thisRoundCards = unoCards.filter(c => c.round_number === roundNumber && teams.some(t => sameTeam(t.team_name, c.team_name)));
              return thisRoundCards.length > 0 && (
                <div style={{ marginTop:14, paddingTop:14, borderTop:"1px solid rgba(190,38,193,0.15)" }}>
                  <div style={{ fontSize:11, fontWeight:700, color:"rgba(190,38,193,0.65)", marginBottom:8, letterSpacing:2 }}>ACTIVE POWER CARDS THIS ROUND</div>
                  {thisRoundCards.map((card,i) => (
                    <div key={card.id||i} style={{ display:"flex", alignItems:"center", gap:6, padding:"5px 10px", borderRadius:8, background:"rgba(255,255,255,0.04)", marginBottom:4 }}>
                      <span style={{ color:cardColor[card.card_type], fontWeight:700, fontSize:11, minWidth:44 }}>{cardLabel[card.card_type]}</span>
                      <span style={{ color:"rgba(255,255,255,0.65)", fontSize:11 }}>{card.team_name}</span>
                    </div>
                  ))}
                </div>
              );
            })()}
          </section>
        </aside>
      {FEATURE_FLAGS.diagnostics && <HostDiagnostics
        open={diagnosticsOpen}
        display={displayHealth}
        onClose={() => setDiagnosticsOpen(false)}
        session={{ id: sessionId, pin: sessionPin, eventName: sessionEventName, quizPlan: sessionQuizPlan, venue: venueName, host: hostIdentity, phase: hostPhase, roundName: selectedRound?.name, roundNumber, questionIndex: qIdx, questionCount: selectedRound?.questions.length || 0, status: connected ? "active" : "disconnected", connectedAt }}
        teams={teams}
        answers={answers}
        timer={{ remaining: timeLeft, running: hostPhase === "timer" && timeLeft > 0, duration: timerDuration }}
        realtime={{ status: realtimeStatus, lastSync: realtimeLastSync, lastReconnect: realtimeLastReconnect, errors: realtimeErrors }}
        onResyncSession={diagnosticsResyncSession}
        onRestartSubscriptions={() => { if (sessionPin) subscribeToUpdates(sessionPin); }}
        onRefreshDisplay={() => { if (sessionPin) window.open(`/host/display?pin=${encodeURIComponent(sessionPin)}`, "quizit-display"); }}
        onRefreshPlayers={diagnosticsRefreshPlayers}
      />}
    </div>
  );
}

export default function QuizController() {
  return (
    <Suspense fallback={<div style={{ minHeight:"100vh", background:"#0d0225", display:"flex", alignItems:"center", justifyContent:"center", color:"#BE26C1", fontSize:24 }}>Loading...</div>}>
      <QuizControllerInner />
    </Suspense>
  );
}
