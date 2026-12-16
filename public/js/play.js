// 蓝星问答局 · 观众星位
// 这里只负责「输入意图」和呈现服务器判定。抢答是否有效、排名和并列随机
// 全部由服务端决定；浏览器不自行把按钮提前变绿，也不会本地判出胜负。

import {
  $,
  currentRoomFromUrl,
  createPlayerToken,
  formatReaction,
  formatRtt,
  createEl,
  Clock,
  TimeSync,
  SocketClient,
  showToast,
  createConfetti,
  SoundKit,
  bindSoundToggle,
} from './shared.js';

const NAME_MAX = 16;
const TOKEN_RE = /^[A-Za-z0-9_-]{24,128}$/;
const ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g;
const CONTROL_RE = /[\u0000-\u001F\u007F]/;
const ENTRY_ERROR_CODES = new Set([
  'BAD_NAME',
  'NAME_TAKEN',
  'ROOM_LOCKED',
  'ROOM_FULL',
  'ROOM_NOT_FOUND',
  'BAD_ROLE',
  'HOST_DENIED',
  'ALREADY_HELLO',
]);
// 给同步时钟留出十几毫秒的余量，避免因时钟微误差在服务器真正 openAt 之前
// 就把按钮点亮、让玩家无辜抢跑。真正的可抢答时刻仍由服务器最终裁决。
const CLIENT_OPEN_GUARD_MS = 15;

const els = {
  roomCode: $('#roomCode'),
  soundToggle: $('#soundToggle'),
  entryView: $('#entryView'),
  entryForm: $('#entryForm'),
  nameInput: $('#nameInput'),
  nameCount: $('#nameCount'),
  entryError: $('#entryError'),
  joinBtn: $('#joinBtn'),
  joinBtnText: $('#joinBtnText'),
  seatView: $('#seatView'),
  playerAvatar: $('#playerAvatar'),
  playerName: $('#playerName'),
  playerNet: $('#playerNet'),
  netDot: $('#netDot'),
  netText: $('#netText'),
  roundStatus: $('#roundStatus'),
  roundStatusText: $('#roundStatusText'),
  roundNumber: $('#roundNumber'),
  buzzerArea: $('#buzzerArea'),
  buzzerKicker: $('#buzzerKicker'),
  buzzerHeadline: $('#buzzerHeadline'),
  buzzerSub: $('#buzzerSub'),
  buzzerBtn: $('#buzzerBtn'),
  buzzerSmall: $('#buzzerSmall'),
  buzzerMain: $('#buzzerMain'),
  buzzerHint: $('#buzzerHint'),
  buzzerFootnote: $('#buzzerFootnote'),
  stageAlert: $('#stageAlert'),
  stageAlertTitle: $('#stageAlertTitle'),
  stageAlertText: $('#stageAlertText'),
  stageAlertMark: $('#stageAlert .stage-alert-mark'),
  playerResult: $('#playerResult'),
  playerConfetti: $('#playerConfetti'),
  playerResultKicker: $('#playerResultKicker'),
  playerResultTitle: $('#playerResultTitle'),
  playerResultSub: $('#playerResultSub'),
  playerOutcomeCard: $('#playerOutcomeCard'),
  playerOutcomeIcon: $('#playerOutcomeIcon'),
  playerOutcomeLabel: $('#playerOutcomeLabel'),
  playerOutcomeName: $('#playerOutcomeName'),
  playerOutcomeMeta: $('#playerOutcomeMeta'),
  playerOutcomeBadge: $('#playerOutcomeBadge'),
  playerResultExplain: $('#playerResultExplain'),
  playerMiniRankingWrap: $('#playerMiniRankingWrap'),
  playerRankingCount: $('#playerRankingCount'),
  playerRankingList: $('#playerRankingList'),
  playerNextNote: $('#playerNextNote'),
  footerClockDot: $('#footerClockDot'),
  footerClockText: $('#footerClockText'),
  blockedView: $('#blockedView'),
  blockedIcon: $('#blockedIcon'),
  blockedTitle: $('#blockedTitle'),
  blockedText: $('#blockedText'),
  blockedPrimaryBtn: $('#blockedPrimaryBtn'),
  toastRegion: $('#toastRegion'),
};

const room = currentRoomFromUrl();
const clock = new Clock();
const sound = new SoundKit();

if (els.roomCode) els.roomCode.textContent = room || '----';

let activeSocket = null;
let sync = null;
let pendingIdentity = null; // 本次连接（以及断线重连）要发送的 hello 身份
let resumeIdentity = null; // 被替换 / 被请出后，用户点击按钮恢复时用的身份
let me = null; // { playerId, name, token }
let sessionToken = null;
let everSeated = false;
let rafId = 0;

const state = {
  phase: 'entry', // entry | seat | blocked
  socketOpen: false,
  welcomed: false,
  snapshot: null,
  self: null,
  round: null,
  alert: null,
  pending: null, // { seq, timer }
  acceptedSeq: 0,
  localFoulSeq: 0,
  goSoundSeq: 0,
  resultEffectsSeq: 0,
  lastTickSecond: null,
  kickMessage: '',
  blocked: null,
};

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function storageKey() {
  return `xiansheng.player.v1.${room}`;
}

function readStoredSession() {
  if (!room) return null;
  try {
    const raw = JSON.parse(localStorage.getItem(storageKey()) || 'null');
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.token !== 'string' || !TOKEN_RE.test(raw.token)) return null;
    if (typeof raw.name !== 'string' || !raw.name) return null;
    return { token: raw.token, name: raw.name };
  } catch {
    return null;
  }
}

function writeStoredSession(identity) {
  if (!room || !identity) return;
  try {
    localStorage.setItem(storageKey(), JSON.stringify({ token: identity.token, name: identity.name }));
  } catch {
    // 隐私模式下 localStorage 可能不可用；不影响本页连接。
  }
}

function cleanName(raw) {
  const text = String(raw ?? '');
  if (CONTROL_RE.test(text)) {
    return { ok: false, message: '代号里不能有控制字符，换一个吧。', name: '' };
  }
  const cleaned = text
    .normalize('NFC')
    .replace(ZERO_WIDTH_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  const length = Array.from(cleaned).length;
  if (length === 0) return { ok: false, message: '先取一个代号，再入场。', name: '' };
  if (length > NAME_MAX) {
    return { ok: false, message: `代号最多 ${NAME_MAX} 个字，现在有 ${length} 个。`, name: cleaned };
  }
  return { ok: true, name: cleaned };
}

function countName(raw) {
  const cleaned = String(raw ?? '')
    .normalize('NFC')
    .replace(ZERO_WIDTH_RE, '')
    .replace(CONTROL_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(cleaned).length;
}

function padSeq(seq) {
  return String(seq || 0).padStart(2, '0');
}

function normalizeRound(raw) {
  if (!raw || typeof raw !== 'object') return { seq: 0, status: 'idle', fouls: [] };
  const status = ['armed', 'open', 'result', 'idle'].includes(raw.status) ? raw.status : 'idle';
  return { ...raw, status, seq: Number.isFinite(raw.seq) ? raw.seq : 0, fouls: Array.isArray(raw.fouls) ? raw.fouls : [] };
}

function isOnline() {
  return Boolean(state.socketOpen && state.welcomed);
}

function isSelfFoul(round) {
  if (!round || !me) return false;
  if (state.localFoulSeq === round.seq && round.seq > 0) return true;
  return Array.isArray(round.fouls) && round.fouls.some((foul) => foul.playerId === me.playerId);
}

function isLocallyOpen(round) {
  return Boolean(
    round &&
      round.status === 'armed' &&
      clock.offset !== null &&
      Number.isFinite(round.openAt) &&
      clock.now() >= round.openAt + CLIENT_OPEN_GUARD_MS,
  );
}

function setEntryBusy(text) {
  const busy = Boolean(text);
  els.joinBtn.disabled = busy;
  els.nameInput.disabled = busy;
  els.joinBtnText.textContent = text || '登陆蓝星，准备抢答';
}

function setEntryMessage(message, { invalid = false } = {}) {
  if (!message) {
    els.entryError.hidden = true;
    els.entryError.textContent = '';
    els.nameInput.closest('.name-input-wrap')?.classList.remove('is-invalid');
    return;
  }
  els.entryError.hidden = false;
  els.entryError.textContent = message;
  els.nameInput.closest('.name-input-wrap')?.classList.toggle('is-invalid', Boolean(invalid));
}

function setAlert(tone, title, text) {
  state.alert = { tone: tone || 'info', title: title || '', text: text || '' };
}

function clearAlert() {
  state.alert = null;
}

function setRoundStatus(text, dotClass, roundNumber) {
  els.roundStatusText.textContent = text;
  const dot = els.roundStatus.querySelector('.conn-dot');
  if (dot) dot.className = `conn-dot ${dotClass || ''}`.trim();
  if (roundNumber !== undefined) els.roundNumber.textContent = roundNumber;
}

// ---------------------------------------------------------------------------
// 提示条 / 视图切换
// ---------------------------------------------------------------------------

function renderAlert() {
  const alert = state.alert;
  if (!alert) {
    els.stageAlert.hidden = true;
    return;
  }
  const tone = ['success', 'error', 'info', 'warn'].includes(alert.tone) ? alert.tone : 'info';
  els.stageAlert.className = 'stage-alert';
  if (tone === 'success') els.stageAlert.classList.add('is-success');
  if (tone === 'error') els.stageAlert.classList.add('is-error');
  if (els.stageAlertMark) {
    els.stageAlertMark.textContent = tone === 'success' ? '✓' : tone === 'error' ? '!' : tone === 'info' ? 'i' : '!';
  }
  els.stageAlertTitle.textContent = alert.title;
  els.stageAlertText.textContent = alert.text;
  els.stageAlert.hidden = false;
}

function renderBlocked() {
  const blocked = state.blocked || {};
  els.blockedIcon.textContent = blocked.icon || '!';
  els.blockedTitle.textContent = blocked.title || '连接中断';
  els.blockedText.textContent = blocked.text || '';
  const hasAction = Boolean(blocked.primaryAction && blocked.primaryText);
  els.blockedPrimaryBtn.hidden = !hasAction;
  els.blockedPrimaryBtn.textContent = blocked.primaryText || '';
  els.blockedPrimaryBtn.dataset.action = blocked.primaryAction || '';
}

function renderPhase() {
  els.entryView.hidden = state.phase !== 'entry';
  els.seatView.hidden = state.phase !== 'seat';
  els.blockedView.hidden = state.phase !== 'blocked';
  if (state.phase === 'blocked') renderBlocked();
  if (state.phase === 'seat') renderSeat();
}

function stopActiveSocket() {
  const socket = activeSocket;
  activeSocket = null;
  if (socket) socket.stop();
  if (sync) {
    sync.stop();
    sync = null;
  }
  state.socketOpen = false;
  state.welcomed = false;
}

function showBlocked({ icon = '!', title, text, primaryText = '', primaryAction = '' }) {
  stopActiveSocket();
  clearPending(false);
  clearAlert();
  state.phase = 'blocked';
  state.blocked = { icon, title, text, primaryText, primaryAction };
  renderPhase();
}

function clearPending(render = true) {
  if (state.pending?.timer) clearTimeout(state.pending.timer);
  state.pending = null;
  if (render && state.phase === 'seat') renderSeat();
}

// ---------------------------------------------------------------------------
// 入场
// ---------------------------------------------------------------------------

function updateNameCount() {
  const count = countName(els.nameInput.value);
  els.nameCount.textContent = `${count} / ${NAME_MAX}`;
  els.nameCount.classList.toggle('is-over', count > NAME_MAX);
}

function handleEntryInput() {
  updateNameCount();
  if (!els.joinBtn.disabled) setEntryMessage('');
}

function handleEntrySubmit(event) {
  event.preventDefault();
  if (!room || els.joinBtn.disabled) return;
  const prepared = cleanName(els.nameInput.value);
  if (!prepared.ok) {
    setEntryMessage(prepared.message, { invalid: true });
    els.nameInput.focus();
    return;
  }
  if (!sessionToken) sessionToken = createPlayerToken();
  const identity = { token: sessionToken, name: prepared.name };
  resumeIdentity = identity;
  pendingIdentity = identity;
  // 只在服务器确认席位后写入本地（见 handleWelcome）。否则昵称冲突、房间
  // 已锁等失败尝试会留下一条“幽灵会话”，下次刷新还会拿它自动入场。
  clearAlert();
  setEntryMessage('');
  setEntryBusy('正在登陆蓝星…');
  sound.unlock();
  sound.click();
  openSocket();
}

function failEntry(message, { invalid = true } = {}) {
  const socket = activeSocket;
  activeSocket = null;
  if (socket) socket.stop();
  if (sync) {
    sync.stop();
    sync = null;
  }
  state.socketOpen = false;
  state.welcomed = false;
  state.phase = 'entry';
  pendingIdentity = null;
  resumeIdentity = null;
  clearPending(false);
  clearAlert();
  setEntryBusy(null);
  setEntryMessage(message || '登陆没有成功，请再试一次。', { invalid });
  renderPhase();
}

function handleBlockedPrimary() {
  const action = state.blocked?.primaryAction;
  if (!action) return;
  const identity = pendingIdentity || resumeIdentity;
  if (!identity || !room) {
    state.blocked = null;
    state.phase = 'entry';
    renderPhase();
    return;
  }
  state.blocked = null;
  state.kickMessage = '';
  state.phase = 'entry';
  pendingIdentity = identity;
  resumeIdentity = identity;
  els.nameInput.value = identity.name;
  updateNameCount();
  setEntryMessage('');
  setEntryBusy(action === 'reconnect' ? '正在把星位拿回来…' : '正在重新入场…');
  sound.unlock();
  renderPhase();
  openSocket();
}

// ---------------------------------------------------------------------------
// WebSocket 生命周期
// ---------------------------------------------------------------------------

function openSocket() {
  const old = activeSocket;
  activeSocket = null;
  if (old) old.stop();
  if (sync) {
    sync.stop();
    sync = null;
  }
  state.socketOpen = false;
  state.welcomed = false;

  let socket;
  socket = new SocketClient({
    path: '/ws',
    onOpen: () => {
      if (socket !== activeSocket) return;
      state.socketOpen = true;
      if (state.phase === 'entry') {
        setEntryBusy(state.joinRetryText || '正在登陆蓝星…');
      }
      if (!pendingIdentity) return;
      socket.send({
        type: 'hello',
        role: 'player',
        room,
        name: pendingIdentity.name,
        token: pendingIdentity.token,
      });
      if (state.phase === 'seat') renderSeat();
    },
    onMessage: (message) => {
      if (socket === activeSocket) handleMessage(message);
    },
    onClose: (event, terminal) => {
      if (socket === activeSocket) handleSocketClose(event, terminal);
    },
    onStatus: (status) => {
      if (socket === activeSocket) handleSocketStatus(status);
    },
  });
  activeSocket = socket;
  sync = new TimeSync(socket, clock);
  socket.connect();
}

function handleSocketStatus(status) {
  if (status !== 'reconnecting') return;
  if (state.phase === 'entry' && pendingIdentity) {
    setEntryBusy('正在重新连接…');
    setEntryMessage('网络信号中断，正在自动重连…');
  } else if (state.phase === 'seat') {
    renderSeat();
  }
}

function handleSocketClose(event, terminal) {
  state.socketOpen = false;
  state.welcomed = false;
  if (sync) sync.stop();
  clearPending(false);

  if (terminal && event.code === 4001) {
    showBlocked({
      icon: '!',
      title: '星位已在另一扇窗口打开',
      text: '同一个星位只能由一个页面操作。可能你在另一个标签页或设备上重新入场了。要在这个页面继续，可以点下面把星位拿回来。',
      primaryText: '在这个页面继续',
      primaryAction: 'reconnect',
    });
    return;
  }

  if (terminal && event.code === 4003) {
    showBlocked({
      icon: '!',
      title: '你已离开星位',
      text: state.kickMessage || '主持已把你请出本场。如果还想参加，可以在入场开放时重新进来。',
      primaryText: '重新入场',
      primaryAction: 'rejoin',
    });
    return;
  }

  if (state.phase === 'entry' && pendingIdentity) {
    setEntryBusy('正在重新连接…');
    setEntryMessage('网络信号中断，正在自动重连…');
  } else if (state.phase === 'seat') {
    renderSeat();
  }
}

function handleMessage(message) {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'time.sync.result') {
    sync?.handle(message);
    renderClock();
    return;
  }
  if (message.type === 'probe.ping') {
    // Application-level echo used to estimate this phone's live RTT. It must
    // not depend on WebSocket control-frame pings: hosting proxies may answer
    // those themselves, which would hide the real last-mile latency.
    if (Number.isSafeInteger(message.seq) && message.seq > 0) {
      activeSocket?.send({ type: 'probe.pong', seq: message.seq });
    }
    return;
  }
  switch (message.type) {
    case 'welcome':
      handleWelcome(message);
      break;
    case 'snapshot':
      if (!state.welcomed || state.phase !== 'seat') break;
      applySnapshot(message.snapshot);
      renderSeat();
      break;
    case 'round.armed':
      handleRoundArmed(message);
      break;
    case 'round.open':
      handleRoundOpen(message);
      break;
    case 'round.buzz':
      handleRoundBuzz(message);
      break;
    case 'round.collect':
      handleRoundCollect(message);
      break;
    case 'round.foul':
      handleRoundFoul(message);
      break;
    case 'round.result':
      handleRoundResult(message);
      break;
    case 'round.cancelled':
      handleRoundCancelled(message);
      break;
    case 'buzz.accepted':
      handleBuzzAccepted(message);
      break;
    case 'buzz.rejected':
      handleBuzzRejected(message);
      break;
    case 'error':
      handleServerError(message);
      break;
    case 'kicked':
      state.kickMessage = message.message || '主持已把你请出本场。';
      sound.error();
      showBlocked({
        icon: '!',
        title: '你已离开星位',
        text: state.kickMessage,
        primaryText: '重新入场',
        primaryAction: 'rejoin',
      });
      break;
    default:
      break;
  }
}

function handleServerError(message) {
  const text = message.message || '操作没有成功，请再试一次。';
  if (!state.welcomed || state.phase === 'entry') {
    const isNameIssue = message.code === 'BAD_NAME' || message.code === 'NAME_TAKEN';
    failEntry(text, { invalid: isNameIssue });
    return;
  }
  if (ENTRY_ERROR_CODES.has(message.code) && message.code === 'ALREADY_HELLO') {
    failEntry(text, { invalid: false });
    return;
  }
  sound.error();
  showToast(text, { tone: 'error', duration: 3200 });
  if (state.phase === 'seat' && state.round?.status !== 'result') {
    setAlert('error', '这次操作没有成功', text);
    renderSeat();
  }
}

// ---------------------------------------------------------------------------
// 入场成功与快照
// ---------------------------------------------------------------------------

function handleWelcome(message) {
  const you = message.you;
  if (!you || you.role !== 'player' || typeof you.playerId !== 'string') {
    failEntry('入场响应格式不对，请刷新页面再试。', { invalid: false });
    return;
  }
  state.socketOpen = true;
  state.welcomed = true;
  clock.anchor(message.snapshot?.serverNow);
  me = { playerId: you.playerId, name: you.name, token: you.token };
  sessionToken = you.token;
  pendingIdentity = { token: you.token, name: you.name };
  resumeIdentity = { token: you.token, name: you.name };
  writeStoredSession(pendingIdentity);
  state.phase = 'seat';
  state.blocked = null;
  state.kickMessage = '';
  state.lastTickSecond = null;
  clearPending(false);
  clearAlert();
  setEntryMessage('');
  setEntryBusy(null);
  els.nameInput.value = you.name;
  updateNameCount();

  // 每个新连接都重新做一次时间同步（重连时 socket 可能没变，因此重复 start 会重启 burst）。
  if (!sync) sync = activeSocket ? new TimeSync(activeSocket, clock) : null;
  sync?.start();

  if (!everSeated) {
    everSeated = true;
    sound.notify();
  }
  applySnapshot(message.snapshot);
  renderPhase();
}

function applySnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return;
  clock.anchor(snapshot.serverNow);
  state.snapshot = snapshot;
  const players = Array.isArray(snapshot.players) ? snapshot.players : [];
  state.self = me ? players.find((player) => player.id === me.playerId) || null : null;

  const incoming = normalizeRound(snapshot.round);
  const previous = state.round;
  const sameSeq = Boolean(previous && previous.seq === incoming.seq && incoming.seq > 0);

  if (incoming.status === 'idle') {
    state.round = { seq: incoming.seq || 0, status: 'idle' };
    clearPending(false);
  } else if (incoming.status === 'result') {
    state.round = {
      seq: incoming.seq,
      status: 'result',
      finishedAt: incoming.finishedAt,
      result: incoming.result,
      fouls: incoming.fouls || [],
    };
    // 快照只负责补状态，不重放彩带 / 胜利音效，避免刷新时反复庆祝。
    state.resultEffectsSeq = incoming.seq;
    clearPending(false);
  } else {
    let round = { ...incoming, fouls: [...(incoming.fouls || [])] };
    if (sameSeq && previous.status === 'open') {
      // 同一轮里服务器已经确认 open，快照不能把它倒退成 armed；其余字段以快照为准。
      round = { ...previous, ...incoming, fouls: incoming.fouls || previous.fouls || [] };
    } else if (sameSeq && previous.status === 'armed' && incoming.status === 'armed') {
      round = { ...previous, ...incoming, fouls: incoming.fouls || previous.fouls || [] };
    }
    state.round = round;
    if (isSelfFoul(round)) state.localFoulSeq = round.seq;
    if (state.pending && state.pending.seq !== round.seq) clearPending(false);
  }
}

// ---------------------------------------------------------------------------
// 轮次事件
// ---------------------------------------------------------------------------

function handleRoundArmed(message) {
  const round = normalizeRound(message.round);
  clock.anchor(message.serverNow);
  clearPending(false);
  clearAlert();
  state.lastTickSecond = null;
  state.round = { ...round, fouls: [...round.fouls] };
  renderSeat();
}

function handleRoundOpen(message) {
  const round = normalizeRound(message.round);
  if (!round || round.seq === 0) return;
  clock.anchor(message.serverNow);
  state.round = { ...round, fouls: [...round.fouls] };
  clearAlert();
  state.lastTickSecond = null;
  const selfFoul = isSelfFoul(round);
  if (!selfFoul && state.acceptedSeq !== round.seq && state.goSoundSeq !== round.seq) {
    state.goSoundSeq = round.seq;
    sound.go();
  }
  renderSeat();
}

function handleRoundBuzz(message) {
  if (!state.round || state.round.seq !== message.roundSeq) return;
  if (!['armed', 'open'].includes(state.round.status)) return;
  const count = Number.isFinite(message.count) ? message.count : state.round.buzzCount || 0;
  state.round = { ...state.round, buzzCount: Math.max(state.round.buzzCount || 0, count) };
  clock.anchor(message.serverNow);
  if (state.round.status === 'open' && state.acceptedSeq !== state.round.seq && !isSelfFoul(state.round)) {
    renderBuzzer(state.round);
  }
}

function handleRoundCollect(message) {
  if (!state.round || state.round.seq !== message.roundSeq) return;
  if (state.round.status !== 'open') return;
  clock.anchor(message.serverNow);
  state.round = { ...state.round, closeAt: message.closeAt };
  if (state.acceptedSeq !== state.round.seq) renderBuzzer(state.round);
}

function handleRoundFoul(message) {
  const round = state.round;
  if (!round || round.seq !== message.roundSeq) return;
  if (round.status !== 'armed' && round.status !== 'open') return;
  const fouls = Array.isArray(round.fouls) ? [...round.fouls] : [];
  if (!fouls.some((foul) => foul.playerId === message.playerId)) {
    fouls.push({ playerId: message.playerId, name: message.name });
  }
  state.round = { ...round, fouls };
  clock.anchor(message.serverNow);
  const isMe = message.playerId === me?.playerId;
  if (isMe) {
    const firstNotice = state.localFoulSeq !== round.seq;
    state.localFoulSeq = round.seq;
    clearPending(false);
    setAlert('error', '按早啦，本题失格', `星号还没亮就按下了。${message.name} 本题失去抢答资格，等下一题吧。`);
    if (firstNotice) sound.foul();
  } else if (state.acceptedSeq !== round.seq && !isSelfFoul(state.round)) {
    setAlert('info', `${message.name} 按早了`, '对手失去本题资格。稳住手，等星号亮起。');
  }
  renderSeat();
}

function handleRoundResult(message) {
  const result = message.result;
  if (!result) return;
  const seq = message.roundSeq ?? result.roundSeq;
  clock.anchor(message.serverNow);
  clearPending(false);
  clearAlert();
  state.round = {
    seq,
    status: 'result',
    finishedAt: result.finishedAt,
    result,
    fouls: [],
  };
  if (state.phase === 'seat' && state.resultEffectsSeq !== seq) {
    playResultEffects(seq, result);
  }
  if (state.phase === 'seat') renderSeat();
}

function handleRoundCancelled(message) {
  clearPending(false);
  clearAlert();
  state.lastTickSecond = null;
  state.round = { seq: message.roundSeq || 0, status: 'idle' };
  if (state.phase === 'seat') {
    if (message.message) showToast(message.message, { tone: 'warn', duration: 3000 });
    if (isOnline()) sound.empty();
    renderSeat();
  }
}

function playResultEffects(seq, result) {
  if (!me) return;
  state.resultEffectsSeq = seq;
  const ranking = Array.isArray(result.ranking) ? result.ranking : [];
  const myEntry = ranking.find((entry) => entry.playerId === me.playerId);
  const iWon = Boolean(result.winner && result.winner.playerId === me.playerId);
  const iFouled = (Array.isArray(result.fouls) ? result.fouls : []).includes(me.name);
  if (iWon) {
    sound.win();
    createConfetti(els.playerConfetti, 52);
  } else {
    els.playerConfetti.replaceChildren();
    if (iFouled) sound.foul();
    else if (myEntry) sound.notify();
    else if (!result.winner) sound.empty();
    else sound.notify();
  }
}

// ---------------------------------------------------------------------------
// 抢答
// ---------------------------------------------------------------------------

function handleBuzzPress(event) {
  // 移动端用 pointerdown 更贴近“按下即触发”；键盘（detail === 0）留给 click。
  if (event.type === 'click' && event.detail !== 0) return;
  if (event.type === 'pointerdown') {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
  }
  tryBuzz();
}

function tryBuzz() {
  if (state.phase !== 'seat' || !isOnline()) return;
  const round = state.round;
  if (!round || !['armed', 'open'].includes(round.status)) return;
  if (isSelfFoul(round)) return;
  if (state.acceptedSeq === round.seq || state.pending?.seq === round.seq) return;
  if (!state.self?.calibrated) return;
  if (!activeSocket) return;
  if (state.pending?.timer) clearTimeout(state.pending.timer);
  const pending = { seq: round.seq, timer: null };
  pending.timer = setTimeout(() => {
    if (state.pending !== pending) return;
    state.pending = null;
    if (state.phase === 'seat' && isOnline()) {
      setAlert('warn', '还没收到确认', '网络可能有点慢。先看星号状态，如果还能按，再试一次。');
      renderSeat();
    }
  }, 3200);
  state.pending = pending;
  sound.unlock();
  sound.click();
  const sent = activeSocket.send({ type: 'buzz', roundSeq: round.seq });
  if (!sent) {
    clearTimeout(pending.timer);
    state.pending = null;
    setAlert('warn', '信号还没接通', '稍等一下，网络恢复后再按。');
    renderSeat();
    return;
  }
  renderBuzzer(round);
}

function handleBuzzAccepted(message) {
  const round = state.round;
  if (!round || round.seq !== message.roundSeq) return;
  if (!['armed', 'open'].includes(round.status) && !isLocallyOpen(round)) return;
  if (state.pending?.timer) clearTimeout(state.pending.timer);
  state.pending = null;
  const already = state.acceptedSeq === round.seq;
  state.acceptedSeq = round.seq;
  clock.anchor(message.serverNow);
  setAlert('success', already ? '抢答已收到' : '抢答已发出', message.message || '已收到，请听主持口令。');
  if (!already) sound.accepted();
  renderSeat();
}

function handleBuzzRejected(message) {
  const round = state.round;
  const seq = message.roundSeq;
  const currentSeq = round?.seq || 0;
  // 只处理当前轮的拒绝；很旧的拒绝不应打断已经开始的下一题。
  if (seq !== currentSeq && round && round.status !== 'idle') return;
  if (state.pending?.timer) clearTimeout(state.pending.timer);
  state.pending = null;

  const code = message.code || '';
  const text = message.message || '这次回应没有成功。';
  if (code === 'EARLY' || code === 'FOUL') {
    if (seq > 0 && round && ['armed', 'open'].includes(round.status)) {
      const firstFoul = state.localFoulSeq !== seq;
      state.localFoulSeq = seq;
      setAlert('error', '按早啦，本题失格', text);
      if (firstFoul) sound.foul();
      renderSeat();
    } else {
      showToast(text, { tone: 'warn' });
    }
    return;
  }
  if (code === 'NOT_CALIBRATED') {
    setAlert('warn', '还在连接蓝星，稍等一下', text);
    sound.notify();
    if (round && ['armed', 'open'].includes(round.status)) renderBuzzer(round);
    else showToast(text, { tone: 'warn' });
    return;
  }
  if (code === 'ROUND_MISMATCH' || code === 'NO_ROUND') {
    showToast(text, { tone: 'info' });
    if (round && ['armed', 'open'].includes(round.status)) {
      setAlert('warn', '这一轮已经更新', text);
      renderBuzzer(round);
    }
    return;
  }
  if (code === 'CLOSED' || code === 'LATE') {
    showToast(text, { tone: 'warn' });
    if (round && ['armed', 'open'].includes(round.status)) {
      setAlert('warn', '这次没赶上', text);
      renderBuzzer(round);
    }
    return;
  }
  sound.error();
  showToast(text, { tone: 'error' });
  if (round && ['armed', 'open'].includes(round.status)) {
    setAlert('error', '这次回应没有成功', text);
    renderBuzzer(round);
  }
}

// ---------------------------------------------------------------------------
// 渲染：席位
// ---------------------------------------------------------------------------

function renderSeat() {
  if (state.phase !== 'seat') return;
  renderIdentity();
  renderNet();
  renderRound();
  renderClock();
}

function renderIdentity() {
  if (!me) return;
  if (els.playerName.textContent !== me.name) els.playerName.textContent = me.name;
  const initial = Array.from(me.name.trim())[0] || '?';
  if (els.playerAvatar.textContent !== initial.toUpperCase()) {
    els.playerAvatar.textContent = initial.toUpperCase();
  }
}

function renderNet() {
  let tone = 'is-offline';
  let text = '信号中断 · 正在重连…';
  if (!state.welcomed) {
    if (state.socketOpen) {
      tone = 'is-warning';
      text = '正在回到星位…';
    }
  } else if (!state.self?.calibrated) {
    tone = 'is-warning';
    text = '正在测网络延迟…';
  } else {
    tone = 'is-ready';
    text = `延迟 ${formatRtt(state.self.rttMs)} · 可抢答`;
  }
  els.playerNet.className = `player-net ${tone}`;
  els.netDot.className = 'conn-dot';
  els.netText.textContent = text;
  els.playerNet.title = text;
  renderNextNote();
}

function renderClock() {
  if (!els.footerClockDot || !els.footerClockText) return;
  if (!isOnline()) {
    els.footerClockDot.className = 'conn-dot is-offline';
    els.footerClockText.textContent = state.socketOpen ? '时钟校准中…' : '信号中断，正在重连…';
    return;
  }
  if (clock.offset !== null && Number.isFinite(clock.bestRtt)) {
    els.footerClockDot.className = 'conn-dot is-online';
    els.footerClockText.textContent = `时钟已校准 · 往返 ${formatRtt(clock.bestRtt)}`;
  } else {
    els.footerClockDot.className = 'conn-dot is-warn';
    els.footerClockText.textContent = '正在校准时钟…';
  }
}

function renderNextNote() {
  if (!els.playerNextNote || state.round?.status !== 'result') return;
  let text;
  if (!state.welcomed) {
    text = '信号中断，正在自动重连。恢复后还会回到本轮结果。';
  } else if (state.snapshot && state.snapshot.hostOnline === false) {
    text = '主持暂时掉线了。保持页面打开，等主持回来再继续。';
  } else {
    text = '等主持进入下一题。保持页面打开，别锁屏。';
  }
  els.playerNextNote.textContent = text;
}

function renderRound() {
  const round = state.round || { seq: 0, status: 'idle' };
  if (round.status === 'result' && round.result) {
    els.buzzerArea.hidden = true;
    els.playerResult.hidden = false;
    renderResult(round);
    return;
  }
  els.buzzerArea.hidden = false;
  els.playerResult.hidden = true;
  els.playerConfetti.replaceChildren();
  renderBuzzer(round);
}

function applyBuzzer({ stateClass, kicker, headline, sub, small, main, hint, footnote, enabled = false, ariaLabel }) {
  els.buzzerBtn.className = stateClass ? `buzzer ${stateClass}` : 'buzzer';
  els.buzzerBtn.disabled = !enabled;
  els.buzzerBtn.setAttribute('aria-label', ariaLabel);
  els.buzzerKicker.textContent = kicker;
  els.buzzerHeadline.textContent = headline;
  els.buzzerSub.textContent = sub;
  els.buzzerSmall.textContent = small;
  els.buzzerMain.textContent = main;
  els.buzzerHint.textContent = hint;
  els.buzzerFootnote.textContent = footnote;
}

function renderBuzzer(round) {
  const seq = round?.seq || 0;
  const status = round?.status || 'idle';
  const online = isOnline();
  const calibrated = Boolean(state.self?.calibrated);
  const foul = isSelfFoul(round);
  const accepted = seq > 0 && state.acceptedSeq === seq;
  const pending = Boolean(state.pending && state.pending.seq === seq);

  if (!online) {
    applyBuzzer({
      stateClass: 'is-wait',
      kicker: 'RECONNECTING',
      headline: '信号中断，正在重连…',
      sub: '别关页面。重新连上后，会自动回到原来的星位。',
      small: '重连中',
      main: '…',
      hint: '请稍等',
      footnote: '中途断线时，结果仍以服务器收到的记录为准。',
      ariaLabel: '连接中断，正在重新连接',
    });
    setRoundStatus('正在重新连接…', 'is-offline', seq > 0 ? `ROUND ${padSeq(seq)}` : 'OFFLINE');
    renderAlert();
    return;
  }

  if (status === 'idle') {
    const hostOnline = state.snapshot ? state.snapshot.hostOnline !== false : true;
    if (!hostOnline) {
      applyBuzzer({
        stateClass: 'is-wait',
        kicker: 'HOST OFFLINE',
        headline: '主持暂时不在线。',
        sub: '房间还在。等主持重新上线发令，星号才会亮起。',
        small: '等主持',
        main: '等',
        hint: '稍等片刻',
        footnote: '可以先检查一下网络，保持页面打开。',
        ariaLabel: '主持暂时不在线，还没开始抢答',
      });
      setRoundStatus('等待主持上线', 'is-amber', seq > 0 ? `ROUND ${padSeq(seq)}` : 'READY');
    } else {
      applyBuzzer({
        stateClass: 'is-wait',
        kicker: 'STAND BY',
        headline: '等主持发令。',
        sub: '先听题。星号亮起来，才是有效的抢答时机。',
        small: '还没开始',
        main: '等',
        hint: '听口令',
        footnote: '星号亮起时再按；倒计时里按下会算抢跑。',
        ariaLabel: '还没开始抢答，等主持发令',
      });
      setRoundStatus('等待主持发令', 'is-live', seq > 0 ? `ROUND ${padSeq(seq)}` : 'READY');
    }
    renderAlert();
    return;
  }

  const locallyOpen = isLocallyOpen(round);
  const isOpen = status === 'open' || locallyOpen;

  if (foul) {
    applyBuzzer({
      stateClass: 'is-foul',
      kicker: 'FOUL',
      headline: '本题已失去抢答资格。',
      sub: '按早啦，已经记录。先看其他选手，下一题再稳稳出手。',
      small: '本题失格',
      main: '失格',
      hint: '下题再来',
      footnote: '别灰心。下一题星号重新亮起时，再稳稳按下去。',
      ariaLabel: '本题已抢跑失格，不能再抢答',
    });
    setRoundStatus('本题已失格', 'is-offline', `ROUND ${padSeq(seq)}`);
    renderAlert();
    return;
  }

  if (accepted) {
    applyBuzzer({
      stateClass: 'is-accepted',
      kicker: 'LOCKED IN',
      headline: '抢到了，等揭晓！',
      sub: '你的回应已经送到。稳住手，别刷新页面，结果马上揭晓。',
      small: '已收到 · 等揭晓',
      main: '抢到!',
      hint: '等结果',
      footnote: '你的抢答已经记下。片刻之后，这一题的结果会显示在这里。',
      ariaLabel: '已抢到，等待结果',
    });
    setRoundStatus('已收到你的抢答', 'is-live', `ROUND ${padSeq(seq)}`);
    renderAlert();
    return;
  }

  if (pending) {
    applyBuzzer({
      stateClass: isOpen ? 'is-open is-pending' : 'is-armed is-pending',
      kicker: 'SENDING',
      headline: '正在发送…',
      sub: '先别重复按，正在等服务器确认这次回应。',
      small: '发送中',
      main: '…',
      hint: '等确认',
      footnote: '这次回应正在送给服务器，请稍等。',
      ariaLabel: '正在发送抢答，请稍等',
    });
    setRoundStatus('正在确认抢答…', 'is-amber', `ROUND ${padSeq(seq)}`);
    renderAlert();
    return;
  }

  if (!calibrated) {
    if (isOpen) {
      applyBuzzer({
        stateClass: 'is-wait',
        kicker: 'CALIBRATING',
        headline: '信号正在接通…',
        sub: '再等一两秒，星号马上亮起来。',
        small: '接通中',
        main: '…',
        hint: '稍等片刻',
        footnote: '接通完成后就能继续抢答。',
        ariaLabel: '正在校准网络延迟，暂时不能抢答',
      });
    } else {
      applyBuzzer({
        stateClass: 'is-armed is-pending',
        kicker: 'CALIBRATING',
        headline: '正在连接蓝星…',
        sub: '再等一两秒。测好网络延迟后，才能公平记录你的抢答。',
        small: '接通中',
        main: Math.max(0, Math.ceil((round.openAt - clock.now()) / 1000)).toString(),
        hint: '还不能按',
        footnote: '接通完成后，抢答按钮会自动就绪。',
        ariaLabel: '正在校准网络延迟，暂时不能抢答',
      });
    }
    setRoundStatus('正在接通蓝星…', 'is-amber', `ROUND ${padSeq(seq)}`);
    renderAlert();
    return;
  }

  if (isOpen) {
    const hasBuzzes = (round.buzzCount || 0) > 0 || round.closeAt != null;
    applyBuzzer({
      stateClass: 'is-open',
      kicker: 'GO! GO! GO!',
      headline: '就是现在，按！',
      sub: '星号已经亮起！用最快速度按下，剩下的交给服务器。',
      small: '现在可以抢答',
      main: '抢!',
      hint: '立刻按',
      footnote: hasBuzzes
        ? `已有 ${Math.max(round.buzzCount || 0, 1)} 人抢到，正在等片刻——亮星时按下仍然有效！`
        : '按下后，会按你的真实速度来比较。别犹豫，按！',
      enabled: true,
      ariaLabel: '现在抢答，立即按下',
    });
    setRoundStatus('星号已亮，可以抢答', 'is-live', `ROUND ${padSeq(seq)}`);
    renderAlert();
    return;
  }

  // Armed and waiting for the synchronized opening instant.
  const remaining = Math.max(0, round.openAt - clock.now());
  applyBuzzer({
    stateClass: 'is-armed',
    kicker: 'HANDS OFF',
    headline: '先别按，等星号亮起。',
    sub: '倒计时里按下会算抢跑——先稳住手，等星号亮起来。',
    small: '倒计时',
    main: Math.max(0, Math.ceil(remaining / 1000)).toString(),
    hint: '按早了算抢跑',
    footnote: '抢跑会失去本题资格；星号亮起后再按才算有效抢答。',
    enabled: true,
    ariaLabel: '倒计时中，按早了会算抢跑',
  });
  setRoundStatus('准备抢答 · 先别按', 'is-amber', `ROUND ${padSeq(seq)}`);
  renderAlert();
}

// ---------------------------------------------------------------------------
// 渲染：结果
// ---------------------------------------------------------------------------

function renderResult(round) {
  const result = round.result || {};
  const seq = round.seq || result.roundSeq || 0;
  const meId = me?.playerId || null;
  const myName = me?.name || '';
  const ranking = Array.isArray(result.ranking) ? result.ranking : [];
  const fouls = Array.isArray(result.fouls) ? result.fouls : [];
  const myEntry = ranking.find((entry) => entry.playerId === meId) || null;
  const winner = result.winner || null;
  const winnerEntry = winner ? ranking.find((entry) => entry.playerId === winner.playerId) || null : null;
  const iWon = Boolean(winner && winner.playerId === meId);
  const iFouled = Boolean(myName && fouls.includes(myName)) || state.localFoulSeq === seq;
  const totalValid = Number.isFinite(result.totalValid) ? result.totalValid : ranking.length;
  const totalFouls = Number.isFinite(result.totalFouls) ? result.totalFouls : fouls.length;
  const isTieRandom = result.decidedBy === 'tie-random';
  const tieWindow = Number.isFinite(result.tieWindowMs) ? `${result.tieWindowMs} ms` : '设定的';

  let titleLines;
  let sub;
  if (iWon) {
    titleLines = isTieRandom ? ['同时抵达！', '好运选中了你。'] : ['星号为你亮起，', '抢到啦！'];
    sub = isTieRandom
      ? '你和对手几乎同时按下，蓝星随机把答题权交给了你。请听主持点名作答。'
      : '你的手速最快！请听主持点名，把答案说给大家听。';
  } else if (winner) {
    if (iFouled) titleLines = ['按早了一点，', '这题可惜啦。'];
    else if (isTieRandom) titleLines = ['同时抵达！', '只差一点运气。'];
    else titleLines = ['就差一点，', '这题被抢走了。'];
    if (isTieRandom) {
      sub = iFouled
        ? `本题你已失去抢答资格，${winner.name} 被随机选中。下一题再稳稳来。`
        : `本轮有 ${Number.isFinite(result.tiedCount) ? result.tiedCount : '多'} 位选手几乎同时按下，${winner.name} 被随机选中。别急，看看自己的成绩和完整排名。`;
    } else {
      sub = iFouled
        ? `本题你已失去抢答资格，${winner.name} 抢到了作答权。下一题再稳稳来。`
        : `本轮由 ${winner.name} 抢先。别急，看看自己的成绩和完整排名。`;
    }
  } else {
    titleLines = iFouled ? ['按早了一点，', '这题没人抢到。'] : ['这题，没人抢到。'];
    sub = iFouled
      ? '你提前按下了，本轮也没有其他有效抢答。下一题稳住手，等星号亮起。'
      : '蓝星没有收到有效抢答。也许大家都在思考，下一题等主持发令再来。';
  }

  els.playerResultKicker.textContent = `ROUND ${padSeq(seq)} · 揭晓`;
  // 用行内块把中文短语锁在一起：textContent 保持完整，视觉上只在语义停顿处换行。
  els.playerResultTitle.innerHTML = titleLines.map((line) => `<span class="title-seg">${line}</span>`).join('');
  els.playerResultSub.textContent = sub;

  if (winner) {
    els.playerOutcomeCard.className = iWon ? 'outcome-card' : 'outcome-card is-other';
    els.playerOutcomeIcon.textContent = '♛';
    els.playerOutcomeLabel.textContent = '本轮抢答王';
    els.playerOutcomeName.textContent = iWon ? `${winner.name}（你）` : winner.name;
    const metaParts = [];
    if (winnerEntry) {
      metaParts.push(`校正用时 ${formatReaction(winnerEntry.reactionMs)}`);
      if (!isTieRandom) metaParts.push(`实测往返 ${formatRtt(winnerEntry.rttMs)}`);
    }
    if (isTieRandom) metaParts.push(`并列 ${Number.isFinite(result.tiedCount) ? result.tiedCount : '多'} 人`);
    els.playerOutcomeMeta.textContent = metaParts.join(' · ');
    els.playerOutcomeBadge.hidden = false;
    els.playerOutcomeBadge.className = `outcome-badge${iWon ? (isTieRandom ? ' is-random' : '') : ''}`;
    els.playerOutcomeBadge.textContent = isTieRandom ? (iWon ? '并列 · 随机' : '并列随机') : iWon ? '就是你！' : '本轮最快';
  } else {
    els.playerOutcomeCard.className = 'outcome-card is-none';
    els.playerOutcomeIcon.textContent = '—';
    els.playerOutcomeLabel.textContent = '本轮结果';
    els.playerOutcomeName.textContent = '无人胜出';
    els.playerOutcomeMeta.textContent = `有效抢答 ${totalValid} 人${totalFouls > 0 ? ` · 按早 ${totalFouls} 人` : ''}`;
    els.playerOutcomeBadge.hidden = false;
    els.playerOutcomeBadge.className = 'outcome-badge is-none';
    els.playerOutcomeBadge.textContent = '无人抢到';
  }

  const explainParts = [];
  if (iWon && isTieRandom) {
    explainParts.push(
      `你的校正用时为 ${formatReaction(myEntry?.reactionMs)}，与另外 ${Math.max(0, (result.tiedCount ?? 2) - 1)} 位选手落在 ${tieWindow} 的并列范围内。按规则，由服务器随机选中你为本轮胜者。`,
    );
  } else if (iWon) {
    explainParts.push(`你的校正用时为 ${formatReaction(myEntry?.reactionMs)}，在本轮所有有效抢答中最早到达。`);
  } else if (winner) {
    if (iFouled) explainParts.push('你在星号亮起前按下了抢答键，因此本题失去资格。');
    if (myEntry) {
      if (isTieRandom && myEntry.tiedTop) {
        explainParts.push(`你的校正用时为 ${formatReaction(myEntry.reactionMs)}，也落在本轮并列范围内；本轮由服务器随机抽中 ${winner.name}。`);
      } else {
        explainParts.push(
          `你的校正用时为 ${formatReaction(myEntry.reactionMs)}，比本轮最快到达晚了 ${formatReaction(myEntry.deltaToBestMs)}。`,
        );
      }
    } else if (!iFouled) {
      explainParts.push('本轮你没有有效抢答记录。');
    }
  } else if (iFouled) {
    explainParts.push('你在星号亮起前按下了抢答键，本题失去资格；其余选手也没有有效抢答。');
  } else {
    explainParts.push('本轮没有收到有效抢答。');
  }
  if (isTieRandom) {
    explainParts.push(`并列判定范围为 ${tieWindow}；落在范围内的最前选手由服务器随机定胜负。`);
  } else {
    explainParts.push(`校正用时 = 服务器收到按键的时间 − 单程网络延迟（实测往返 ÷ 2）；本轮并列范围 ${tieWindow}。`);
  }
  if (myEntry) explainParts.push('完整排名已按校正用时列在下方；记分以主持宣布为准。');
  else if (iWon) explainParts.push('请听主持点名作答；记分以主持宣布为准。');
  els.playerResultExplain.textContent = explainParts.join('');

  if (ranking.length > 0) {
    els.playerMiniRankingWrap.hidden = false;
    els.playerRankingCount.textContent = `${ranking.length} 人有效`;
    els.playerRankingList.replaceChildren();
    for (const entry of ranking) {
      const isMe = entry.playerId === meId;
      const row = createEl('li', `player-rank-row${isMe ? ' is-me' : ''}`);
      row.appendChild(createEl('span', 'rank-pos', String(entry.rank).padStart(2, '0')));
      const nameWrap = createEl('span', 'rank-name-wrap');
      const nameText = createEl('span', 'rank-name-text', entry.name);
      nameText.title = entry.name;
      nameWrap.appendChild(nameText);
      if (isMe) nameWrap.appendChild(createEl('span', 'rank-tag is-me', '我'));
      if (entry.tiedTop) nameWrap.appendChild(createEl('span', 'rank-tag is-tie', '并列'));
      row.appendChild(nameWrap);
      row.appendChild(createEl('span', 'rank-reaction', formatReaction(entry.reactionMs)));
      let deltaText;
      if (entry.tiedTop) deltaText = '并列';
      else if (entry.rank === 1) deltaText = '最快';
      else deltaText = `+${formatReaction(entry.deltaToBestMs)}`;
      row.appendChild(createEl('span', 'rank-delta', deltaText));
      els.playerRankingList.appendChild(row);
    }
    const meRow = els.playerRankingList.querySelector('.is-me');
    if (meRow) els.playerRankingList.scrollTop = Math.max(0, meRow.offsetTop - 64);
  } else {
    els.playerMiniRankingWrap.hidden = true;
    els.playerRankingList.replaceChildren();
  }

  const online = isOnline();
  setRoundStatus(online ? '本题已揭晓' : '正在重新连接…', online ? 'is-live' : 'is-offline', `ROUND ${padSeq(seq)}`);
  renderNextNote();
  renderAlert();
}

// ---------------------------------------------------------------------------
// 同步时钟驱动的倒计时 / 发令
// ---------------------------------------------------------------------------

function tickerFrame() {
  rafId = requestAnimationFrame(tickerFrame);
  if (state.phase !== 'seat' || !isOnline()) return;
  const round = state.round;
  if (!round || round.status !== 'armed') return;
  if (!state.self?.calibrated) return;
  if (isSelfFoul(round) || state.acceptedSeq === round.seq || state.pending?.seq === round.seq) return;

  const now = clock.now();
  const opensAt = Number.isFinite(round.openAt) ? round.openAt : Infinity;

  if (clock.offset !== null && now >= opensAt + CLIENT_OPEN_GUARD_MS) {
    // 到点即亮：不再傻等 round.open 的网络广播，否则延迟高的观众会晚看到绿色。
    // 服务器仍校验真实 openAt，早于它到达的按键照样判抢跑。
    if (state.goSoundSeq !== round.seq) {
      state.goSoundSeq = round.seq;
      state.lastTickSecond = null;
      sound.go();
    }
    if (!els.buzzerBtn.classList.contains('is-open')) renderBuzzer(round);
    return;
  }

  const sec = Math.max(0, Math.ceil((opensAt - now) / 1000));
  if (els.buzzerBtn.classList.contains('is-armed') && els.buzzerMain.textContent !== String(sec)) {
    els.buzzerMain.textContent = String(sec);
  }
  if (sec > 0 && sec !== state.lastTickSecond) {
    state.lastTickSecond = sec;
    sound.tick();
  }
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

function init() {
  bindSoundToggle(sound, els.soundToggle);
  els.buzzerHeadline.setAttribute('aria-live', 'polite');
  els.entryForm.addEventListener('submit', handleEntrySubmit);
  els.nameInput.addEventListener('input', handleEntryInput);
  els.buzzerBtn.addEventListener('pointerdown', handleBuzzPress);
  els.buzzerBtn.addEventListener('click', handleBuzzPress);
  els.blockedPrimaryBtn.addEventListener('click', handleBlockedPrimary);
  window.addEventListener(
    'pointerdown',
    () => {
      sound.unlock();
    },
    { passive: true },
  );

  if (!room) {
    showBlocked({
      icon: '?',
      title: '缺少入场暗号',
      text: '这个页面需要房间码才能入场。请使用主持发给你的完整邀请链接，不要只打开 /play。',
      primaryText: '',
      primaryAction: '',
    });
    return;
  }

  updateNameCount();
  const stored = readStoredSession();
  if (stored) {
    sessionToken = stored.token;
    els.nameInput.value = stored.name;
    updateNameCount();
    pendingIdentity = { token: stored.token, name: stored.name };
    resumeIdentity = pendingIdentity;
    setEntryMessage('');
    setEntryBusy('回到我的星位…');
    openSocket();
  } else {
    state.phase = 'entry';
    renderPhase();
  }
  rafId = requestAnimationFrame(tickerFrame);
}

init();
