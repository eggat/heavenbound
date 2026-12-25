import { supabaseUrl, supabasePublishableKey } from './config.mjs?v=20261218';
import { authClientOptions } from './auth-client.mjs?v=20261218';

const demoKey = 'ride-preview-account';
const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const pageSize = 24;
const accountDomain = '@accounts.night-ride.invalid';

function watchWhenVisible(onChange) {
  const refreshVisible = () => {
    if (!document.hidden) onChange();
  };
  document.addEventListener('visibilitychange', refreshVisible);
  window.addEventListener('online', refreshVisible);
  window.addEventListener('pageshow', refreshVisible);
  setInterval(refreshVisible, 15000);
}

export async function connectBoard() {
  if (!local && supabaseUrl && supabasePublishableKey) {
    const createClient = globalThis.supabase?.createClient;
    if (!createClient) throw new Error('帳號服務目前無法載入。');
    const client = createClient(supabaseUrl, supabasePublishableKey, authClientOptions(supabaseUrl));

    async function rpc(name, params) {
      const { data, error } = await client.rpc(name, params);
      if (error) throw new Error(error.message);
      return data;
    }

    const { data } = await client.auth.getSession();
    const user = data.session?.user;
    const admin = user ? await rpc('ride_is_admin').catch(() => false) : false;
    const localName = user?.email?.endsWith(accountDomain) ? user.email.slice(0, -accountDomain.length) : '';
    return {
      mode: 'cloud',
      admin,
      accountId: user?.id,
      account: localName || user?.user_metadata?.user_name || (user ? '已登入' : ''),
      async signIn() {
        const requested = await client.auth.signInWithOAuth({
          provider: 'github',
          options: { redirectTo: new URL('.', location.href).href }
        });
        if (requested.error) throw requested.error;
      },
      async signInWithPassword(username, password) {
        const { error } = await client.auth.signInWithPassword({ email: username + accountDomain, password });
        if (error) throw new Error('登入失敗，請確認帳號及密碼。');
      },
      async register(username, password) {
        const response = await fetch(new URL('/functions/v1/ride-register', supabaseUrl), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password })
        });
        if (response.status === 429) throw new Error('目前已達註冊上限，請稍後再試。');
        if (!response.ok) throw new Error('註冊未完成，請換一個使用者名稱或稍後再試。');
      },
      async signOut() {
        const { error } = await client.auth.signOut({ scope: 'local' });
        if (error) throw error;
      },
      list: (site, before, sort, limit = pageSize + 1) => rpc('ride_pick_list', {
        p_site: site, p_before_likes: before?.likes ?? null, p_before_id: before?.id ?? null,
        p_limit: limit, p_sort: sort
      }),
      watchPicks(onChange) {
        watchWhenVisible(onChange);
        try {
          client.channel('ride-board-updates')
            .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'ride_board_revision' }, onChange)
            .subscribe(status => {
              if (status === 'SUBSCRIBED') onChange();
            });
        } catch { /* The visible-page refresh also covers unavailable Realtime connections. */ }
      },
      add: (site, code, title) => rpc('ride_add', { p_site: site, p_code: code, p_title: title || null }),
      grantAdmin: (provider, username) => rpc('ride_grant_admin', { p_provider: provider, p_username: username }),
      listAdmins: () => rpc('ride_admin_roster'),
      listAdminHistory: (before, limit) => rpc('ride_admin_history', { p_before: before, p_limit: limit }),
      listLoginHistory: (before, limit) => rpc('ride_login_history', {
        p_before_time: before?.occurred_at ?? null, p_before_id: before?.id ?? null, p_limit: limit
      }),
      loadMemberView: cached => rpc('ride_admin_view', cached
        ? { p_member_view: true, p_initialize_only: true } : {}),
      saveMemberView: enabled => rpc('ride_admin_view', { p_member_view: enabled }),
      async watchMemberView(onChange) {
        watchWhenVisible(onChange);
        try {
          await client.realtime.setAuth();
          client.channel(`ride-admin-view:${user.id}`, { config: { private: true } })
            .on('broadcast', { event: 'changed' }, onChange)
            .subscribe(status => {
              if (status === 'SUBSCRIBED') onChange();
            });
        } catch { /* The periodic refresh also covers unavailable Realtime connections. */ }
      },
      revokeAdmin: userId => rpc('ride_revoke_admin', { p_user_id: userId }),
      remove: id => rpc('ride_remove', { p_id: id }),
      setReaction: (id, direction, active) => rpc('ride_set_reaction', { p_id: id, p_direction: direction, p_active: active })
    };
  }

  if (!local || location.protocol === 'file:') return { mode: 'off' };

  const getAccount = () => localStorage.getItem(demoKey) || '1';

  async function request(path, data) {
    const response = await fetch(new URL('./__preview/' + path, location.href), {
      method: data ? 'POST' : 'GET',
      headers: { 'X-Preview-Account': getAccount(), 'Content-Type': 'application/json' },
      body: data && JSON.stringify(data)
    });
    if (!response.ok) throw new Error('本機推薦服務暫時無法使用。');
    return response.json();
  }

  const preview = await request('status').catch(() => null);
  if (preview?.mode !== 'local') return { mode: 'off' };
  return {
    mode: 'local',
    account: getAccount(),
    setAccount(value) { localStorage.setItem(demoKey, value); },
    list: (site, before, sort, limit = pageSize + 1) => request('list?' + new URLSearchParams({
      site: site || '', before: before?.id ?? '', likes: before?.likes ?? '', sort, limit
    })),
    add: (site, code) => request('add', { site, code }),
    setReaction: (id, direction, active) => request('reaction', { id, direction, active })
  };
}

export { pageSize };
