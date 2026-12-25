import { platforms, resolveCode, getArtwork, getCommunityJmTitle } from './locations.mjs?v=20261218-6';
import { connectBoard, pageSize } from './board.mjs?v=20261223-2';
import { mountAccount } from './account.mjs?v=20261223-2';

if (window.top !== window.self) {
  const open = document.createElement('a');
  open.href = new URL('.', location.href).href;
  open.target = '_blank';
  open.rel = 'noopener noreferrer';
  open.textContent = '開啟 Heavenbound';
  document.body.replaceChildren(open);
  throw new Error('Heavenbound requires a top-level page');
}

const byId = id => document.getElementById(id);
const cards = byId('cards');
const filter = byId('filter');
const sort = byId('sort');
const more = byId('more');
const addDialog = byId('add-dialog');
const addForm = byId('add-form');
const removeDialog = byId('remove-dialog');
const workTitleDialog = byId('work-title-dialog');
let board;
let previewingMember = false;
const recommendationCards = new Map();
let visibleLimit = pageSize;
let loadingRecommendations = false;
let refreshPending = false;
let refreshTimer;
let revision = 0;
let lookupRevision = 0;
let removeId;
let toastTimer;

for (const id of ['lookup-site', 'add-site', 'filter']) {
  const select = byId(id);
  select.add(new Option(id === 'filter' ? '所有平台' : '自動判斷', id === 'filter' ? '' : 'auto'));
  for (const [site, platform] of Object.entries(platforms)) select.add(new Option(platform.label, site));
}

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content) node.textContent = content;
  return node;
}

function link(url, label) {
  const anchor = element('a', '', label);
  anchor.href = url;
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer';
  return anchor;
}

function formCode(form) {
  const fields = new FormData(form);
  return resolveCode(fields.get('code'), fields.get('site'));
}

function notify(message) {
  const toast = byId('toast');
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4500);
}

const observer = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    observer.unobserve(entry.target);
    entry.target.loadArtwork();
  }
}, { rootMargin: '200px' });

function artworkCard(result, className, fallbackTitle = '') {
  const container = element('article', className);
  const meta = platforms[result.site].label + ' · #' + result.code;
  const cover = link(result.url, '');
  cover.className = 'cover';
  cover.setAttribute('aria-label', '開啟 ' + meta);
  const placeholder = element('span', '', '縮圖暫無');
  cover.append(placeholder);
  const title = element('h3');
  const isRecommendation = className === 'card';
  const titleText = isRecommendation ? element('span', 'card-title-text') : title;
  titleText.textContent = fallbackTitle || '作品標題暫無';
  if (isRecommendation) {
    const titleButton = element('button', 'card-title-button');
    titleButton.type = 'button';
    titleButton.setAttribute('aria-haspopup', 'dialog');
    titleButton.setAttribute('aria-controls', workTitleDialog.id);
    titleButton.append(titleText);
    titleButton.addEventListener('click', () => {
      byId('full-work-title').textContent = titleText.textContent;
      workTitleDialog.showModal();
    });
    title.append(titleButton);
  }
  const body = element('div', isRecommendation ? 'card-body' : '');
  body.append(element('p', 'platform-name', meta), title);
  container.append(cover, body);

  function showCover(covers) {
    if (!container.isConnected || !covers.length) return;
    const image = new Image();
    image.alt = '';
    image.decoding = 'async';
    image.referrerPolicy = 'no-referrer';
    let index = 0;
    image.addEventListener('load', () => { placeholder.hidden = true; image.hidden = false; });
    image.addEventListener('error', () => {
      if (++index < covers.length) image.src = covers[index];
      else image.remove();
    });
    image.hidden = true;
    cover.append(image);
    image.src = covers[0];
  }

  cover.loadArtwork = async () => {
    const isJm = result.site === 'jmcomic';
    let sourceTitle = '';
    const community = isJm && !fallbackTitle
      ? getCommunityJmTitle(result.code).then(value => {
          if (!sourceTitle && value && container.isConnected) titleText.textContent = value;
        })
      : null;
    if (isJm) showCover(platforms.jmcomic.covers(result.code));

    const artwork = await getArtwork(result.site, result.code);
    if (container.isConnected && artwork.title) {
      sourceTitle = artwork.title;
      titleText.textContent = sourceTitle;
    }
    if (!isJm) showCover(artwork.covers);
    await community;
  };
  return { container, cover, body, title };
}

const lookup = byId('lookup');
lookup.addEventListener('submit', event => {
  event.preventDefault();
  const output = byId('lookup-result');
  const status = byId('lookup-status');
  const current = ++lookupRevision;
  status.textContent = '';
  output.replaceChildren();
  try {
    const result = formCode(lookup);
    const card = artworkCard(result, 'lookup-card');
    card.body.append(link(result.url, '開啟作品 ↗'));
    output.append(card.container);
    status.textContent = '正在查詢作品資料…';
    card.cover.loadArtwork().finally(() => { if (current === lookupRevision) status.textContent = ''; });
  } catch (error) {
    status.textContent = error.message;
  }
});

function requireAccount() {
  if (board?.account) return true;
  if (board?.mode === 'cloud') byId('account').click();
  else notify('推薦服務尚未連線。');
  return false;
}

function recommendation(row) {
  const result = { ...row, url: platforms[row.site].url(row.code) };
  const card = artworkCard(result, 'card', row.title);
  observer.observe(card.cover);
  const actions = element('div', 'card-actions');
  const reactions = [
    { direction: 'up', emoji: '👍', label: '推薦', total: 'likes' },
    { direction: 'down', emoji: '👎', label: '不推薦', total: 'votes' }
  ];
  for (const reaction of reactions) {
    const button = element('button', 'secondary card-reaction');
    button.type = 'button';
    const icon = element('span', 'card-reaction-icon', reaction.emoji);
    icon.setAttribute('aria-hidden', 'true');
    const count = element('span', 'card-reaction-count');
    button.append(icon, count);
    button.addEventListener('click', () => applyReaction(reaction));
    Object.assign(reaction, { button, count });
  }

  function updateReactions() {
    for (const { direction, label, total, button, count } of reactions) {
      const selected = row.reaction === direction;
      const votes = row[total];
      count.textContent = votes > 99 ? '99+' : String(votes);
      button.setAttribute('aria-label', `${label}，${votes} 票`);
      button.setAttribute('aria-pressed', String(selected));
      button.title = (selected ? '取消' : '') + label;
    }
  }

  async function applyReaction({ direction, label }) {
    if (!requireAccount()) return;
    for (const { button } of reactions) button.disabled = true;
    try {
      const active = row.reaction !== direction;
      const updated = await board.setReaction(row.id, direction, active);
      if (updated.status === 'rate_limited') {
        notify('投票太頻繁，請稍後再試。');
        return;
      }
      if (updated.status === 'removed' || updated.status === 'missing') {
        notify(updated.status === 'removed' ? '推薦已下架。' : '這筆推薦已下架。');
        await refresh();
        return;
      }
      updateVoteCounts(updated);
      notify(active ? `已送出${label}。` : `已取消${label}。`);
      await refresh();
    } catch {
      notify('投票失敗，請稍後再試。');
    } finally {
      for (const { button } of reactions) button.disabled = false;
    }
  }

  function updateVoteCounts(next) {
    const { reaction, likes, votes } = next;
    if (reaction === row.reaction && likes === row.likes && votes === row.votes) return;
    Object.assign(row, { reaction, likes, votes });
    updateReactions();
  }

  updateReactions();
  actions.append(link(result.url, '開啟'), ...reactions.map(reaction => reaction.button));
  if (board.admin) {
    const remove = element('button', 'secondary card-remove', '直接下架');
    remove.addEventListener('click', () => {
      if (previewingMember) return;
      removeId = row.id;
      byId('remove-description').textContent = card.title.textContent + ' · #' + row.code;
      byId('remove-status').textContent = '';
      removeDialog.showModal();
    });
    actions.append(remove);
  }
  card.body.append(actions);
  return { container: card.container, cover: card.cover, update: updateVoteCounts };
}

function renderRecommendations(rows) {
  const focused = cards.contains(document.activeElement) ? document.activeElement : null;
  for (const [id, card] of recommendationCards) {
    if (rows.has(id)) continue;
    observer.unobserve(card.cover);
    card.container.remove();
    recommendationCards.delete(id);
  }

  const empty = cards.querySelector('.empty');
  if (!rows.size) {
    if (!empty) cards.append(element('p', 'empty', '目前沒有推薦。'));
    return;
  }
  empty?.remove();
  let position = cards.firstElementChild;
  for (const row of rows.values()) {
    let card = recommendationCards.get(row.id);
    if (card) {
      card.update(row);
    } else {
      card = recommendation(row);
      recommendationCards.set(row.id, card);
    }
    if (card.container !== position) cards.insertBefore(card.container, position);
    position = card.container.nextElementSibling;
  }
  if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
}

function scheduleBoardRefresh() {
  refreshPending = true;
  if (loadingRecommendations || refreshTimer !== undefined) return;
  refreshTimer = setTimeout(() => {
    void refresh(visibleLimit, true);
  }, 150);
}

async function refresh(limit = visibleLimit, background = false) {
  if (!board?.list) return;
  const request = ++revision;
  loadingRecommendations = true;
  refreshPending = false;
  clearTimeout(refreshTimer);
  refreshTimer = undefined;
  if (!background) more.disabled = true;
  const site = filter.value || null;
  const order = sort.value;
  try {
    const next = new Map();
    let cursor = null;
    let remaining = limit;
    let hasMore;
    do {
      const size = Math.min(remaining, 99);
      const result = await board.list(site, cursor, order, size + 1);
      if (request !== revision) return;
      const page = result.slice(0, size);
      for (const row of page) next.set(row.id, row);
      const last = page.at(-1);
      cursor = last ? { id: last.id, likes: last.likes } : null;
      hasMore = result.length > size;
      remaining -= size;
    } while (hasMore && remaining > 0);

    renderRecommendations(next);
    visibleLimit = limit;
    more.hidden = !hasMore;
    const label = next.size + ' 筆';
    const count = byId('count');
    if (count.textContent !== label) count.textContent = label;
    byId('board-status').textContent = board.mode === 'local' ? '本機測試模式' : '';
  } catch {
    if (request === revision && !background) {
      byId('board-status').textContent = '推薦載入失敗，請稍後重試。';
    }
  } finally {
    if (request === revision) {
      loadingRecommendations = false;
      more.disabled = false;
      if (refreshPending) scheduleBoardRefresh();
    }
  }
}

function resetRecommendations() {
  visibleLimit = pageSize;
  more.hidden = true;
  return refresh();
}

byId('add').addEventListener('click', () => {
  if (!requireAccount()) return;
  addForm.reset();
  byId('add-code').value = byId('lookup-code').value;
  byId('add-site').value = byId('lookup-site').value;
  byId('add-status').textContent = '';
  addDialog.showModal();
  byId('add-code').focus();
});
byId('add-preview').append(element('label', '', '作品標題（來源未提供時請補填）'));
byId('add-preview').firstElementChild.htmlFor = 'add-title';
const titleInput = element('input', '');
titleInput.id = 'add-title';
titleInput.maxLength = 200;
titleInput.placeholder = '可自動取得時會使用來源標題';
byId('add-preview').append(titleInput);
byId('close-dialog').addEventListener('click', () => addDialog.close());
addForm.addEventListener('submit', async event => {
  event.preventDefault();
  const status = byId('add-status');
  const save = byId('save');
  let result;
  try { result = formCode(addForm); } catch (error) {
    status.textContent = error.message;
    return;
  }
  save.disabled = true;
  status.textContent = '正在確認作品資料…';
  try {
    const artwork = await getArtwork(result.site, result.code);
    const current = formCode(addForm);
    if (!addDialog.open || current.site !== result.site || current.code !== result.code) return;
    const title = artwork.title || titleInput.value.trim();
    if (!title) {
      status.textContent = '來源目前未提供作品標題，請補填後再送出。';
      titleInput.focus();
      return;
    }
    const added = await board.add(result.site, result.code, title);
    if (added === 'rate_limited') {
      status.textContent = '新增推薦太頻繁，請稍後再試。';
      return;
    }
    if (added !== 'added') {
      status.textContent = '這個平台的車號已經在推薦區。';
      return;
    }
    addDialog.close();
    filter.value = '';
    notify('已加入推薦。');
    await resetRecommendations();
  } catch {
    status.textContent = '新增失敗，請稍後再試。';
  } finally {
    save.disabled = false;
  }
});

byId('close-work-title').addEventListener('click', () => workTitleDialog.close());
byId('cancel-remove').addEventListener('click', () => removeDialog.close());
byId('remove-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!board?.admin || previewingMember) return;
  const button = byId('confirm-remove');
  button.disabled = true;
  try {
    const result = await board.remove(removeId);
    removeDialog.close();
    notify(result === 'removed' ? '推薦已下架。' : '這筆推薦已下架。');
    await refresh();
  } catch {
    byId('remove-status').textContent = '下架失敗，請確認管理員登入。';
  } finally {
    button.disabled = false;
  }
});

filter.addEventListener('change', resetRecommendations);
sort.addEventListener('change', resetRecommendations);
more.addEventListener('click', () => refresh(visibleLimit + pageSize));
const demo = byId('demo-account');
demo.addEventListener('change', () => { board.setAccount(demo.value); resetRecommendations(); });

byId('board-status').textContent = '正在載入推薦…';
try {
  board = await connectBoard();
  cards.classList.toggle('cards-admin', Boolean(board.admin));
  if (board.mode === 'off') {
    byId('board-status').textContent = '推薦服務尚未連線。';
  } else {
    if (board.mode === 'local') {
      demo.hidden = false;
      demo.value = board.account;
    } else {
      await mountAccount(board, enabled => {
        previewingMember = enabled;
        if (enabled && removeDialog.open) removeDialog.close();
        cards.classList.toggle('cards-admin', board.admin && !enabled);
      });
      if (new URLSearchParams(location.search).has('error')) {
        notify('登入未完成，請再試一次。');
        history.replaceState(null, '', location.pathname);
      }
    }
    await refresh();
    board.watchPicks?.(scheduleBoardRefresh);
  }
} catch {
  byId('board-status').textContent = '推薦服務目前無法連線。';
}
