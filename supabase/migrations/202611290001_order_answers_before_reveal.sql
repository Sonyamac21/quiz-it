begin;
set local lock_timeout = '3s';

-- Hold the session row through the answer commit so a host reveal cannot
-- overtake a submission that already passed the open-question check.
create or replace function quiz_private.check_answer_window() returns trigger
language plpgsql security definer set search_path=public as $$
declare s public.sessions%rowtype; deadline timestamptz;
begin
  if quiz_private.owns_session(new.session_pin) then return new; end if;
  select * into s from public.sessions where pin=new.session_pin for share;
  if not found or s.status <> 'active' or s.phase not in ('question','timer','hot_seat','pursuit')
    or new.round_number is distinct from s.round_number or new.question_index is distinct from s.current_question_index
    or nullif(trim(new.answer_text),'') is null
    or (s.phase='pursuit' and s.pursuit_status <> 'question')
    or (s.phase='hot_seat' and (s.hot_seat_team is distinct from new.team_name or s.hot_seat_status <> 'claimed'))
  then raise exception 'This question is not accepting answers' using errcode='42501'; end if;
  deadline := case when s.phase='hot_seat' then s.hot_seat_answer_started_at+make_interval(secs=>coalesce(s.hot_seat_answer_duration,15))
    else s.timer_started_at+make_interval(secs=>s.timer_duration) end;
  if deadline is not null and clock_timestamp()>deadline+interval '1.5 seconds' then
    raise exception 'The answer deadline has passed' using errcode='42501';
  end if;
  return new;
end $$;

commit;
