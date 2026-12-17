import {
  $,
  normalizeRoom,
  inviteUrl,
  copyText,
  showToast,
  formatReaction,
  Clock,
  TimeSync,
  SocketClient,
  SoundKit,
  bindSoundToggle,
  createConfetti,
  createEl,
} from './shared.js';

// ---------------------------------------------------------------------------
// Host credentials. The secret from the creation link is kept on this browser
// and removed from the visible URL so it is less likely to be shared on stream.
// ---------------------------------------------------------------------------

const CRED_KEY = 'xiansheng.host.credentials.v1';
const url = new URL(location.href);
let roomCode = normalizeRoom(url.searchParams.get('room'));
let hostKey = url.searchParams.get('key') || '';
const isFreshRoom = url.searchParams.get('fresh') === '1';

function readCredentialMap() {
  try {
    const parsed = JSON.parse(localStorage.getItem(CRED_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveHostCredential(code, key) {
  try {
    const map = readCredentialMap();
    map[code] = key;
    localStorage.setItem(CRED_KEY, JSON.stringify(map));
    return true;
  } catch {
    return false;
  }
}

function loadHostCredential(code) {
  const value = readCredentialMap()[code];
  return typeof value === 'string' ? value : '';
}

if (roomCode && hostKey) {
  const stored = saveHostCredential(roomCode, hostKey);
  if (stored) {
    url.searchParams.delete('key');
    url.searchParams.delete('fresh');
    history.replaceState({}, '', `${url.pathname}${url.search}`);
  }
} else if (roomCode) {
  hostKey = loadHostCredential(roomCode);
}

const els = {
  roomCode: $('#roomCode'),
  copyCodeBtn: $('#copyCodeBtn'),
  copyInviteBtn: $('#copyInviteBtn'),
  soundToggle: $('#soundToggle'),
  connDot: $('#hostConnDot'),
  connText: $('#hostConnText'),
  missingCredential: $('#missingCredential'),
  controlDeck: $('#controlDeck'),
  roundStageTag: $('#roundStageTag'),
  rulesSummary: $('#rulesSummary'),
  deckHostState: $('#deckHostState'),
  stateIdle: $('#stateIdle'),
  stateArmed: $('#stateArmed'),
  stateOpen: $('#stateOpen'),
  stateResult: $('#stateResult'),
  armBtn: $('#armBtn'),
  armHint: $('#armHint'),
  cancelBtn: $('#cancelBtn'),
  armedFouls: $('#armedFouls'),
  countdownProgress: $('#countdownProgress'),
  countdownNumber: $('#countdownNumber'),
  openLiveText: $('#openLiveText'),
  openTitle: $('#openTitle'),
  openLead: $('#openLead'),
  closeBtn: $('#closeBtn'),
  openDeadline: $('#openDeadline'),
  buzzCount: $('#buzzCount'),
  buzzCountNote: $('#buzzCountNote'),
  openFouls: $('#openFouls'),
  collectBar: $('#collectBar'),
  collectLabel: $('#collectLabel'),
  collectCountdown: $('#collectCountdown'),
  collectBarFill: $('#collectBarFill'),
  hostConfetti: $('#hostConfetti'),
  resultEyebrow: $('#resultEyebrow'),
  winnerCrown: $('#winnerCrown'),
  winnerName: $('#winnerName'),
  winnerMeta: $('#winnerMeta'),
  winnerBadge: $('#winnerBadge'),
  resultNote: $('#resultNote'),
  nextRoundBtn: $('#nextRoundBtn'),
  rankingCount: $('#rankingCount'),
  hostRanking: $('#hostRanking'),
  rankingEmpty: $('#rankingEmpty'),
  hostFoulsCard: $('#hostFoulsCard'),
  hostFoulsText: $('#hostFoulsText'),
  resultMethod: $('#resultMethod'),
  clockIndicator: $('#clockIndicator'),
  clockText: $('#clockText'),
  playerCount: $('#playerCount'),
  rosterOnline: $('#rosterOnline'),
  invitePreview: $('#invitePreview'),
  copyInviteSideBtn: $('#copyInviteSideBtn'),
  playerList: $('#playerList'),
  playerEmpty: $('#playerEmpty'),
  settingsPanel: $('#settingsPanel'),
  settingsToggleLabel: $('#settingsToggleLabel'),
  settingsForm: $('#settingsForm'),
  settingCountdown: $('#settingCountdown'),
  settingTieWindow: $('#settingTieWindow'),
  settingTimeout: $('#settingTimeout'),
  settingCollect: $('#settingCollect'),
  saveSettingsBtn: $('#saveSettingsBtn'),
  settingsHint: $('#settingsHint'),
  lockBtn: $('#lockBtn'),
  newRoomBtn: $('#newRoomBtn'),
  lockNote: $('#lockNote'),
  reconnectBar: $('#reconnectBar'),
  reconnectText: $('#reconnectText'),
  reconnectNowBtn: $('#reconnectNowBtn'),
  blockedOverlay: $('#blockedOverlay'),
  blockedTitle: $('#blockedTitle'),
  blockedText: $('#blockedText'),
  blockedRetryBtn: $('#blockedRetryBtn'),
  confirmDialog: $('#confirmDialog'),
  confirmEyebrow: $('#confirmEyebrow'),
  confirmTitle: $('#confirmTitle'),
  confirmText: $('#confirmText'),
  confirmCancelBtn: $('#confirmCancelBtn'),
  confirmOkBtn: $('#confirmOkBtn'),
};

const sound = new SoundKit();
bindSoundToggle(sound, els.soundToggle);

let state = null;
let clock = new Clock();
let socket = null;
let timeSync = null;
let linked = false;
let connectionMode = 'connecting';
let blocked = false;
let settingsDirty = false;
let settingsSaving = false;
let settingsSaved = false;
let pendingConfig = null;
let pendingConfirm = null;
let freshPending = isFreshRoom;
let lastCelebratedSeq = -1;
let lastTickNumber = null;
let lastFrameAt = 0;
let lastClockLabel = '';
let lastLockedKnown = null;
let lastPlayersSignature = '';
let creatingNewRoom = false;
const audioReady = { unlocked: false };
const CIRC = 2 * Math.PI * 88;

function unlockAudioOnce() {
  if (audioReady.unlocked) return;
  audioReady.unlocked = true;
  sound.unlock();
}
window.addEventListener('pointerdown', unlockAudioOnce, { once: true, capture: true });
window.addEventListener('keydown', unlockAudioOnce, { once: true, capture: true });

if (!roomCode || !hostKey) {
  els.missingCredential.hidden = false;
  els.controlDeck.hidden = true;
  els.roomCode.textContent = roomCode || '----';
  setConnectionUI('blocked');
} else {
  els.roomCode.textContent = roomCode;
  document.title = `房间 ${roomCode} · 主持台 · 蓝星问答局`;
  if (window.matchMedia('(max-width: 760px)').matches) els.settingsPanel.open = false;
  syncSettingsToggleLabel();
  openSocket();
}

// ---------------------------------------------------------------------------
// WebSocket lifecycle
// ---------------------------------------------------------------------------

function openSocket() {
  timeSync?.stop();
  socket?.stop();
  blocked = false;
  els.blockedOverlay.hidden = true;
  linked = false;
  setConnectionUI('connecting');
  const client = new SocketClient({
    onStatus(status) {
      if (socket !== client) return;
      if (status === 'reconnecting') {
        linked = false;
        timeSync?.stop();
        setConnectionUI('reconnecting');
      } else if (status === 'open' && !linked) {
        els.connDot.className = 'conn-dot is-warn';
        els.connText.textContent = '正在验证主持台…';
        els.reconnectBar.hidden = true;
      }
    },
    onOpen() {
      if (socket !== client) return;
      client.send({ type: 'hello', role: 'host', room: roomCode, hostKey });
    },
    onMessage(message) {
      if (socket !== client) return;
      handleMessage(message);
    },
    onClose(event, terminal) {
      if (socket !== client) return;
      linked = false;
      timeSync?.stop();
      if (blocked) return;
      if (terminal) {
        if (event.code === 4001) {
          blockHost('这个主持台已在别处打开', '同一房间同时只能连接一个主持台。如果你刚刚在另一个窗口接管了它，这个页面就停止工作了。', { canRetry: true });
        } else if (event.code === 4003) {
          blockHost('你已离开这个房间', '房间连接已被关闭。可以回到首页重新开一个房间。', { canRetry: false });
        } else {
          blockHost('与房间的连接已停止', '服务器关闭了连接。请回到首页重新进入，或再试一次。', { canRetry: true });
        }
      } else {
        setConnectionUI('reconnecting');
      }
    },
  });
  socket = client;
  // 主播台的倒计时和收卷进度依赖同一套往返校时；没有这一行，界面会一直
  // 停在“正在校准时钟…”，而且只能靠快照到达时刻粗略播放动画。
  timeSync = new TimeSync(client, clock);
  client.connect();
}

function setConnectionUI(mode) {
  connectionMode = mode;
  els.reconnectBar.hidden = mode !== 'reconnecting';
  if (mode === 'linked') {
    els.connDot.className = 'conn-dot is-online';
    els.connText.textContent = '已连接';
  } else if (mode === 'reconnecting') {
    els.connDot.className = 'conn-dot is-offline';
    els.connText.textContent = '正在重连…';
    els.reconnectText.textContent = '连接中断，正在重连…';
  } else if (mode === 'blocked') {
    els.connDot.className = 'conn-dot is-offline';
    els.connText.textContent = '连接已停止';
    els.reconnectBar.hidden = true;
  } else if (mode === 'selecting') {
    els.connDot.className = 'conn-dot is-warn';
    els.connText.textContent = '正在创建新房间…';
  } else {
    els.connDot.className = 'conn-dot is-warn';
    els.connText.textContent = '连接中…';
  }
  renderConnectionDependentBits();
}

function renderConnectionDependentBits() {
  const connected = connectionMode === 'linked';
  if (els.controlDeck) els.controlDeck.classList.toggle('is-disconnected', !connected);
  if (state) render();
}

function blockHost(title, text, { canRetry = true } = {}) {
  blocked = true;
  linked = false;
  timeSync?.stop();
  setConnectionUI('blocked');
  els.blockedTitle.textContent = title;
  els.blockedText.textContent = text;
  els.blockedRetryBtn.hidden = !canRetry;
  els.blockedOverlay.hidden = false;
  socket?.stop();
}

// ---------------------------------------------------------------------------
// Incoming messages
// ---------------------------------------------------------------------------

function handleMessage(message) {
  if (!message || typeof message.type !== 'string') return;
  if (timeSync?.handle(message)) {
    lastClockLabel = '';
    return;
  }
  switch (message.type) {
    case 'welcome':
      onWelcome(message);
      break;
    case 'snapshot':
      applySnapshot(message.snapshot, 'snapshot');
      break;
    case 'round.armed':
      onRoundArmed(message);
      break;
    case 'round.open':
      onRoundOpen(message);
      break;
    case 'round.buzz':
      onRoundBuzz(message);
      break;
    case 'round.collect':
      onRoundCollect(message);
      break;
    case 'round.foul':
      onRoundFoul(message);
      break;
    case 'round.result':
      onRoundResult(message);
      break;
    case 'round.cancelled':
      onRoundCancelled(message);
      break;
    case 'error':
      onError(message);
      break;
    default:
      break;
  }
}

function onWelcome(message) {
  linked = true;
  blocked = false;
  setConnectionUI('linked');
  timeSync?.start();
  const firstWelcome = !state;
  applySnapshot(message.snapshot, 'welcome');
  if (firstWelcome && freshPending) {
    freshPending = false;
    showToast(`房间 ${message.snapshot.code} 已就绪。把伙伴的专属邀请链接私发给他们吧。`, { tone: 'success', duration: 4200 });
  }
}

function applySnapshot(snapshot, source) {
  if (!snapshot) return;
  const wasResult = state?.round?.status === 'result' ? state.round.seq : null;
  state = { ...snapshot };
  state.round = normalizeRound(snapshot.round);
  if (Number.isFinite(snapshot.serverNow)) clock.anchor(snapshot.serverNow);
  lastLockedKnown = state.locked;
  if (source === 'welcome') {
    lastCelebratedSeq = state.round.status === 'result' ? state.round.seq : -1;
    lastTickNumber = null;
  }
  if (state.round.status === 'result' && state.round.seq !== lastCelebratedSeq) {
    // The result was already visible when this snapshot arrived (reconnect or
    // another snapshot); don't replay sound/confetti.
    lastCelebratedSeq = state.round.seq;
  }
  if (pendingConfig && configMatches(pendingConfig) && source === 'snapshot') {
    settingsDirty = false;
    settingsSaving = false;
    settingsSaved = true;
    pendingConfig = null;
    showToast('节奏已保存，下一题生效。', { tone: 'success' });
  }
  // Confirm settings were saved if a fresh connection has no pending config.
  if (state.round.status === 'idle' && wasResult !== null) {
    // a previous result was left behind (only happens if room reset externally)
  }
  render();
}

function normalizeRound(round) {
  if (!round || typeof round !== 'object') return { seq: 0, status: 'idle' };
  if (!round.status) return { seq: 0, status: 'idle' };
  return round;
}

function onRoundArmed(message) {
  if (!state) return;
  state.round = normalizeRound(message.round);
  if (Number.isFinite(message.serverNow)) clock.anchor(message.serverNow);
  lastTickNumber = null;
  settingsSaved = false;
  render();
}

function onRoundOpen(message) {
  if (!state) return;
  state.round = normalizeRound(message.round);
  if (Number.isFinite(message.serverNow)) clock.anchor(message.serverNow);
  sound.go();
  render();
}

function onRoundBuzz(message) {
  if (!state) return;
  const round = state.round;
  if (round.status !== 'open' || (round.seq && message.roundSeq !== round.seq)) return;
  round.buzzCount = message.count;
  if (!round.collectStart) round.collectStart = clock.now();
  sound.notify();
  render();
  const wrap = els.buzzCount.parentElement;
  if (wrap) {
    wrap.classList.remove('is-bump');
    void wrap.offsetWidth;
    wrap.classList.add('is-bump');
  }
  if (document.hidden) return;
}

function onRoundCollect(message) {
  if (!state) return;
  const round = state.round;
  if (round.status !== 'open') return;
  round.closeAt = message.closeAt;
  if (!round.collectStart) round.collectStart = clock.now();
  if (Number.isFinite(message.serverNow)) clock.anchor(message.serverNow);
  render();
}

function onRoundFoul(message) {
  if (!state) return;
  const round = state.round;
  const list = Array.isArray(round.fouls) ? round.fouls : [];
  if (!list.some((f) => f.playerId === message.playerId)) {
    round.fouls = [...list, { playerId: message.playerId, name: message.name }];
  }
  sound.foul();
  showToast(`${message.name} 按早了！本题失去抢答资格。`, { tone: 'warn', duration: 3000 });
  render();
}

function onRoundResult(message) {
  if (!state) return;
  const result = message.result;
  state.round = {
    seq: message.roundSeq,
    status: 'result',
    finishedAt: result?.finishedAt,
    result,
    fouls: Array.isArray(result?.fouls) ? result.fouls.map((name, i) => ({ playerId: `r${i}`, name })) : [],
  };
  if (Number.isFinite(message.serverNow)) clock.anchor(message.serverNow);
  render();
  if (lastCelebratedSeq !== message.roundSeq) {
    lastCelebratedSeq = message.roundSeq;
    if (result?.winner) {
      sound.win();
      createConfetti(els.hostConfetti, 36);
    } else {
      sound.empty();
    }
  }
}

function onRoundCancelled(message) {
  if (!state) return;
  state.round = { seq: message.roundSeq || state.round.seq, status: 'idle' };
  lastTickNumber = null;
  showToast(message.message || '本轮已取消，等待下一次发令。', { tone: 'warn' });
  sound.empty();
  render();
}

function onError(message) {
  settingsSaving = false;
  pendingConfig = null;
  if (!linked || !state) {
    if (message.code === 'HOST_DENIED') {
      blockHost('主持凭证不正确', '这个浏览器里保存的主持凭证无法进入房间。请从开启房间时的链接重新进入，或回到首页新建一个房间。', { canRetry: false });
      return;
    }
    if (message.code === 'ROOM_NOT_FOUND') {
      blockHost('没有找到这个房间', '房间可能已过期。回到首页重新开启一场问答，再把新的邀请链接发给伙伴吧。', { canRetry: false });
      return;
    }
  }
  if (message.code === 'HOST_DENIED' || message.code === 'ROOM_NOT_FOUND') {
    // These can only arrive before a successful welcome.
    blockHost('无法进入主持台', message.message || '主持凭证无效或房间不存在。', { canRetry: false });
    return;
  }
  showToast(message.message || '操作没有成功，请再试一次。', { tone: 'error', duration: 3400 });
  render();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function safeNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function roundOf() {
  return state?.round || { status: 'idle', seq: 0 };
}

function onlinePlayers() {
  return (state?.players || []).filter((p) => p.online);
}

function armReady() {
  if (!linked || !state) return false;
  const round = roundOf();
  if (round.status !== 'idle' && round.status !== 'result') return false;
  const online = onlinePlayers();
  return online.length > 0 && online.every((p) => p.calibrated);
}

function canModifyRoom() {
  if (!linked || !state) return false;
  return roundOf().status === 'idle' || roundOf().status === 'result';
}

function setVisible(el, visible) {
  if (el) el.hidden = !visible;
}

function render() {
  if (!els.controlDeck) return;
  renderHeader();
  if (!state) {
    // Keep a presentable placeholder while the first snapshot is on its way.
    setVisible(els.stateIdle, true);
    setVisible(els.stateArmed, false);
    setVisible(els.stateOpen, false);
    setVisible(els.stateResult, false);
    els.armBtn.disabled = true;
    els.armHint.textContent = '正在读取房间信息…';
    els.armHint.classList.remove('is-ready');
    renderRoster();
    updateSettingsControls();
    return;
  }
  const round = roundOf();
  const status = round.status;
  const online = onlinePlayers();
  const ready = online.filter((p) => p.calibrated);
  const readyAll = online.length > 0 && ready.length === online.length;
  const roundSeq = safeNumber(round.seq, 0);

  // Deck header tag.
  const tagDot = els.roundStageTag.querySelector('i');
  if (tagDot) tagDot.className = 'conn-dot';
  if (status === 'armed') {
    els.roundStageTag.lastChild.textContent = ` 第 ${roundSeq} 题 · 星号倒计时`;
    if (tagDot) tagDot.classList.add('is-amber');
  } else if (status === 'open' && round.closeAt && round.buzzCount > 0) {
    els.roundStageTag.lastChild.textContent = ` 第 ${roundSeq} 题 · 正在收集回应`;
    if (tagDot) tagDot.classList.add('is-coral');
  } else if (status === 'open') {
    els.roundStageTag.lastChild.textContent = ` 第 ${roundSeq} 题 · 星号已亮`;
    if (tagDot) tagDot.classList.add('is-live');
  } else if (status === 'result') {
    els.roundStageTag.lastChild.textContent = ` 第 ${roundSeq} 题 · 已揭晓`;
    if (tagDot) tagDot.classList.add('is-live');
  } else {
    els.roundStageTag.lastChild.textContent = ' 等待出题';
  }

  const cfg = state.config || {};
  els.rulesSummary.textContent = `${Math.round(safeNumber(cfg.countdownMs, 3000) / 100) / 10} 秒后亮星 · ${safeNumber(cfg.tieWindowMs, 30)} ms 并列范围 · 超时 ${Math.round(safeNumber(cfg.openTimeoutMs, 60000) / 1000)} 秒`;

  if (connectionMode !== 'linked') {
    els.deckHostState.textContent = connectionMode === 'reconnecting' ? '主持台重连中' : '主持台未连接';
  } else if (state.locked) {
    els.deckHostState.textContent = '入场已暂停';
  } else if (status === 'idle' || status === 'result') {
    els.deckHostState.textContent = online.length === 0 ? '等待伙伴入场' : readyAll ? '全员就绪 · 可开始' : '伙伴正在连接蓝星';
  } else {
    els.deckHostState.textContent = '揭晓进行中';
  }

  setVisible(els.stateIdle, status === 'idle');
  setVisible(els.stateArmed, status === 'armed');
  setVisible(els.stateOpen, status === 'open');
  setVisible(els.stateResult, status === 'result');

  // Idle controls.
  const readyState = armReady();
  els.armBtn.disabled = !readyState;
  els.armHint.classList.toggle('is-ready', readyState);
  if (!linked) {
    els.armHint.textContent = '主持台重新连上后才能开始。';
  } else if (online.length === 0) {
    els.armHint.textContent = state.players.length > 0 ? '伙伴都掉线了，等他们重连。' : '还没有伙伴入场。先把邀请链接发给他们。';
  } else if (!readyAll) {
    els.armHint.textContent = `还有 ${online.length - ready.length} 位伙伴正在连接蓝星，稍等片刻。`;
  } else {
    els.armHint.textContent = ready.length === 1 ? '1 位伙伴已就位，可以开始了。' : `${ready.length} 位伙伴全部就位，可以开始了。`;
  }

  // Armed view.
  if (status === 'armed') {
    renderFouls(els.armedFouls, round.fouls);
  }

  // Open / collecting view.
  if (status === 'open') {
    const collecting = Boolean(round.closeAt) && safeNumber(round.buzzCount, 0) > 0;
    els.openLiveText.textContent = collecting ? '已收到回应 · 正在收集' : '星号已亮，可以抢答';
    els.openTitle.innerHTML = collecting
      ? '信号汇聚中…<br /><span>马上揭晓。</span>'
      : '星号已亮！<br /><span>等第一声回应。</span>';
    els.openLead.textContent = collecting
      ? '已有伙伴按下，服务器正在等同一时刻发出的其他回应到达，马上公布顺序。'
      : '伙伴的手机星号已经亮起。收到第一条有效回应后，会自动收集片刻；也可以由你立即揭晓。';
    els.closeBtn.textContent = '立即揭晓';
    els.collectBar.hidden = !collecting;
    els.collectLabel.textContent = collecting ? '收集中，等最后几条回应…' : '';
    const count = safeNumber(round.buzzCount, 0);
    els.buzzCount.textContent = String(count);
    els.buzzCountNote.textContent = count === 0 ? '等待第一声回应' : count === 1 ? '已收到 1 位，马上揭晓' : `${count} 位已回应，马上揭晓`;
    renderFouls(els.openFouls, round.fouls);
  }

  // Result view.
  if (status === 'result' && round.result) {
    renderResult(round);
  }

  renderRoster();
  updateSettingsControls();
  renderClock();
}

function renderHeader() {
  const code = state?.code || roomCode || '----';
  if (els.roomCode.textContent !== code) els.roomCode.textContent = code;
  const link = code && code !== '----' ? inviteUrl(code) : '';
  if (els.invitePreview) {
    const text = link || '开房后生成…';
    if (els.invitePreview.textContent !== text) els.invitePreview.textContent = text;
    els.invitePreview.title = link;
  }
}

function renderFouls(el, fouls) {
  const list = Array.isArray(fouls) ? fouls.filter((f) => f && f.name) : [];
  if (!el) return;
  if (list.length === 0) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.hidden = false;
  el.textContent = `已按早：${list.map((f) => f.name).join('、')}（本题失去抢答资格）`;
}

function renderResult(round) {
  const result = round.result || {};
  const ranking = Array.isArray(result.ranking) ? result.ranking : [];
  const winner = result.winner || null;
  const hasWinner = Boolean(winner);
  const winnerEntry = ranking[0] || null;
  const second = ranking[1] || null;
  const tieWindowMs = safeNumber(result.tieWindowMs, 30);
  const reason = result.reason || 'buzzed';
  els.resultEyebrow.textContent = `第 ${safeNumber(round.seq, 0)} 题 · 星号揭晓`;
  els.winnerCrown.hidden = !hasWinner;
  els.winnerName.textContent = hasWinner ? winner.name : '本题无人胜出';

  if (hasWinner) {
    const parts = [];
    if (winnerEntry) parts.push(`校正用时 ${formatReaction(winnerEntry.reactionMs)}`);
    if (result.decidedBy === 'tie-random') {
      parts.push(`${safeNumber(result.tiedCount, 2)} 人几乎同时按下 · 随机选出`);
    } else if (second) {
      parts.push(`领先第二名 ${safeNumber(second.deltaToBestMs, 0).toFixed(1)} ms`);
    }
    if (result.totalFouls) parts.push(`${result.totalFouls} 人按早`);
    els.winnerMeta.textContent = parts.join(' · ');
    if (result.decidedBy === 'tie-random') {
      els.winnerBadge.hidden = false;
      els.winnerBadge.className = 'winner-badge is-random';
      els.winnerBadge.textContent = `并列随机 · ${safeNumber(result.tiedCount, 2)} 人`;
    } else {
      els.winnerBadge.hidden = false;
      els.winnerBadge.className = 'winner-badge';
      els.winnerBadge.textContent = '有效回应 · 最快';
    }
  } else {
    els.winnerMeta.textContent = reason === 'host_stop'
      ? '还没有人有效回应，本轮被提前截止。'
      : '星号亮起后，没有收到有效回应。';
    els.winnerBadge.hidden = true;
  }

  if (!hasWinner) {
    els.resultNote.textContent = reason === 'host_stop'
      ? '这一题没有产生胜者。下一题再给伙伴们一次机会。'
      : '这一题没有产生胜者。检查一下大家的网络和就绪状态，下一题再试。';
    els.resultMethod.textContent = '本轮没有有效回应，因此无人胜出。提前按下者不计入候选；超时或提前截止也不产生胜者。';
  } else if (result.decidedBy === 'tie-random') {
    els.resultNote.textContent = `${safeNumber(result.tiedCount, 2)} 位伙伴的校正用时差距在 ${tieWindowMs} ms 内，按规则由服务器随机抽签。`;
    els.resultMethod.textContent = `本轮采用“并列随机”：领先组 ${safeNumber(result.tiedCount, 2)} 位伙伴的校正用时差 ≤ ${tieWindowMs} ms，胜者由服务器当场随机抽出。`;
  } else {
    els.resultNote.textContent = second
      ? `按校正后的用时排序。${winner.name} 比第二名 ${second.name} 快 ${safeNumber(second.deltaToBestMs, 0).toFixed(1)} ms，超过 ${tieWindowMs} ms 的并列范围，直接胜出。`
      : `只有 ${winner.name} 完成了有效回应，直接胜出。`;
    els.resultMethod.textContent = `校正用时 = 服务器收到回应的时间 − 该伙伴单程网络延迟（往返延迟 ÷ 2）。领先差距超过 ${tieWindowMs} ms 的并列范围，不触发抽签。`;
  }

  els.rankingCount.textContent = `${safeNumber(result.totalValid, ranking.length)} 位有效回应${result.totalFouls ? ` · ${result.totalFouls} 人按早` : ''}`;
  els.hostRanking.replaceChildren();
  els.hostRanking.scrollTop = 0;
  for (const entry of ranking) {
    const row = createEl('li', `ranking-row${entry.rank === 1 ? ' is-first' : ''}`);
    row.appendChild(createEl('span', 'rank-num', String(entry.rank ?? '')));
    const name = createEl('span', 'ranking-name');
    name.appendChild(createEl('span', '', entry.name || '未知伙伴'));
    if (entry.rank === 1 && result.decidedBy === 'tie-random') {
      name.appendChild(createEl('span', 'ranking-tag', '随机选中'));
    } else if (entry.tiedTop) {
      name.appendChild(createEl('span', 'ranking-tag', '并列'));
    }
    row.appendChild(name);
    row.appendChild(createEl('span', 'ranking-reaction', formatReaction(entry.reactionMs)));
    let deltaLabel;
    if (result.decidedBy === 'tie-random' && entry.tiedTop) deltaLabel = '并列';
    else if (entry.rank === 1) deltaLabel = '最快';
    else deltaLabel = `+${safeNumber(entry.deltaToBestMs, 0).toFixed(1)} ms`;
    row.appendChild(createEl('span', 'ranking-delta', deltaLabel));
    els.hostRanking.appendChild(row);
  }
  els.hostRanking.hidden = ranking.length === 0;
  els.rankingEmpty.hidden = ranking.length > 0;
  const foulNames = Array.isArray(result.fouls) ? result.fouls : [];
  els.hostFoulsCard.hidden = foulNames.length === 0;
  if (foulNames.length) els.hostFoulsText.textContent = `${foulNames.join('、')}。本题失去抢答资格，下一题可正常参加。`;
  els.nextRoundBtn.disabled = !armReady();
  els.nextRoundBtn.title = armReady() ? '' : '需要有在线且已就绪的伙伴才能开始下一题';
}

const AVATAR_COLORS = ['#d7ff63', '#ffc857', '#b9a5ff', '#81f2ce', '#ffb38f', '#9bd4ff', '#ffd1e8'];

function renderRoster() {
  const players = state?.players || [];
  const online = onlinePlayers();
  const ready = online.filter((p) => p.calibrated);
  els.playerCount.textContent = `${players.length} / ${safeNumber(state?.maxPlayers, 60)}`;
  els.rosterOnline.textContent = `${online.length} 在线 · ${ready.length} 已就绪`;
  els.playerEmpty.hidden = players.length > 0;
  els.playerList.hidden = players.length === 0;
  // 除了选手列表，移除权限也取决于轮次与连接状态；否则回合开始后缓存命中，
  // 选手行上的「移除」按钮不会及时变为禁用。
  const signature = JSON.stringify([
    linked,
    canModifyRoom(),
    players.map((p) => [p.id, p.name, p.online, p.calibrated, p.rttMs]),
  ]);
  if (signature === lastPlayersSignature) return;
  lastPlayersSignature = signature;
  els.playerList.replaceChildren();
  for (const [index, player] of players.entries()) {
    const row = createEl('li', `roster-row${player.online ? '' : ' is-offline'}`);
    const avatar = createEl('span', 'roster-avatar', Array.from(player.name || '?')[0] || '?');
    avatar.style.setProperty('--avatar-bg', AVATAR_COLORS[index % AVATAR_COLORS.length]);
    row.appendChild(avatar);
    const main = createEl('div', 'roster-main');
    main.appendChild(createEl('span', 'roster-name', player.name || '—'));
    const meta = createEl('div', 'roster-meta');
    const status = createEl('span', `roster-state ${player.online ? (player.calibrated ? 'is-ready' : 'is-wait') : 'is-offline'}`);
    status.appendChild(createEl('i'));
    status.appendChild(document.createTextNode(player.online ? (player.calibrated ? '已就绪' : '连接蓝星中…') : '暂时掉线'));
    meta.appendChild(status);
    if (player.online) {
      meta.appendChild(createEl('span', 'roster-rtt', player.calibrated ? `延迟 ${Math.round(safeNumber(player.rttMs, 0))} ms` : '正在校准'));
    } else {
      meta.appendChild(createEl('span', 'roster-rtt', '重开页面可回到星位'));
    }
    main.appendChild(meta);
    row.appendChild(main);
    const kick = createEl('button', 'roster-kick', '×');
    kick.type = 'button';
    kick.dataset.kick = player.id;
    kick.setAttribute('aria-label', `请 ${player.name} 离开房间`);
    kick.title = canModifyRoom() ? '移出这个星位' : '一轮进行中，暂不能移出';
    kick.disabled = !canModifyRoom();
    row.appendChild(kick);
    els.playerList.appendChild(row);
  }
}

function configFromForm() {
  return {
    countdownMs: Number(els.settingCountdown.value),
    tieWindowMs: Number(els.settingTieWindow.value),
    openTimeoutMs: Number(els.settingTimeout.value),
    collectMs: Number(els.settingCollect.value),
  };
}

function configMatches(config) {
  const current = state?.config;
  if (!current || !config) return false;
  return Object.keys(config).every((key) => Number(current[key]) === Number(config[key]));
}

function setSelectValue(select, value) {
  const str = String(value);
  if ([...select.options].some((opt) => opt.value === str)) {
    if (select.value !== str) select.value = str;
  }
}

function syncSettingsFromState() {
  if (!state || settingsDirty) return;
  const cfg = state.config || {};
  setSelectValue(els.settingCountdown, cfg.countdownMs);
  setSelectValue(els.settingTieWindow, cfg.tieWindowMs);
  setSelectValue(els.settingTimeout, cfg.openTimeoutMs);
  setSelectValue(els.settingCollect, cfg.collectMs);
}

function updateSettingsControls() {
  const editable = canModifyRoom() && !settingsSaving;
  for (const el of [els.settingCountdown, els.settingTieWindow, els.settingTimeout, els.settingCollect, els.saveSettingsBtn]) {
    el.disabled = !editable;
  }
  syncSettingsFromState();
  els.settingsHint.classList.remove('is-saved');
  if (!linked) {
    els.settingsHint.textContent = '主持台连接恢复后才能修改节奏。';
  } else if (settingsSaving) {
    els.settingsHint.textContent = '正在保存…';
  } else if (!canModifyRoom()) {
    els.settingsHint.textContent = '一轮进行中，结束后才能修改节奏。';
  } else if (settingsSaved && !settingsDirty) {
    els.settingsHint.textContent = '已保存，下一题生效。';
    els.settingsHint.classList.add('is-saved');
  } else if (settingsDirty) {
    els.settingsHint.textContent = '有未保存的更改，点“保存”后生效。';
  } else {
    els.settingsHint.textContent = '仅可在等待出题或结果揭晓时修改，下一题生效。';
  }
  // Room management controls.
  els.lockBtn.disabled = !linked || !state;
  if (state) {
    els.lockBtn.textContent = state.locked ? '开放入场' : '暂停入场';
    els.lockBtn.classList.toggle('btn--danger', state.locked);
    els.lockNote.textContent = state.locked
      ? '新伙伴暂时不能入场；已在星位上的伙伴仍可凭原页面重连。开放后可继续入场。'
      : '当前允许新伙伴凭邀请链接入场。暂停后，已在星位上的伙伴仍可重连。';
    els.lockNote.classList.toggle('is-locked', state.locked);
  } else {
    els.lockBtn.textContent = '暂停入场';
    els.lockBtn.classList.remove('btn--danger');
    els.lockNote.classList.remove('is-locked');
    els.lockNote.textContent = '连接房间后可暂停新伙伴入场。已在星位上的伙伴仍可重连。';
  }
}

function syncSettingsToggleLabel() {
  if (els.settingsToggleLabel) els.settingsToggleLabel.textContent = els.settingsPanel?.open ? '收起' : '展开';
}

function renderClock() {
  const synced = clock.offset !== null && Number.isFinite(clock.bestRtt);
  const label = synced ? `时钟已校准 · 往返 ${Math.round(clock.bestRtt)} ms` : '正在校准时钟…';
  if (label === lastClockLabel) return;
  lastClockLabel = label;
  els.clockText.textContent = label;
  const dot = els.clockIndicator.querySelector('i');
  if (dot) dot.className = `conn-dot${synced ? ' is-online' : ' is-warn'}`;
}

// ---------------------------------------------------------------------------
// Animation-frame updates for countdown, collection bar and deadline
// ---------------------------------------------------------------------------

function frame(timestamp) {
  requestAnimationFrame(frame);
  if (!linked || !state) return;
  if (timestamp - lastFrameAt < 30) return;
  lastFrameAt = timestamp;
  renderClock();
  const round = roundOf();
  const now = clock.now();
  if (round.status === 'armed') {
    const total = Math.max(1, safeNumber(round.countdownMs, 3000));
    const remaining = Math.max(0, Math.min(total, safeNumber(round.openAt, now) - now));
    const progress = remaining / total;
    els.countdownProgress.style.strokeDashoffset = String(CIRC * (1 - progress));
    const n = remaining > 0 ? Math.ceil(remaining / 1000) : 0;
    if (n !== lastTickNumber) {
      lastTickNumber = n;
      els.countdownNumber.textContent = n > 0 ? String(n) : 'GO';
      const ring = els.countdownNumber.parentElement;
      if (ring) ring.classList.toggle('is-zero', n === 0);
      if (n > 0 && !document.hidden) sound.tick();
    }
  } else if (round.status === 'open') {
    const collecting = Boolean(round.closeAt) && safeNumber(round.buzzCount, 0) > 0;
    if (collecting) {
      const closeAt = safeNumber(round.closeAt, now);
      const rem = Math.max(0, closeAt - now);
      els.collectCountdown.textContent = rem > 0 ? `${(rem / 1000).toFixed(2)} s` : '揭晓中';
      const start = Math.min(safeNumber(round.collectStart, now), closeAt - 1);
      const duration = Math.max(1, closeAt - start);
      const progress = Math.max(0, Math.min(1, rem / duration));
      els.collectBarFill.style.transform = `scaleX(${progress})`;
      els.openDeadline.textContent = rem > 0 ? `正在收集 · 约 ${Math.ceil(rem / 1000)} 秒内揭晓` : '马上揭晓…';
    } else {
      const remaining = Math.max(0, safeNumber(round.deadlineAt, now) - now);
      els.openDeadline.textContent = `还剩 ${Math.ceil(remaining / 1000)} 秒自动揭晓`;
    }
  }
}
requestAnimationFrame(frame);

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function startArm() {
  if (!armReady()) {
    if (state) showToast(els.armHint.textContent || '暂时还不能开始。', { tone: 'warn' });
    return;
  }
  const sent = socket?.send({ type: 'host.arm' });
  if (!sent) showToast('连接还没有恢复，请稍等再试。', { tone: 'warn' });
}

els.armBtn?.addEventListener('click', () => {
  unlockAudioOnce();
  sound.click();
  startArm();
});

els.nextRoundBtn?.addEventListener('click', () => {
  unlockAudioOnce();
  sound.click();
  if (!armReady()) {
    showToast('需要有在线且已就绪的伙伴，才能开始下一题。', { tone: 'warn' });
    return;
  }
  startArm();
});

els.cancelBtn?.addEventListener('click', () => {
  unlockAudioOnce();
  sound.click();
  if (!linked) return;
  socket?.send({ type: 'host.cancel' });
});

els.closeBtn?.addEventListener('click', () => {
  unlockAudioOnce();
  sound.click();
  if (!linked) return;
  socket?.send({ type: 'host.close' });
});

els.lockBtn?.addEventListener('click', () => {
  if (!linked || !state) return;
  unlockAudioOnce();
  sound.click();
  socket?.send({ type: 'host.lock', locked: !state.locked });
});

// ---------------------------------------------------------------------------
// Roster actions
// ---------------------------------------------------------------------------

els.playerList?.addEventListener('click', (event) => {
  const button = event.target.closest('[data-kick]');
  if (!button || button.disabled) return;
  const player = (state?.players || []).find((p) => p.id === button.dataset.kick);
  if (!player) return;
  openConfirm({
    eyebrow: '请确认',
    title: `请「${player.name}」离开房间？`,
    text: '这个星位会立即失效，对方需要重新打开邀请链接入场。移出后，该代号可以再次使用。',
    confirmLabel: '移出星位',
    onConfirm: () => {
      if (!canModifyRoom()) {
        showToast('一轮进行中，结束后才能移出星位。', { tone: 'warn' });
        return;
      }
      socket?.send({ type: 'host.kick', playerId: player.id });
    },
  });
});

// ---------------------------------------------------------------------------
// Settings form
// ---------------------------------------------------------------------------

for (const select of [els.settingCountdown, els.settingTieWindow, els.settingTimeout, els.settingCollect]) {
  select?.addEventListener('change', () => {
    settingsDirty = true;
    settingsSaved = false;
    if (!settingsSaving) {
      els.settingsHint.classList.remove('is-saved');
      els.settingsHint.textContent = '有未保存的更改，点“保存”后生效。';
    }
  });
}

els.settingsForm?.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!linked || !state) {
    showToast('连接还没有恢复，暂时不能保存节奏。', { tone: 'warn' });
    return;
  }
  if (!canModifyRoom()) {
    showToast('一轮进行中，结束后才能修改节奏。', { tone: 'warn' });
    return;
  }
  const config = configFromForm();
  const valid =
    Number.isInteger(config.countdownMs) && config.countdownMs >= 1000 && config.countdownMs <= 10000 &&
    Number.isInteger(config.tieWindowMs) && config.tieWindowMs >= 0 && config.tieWindowMs <= 150 &&
    Number.isInteger(config.openTimeoutMs) && config.openTimeoutMs >= 5000 && config.openTimeoutMs <= 300000 &&
    Number.isInteger(config.collectMs) && config.collectMs >= 100 && config.collectMs <= 1500;
  if (!valid) {
    showToast('节奏数值不在允许范围内，请重新选择。', { tone: 'error' });
    return;
  }
  settingsDirty = true;
  settingsSaved = false;
  pendingConfig = config;
  const sent = socket?.send({ type: 'host.config', ...config });
  if (!sent) {
    pendingConfig = null;
    showToast('连接还没有恢复，请稍等再保存。', { tone: 'warn' });
    return;
  }
  settingsSaving = true;
  updateSettingsControls();
});

els.settingsPanel?.addEventListener('toggle', syncSettingsToggleLabel);

// ---------------------------------------------------------------------------
// Copy buttons
// ---------------------------------------------------------------------------

async function copyInvite() {
  const code = state?.code || roomCode;
  if (!code) return;
  unlockAudioOnce();
  sound.click();
  const ok = await copyText(inviteUrl(code));
  if (ok) showToast('邀请链接已复制，私发给已确认的参赛伙伴吧。', { tone: 'success' });
  else showToast('复制没有成功，请长按或手动复制邀请链接。', { tone: 'error', duration: 3600 });
}

els.copyInviteBtn?.addEventListener('click', copyInvite);
els.copyInviteSideBtn?.addEventListener('click', copyInvite);
els.copyCodeBtn?.addEventListener('click', async () => {
  unlockAudioOnce();
  sound.click();
  const code = state?.code || roomCode;
  if (!code) return;
  const ok = await copyText(code);
  showToast(ok ? `房间码 ${code} 已复制。` : '复制没有成功，请手动复制房间码。', { tone: ok ? 'success' : 'error' });
});

// ---------------------------------------------------------------------------
// Confirm dialog
// ---------------------------------------------------------------------------

function openConfirm({ eyebrow = '请确认', title, text, confirmLabel = '确认', onConfirm }) {
  if (!els.confirmDialog?.showModal) {
    if (window.confirm(`${title}\n\n${text}`)) onConfirm?.();
    return;
  }
  els.confirmEyebrow.textContent = eyebrow;
  els.confirmTitle.textContent = title;
  els.confirmText.textContent = text;
  els.confirmOkBtn.textContent = confirmLabel;
  pendingConfirm = onConfirm;
  els.confirmDialog.showModal();
}

function closeConfirm() {
  pendingConfirm = null;
  if (els.confirmDialog?.open) els.confirmDialog.close();
}

els.confirmCancelBtn?.addEventListener('click', closeConfirm);
els.confirmOkBtn?.addEventListener('click', () => {
  const action = pendingConfirm;
  pendingConfirm = null;
  if (els.confirmDialog?.open) els.confirmDialog.close();
  action?.();
});
els.confirmDialog?.addEventListener('cancel', () => {
  pendingConfirm = null;
});
els.confirmDialog?.addEventListener('click', (event) => {
  if (event.target === els.confirmDialog) closeConfirm();
});

async function createNewRoom() {
  if (creatingNewRoom) return;
  creatingNewRoom = true;
  const oldLabel = els.newRoomBtn.textContent;
  els.newRoomBtn.disabled = true;
  els.newRoomBtn.textContent = '正在创建…';
  try {
    const response = await fetch('/api/rooms', { method: 'POST', headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (!data?.code || !data?.hostKey) throw new Error('bad response');
    saveHostCredential(data.code, data.hostKey);
    timeSync?.stop();
    socket?.stop();
    location.assign(`/host?room=${encodeURIComponent(data.code)}&key=${encodeURIComponent(data.hostKey)}&fresh=1`);
  } catch {
    creatingNewRoom = false;
    els.newRoomBtn.disabled = false;
    els.newRoomBtn.textContent = oldLabel;
    showToast('新房间没建成，请稍后再试。当前房间还在。', { tone: 'error', duration: 3600 });
  }
}

// New room gets its own confirmation so a misclick never loses the current room.
els.newRoomBtn?.addEventListener(
  'click',
  (event) => {
    if (creatingNewRoom) return;
    unlockAudioOnce();
    sound.click();
    openConfirm({
      eyebrow: '新建房间',
      title: '换一个全新的房间？',
      text: '会生成新的房间码和新的邀请链接，需要重新发给伙伴。当前房间会在无人连接后自动清理。',
      confirmLabel: '新建房间',
      onConfirm: createNewRoom,
    });
  },
  true,
);

// ---------------------------------------------------------------------------
// Reconnect / blocked actions
// ---------------------------------------------------------------------------

els.reconnectNowBtn?.addEventListener('click', () => {
  if (!socket) return;
  els.reconnectText.textContent = '正在重新连接…';
  try {
    socket.connect();
  } catch {
    // SocketClient normally handles this; the bar stays visible if it fails.
  }
});

els.blockedRetryBtn?.addEventListener('click', () => {
  if (!roomCode || !hostKey) {
    location.href = '/';
    return;
  }
  openSocket();
});

// Keep clock indicator live even when there are no animation frames.
setInterval(() => {
  if (state) renderClock();
}, 1000);
