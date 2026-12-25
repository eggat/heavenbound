begin;
create schema if not exists ride_private;
revoke all on schema ride_private from public, anon, authenticated;

create table if not exists ride_private.recommendations (
  id integer generated always as identity primary key,
  site text not null check (site in ('nhentai', 'wnacg', 'jmcomic', 'pixiv')),
  code text not null check (code ~ '^[1-9][0-9]{0,11}$')
);
alter table ride_private.recommendations add column if not exists title text;
alter table ride_private.recommendations add column if not exists removed_at timestamptz;
create unique index if not exists ride_active_recommendation
  on ride_private.recommendations (site, code) where removed_at is null;
alter table ride_private.recommendations drop constraint if exists recommendations_site_code_key;
create index if not exists ride_recommendations_site_id on ride_private.recommendations (site, id desc);

create table if not exists ride_private.votes (
  recommendation_id integer not null references ride_private.recommendations (id) on delete cascade,
  github_id text not null,
  primary key (recommendation_id, github_id)
);
-- Preserve existing GitHub votes and use account IDs for every new vote.
alter table ride_private.votes add column if not exists voter_id uuid;
create unique index if not exists ride_voter_account on ride_private.votes (recommendation_id, voter_id);
update ride_private.votes v set voter_id = i.user_id
from auth.identities i
where v.voter_id is null and i.provider = 'github' and i.provider_id = v.github_id;

-- Recommendation reaction columns
alter table ride_private.votes add column if not exists direction text not null default 'down'
  check (direction in ('up', 'down'));
alter table ride_private.recommendations add column if not exists like_count integer not null default 0;
create index if not exists ride_recommendations_rank on ride_private.recommendations (like_count desc, id desc)
  where removed_at is null;
create index if not exists ride_recommendations_site_rank on ride_private.recommendations (site, like_count desc, id desc)
  where removed_at is null;
-- End recommendation reaction columns

-- Administrator roster
create table if not exists ride_private.admin_account (
  user_id uuid not null references auth.users(id) on delete cascade
);
alter table ride_private.admin_account drop column if exists singleton;
alter table ride_private.admin_account
  add column if not exists granted_by uuid references auth.users(id) on delete set null;
alter table ride_private.admin_account
  add column if not exists granted_at timestamptz;
alter table ride_private.admin_account add column if not exists is_owner boolean not null default false;
create unique index if not exists ride_admin_user on ride_private.admin_account (user_id);
-- End administrator roster

create table if not exists ride_private.registration_quota (
  day date primary key,
  attempts integer not null
);
create table if not exists ride_private.write_quota (
  user_id uuid not null references auth.users(id) on delete cascade,
  action text not null check (action in ('add', 'vote')),
  bucket timestamptz not null,
  attempts integer not null,
  primary key (user_id, action)
);
alter table ride_private.write_quota enable row level security;
alter table ride_private.recommendations enable row level security;
alter table ride_private.votes enable row level security;
alter table ride_private.admin_account enable row level security;
alter table ride_private.registration_quota enable row level security;
revoke all on all tables in schema ride_private from public, anon, authenticated;

create or replace function ride_private.current_github_id()
returns text language sql stable set search_path = '' as $$
  select provider_id from auth.identities
  where user_id = auth.uid() and provider = 'github'
  order by created_at limit 1
$$;
revoke all on function ride_private.current_github_id() from public, anon, authenticated;

create or replace function ride_private.current_member()
returns uuid language sql stable set search_path = '' as $$
  select u.id from auth.users u
  join auth.sessions s on s.user_id = u.id
    and s.id = nullif(auth.jwt()->>'session_id', '')::uuid
    and (s.not_after is null or s.not_after > now())
  where u.id = auth.uid() and u.email_confirmed_at is not null
    and not coalesce(u.is_anonymous, false)
    and (u.banned_until is null or u.banned_until <= now())
$$;
revoke all on function ride_private.current_member() from public, anon, authenticated;

create or replace function ride_private.reserve_write(p_user uuid, p_action text, p_limit integer)
returns boolean language plpgsql set search_path = '' as $$
declare
  current_bucket timestamptz := date_bin(interval '10 minutes', now(), timestamptz '2000-01-01 00:00:00+00');
begin
  insert into ride_private.write_quota(user_id, action, bucket, attempts)
    values (p_user, p_action, current_bucket, 1)
  on conflict (user_id, action) do update set
    attempts = case when ride_private.write_quota.bucket < excluded.bucket
      then 1 else ride_private.write_quota.attempts + 1 end,
    bucket = greatest(ride_private.write_quota.bucket, excluded.bucket)
  where ride_private.write_quota.bucket < excluded.bucket or ride_private.write_quota.attempts < p_limit;
  return found;
end
$$;
revoke all on function ride_private.reserve_write(uuid, text, integer) from public, anon, authenticated;

create or replace function public.ride_is_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from ride_private.admin_account a where a.user_id = ride_private.current_member())
$$;

-- Administrator audit log
create table if not exists ride_private.admin_action_log (
  id bigint generated always as identity primary key,
  occurred_at timestamptz not null default clock_timestamp(),
  action text not null check (action in ('remove_work', 'grant_admin', 'revoke_admin')),
  actor_id uuid not null,
  actor_username text,
  actor_provider text not null,
  target_user_id uuid,
  target_username text,
  target_provider text,
  work_id integer,
  work_site text,
  work_code text,
  work_title text,
  check (
    (action = 'remove_work' and work_id is not null and work_site is not null and work_code is not null
      and target_user_id is null)
    or (action in ('grant_admin', 'revoke_admin') and target_user_id is not null and work_id is null)
  )
);
alter table ride_private.admin_action_log enable row level security;
revoke all on ride_private.admin_action_log from public, anon, authenticated;

create or replace function ride_private.account_label(p_user_id uuid)
returns table (username text, provider text)
language sql stable set search_path = '' as $$
  select case when u.email like '%@accounts.night-ride.invalid' then split_part(u.email, '@', 1)
      else github.username end,
    case when u.email like '%@accounts.night-ride.invalid' then 'site'
      when github.connected then 'github' else 'other' end
  from (values (p_user_id)) requesting(user_id)
  left join auth.users u on u.id = requesting.user_id
  left join lateral (
    select true as connected,
      coalesce(nullif(i.identity_data->>'user_name', ''), nullif(i.identity_data->>'preferred_username', '')) as username
    from auth.identities i where i.user_id = requesting.user_id and i.provider = 'github'
    order by i.created_at limit 1
  ) github on true
$$;

create or replace function ride_private.record_admin_action(
  p_action text, p_actor_id uuid, p_target_id uuid default null,
  p_work_id integer default null, p_site text default null, p_code text default null, p_title text default null
)
returns void language sql set search_path = '' as $$
  insert into ride_private.admin_action_log (
    action, actor_id, actor_username, actor_provider,
    target_user_id, target_username, target_provider, work_id, work_site, work_code, work_title
  )
  select p_action, p_actor_id, actor.username, actor.provider,
    p_target_id, target.username, target.provider, p_work_id, p_site, p_code, p_title
  from ride_private.account_label(p_actor_id) actor
  left join lateral ride_private.account_label(p_target_id) target on p_target_id is not null
$$;
revoke all on function ride_private.account_label(uuid) from public, anon, authenticated;
revoke all on function ride_private.record_admin_action(text, uuid, uuid, integer, text, text, text)
  from public, anon, authenticated;

create or replace function public.ride_admin_history(p_before bigint, p_limit integer)
returns table (
  id bigint, occurred_at timestamptz, action text, actor_username text, actor_provider text,
  target_username text, target_provider text, work_site text, work_code text, work_title text
)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (select 1 from ride_private.admin_account a where a.user_id = ride_private.current_member() and a.is_owner) then
    raise exception 'Owner permission required' using errcode = '42501';
  end if;
  return query
    select l.id, l.occurred_at, l.action, l.actor_username, l.actor_provider,
      l.target_username, l.target_provider, l.work_site, l.work_code, l.work_title
    from ride_private.admin_action_log l
    where p_before is null or l.id < p_before
    order by l.id desc
    limit least(greatest(coalesce(p_limit, 26), 1), 51);
end
$$;
revoke all on function public.ride_admin_history(bigint, integer) from public, anon, authenticated;
grant execute on function public.ride_admin_history(bigint, integer) to authenticated;
-- End administrator audit log

-- Administrator delegation
-- Owner-only delegation
create or replace function ride_private.lock_admin_roster()
returns uuid language plpgsql set search_path = '' as $$
declare
  actor uuid := ride_private.current_member();
begin
  if not exists (select 1 from ride_private.admin_account a where a.user_id = actor and a.is_owner) then
    raise exception 'Owner permission required' using errcode = '42501';
  end if;
  -- Recheck the active owner's authority after serializing roster changes.
  lock table ride_private.admin_account in share row exclusive mode;
  actor := ride_private.current_member();
  perform 1 from ride_private.admin_account a where a.user_id = actor and a.is_owner for key share;
  if not found then raise exception 'Owner permission required' using errcode = '42501'; end if;
  return actor;
end
$$;
revoke all on function ride_private.lock_admin_roster() from public, anon, authenticated;
-- End owner-only delegation

create or replace function public.ride_grant_admin(p_provider text, p_username text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := ride_private.lock_admin_roster();
  username text := lower(btrim(p_username));
  matches uuid[];
begin
  if not coalesce((p_provider = 'site' and username ~ '^[a-z0-9_]{4,24}$')
    or (p_provider = 'github' and username ~ '^[a-z0-9][a-z0-9-]{0,38}$'), false) then
    return 'invalid';
  end if;

  select array(select u.id from auth.users u
    where u.email_confirmed_at is not null and not coalesce(u.is_anonymous, false)
      and (u.banned_until is null or u.banned_until <= now())
      and ((p_provider = 'site' and u.email = username || '@accounts.night-ride.invalid')
        or (p_provider = 'github' and exists (
          select 1 from auth.identities i where i.user_id = u.id and i.provider = 'github'
            and lower(coalesce(nullif(i.identity_data->>'user_name', ''), i.identity_data->>'preferred_username')) = username
        )))
    limit 2) into matches;
  if cardinality(matches) = 0 then return 'missing'; end if;
  if cardinality(matches) > 1 then return 'ambiguous'; end if;

  insert into ride_private.admin_account (user_id, granted_by, granted_at)
  values (matches[1], actor, now())
  on conflict (user_id) do nothing;
  if not found then return 'already_admin'; end if;
  perform ride_private.record_admin_action('grant_admin', actor, matches[1]);
  return 'granted';
end
$$;

-- Protected administrator
create unique index if not exists ride_single_owner on ride_private.admin_account (is_owner) where is_owner;

create or replace function public.ride_admin_roster()
returns table (user_id uuid, username text, provider text, is_self boolean, is_owner boolean)
language plpgsql stable security definer set search_path = '' as $$
declare
  actor uuid := ride_private.current_member();
begin
  if not exists (select 1 from ride_private.admin_account a where a.user_id = actor) then
    raise exception 'Administrator required' using errcode = '42501';
  end if;
  return query
    select a.user_id, identity.username, identity.provider, a.user_id = actor, a.is_owner
    from ride_private.admin_account a
    cross join lateral ride_private.account_label(a.user_id) identity
    order by a.is_owner desc, (a.user_id = actor) desc, 2 nulls last, a.user_id;
end
$$;

create or replace function public.ride_list_admins()
returns table (user_id uuid, username text, provider text, is_self boolean)
language sql stable security definer set search_path = '' as $$
  select roster.user_id, roster.username, roster.provider, roster.is_self
  from public.ride_admin_roster() roster
  order by roster.is_self desc, roster.username nulls last, roster.user_id
$$;

create or replace function public.ride_revoke_admin(p_user_id uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := ride_private.lock_admin_roster();
begin
  if p_user_id = actor then return 'self'; end if;
  if exists (select 1 from ride_private.admin_account a where a.user_id = p_user_id and a.is_owner) then
    return 'protected';
  end if;
  delete from ride_private.admin_account a where a.user_id = p_user_id;
  if not found then return 'missing'; end if;
  perform ride_private.record_admin_action('revoke_admin', actor, p_user_id);
  return 'revoked';
end
$$;

revoke all on function public.ride_admin_roster() from public, anon, authenticated;
revoke all on function public.ride_list_admins() from public, anon, authenticated;
revoke all on function public.ride_revoke_admin(uuid) from public, anon, authenticated;
grant execute on function public.ride_admin_roster(), public.ride_list_admins(),
  public.ride_revoke_admin(uuid) to authenticated;
-- End protected administrator

revoke all on function public.ride_grant_admin(text, text) from public, anon, authenticated;
grant execute on function public.ride_grant_admin(text, text) to authenticated;
-- End administrator delegation

-- Administrator view preference
create table if not exists ride_private.admin_view_preferences (
  user_id uuid primary key references auth.users(id) on delete cascade,
  member_view boolean not null
);
alter table ride_private.admin_view_preferences enable row level security;
revoke all on ride_private.admin_view_preferences from public, anon, authenticated;

create or replace function public.ride_admin_view(
  p_member_view boolean default null, p_initialize_only boolean default false
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := ride_private.current_member();
begin
  if not exists (select 1 from ride_private.admin_account a where a.user_id = actor) then
    raise exception 'Administrator required' using errcode = '42501';
  end if;

  if p_member_view is not null then
    insert into ride_private.admin_view_preferences as preference (user_id, member_view)
    values (actor, p_member_view)
    on conflict (user_id) do update set member_view = excluded.member_view
    where not coalesce(p_initialize_only, false)
      and preference.member_view is distinct from excluded.member_view;
  end if;

  return (select p.member_view from ride_private.admin_view_preferences p where p.user_id = actor);
end
$$;
revoke all on function public.ride_admin_view(boolean, boolean) from public, anon, authenticated;
grant execute on function public.ride_admin_view(boolean, boolean) to authenticated;
-- End administrator view preference

-- Administrator view realtime
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'realtime' and tablename = 'messages' and policyname = 'ride_admin_view_receive'
  ) then
    create policy ride_admin_view_receive on realtime.messages
      for select to authenticated using (
        extension = 'broadcast'
        and topic = (select realtime.topic())
        and topic = 'ride-admin-view:' || (select auth.uid())::text
        and (select public.ride_is_admin())
      );
  end if;
end
$$;

create or replace function ride_private.broadcast_admin_view()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform realtime.send('{}'::jsonb, 'changed', 'ride-admin-view:' || new.user_id::text, true);
  return null;
end
$$;
revoke all on function ride_private.broadcast_admin_view() from public, anon, authenticated;

create or replace trigger ride_admin_view_changed
  after insert or update of member_view on ride_private.admin_view_preferences
  for each row execute function ride_private.broadcast_admin_view();
-- End administrator view realtime

drop function if exists public.ride_list(text, integer, integer);
-- Recommendation lists
create or replace function public.ride_list(p_site text, p_before integer, p_limit integer)
returns table (id integer, site text, code text, votes integer, voted boolean, title text)
language sql stable security definer set search_path = '' as $$
  with page as (
    select r.* from ride_private.recommendations r
    where r.removed_at is null and (p_site is null or r.site = p_site)
      and (p_before is null or r.id < p_before)
    order by r.id desc limit least(greatest(coalesce(p_limit, 25), 1), 100)
  )
  select p.id, p.site, p.code, count(v.github_id)::integer,
         coalesce(bool_or(v.voter_id = auth.uid() or v.github_id = ride_private.current_github_id()), false),
         p.title
  from page p left join ride_private.votes v on v.recommendation_id = p.id and v.direction = 'down'
  group by p.id, p.site, p.code, p.title order by p.id desc
$$;

-- Recommendation sort selection
create or replace function public.ride_pick_list(
  p_site text, p_before_likes integer, p_before_id integer, p_limit integer, p_sort text
)
returns table (id integer, site text, code text, likes integer, votes integer, reaction text, title text)
language sql stable security definer set search_path = '' as $$
  with page as (
    select r.*,
      case when p_sort = 'likes' then r.like_count else 0 end as sort_score
    from ride_private.recommendations r
    where r.removed_at is null and (p_site is null or r.site = p_site)
      and p_sort in ('likes', 'latest')
      and (p_before_id is null or case when p_sort = 'latest' then r.id < p_before_id
                                     else (r.like_count, r.id) < (p_before_likes, p_before_id) end)
    order by sort_score desc, r.id desc limit least(greatest(coalesce(p_limit, 25), 1), 100)
  )
  select p.id, p.site, p.code, p.like_count,
    count(*) filter (where v.direction = 'down')::integer,
    (array_agg(v.direction order by (v.voter_id = auth.uid()) desc nulls last)
      filter (where v.voter_id = auth.uid() or v.github_id = ride_private.current_github_id()))[1],
    p.title
  from page p left join ride_private.votes v on v.recommendation_id = p.id
  group by p.id, p.site, p.code, p.title, p.like_count, p.sort_score
  order by p.sort_score desc, p.id desc
$$;
revoke all on function public.ride_pick_list(text, integer, integer, integer, text) from public, anon, authenticated;
grant execute on function public.ride_pick_list(text, integer, integer, integer, text) to anon, authenticated;

create or replace function public.ride_ranked_list(p_site text, p_before_likes integer, p_before_id integer, p_limit integer)
returns table (id integer, site text, code text, likes integer, votes integer, reaction text, title text)
language sql stable security definer set search_path = '' as $$
  select * from public.ride_pick_list(p_site, p_before_likes, p_before_id, p_limit, 'likes')
$$;
revoke all on function public.ride_ranked_list(text, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.ride_ranked_list(text, integer, integer, integer) to anon, authenticated;
-- End recommendation sort selection
-- End recommendation lists

drop function if exists public.ride_add(text, text);
create or replace function public.ride_add(p_site text, p_code text, p_title text default null)
returns text language plpgsql security definer set search_path = '' as $$
declare
  member uuid := ride_private.current_member();
begin
  if member is null then
    raise exception 'Sign-in required' using errcode = '42501';
  end if;
  if not ride_private.reserve_write(member, 'add', 12) then return 'rate_limited'; end if;
  insert into ride_private.recommendations (site, code, title)
    values (p_site, p_code, nullif(left(btrim(regexp_replace(p_title, U&'[[:cntrl:]\202A-\202E\2066-\2069]', ' ', 'g')), 200), ''))
    on conflict (site, code) where removed_at is null do nothing;
  if found then return 'added'; end if;
  return 'duplicate';
end
$$;

create or replace function public.ride_jm_title(p_code text)
returns text language sql stable security definer set search_path = '' as $$
  select title from ride_private.recommendations
  where site = 'jmcomic' and code = p_code and removed_at is null
$$;
revoke all on function public.ride_jm_title(text) from public, anon, authenticated;
grant execute on function public.ride_jm_title(text) to anon, authenticated;

-- Recommendation vote state
create or replace function public.ride_set_reaction(p_id integer, p_direction text, p_active boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  voter uuid := ride_private.current_member();
  github_account text := ride_private.current_github_id();
  vote_key text;
  previous_direction text;
  current_direction text;
  outcome text;
  likes integer;
  dislikes integer;
begin
  if voter is null then raise exception 'Sign-in required' using errcode = '42501'; end if;
  if p_active is null or not coalesce(p_direction in ('up', 'down'), false) then
    raise exception 'Valid reaction state required' using errcode = '22023';
  end if;
  if not ride_private.reserve_write(voter, 'vote', 30) then
    return jsonb_build_object('status', 'rate_limited');
  end if;
  perform 1 from ride_private.recommendations where id = p_id and removed_at is null for update;
  if not found then return jsonb_build_object('status', 'missing'); end if;

  select v.github_id, v.direction into vote_key, previous_direction
  from ride_private.votes v where v.recommendation_id = p_id
    and (v.voter_id = voter or v.github_id = github_account)
  order by (v.voter_id = voter) desc nulls last limit 1;
  current_direction := previous_direction;
  if p_active then
    outcome := 'duplicate';
    if previous_direction is distinct from p_direction then
      if vote_key is null then
        insert into ride_private.votes (recommendation_id, github_id, voter_id, direction)
          values (p_id, coalesce(github_account, 'account:' || voter::text), voter, p_direction);
      else
        update ride_private.votes set direction = p_direction where recommendation_id = p_id and github_id = vote_key;
      end if;
      outcome := 'voted';
      current_direction := p_direction;
    end if;
  else
    outcome := 'not_voted';
    if previous_direction = p_direction then
      delete from ride_private.votes where recommendation_id = p_id and github_id = vote_key;
      outcome := 'unvoted';
      current_direction := null;
    end if;
  end if;

  select count(*) filter (where direction = 'up')::integer,
    count(*) filter (where direction = 'down')::integer
  into likes, dislikes from ride_private.votes where recommendation_id = p_id;
  update ride_private.recommendations set like_count = likes where id = p_id and like_count <> likes;
  if outcome = 'voted' and p_direction = 'down' and dislikes >= 3 then
    update ride_private.recommendations set removed_at = now() where id = p_id;
    outcome := 'removed';
  end if;
  return jsonb_build_object('status', outcome, 'likes', likes, 'votes', dislikes, 'reaction', current_direction);
end
$$;

create or replace function public.ride_set_vote(p_id integer, p_voted boolean)
returns jsonb language sql security definer set search_path = '' as $$
  select public.ride_set_reaction(p_id, 'down', p_voted) - 'likes' - 'reaction'
$$;

create or replace function public.ride_vote(p_id integer)
returns text language sql security definer set search_path = '' as $$
  select public.ride_set_vote(p_id, true)->>'status'
$$;
revoke all on function public.ride_set_vote(integer, boolean) from public, anon, authenticated;
revoke all on function public.ride_set_reaction(integer, text, boolean) from public, anon, authenticated;
grant execute on function public.ride_set_vote(integer, boolean) to authenticated;
grant execute on function public.ride_set_reaction(integer, text, boolean) to authenticated;
-- End recommendation vote state


-- Direct recommendation removal
create or replace function public.ride_remove(p_id integer)
returns text language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := ride_private.current_member();
  work record;
begin
  if not public.ride_is_admin() then raise exception 'Administrator required' using errcode = '42501'; end if;
  update ride_private.recommendations r set removed_at = now() where r.id = p_id and r.removed_at is null
    returning r.site, r.code, r.title into work;
  if not found then return 'missing'; end if;
  perform ride_private.record_admin_action('remove_work', actor, null, p_id, work.site, work.code, work.title);
  return 'removed';
end
$$;
-- End direct recommendation removal

-- Recommendation realtime
create table if not exists public.ride_board_revision (
  singleton boolean primary key default true check (singleton),
  revision bigint not null default 0
);
insert into public.ride_board_revision (singleton) values (true) on conflict do nothing;
alter table public.ride_board_revision enable row level security;
revoke all on public.ride_board_revision from public, anon, authenticated;
grant select on public.ride_board_revision to anon, authenticated;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'ride_board_revision' and policyname = 'ride_board_revision_read'
  ) then
    create policy ride_board_revision_read on public.ride_board_revision
      for select to anon, authenticated using (true);
  end if;
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') and not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'ride_board_revision'
  ) then
    alter publication supabase_realtime add table public.ride_board_revision;
  end if;
end
$$;

create or replace function ride_private.advance_board_revision()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update public.ride_board_revision set revision = revision + 1 where singleton;
  return null;
end
$$;
revoke all on function ride_private.advance_board_revision() from public, anon, authenticated;

create or replace trigger ride_recommendation_changed
  after insert or update of removed_at or delete on ride_private.recommendations
  for each row execute function ride_private.advance_board_revision();

create or replace trigger ride_reaction_changed
  after insert or update of direction or delete on ride_private.votes
  for each row execute function ride_private.advance_board_revision();
-- End recommendation realtime

create or replace function public.ride_reserve_registration()
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  delete from ride_private.registration_quota where day < current_date - 2;
  insert into ride_private.registration_quota (day, attempts) values (current_date, 1)
    on conflict (day) do update set attempts = ride_private.registration_quota.attempts + 1
    where ride_private.registration_quota.attempts < 120;
  return found;
end
$$;

revoke all on function public.ride_list(text, integer, integer) from public, anon, authenticated;
revoke all on function public.ride_add(text, text, text) from public, anon, authenticated;
revoke all on function public.ride_vote(integer) from public, anon, authenticated;
revoke all on function public.ride_is_admin() from public, anon, authenticated;
revoke all on function public.ride_remove(integer) from public, anon, authenticated;
revoke all on function public.ride_reserve_registration() from public, anon, authenticated;
grant execute on function public.ride_list(text, integer, integer) to anon, authenticated;
grant execute on function public.ride_add(text, text, text), public.ride_vote(integer),
  public.ride_is_admin(), public.ride_remove(integer) to authenticated;
grant execute on function public.ride_reserve_registration() to service_role;
-- Owner-only login history
create table if not exists ride_private.login_log (
  id bigint generated always as identity primary key,
  session_id uuid unique,
  user_id uuid not null,
  occurred_at timestamptz not null,
  username text,
  provider text not null,
  historical boolean not null default false,
  ip_address inet,
  user_agent text,
  check (session_id is not null or historical)
);
alter table ride_private.login_log add column if not exists ip_address inet;
alter table ride_private.login_log add column if not exists user_agent text;
create unique index if not exists ride_login_previous_account
  on ride_private.login_log (user_id) where session_id is null;
create index if not exists ride_login_chronology
  on ride_private.login_log (occurred_at desc, id desc);
create index if not exists ride_login_user_latest
  on ride_private.login_log (user_id, occurred_at desc, id desc);
alter table ride_private.login_log enable row level security;
revoke all on ride_private.login_log from public, anon, authenticated;

create or replace function ride_private.record_login()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into ride_private.login_log (session_id, user_id, occurred_at, username, provider, ip_address, user_agent)
  select new.id, new.user_id, coalesce(new.created_at, clock_timestamp()), identity.username, identity.provider,
    new.ip, left(new.user_agent, 512)
  from ride_private.account_label(new.user_id) identity
  on conflict (session_id) do update set
    ip_address = coalesce(ride_private.login_log.ip_address, excluded.ip_address),
    user_agent = coalesce(ride_private.login_log.user_agent, excluded.user_agent)
  where ride_private.login_log.ip_address is null or ride_private.login_log.user_agent is null;
  return new;
end
$$;
revoke all on function ride_private.record_login() from public, anon, authenticated;

create or replace trigger ride_record_login
  after insert or update of ip, user_agent on auth.sessions
  for each row execute function ride_private.record_login();

insert into ride_private.login_log (session_id, user_id, occurred_at, username, provider, historical, ip_address, user_agent)
select s.id, s.user_id, coalesce(s.created_at, clock_timestamp()), identity.username, identity.provider, true,
  s.ip, left(s.user_agent, 512)
from auth.sessions s
cross join lateral ride_private.account_label(s.user_id) identity
on conflict (session_id) do nothing;

update ride_private.login_log l set
  ip_address = coalesce(l.ip_address, s.ip),
  user_agent = coalesce(l.user_agent, left(s.user_agent, 512))
from auth.sessions s
where l.session_id = s.id and (l.ip_address is null or l.user_agent is null);

insert into ride_private.login_log (user_id, occurred_at, username, provider, historical)
select u.id, u.last_sign_in_at, identity.username, identity.provider, true
from auth.users u
cross join lateral ride_private.account_label(u.id) identity
where u.last_sign_in_at is not null
  and not exists (select 1 from ride_private.login_log l where l.user_id = u.id)
on conflict do nothing;

create or replace function public.ride_login_history(
  p_before_time timestamptz default null, p_before_id bigint default null, p_limit integer default 26
)
returns table (id bigint, occurred_at timestamptz, username text, provider text, historical boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (
    select 1 from ride_private.admin_account a
    where a.user_id = ride_private.current_member() and a.is_owner
  ) then
    raise exception 'Owner permission required' using errcode = '42501';
  end if;
  if (p_before_time is null) <> (p_before_id is null) then
    raise exception 'Both cursor fields are required' using errcode = '22023';
  end if;
  return query
    select l.id, l.occurred_at, l.username, l.provider, l.historical
    from ride_private.login_log l
    where p_before_time is null or (l.occurred_at, l.id) < (p_before_time, p_before_id)
    order by l.occurred_at desc, l.id desc
    limit least(greatest(coalesce(p_limit, 26), 1), 51);
end
$$;
revoke all on function public.ride_login_history(timestamptz, bigint, integer) from public, anon, authenticated;
grant execute on function public.ride_login_history(timestamptz, bigint, integer) to authenticated;
-- End owner-only login history

-- Owner-only registered member list
create or replace function public.ride_members(
  p_before_time timestamptz default null, p_before_id uuid default null, p_limit integer default 26
)
returns table (
  member_id uuid, registered_at timestamptz, username text, provider text,
  last_login_at timestamptz, ip_address text, user_agent text
)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (
    select 1 from ride_private.admin_account a
    where a.user_id = ride_private.current_member() and a.is_owner
  ) then
    raise exception 'Owner permission required' using errcode = '42501';
  end if;
  if (p_before_time is null) <> (p_before_id is null) then
    raise exception 'Both cursor fields are required' using errcode = '22023';
  end if;
  return query
    select u.id, u.created_at, identity.username, identity.provider,
      coalesce(latest.occurred_at, u.last_sign_in_at), host(latest.ip_address), latest.user_agent
    from auth.users u
    cross join lateral ride_private.account_label(u.id) identity
    left join lateral (
      select l.occurred_at, l.ip_address, l.user_agent from ride_private.login_log l
      where l.user_id = u.id order by l.occurred_at desc, l.id desc limit 1
    ) latest on true
    where not coalesce(u.is_anonymous, false)
      and (p_before_time is null or (u.created_at, u.id) < (p_before_time, p_before_id))
    order by u.created_at desc, u.id desc
    limit least(greatest(coalesce(p_limit, 26), 1), 51);
end
$$;
revoke all on function public.ride_members(timestamptz, uuid, integer) from public, anon, authenticated;
grant execute on function public.ride_members(timestamptz, uuid, integer) to authenticated;
-- End owner-only registered member list

notify pgrst, 'reload schema';
commit;
