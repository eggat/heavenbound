import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const schema = await readFile(new URL('../supabase/schema.sql', import.meta.url), 'utf8');

async function setup(t, legacyAdmin) {
  const database = new PGlite();
  t.after(() => database.close());
  await database.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    grant usage on schema auth to authenticated;
    create table auth.users (
      id uuid primary key, email_confirmed_at timestamptz, is_anonymous boolean, banned_until timestamptz, email text,
      last_sign_in_at timestamptz, created_at timestamptz default now()
    );
    create table auth.identities (user_id uuid, provider text, provider_id text, created_at timestamptz, identity_data jsonb);
    create table auth.sessions (
      id uuid primary key, user_id uuid, not_after timestamptz, created_at timestamptz default now(),
      ip inet, user_agent text
    );
    create function auth.jwt() returns jsonb language sql stable as
      'select coalesce(nullif(current_setting(''request.jwt.claims'', true), '''')::jsonb, ''{}'')';
    create function auth.uid() returns uuid language sql stable as 'select (auth.jwt()->>''sub'')::uuid';
    create schema realtime;
    grant usage on schema realtime to authenticated;
    create table realtime.messages (payload jsonb, event text, topic text, private boolean, extension text);
    alter table realtime.messages enable row level security;
    grant select on realtime.messages to authenticated;
    create function realtime.topic() returns text language sql stable as
      'select current_setting(''realtime.topic'', true)';
    create function realtime.send(jsonb, text, text, boolean) returns void language sql as
      'insert into realtime.messages values ($1, $2, $3, $4, ''broadcast'')';
  `);
  if (legacyAdmin) {
    await database.exec(`
      create schema ride_private;
      create table ride_private.admin_account (
        singleton boolean primary key default true check (singleton),
        user_id uuid not null references auth.users(id) on delete cascade
      );
    `);
    await database.query('insert into auth.users (id, email_confirmed_at) values ($1, now())', [legacyAdmin.sub]);
    await database.query('insert into auth.sessions (id, user_id) values ($1, $2)', [legacyAdmin.session_id, legacyAdmin.sub]);
    await database.query('insert into ride_private.admin_account (user_id) values ($1)', [legacyAdmin.sub]);
  }
  await database.exec(schema);
  return database;
}

async function scalar(database, sql, params = []) {
  const { rows: [row] } = await database.query(sql, params);
  return Object.values(row)[0];
}

async function account(database, { admin = false, owner = false, confirmed = true, banned = false, expired = false, email = null } = {}) {
  const user = randomUUID();
  const session = randomUUID();
  await database.query(
    "insert into auth.users (id, email_confirmed_at, is_anonymous, banned_until, email) values ($1, case when $2 then now() end, false, case when $3 then now()+interval '1 day' end, $4)",
    [user, confirmed, banned, email]
  );
  await database.query("insert into auth.sessions values ($1, $2, case when $3 then now()-interval '1 hour' end)",
    [session, user, expired]);
  if (admin || owner) await database.query('insert into ride_private.admin_account(user_id, is_owner) values ($1, $2)', [user, owner]);
  return { sub: user, session_id: session };
}

async function asRole(database, role, claims = {}) {
  await database.exec('reset role');
  await database.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify(claims)]);
  await database.exec('set role ' + role);
}

test('guests can read the board and cannot write or see private records', async t => {
  const database = await setup(t);
  await asRole(database, 'anon');
  assert.equal(await scalar(database, 'select count(*)::integer from public.ride_list(null, null, 10)'), 0);
  await assert.rejects(database.query("select public.ride_add('jmcomic','101','Example')"), /permission denied/);
  await assert.rejects(database.query("select public.ride_vote(1)"), /permission denied/);
  await assert.rejects(database.query('select public.ride_set_vote(1, false)'), /permission denied/);
  await assert.rejects(database.query("select public.ride_set_reaction(1, 'up', true)"), /permission denied/);
  await assert.rejects(database.query('select github_id from ride_private.votes'), /permission denied/);
  await assert.rejects(database.query('select public.ride_reserve_registration()'), /permission denied/);
  await assert.rejects(database.query("select public.ride_grant_admin('site', 'sample')"), /permission denied/);
  await assert.rejects(database.query('select * from public.ride_list_admins()'), /permission denied/);
  await assert.rejects(database.query('select public.ride_revoke_admin(null)'), /permission denied/);
});

test('the owner can grant accounts by login method and requires a live session', async t => {
  const moderator = { sub: randomUUID(), session_id: randomUUID() };
  const database = await setup(t, moderator);
  const siteUser = await account(database, { email: 'sample@accounts.night-ride.invalid' });
  const githubUser = await account(database);
  const bannedUser = await account(database, { email: 'banned@accounts.night-ride.invalid', banned: true });
  await database.query(`insert into auth.identities (user_id, provider, provider_id, identity_data)
    values ($1, 'github', '1', '{"user_name":"Sample"}')`, [githubUser.sub]);
  const grant = (provider, name) => scalar(database, 'select public.ride_grant_admin($1, $2)', [provider, name]);

  await asRole(database, 'authenticated', siteUser);
  await assert.rejects(grant('site', 'sample'), /Owner permission required/);
  await assert.rejects(database.query('select user_id from ride_private.admin_account'), /permission denied/);

  await asRole(database, 'authenticated', moderator);
  assert.equal(await scalar(database, 'select public.ride_is_admin()'), true);
  await assert.rejects(grant('site', 'sample'), /Owner permission required/);
  await database.exec('reset role');
  await database.query('update ride_private.admin_account set is_owner = true where user_id = $1', [moderator.sub]);
  await asRole(database, 'authenticated', moderator);
  assert.equal(await grant('site', 'banned'), 'missing');
  assert.equal(await grant('site', ' Sample '), 'granted');
  assert.equal(await grant('site', 'sample'), 'already_admin');
  assert.equal(await grant(null, 'sample'), 'invalid');

  await asRole(database, 'authenticated', githubUser);
  assert.equal(await scalar(database, 'select public.ride_is_admin()'), false);

  await asRole(database, 'authenticated', siteUser);
  assert.equal(await scalar(database, 'select public.ride_is_admin()'), true);
  await assert.rejects(grant('github', 'sample'), /Owner permission required/);
  await asRole(database, 'authenticated', moderator);
  assert.equal(await grant('github', 'sample'), 'granted');

  await database.exec('reset role');
  assert.equal(await scalar(database, 'select granted_by from ride_private.admin_account where user_id=$1', [siteUser.sub]), moderator.sub);
  assert.equal(await scalar(database, 'select granted_by from ride_private.admin_account where user_id=$1', [githubUser.sub]), moderator.sub);
  assert.equal(await scalar(database, 'select count(*)::integer from ride_private.admin_account where user_id=$1', [bannedUser.sub]), 0);
  await database.exec(schema);
  assert.equal(await scalar(database, 'select count(*)::integer from ride_private.admin_account'), 3);
  await database.query('delete from auth.sessions where id=$1', [moderator.session_id]);
  await asRole(database, 'authenticated', moderator);
  await assert.rejects(grant('site', 'sample'), /Owner permission required/);
});

test('writes need a confirmed user and a live session belonging to that user', async t => {
  const database = await setup(t);
  const active = await account(database);
  const other = await account(database);
  const expired = await account(database, { expired: true });
  const banned = await account(database, { banned: true });
  const unconfirmed = await account(database, { confirmed: false });
  for (const claims of [expired, banned, unconfirmed, { sub: active.sub }, { ...active, session_id: other.session_id }]) {
    await asRole(database, 'authenticated', claims);
    await assert.rejects(database.query("select public.ride_add('jmcomic','101','Example')"), /Sign-in required/);
  }

  await asRole(database, 'authenticated', active);
  assert.equal(await scalar(database, "select public.ride_add('jmcomic','101','Example')"), 'added');
  await database.exec('reset role');
  await database.query('delete from auth.sessions where id = $1', [active.session_id]);
  await asRole(database, 'authenticated', active);
  await assert.rejects(database.query("select public.ride_vote(1)"), /Sign-in required/);
});

test('the roster distinguishes same-name admins and allows the owner to revoke only another administrator', async t => {
  const database = await setup(t);
  const first = await account(database, { owner: true, email: 'sample@accounts.night-ride.invalid' });
  const second = await account(database, { admin: true });
  const member = await account(database);
  await database.query(`insert into auth.identities (user_id, provider, provider_id, identity_data)
    values ($1, 'github', '1', '{"user_name":"sample"}')`, [second.sub]);
  const list = () => database.query('select * from public.ride_list_admins()');
  const revoke = target => scalar(database, 'select public.ride_revoke_admin($1)', [target]);

  await asRole(database, 'authenticated', member);
  await assert.rejects(list(), /Administrator required/);
  await assert.rejects(revoke(first.sub), /Owner permission required/);

  await asRole(database, 'authenticated', first);
  assert.deepEqual((await list()).rows, [
    { user_id: first.sub, username: 'sample', provider: 'site', is_self: true },
    { user_id: second.sub, username: 'sample', provider: 'github', is_self: false }
  ]);
  assert.equal(await revoke(first.sub), 'self');
  assert.equal(await revoke(second.sub), 'revoked');
  assert.equal(await revoke(second.sub), 'missing');
  assert.equal(await revoke(first.sub), 'self');
  assert.equal((await list()).rows.length, 1);

  await asRole(database, 'authenticated', second);
  assert.equal(await scalar(database, 'select public.ride_is_admin()'), false);
  assert.equal(await scalar(database, "select public.ride_add('jmcomic','601','Member recommendation')"), 'added');
  await assert.rejects(list(), /Administrator required/);
  await assert.rejects(revoke(first.sub), /Owner permission required/);
  await assert.rejects(database.query("select public.ride_grant_admin('github', 'sample')"), /Owner permission required/);
  await assert.rejects(database.query('select public.ride_remove(1)'), /Administrator required/);
});

test('only the designated GitHub administrator is protected from removal', async t => {
  const database = await setup(t);
  const owner = await account(database, { owner: true });
  const siteAccount = await account(database, { admin: true, email: 'eggat@accounts.night-ride.invalid' });
  const moderator = await account(database, { admin: true });
  const member = await account(database);
  await database.query(`insert into auth.identities (user_id, provider, provider_id, identity_data)
    values ($1, 'github', '123', '{"user_name":"eggat"}')`, [owner.sub]);
  const revoke = target => scalar(database, 'select public.ride_revoke_admin($1)', [target]);

  await asRole(database, 'anon');
  await assert.rejects(database.query('select * from public.ride_admin_roster()'), /permission denied/);
  await asRole(database, 'authenticated', member);
  await assert.rejects(database.query('select * from public.ride_admin_roster()'), /Administrator required/);

  await asRole(database, 'authenticated', moderator);
  const { rows } = await database.query('select * from public.ride_admin_roster()');
  assert.deepEqual(rows[0], {
    user_id: owner.sub, username: 'eggat', provider: 'github', is_self: false, is_owner: true
  });
  assert.equal(rows.find(row => row.user_id === siteAccount.sub).is_owner, false);
  await assert.rejects(database.query('update ride_private.admin_account set is_owner = true'), /permission denied/);
  await assert.rejects(revoke(owner.sub), /Owner permission required/);
  await assert.rejects(revoke(siteAccount.sub), /Owner permission required/);
  assert.equal(await scalar(database, "select public.ride_add('jmcomic','602','Moderator test')"), 'added');
  assert.equal(await scalar(database, 'select public.ride_remove(1)'), 'removed');

  await asRole(database, 'authenticated', owner);
  assert.equal(await scalar(database, 'select public.ride_is_admin()'), true);
  assert.equal(await revoke(owner.sub), 'self');
  assert.equal(await revoke(siteAccount.sub), 'revoked');
  assert.equal(await revoke(moderator.sub), 'revoked');
});

test('owner-only history records successful administrator actions with durable actor and target labels', async t => {
  const database = await setup(t);
  const owner = await account(database, { owner: true });
  const moderator = await account(database, { admin: true, email: 'mod_account@accounts.night-ride.invalid' });
  const member = await account(database, { email: 'new_admin@accounts.night-ride.invalid' });
  await database.query(`insert into auth.identities (user_id, provider, provider_id, identity_data)
    values ($1, 'github', '123', '{"user_name":"test-owner"}')`, [owner.sub]);
  const history = async (before = null, limit = 26) => (await database.query(
    'select * from public.ride_admin_history($1, $2)', [before, limit]
  )).rows;

  await asRole(database, 'anon');
  await assert.rejects(history(), /permission denied/);
  await asRole(database, 'authenticated', member);
  await assert.rejects(history(), /Owner permission required/);
  await assert.rejects(database.query('select public.ride_remove(1)'), /Administrator required/);
  assert.equal(await scalar(database, "select public.ride_add('jmcomic','784','Audit work')"), 'added');

  await asRole(database, 'authenticated', moderator);
  await assert.rejects(history(), /Owner permission required/);
  await assert.rejects(database.query('select * from ride_private.admin_action_log'), /permission denied/);
  await assert.rejects(database.query("select public.ride_grant_admin('site','new_admin')"), /Owner permission required/);
  assert.equal(await scalar(database, 'select public.ride_remove(1)'), 'removed');
  assert.equal(await scalar(database, 'select public.ride_remove(1)'), 'missing');

  await asRole(database, 'authenticated', owner);
  assert.equal(await scalar(database, "select public.ride_grant_admin('site','new_admin')"), 'granted');
  assert.equal(await scalar(database, "select public.ride_grant_admin('site','new_admin')"), 'already_admin');
  assert.equal(await scalar(database, 'select public.ride_revoke_admin($1)', [member.sub]), 'revoked');
  assert.equal(await scalar(database, 'select public.ride_revoke_admin($1)', [member.sub]), 'missing');
  assert.equal(await scalar(database, 'select public.ride_revoke_admin($1)', [owner.sub]), 'self');
  await assert.rejects(database.query("delete from ride_private.admin_action_log"), /permission denied/);

  const page = await history(null, 2);
  assert.deepEqual(page.map(row => [row.action, row.actor_username, row.actor_provider, row.target_username, row.target_provider]), [
    ['revoke_admin', 'test-owner', 'github', 'new_admin', 'site'],
    ['grant_admin', 'test-owner', 'github', 'new_admin', 'site']
  ]);
  const next = await history(page.at(-1).id);
  assert.deepEqual(next.map(row => [row.action, row.actor_username, row.actor_provider, row.work_site, row.work_code, row.work_title]), [
    ['remove_work', 'mod_account', 'site', 'jmcomic', '784', 'Audit work']
  ]);
  assert.ok([...page, ...next].every(row => Number.isFinite(new Date(row.occurred_at).getTime())));

  await database.exec('reset role');
  await database.query("update auth.users set email = 'renamed@accounts.night-ride.invalid' where id = $1", [member.sub]);
  await asRole(database, 'authenticated', owner);
  assert.equal((await history())[0].target_username, 'new_admin');
  await database.exec('reset role');
  await database.query('delete from auth.sessions where id = $1', [owner.session_id]);
  await asRole(database, 'authenticated', owner);
  await assert.rejects(history(), /Owner permission required/);
});

test('only a live owner can read durable server-recorded login history with stable pagination', async t => {
  const database = await setup(t);
  const owner = await account(database, { owner: true, email: 'owner@accounts.night-ride.invalid' });
  const moderator = await account(database, { admin: true, email: 'moderator@accounts.night-ride.invalid' });
  const member = await account(database, { email: 'visitor@accounts.night-ride.invalid' });
  const history = async (before = null, limit = 26) => (await database.query(
    'select * from public.ride_login_history($1, $2, $3)',
    [before?.occurred_at ?? null, before?.id ?? null, limit]
  )).rows;

  await asRole(database, 'anon');
  await assert.rejects(history(), /permission denied/);
  for (const viewer of [member, moderator]) {
    await asRole(database, 'authenticated', viewer);
    await assert.rejects(history(), /Owner permission required/);
    await assert.rejects(database.query('select * from ride_private.login_log'), /permission denied/);
    await assert.rejects(database.query('delete from ride_private.login_log'), /permission denied/);
  }
  await asRole(database, 'authenticated', owner);
  const first = await history(null, 1);
  assert.equal(first.length, 1);
  assert.equal(first[0].username, 'visitor');
  assert.equal(first[0].provider, 'site');
  assert.equal(first[0].historical, false);
  assert.deepEqual(Object.keys(first[0]).sort(), ['historical', 'id', 'occurred_at', 'provider', 'username']);
  assert.equal((await history(first[0])).length, 2);
  await assert.rejects(database.query('select public.ride_login_history(now(), null, 26)'), /Both cursor fields/);
  await assert.rejects(database.query('select * from ride_private.login_log'), /permission denied/);

  await database.exec('reset role');
  await database.query("update auth.users set email = 'renamed@accounts.night-ride.invalid' where id = $1", [member.sub]);
  await database.query('delete from auth.sessions where id = $1', [member.session_id]);
  await database.query('insert into auth.users (id, email, last_sign_in_at) values ($1, $2, $3)',
    [randomUUID(), 'previous@accounts.night-ride.invalid', '2001-01-01T00:00:00Z']);
  await database.exec(schema);
  await database.exec(schema);
  await asRole(database, 'authenticated', owner);
  const retained = await history();
  assert.equal(retained.length, 4);
  assert.equal(retained[0].username, 'visitor');
  assert.equal(retained.at(-1).username, 'previous');
  assert.equal(retained.at(-1).historical, true);

  await database.exec('reset role');
  await database.query("insert into auth.identities (user_id, provider, provider_id, identity_data) values ($1, 'github', '987', '{\"user_name\":\"github-owner\"}')", [owner.sub]);
  const githubUser = await account(database);
  await database.query("insert into auth.identities (user_id, provider, provider_id, identity_data) values ($1, 'github', '654', '{\"user_name\":\"github-user\"}')", [githubUser.sub]);
  for (let index = 0; index < 2; index++) {
    await database.query('insert into auth.sessions (id, user_id, created_at) values ($1, $2, $3)',
      [randomUUID(), githubUser.sub, '2030-01-01T00:00:00Z']);
  }
  await asRole(database, 'authenticated', owner);
  const latest = await history(null, 1);
  const following = await history(latest[0], 1);
  assert.equal(latest[0].username, 'github-user');
  assert.equal(latest[0].provider, 'github');
  assert.equal(new Date(following[0].occurred_at).getTime(), new Date(latest[0].occurred_at).getTime());
  assert.notEqual(following[0].id, latest[0].id);
  await database.exec('reset role');
  await database.query('delete from auth.sessions where id = $1', [owner.session_id]);
  await asRole(database, 'authenticated', owner);
  await assert.rejects(history(), /Owner permission required/);
});

test('only the owner can list every registered member once with retained latest IP and device', async t => {
  const database = await setup(t);
  const owner = await account(database, { owner: true, email: 'owner@accounts.night-ride.invalid' });
  const moderator = await account(database, { admin: true });
  const member = await account(database, { email: 'sample@accounts.night-ride.invalid' });
  const neverLoggedIn = randomUUID();
  await database.query('insert into auth.users (id, email) values ($1, $2)', [neverLoggedIn, 'new_member@accounts.night-ride.invalid']);
  await database.query("insert into auth.users (id, is_anonymous) values ($1, true)", [randomUUID()]);
  const agent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36';
  await database.query('update auth.sessions set ip = $1, user_agent = $2 where id = $3',
    ['203.0.113.8', agent, member.session_id]);
  const latestSession = randomUUID();
  await database.query('insert into auth.sessions (id, user_id, created_at, ip, user_agent) values ($1, $2, $3, $4, $5)',
    [latestSession, member.sub, '2030-02-01T00:00:00Z', '2001:db8::8', 'iPhone Safari/604.1']);
  await database.query('delete from auth.sessions where id = $1', [latestSession]);
  const members = async (before = null, limit = 26) => (await database.query(
    'select * from public.ride_members($1, $2, $3)',
    [before?.registered_at ?? null, before?.member_id ?? null, limit]
  )).rows;
  await asRole(database, 'anon');
  await assert.rejects(members(), /permission denied/);
  for (const viewer of [member, moderator]) {
    await asRole(database, 'authenticated', viewer);
    await assert.rejects(members(), /Owner permission required/);
  }
  await asRole(database, 'authenticated', owner);
  const rows = await members();
  assert.equal(rows.length, 4);
  assert.equal(new Set(rows.map(row => row.member_id)).size, 4);
  const sample = rows.find(row => row.member_id === member.sub);
  assert.equal(sample.ip_address, '2001:db8::8');
  assert.equal(sample.user_agent, 'iPhone Safari/604.1');
  const unused = rows.find(row => row.member_id === neverLoggedIn);
  assert.equal(unused.last_login_at, null);
  assert.equal(unused.ip_address, null);
  assert.equal(unused.user_agent, null);
  const page = await members(null, 2);
  const next = await members(page.at(-1), 2);
  assert.deepEqual([...page, ...next].map(row => row.member_id), rows.map(row => row.member_id));
  await assert.rejects(database.query('select public.ride_members(now(), null, 26)'), /Both cursor fields/);
  assert.ok(rows.every(row => !Object.hasOwn(row, 'email') && !Object.hasOwn(row, 'session_id')));
  await database.exec('reset role');
  await database.query('delete from auth.sessions where id = $1', [owner.session_id]);
  await asRole(database, 'authenticated', owner);
  await assert.rejects(members(), /Owner permission required/);
});

test('administrator view syncs between sessions and a legacy preference cannot undo an explicit return', async t => {
  const database = await setup(t);
  const first = await account(database, { admin: true });
  const second = await account(database, { owner: true });
  const member = await account(database);
  const anotherSession = { ...first, session_id: randomUUID() };
  await database.query('insert into auth.sessions (id, user_id) values ($1, $2)', [
    anotherSession.session_id, first.sub
  ]);
  const read = () => scalar(database, 'select public.ride_admin_view()');
  const save = (enabled, initializeOnly = false) => scalar(
    database, 'select public.ride_admin_view($1, $2)', [enabled, initializeOnly]
  );

  await asRole(database, 'anon');
  await assert.rejects(read(), /permission denied/);
  await asRole(database, 'authenticated', member);
  await assert.rejects(read(), /Administrator required/);
  await assert.rejects(save(true), /Administrator required/);

  await asRole(database, 'authenticated', first);
  assert.equal(await read(), null);
  assert.equal(await save(true, true), true);
  await assert.rejects(database.query('select * from ride_private.admin_view_preferences'), /permission denied/);

  await asRole(database, 'authenticated', anotherSession);
  assert.equal(await read(), true);
  assert.equal(await save(false), false);
  await asRole(database, 'authenticated', first);
  assert.equal(await save(true, true), false);
  assert.equal(await save(true), true);

  await asRole(database, 'authenticated', second);
  assert.equal(await read(), null);
  assert.equal(await save(false), false);
  await asRole(database, 'authenticated', { ...first, session_id: second.session_id });
  await assert.rejects(save(false), /Administrator required/);

  await asRole(database, 'authenticated', second);
  assert.equal(await scalar(database, 'select public.ride_revoke_admin($1)', [first.sub]), 'revoked');
  await asRole(database, 'authenticated', anotherSession);
  await assert.rejects(read(), /Administrator required/);
  await assert.rejects(save(false), /Administrator required/);
});

test('view changes broadcast only an invalidation to the owning administrator', async t => {
  const database = await setup(t);
  const first = await account(database, { admin: true });
  const second = await account(database, { owner: true });
  const member = await account(database);
  const topic = 'ride-admin-view:' + first.sub;
  const joinTopic = () => scalar(database, "select set_config('realtime.topic', $1, false)", [topic]);
  const messages = async () => (await database.query('select * from realtime.messages')).rows;

  await asRole(database, 'authenticated', first);
  await joinTopic();
  await scalar(database, 'select public.ride_admin_view(true)');
  await scalar(database, 'select public.ride_admin_view(true)');
  await scalar(database, 'select public.ride_admin_view(false)');
  const notification = { payload: {}, event: 'changed', topic, private: true, extension: 'broadcast' };
  assert.deepEqual(await messages(), [notification, notification]);

  for (const actor of [second, member]) {
    await asRole(database, 'authenticated', actor);
    await joinTopic();
    assert.deepEqual(await messages(), []);
  }

  await asRole(database, 'authenticated', second);
  await scalar(database, 'select public.ride_revoke_admin($1)', [first.sub]);
  await asRole(database, 'authenticated', first);
  await joinTopic();
  assert.deepEqual(await messages(), []);
});

test('a member can cancel their own vote and three current votes still remove a pick', async t => {
  const database = await setup(t);
  const first = await account(database);
  const second = await account(database);
  const third = await account(database);
  const setVote = voted => scalar(database, 'select public.ride_set_vote(1, $1)', [voted]);
  const list = () => database.query('select votes, voted from public.ride_list(null, null, 10)');
  await database.query("insert into ride_private.recommendations(site,code) values ('jmcomic','303')");
  await database.query("insert into auth.identities (user_id, provider, provider_id) values ($1, 'github', 'legacy')", [first.sub]);
  await database.query("insert into ride_private.votes(recommendation_id, github_id) values (1, 'legacy')");

  await asRole(database, 'authenticated', second);
  assert.deepEqual(await setVote(false), { status: 'not_voted', votes: 1 });
  assert.deepEqual(await setVote(true), { status: 'voted', votes: 2 });

  await asRole(database, 'authenticated', first);
  assert.deepEqual((await list()).rows, [{ votes: 2, voted: true }]);
  assert.deepEqual(await setVote(false), { status: 'unvoted', votes: 1 });
  assert.deepEqual(await setVote(false), { status: 'not_voted', votes: 1 });
  assert.deepEqual((await list()).rows, [{ votes: 1, voted: false }]);

  await asRole(database, 'authenticated', third);
  assert.deepEqual(await setVote(true), { status: 'voted', votes: 2 });
  assert.deepEqual(await setVote(true), { status: 'duplicate', votes: 2 });

  await asRole(database, 'authenticated', first);
  assert.equal(await scalar(database, 'select public.ride_vote(1)'), 'removed');
  assert.deepEqual(await setVote(false), { status: 'missing' });
  assert.deepEqual((await list()).rows, []);

  await database.exec('reset role');
  await database.query('delete from auth.sessions where id=$1', [first.session_id]);
  await asRole(database, 'authenticated', first);
  await assert.rejects(setVote(false), /Sign-in required/);
});

test('recommendation changes advance a read-only public revision without publishing vote records', async t => {
  const database = await setup(t);
  const admin = await account(database, { admin: true });
  const voter = await account(database);
  const revision = () => scalar(database, 'select revision::integer from public.ride_board_revision');
  const react = (direction, active = true) => scalar(database, 'select public.ride_set_reaction(1, $1, $2)', [direction, active]);

  await asRole(database, 'anon');
  const initial = await revision();
  await assert.rejects(database.query('update public.ride_board_revision set revision = 1000'), /permission denied/);
  await assert.rejects(database.query('select * from ride_private.votes'), /permission denied/);

  await asRole(database, 'authenticated', admin);
  assert.equal(await scalar(database, "select public.ride_add('wnacg','123','Example')"), 'added');
  const added = await revision();
  assert.ok(added > initial);
  assert.equal(await scalar(database, "select public.ride_add('wnacg','123','Duplicate')"), 'duplicate');
  assert.equal(await revision(), added);
  await assert.rejects(database.query('delete from public.ride_board_revision'), /permission denied/);

  await asRole(database, 'authenticated', voter);
  assert.equal((await react('up')).status, 'voted');
  const liked = await revision();
  assert.ok(liked > added);
  assert.equal((await react('up')).status, 'duplicate');
  assert.equal(await revision(), liked);
  assert.equal((await react('down')).status, 'voted');
  const disliked = await revision();
  assert.ok(disliked > liked);
  assert.equal((await react('down', false)).status, 'unvoted');
  const unvoted = await revision();
  assert.ok(unvoted > disliked);

  await asRole(database, 'authenticated', admin);
  assert.equal(await scalar(database, 'select public.ride_remove(1)'), 'removed');
  await asRole(database, 'anon');
  assert.ok(await revision() > unvoted);
  assert.equal(await scalar(database, 'select count(*)::integer from public.ride_list(null,null,10)'), 0);
});

test('thumbs up rank picks, cursor paging preserves ties, and switching reactions keeps one vote', async t => {
  const database = await setup(t);
  const first = await account(database);
  const second = await account(database);
  await database.query(`insert into ride_private.recommendations(site,code)
    values ('jmcomic','101'), ('nhentai','202'), ('jmcomic','303'), ('jmcomic','404')`);
  const react = (id, direction, active = true) => scalar(database,
    'select public.ride_set_reaction($1, $2, $3)', [id, direction, active]);
  const ranked = async (site = null, likes = null, id = null, limit = 10) => (await database.query(
    'select id, likes, votes, reaction from public.ride_ranked_list($1, $2, $3, $4)', [site, likes, id, limit])).rows;

  const picks = async (sort, site = null, likes = null, id = null, limit = 10) => (await database.query(
    'select id, likes, votes, reaction from public.ride_pick_list($1, $2, $3, $4, $5)', [site, likes, id, limit, sort])).rows;

  await asRole(database, 'authenticated', first);
  assert.deepEqual(await react(1, 'up'), { status: 'voted', likes: 1, votes: 0, reaction: 'up' });
  assert.deepEqual(await react(1, 'down', false), { status: 'not_voted', likes: 1, votes: 0, reaction: 'up' });
  assert.deepEqual(await react(1, 'up'), { status: 'duplicate', likes: 1, votes: 0, reaction: 'up' });
  await asRole(database, 'authenticated', second);
  assert.equal((await react(1, 'up')).likes, 2);
  assert.equal((await react(3, 'up')).likes, 1);
  assert.deepEqual((await ranked()).map(row => [row.id, row.likes]), [[1, 2], [3, 1], [4, 0], [2, 0]]);
  assert.deepEqual((await ranked(null, 1, 3, 2)).map(row => row.id), [4, 2]);
  assert.deepEqual((await ranked('jmcomic')).map(row => row.id), [1, 3, 4]);
  assert.deepEqual(await picks('likes'), await ranked());
  assert.deepEqual(await picks('likes', null, 1, 3, 2), await ranked(null, 1, 3, 2));
  const latestPage = await picks('latest', null, null, null, 2);
  assert.deepEqual(latestPage.map(row => [row.id, row.likes]), [[4, 0], [3, 1]]);
  const cursor = latestPage.at(-1);
  assert.deepEqual((await picks('latest', null, cursor.likes, cursor.id, 2)).map(row => row.id), [2, 1]);
  assert.deepEqual((await picks('latest', 'jmcomic')).map(row => row.id), [4, 3, 1]);

  await asRole(database, 'authenticated', first);
  assert.deepEqual(await react(1, 'down'), { status: 'voted', likes: 1, votes: 1, reaction: 'down' });
  assert.deepEqual((await ranked()).slice(0, 2), [
    { id: 3, likes: 1, votes: 0, reaction: null },
    { id: 1, likes: 1, votes: 1, reaction: 'down' }
  ]);
  assert.deepEqual(await react(1, 'down', false), { status: 'unvoted', likes: 1, votes: 0, reaction: null });

  await asRole(database, 'anon');
  assert.ok((await ranked()).every(row => row.reaction === null));
  assert.ok((await picks('latest')).every(row => row.reaction === null));
});

test('moderation access stops after sign-out, and a relisted work starts with zero votes', async t => {
  const database = await setup(t);
  const moderator = await account(database, { admin: true });
  const member = await account(database);
  await asRole(database, 'authenticated', member);
  assert.equal(await scalar(database, "select public.ride_add('jmcomic','202','Example')"), 'added');
  assert.equal(await scalar(database, "select public.ride_add('jmcomic','202','Duplicate')"), 'duplicate');
  assert.equal(await scalar(database, 'select public.ride_vote(1)'), 'voted');
  await assert.rejects(database.query("select public.ride_remove(1)"), /Administrator required/);

  await asRole(database, 'anon');
  assert.equal(await scalar(database, "select public.ride_jm_title('202')"), 'Example');
  await asRole(database, 'authenticated', moderator);
  assert.equal(await scalar(database, 'select public.ride_remove(1)'), 'removed');
  await asRole(database, 'anon');
  assert.equal(await scalar(database, "select public.ride_jm_title('202')"), null);
  await asRole(database, 'authenticated', member);
  assert.equal(await scalar(database, "select public.ride_add('jmcomic','202','Updated example')"), 'added');
  assert.equal(await scalar(database, 'select votes from public.ride_list(null,null,10)'), 0);
  assert.equal(await scalar(database, 'select public.ride_vote(1)'), 'missing');
  await asRole(database, 'anon');
  assert.equal(await scalar(database, "select public.ride_jm_title('202')"), 'Updated example');

  await database.exec('reset role');
  await database.query('delete from auth.sessions where id = $1', [moderator.session_id]);
  await asRole(database, 'authenticated', moderator);
  await assert.rejects(database.query("select public.ride_remove(2)"), /Administrator required/);
});
