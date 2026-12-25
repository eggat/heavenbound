import { adminProviderNames, mountAdminHistory, mountLoginHistory } from './admin-history.mjs?v=20261223-1';

const usernamePattern = /^[a-z0-9_]{4,24}$/;
const registrationPassword = /^[!-~]{8,72}$/;
const passwordHint = '新密碼至少 8 字元，只接受英文字母、數字和半形符號';

export async function mountAccount(board, onViewChange) {
  const trigger = document.getElementById('account');
  const viewBanner = document.getElementById('member-view');
  const exitMemberView = document.getElementById('exit-member-view');
  const viewStatus = document.getElementById('member-view-status');

  const dialog = document.getElementById('account-template').content.firstElementChild.cloneNode(true);
  dialog.querySelector('.account-register-hint').textContent = passwordHint;
  document.body.append(dialog);

  const form = dialog.querySelector('.account-form');
  const status = dialog.querySelector('.account-status');
  const title = dialog.querySelector('h2');
  const oauth = dialog.querySelector('.account-providers');
  const member = dialog.querySelector('.account-member');
  const enterMemberView = dialog.querySelector('.account-preview');
  const grant = dialog.querySelector('.account-grant');
  const historyButton = dialog.querySelector('.account-audit');
  const loginHistoryButton = dialog.querySelector('.account-login-history');
  const roster = dialog.querySelector('.account-roster');
  const rosterList = roster.querySelector('ul');
  const rosterStatus = roster.querySelector('[role="status"]');
  const viewKey = board.admin && board.accountId ? `ride-member-view:${board.accountId}` : null;
  let registering = false;
  let memberView = false;
  let rosterRevision = 0;
  let viewRevision = 0;
  let savingView = false;
  let refreshAfterSave = false;
  const isAdminView = () => board.admin && !memberView;
  const historyDialog = mountAdminHistory(board, historyButton, () => isAdminView() && !historyButton.hidden);
  const loginHistoryDialog = mountLoginHistory(board, loginHistoryButton, () => isAdminView() && !loginHistoryButton.hidden);

  function cacheMemberView(enabled) {
    if (!viewKey) return;
    try {
      if (enabled) localStorage.setItem(viewKey, '1');
      else localStorage.removeItem(viewKey);
    } catch { /* The view is stored on the account. */ }
  }

  function showViewStatus(message) {
    viewStatus.textContent = message;
    viewStatus.hidden = !message;
  }

  function updateAccountView() {
    trigger.textContent = isAdminView() ? '管理員' : board.account ? '帳號' : '登入';
    viewBanner.hidden = !memberView;
    onViewChange(memberView);
  }

  function applyMemberView(enabled, focusRequested = false) {
    showViewStatus('');
    cacheMemberView(enabled);
    if (memberView === enabled) return;
    memberView = enabled;
    if (enabled) {
      rosterRevision += 1;
      rosterList.replaceChildren();
    }
    const restoreFocus = focusRequested || dialog.open || document.activeElement === exitMemberView;
    if (historyDialog.open) historyDialog.close();
    if (loginHistoryDialog.open) loginHistoryDialog.close();
    if (dialog.open) dialog.close();
    updateAccountView();
    if (restoreFocus) (enabled ? exitMemberView : trigger).focus();
  }

  async function syncMemberView() {
    if (savingView) {
      refreshAfterSave = true;
      return;
    }
    const revision = ++viewRevision;
    try {
      const enabled = (await board.loadMemberView(false)) === true;
      if (revision === viewRevision) applyMemberView(enabled);
    } catch { /* Retry on reconnect or the next refresh. */ }
  }

  async function setMemberView(enabled, button) {
    savingView = true;
    viewRevision += 1;
    const focusRequested = document.activeElement === button;
    button.disabled = true;
    status.textContent = '';
    showViewStatus('');
    try {
      const saved = await board.saveMemberView(enabled);
      applyMemberView(saved === true, focusRequested);
    } catch {
      const message = '無法儲存視角，請稍後再試。';
      if (enabled) status.textContent = message;
      else showViewStatus(message);
    } finally {
      button.disabled = false;
      savingView = false;
      if (refreshAfterSave) {
        refreshAfterSave = false;
        void syncMemberView();
      }
    }
  }

  if (board.admin) {
    let cached = false;
    try {
      cached = Boolean(viewKey && localStorage.getItem(viewKey) === '1');
    } catch { /* Continue with the account preference. */ }
    try {
      memberView = (await board.loadMemberView(cached)) === true;
      cacheMemberView(memberView);
    } catch {
      memberView = true;
      showViewStatus('目前無法同步視角，請重新整理後再試。');
    }
  }
  updateAccountView();
  trigger.hidden = false;

  function mode(signUp) {
    registering = signUp;
    form.reset();
    status.textContent = '';
    title.textContent = signUp ? '註冊帳號' : '帳號登入';
    form.querySelector('.account-register-hint').hidden = !signUp;
    form.querySelector('.account-submit').textContent = signUp ? '註冊並登入' : '登入';
    form.querySelector('.account-toggle').textContent = signUp ? '返回登入' : '註冊站內帳號';
    form.elements.password.autocomplete = signUp ? 'new-password' : 'current-password';
  }

  trigger.addEventListener('click', () => {
    if (dialog.open) return;
    mode(false);
    member.hidden = !board.account;
    form.hidden = oauth.hidden = Boolean(board.account);
    const adminView = isAdminView();
    dialog.classList.toggle('account-dialog-admin', adminView);
    roster.hidden = enterMemberView.hidden = !adminView;
    grant.hidden = historyButton.hidden = loginHistoryButton.hidden = true;
    grant.reset();
    rosterList.replaceChildren();
    if (board.account) {
      title.textContent = adminView ? '管理員帳號' : '我的帳號';
      member.querySelector('p').textContent = board.account;
    }
    dialog.showModal();
    if (adminView) refreshRoster();
  });

  dialog.querySelector('.icon-button').addEventListener('click', () => dialog.close());
  form.querySelector('.account-toggle').addEventListener('click', () => {
    mode(!registering);
    form.elements.username.focus();
  });

  async function run(button, action) {
    button.disabled = true;
    status.textContent = '';
    try {
      await action();
    } catch (error) {
      status.textContent = error.message || '操作失敗，請稍後再試。';
    } finally {
      button.disabled = false;
    }
  }

  function adminRow(admin, canManageAdmins) {
    const row = document.createElement('li');
    const identity = document.createElement('div');
    const username = document.createElement('strong');
    const detail = document.createElement('span');
    const provider = adminProviderNames[admin.provider] || adminProviderNames.other;
    username.textContent = admin.username || '未提供使用者名稱';
    detail.textContent = provider + (admin.is_owner ? ' · 最高權限管理員' : '') + (admin.is_self ? ' · 自己' : '');
    identity.append(username, detail);
    row.append(identity);
    if (!canManageAdmins || admin.is_self || admin.is_owner) return row;

    const revoke = document.createElement('button');
    revoke.type = 'button';
    revoke.className = 'secondary';
    revoke.textContent = '取消權限';
    revoke.setAttribute('aria-label', `取消 ${username.textContent}（${provider}）的管理員權限`);
    revoke.addEventListener('click', () => run(revoke, async () => {
      const result = await board.revokeAdmin(admin.user_id).catch(() => null);
      const messages = {
        revoked: `已取消「${username.textContent}」（${provider}）的管理員權限。`,
        missing: '這個帳號已從管理員名單移除。',
        self: '不能取消自己的管理員權限。',
        protected: '最高權限管理員無法移除。'
      };
      status.textContent = Object.hasOwn(messages, result) ? messages[result] : '取消失敗，請確認最高權限管理員登入狀態。';
      if (result === 'revoked' || result === 'missing' || result === 'protected') {
        if (document.activeElement === revoke) roster.querySelector('h3').focus();
        await refreshRoster();
      }
    }));
    row.append(revoke);
    return row;
  }

  async function refreshRoster() {
    if (!isAdminView()) return;
    const revision = ++rosterRevision;
    rosterStatus.textContent = '正在載入管理員名單…';
    const admins = await board.listAdmins().catch(() => null);
    if (revision !== rosterRevision) return;
    const canManageAdmins = admins?.some(admin => admin.is_self && admin.is_owner) ?? false;
    grant.hidden = historyButton.hidden = loginHistoryButton.hidden = !canManageAdmins;
    rosterList.replaceChildren(...(admins || []).map(admin => adminRow(admin, canManageAdmins)));
    rosterStatus.textContent = admins ? '' : '無法載入管理員名單，請確認管理員登入狀態。';
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    const username = form.elements.username.value.trim().toLowerCase();
    const password = form.elements.password.value;
    if (!usernamePattern.test(username)) {
      status.textContent = '請確認使用者名稱的格式。';
      return;
    }
    if (registering && !registrationPassword.test(password)) {
      status.textContent = passwordHint;
      return;
    }
    run(form.querySelector('.account-submit'), async () => {
      if (registering) await board.register(username, password);
      await board.signInWithPassword(username, password);
      location.reload();
    });
  });

  if (board.admin) {
    enterMemberView.addEventListener('click', () => setMemberView(true, enterMemberView));
    exitMemberView.addEventListener('click', () => setMemberView(false, exitMemberView));
    void board.watchMemberView(syncMemberView);
    grant.addEventListener('submit', event => {
      event.preventDefault();
      if (grant.hidden || !isAdminView()) return;
      const provider = grant.elements.provider.value;
      const username = grant.elements.username.value.trim().toLowerCase();
      const label = grant.elements.provider.selectedOptions[0].textContent;
      run(grant.querySelector('button'), async () => {
        const result = await board.grantAdmin(provider, username).catch(() => null);
        const messages = {
          granted: `${label}帳號「${username}」已成為管理員。`,
          already_admin: `${label}帳號「${username}」已是管理員。`,
          missing: '找不到可授權的帳號，請確認使用者名稱和登入方式。',
          ambiguous: '有多筆符合的帳號，請確認對方的 GitHub 帳號資訊。',
          invalid: '請確認使用者名稱的格式。'
        };
        status.textContent = Object.hasOwn(messages, result) ? messages[result] : '授權失敗，請確認最高權限管理員登入狀態。';
        if (result === 'granted') {
          grant.reset();
          await refreshRoster();
        }
      });
    });
  }

  dialog.querySelector('.account-signout').addEventListener('click', event =>
    run(event.currentTarget, async () => {
      await board.signOut();
      location.reload();
    })
  );
  dialog.querySelector('.account-github').addEventListener('click', event =>
    run(event.currentTarget, () => board.signIn())
  );
}
