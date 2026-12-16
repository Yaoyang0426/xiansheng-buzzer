// 真实浏览器端到端测试：不引入 Playwright/Puppeteer，使用本机 Chrome/Edge 的 CDP。
// 运行：node test/e2e.mjs（或 npm run test:e2e）
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server.js';
import { Browser, delay } from '../test-support/cdp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ARTIFACTS = path.join(ROOT, 'artifacts');
const checks = [];
const screenshots = [];

function log(message) {
  console.log(message);
}

function check(condition, message) {
  assert.ok(condition, message);
  checks.push(message);
  log(`  ok  ${message}`);
}

function eq(actual, expected, message) {
  assert.equal(actual, expected, `${message}（实际：${JSON.stringify(actual)}）`);
  checks.push(message);
  log(`  ok  ${message}`);
}

const READY = {
  armed: `(() => { const b = document.querySelector('#buzzerBtn'); return !!b && b.classList.contains('is-armed') && !b.disabled; })()`,
  open: `(() => { const b = document.querySelector('#buzzerBtn'); return !!b && b.classList.contains('is-open') && !b.disabled && !b.classList.contains('is-pending'); })()`,
  idle: `(() => { const b = document.querySelector('#buzzerBtn'); return !!b && b.classList.contains('is-wait') && b.disabled; })()`,
  foul: `(() => { const b = document.querySelector('#buzzerBtn'); return !!b && b.classList.contains('is-foul') && b.disabled; })()`,
  accepted: `(() => { const b = document.querySelector('#buzzerBtn'); return !!b && b.classList.contains('is-accepted') && b.disabled; })()`,
};

async function shot(page, name, { scrollTo = null } = {}) {
  if (scrollTo === '__top__') {
    await page.evaluate('window.scrollTo(0, 0)');
  } else if (scrollTo) {
    await page.evaluate(`document.querySelector(${JSON.stringify(scrollTo)})?.scrollIntoView({ block: 'start', behavior: 'instant' })`);
  }
  await delay(140);
  const file = path.join(ARTIFACTS, name);
  await page.screenshot(file);
  screenshots.push(name);
  return file;
}

async function selectOption(page, selector, value) {
  await page.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('missing select ' + ${JSON.stringify(selector)});
    el.value = ${JSON.stringify(String(value))};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}

async function hostRanking(host) {
  return await host.evaluate(`Array.from(document.querySelectorAll('#hostRanking .ranking-row')).map((row) => ({
    rank: row.querySelector('.rank-num')?.textContent.trim() || '',
    name: row.querySelector('.ranking-name')?.textContent.trim() || '',
    reaction: row.querySelector('.ranking-reaction')?.textContent.trim() || '',
    delta: row.querySelector('.ranking-delta')?.textContent.trim() || '',
  }))`);
}

async function playerRanking(player) {
  return await player.evaluate(`Array.from(document.querySelectorAll('#playerRankingList .player-rank-row')).map((row) => ({
    pos: row.querySelector('.rank-pos')?.textContent.trim() || '',
    name: row.querySelector('.rank-name-text')?.textContent.trim() || '',
    reaction: row.querySelector('.rank-reaction')?.textContent.trim() || '',
    delta: row.querySelector('.rank-delta')?.textContent.trim() || '',
    me: row.classList.contains('is-me'),
    tie: !!row.querySelector('.rank-tag.is-tie'),
  }))`);
}

function secondsOf(label) {
  const match = /^([0-9.]+)\s*s$/.exec(label);
  return match ? Number(match[1]) : NaN;
}

async function main() {
  await mkdir(ARTIFACTS, { recursive: true });
  const externalBase = (process.env.E2E_BASE_URL || '').trim().replace(/\/+$/, '');
  let app = null;
  let base = externalBase;
  if (!base) {
    app = createApp();
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', resolve);
    });
    base = `http://127.0.0.1:${app.server.address().port}`;
  }
  log(`\n蓝星问答局 E2E：真实 Chrome，${externalBase ? '外部/代理服务' : '自启测试服务'} ${base}\n`);

  let browser = null;
  try {
    browser = await Browser.launch();
    log(`Chrome：${browser.executablePath}（pid ${browser.process.pid}）\n`);

    // ------------------------------------------------------------------
    // 1. 首页 → 开房 → 主播台
    // ------------------------------------------------------------------
    log('[1/9] 首页与开房');
    const host = await browser.newPage({ label: '主播台', url: `${base}/`, width: 1440, height: 1000 });
    await host.waitForVisible('[data-create-room]');
    await delay(1200); // 首页主视觉有入场动效，等淡入完成再检查与截图。
    check((await host.trimmedText('h1')).includes('蓝星来信'), '首页主标题正常显示');
    await shot(host, '01-landing.png');

    await host.click('[data-create-room]');
    await host.waitFor(`location.pathname === '/host' && !!new URLSearchParams(location.search).get('room')`, { label: '跳转到主播台' });
    await host.waitForVisible('#controlDeck');
    await host.waitText('#hostConnText', '已连接');
    await host.waitText('#clockText', /时钟已校准/);
    const hostUrl = await host.url();
    const room = new URL(hostUrl).searchParams.get('room');
    check(/^[A-Z0-9]{4}$/.test(room || ''), `成功创建房间 ${room}`);
    check(!hostUrl.includes('key='), '主播凭证没有留在地址栏中');
    const invite = `${base}/play?room=${room}`;
    eq(await host.trimmedText('#invitePreview'), invite, '主播台展示正确的观众邀请链接');
    check((await host.trimmedText('#armBtn')).includes('启动倒计时'), '空闲状态显示启动倒计时按钮');
    check(await host.evaluate('document.querySelector("#armBtn").disabled'), '还没有伙伴时「启动倒计时」保持禁用');
    await delay(4500); // 等「房间已就绪」提示条淡出，再拍干净的直播画面。
    await host.screenshot(path.join(ARTIFACTS, '02-host-lobby.png'));
    screenshots.push('02-host-lobby.png');

    // ------------------------------------------------------------------
    // 2. 两位观众入场；空昵称校验；重复昵称失败后刷新不残留幽灵会话
    // ------------------------------------------------------------------
    log('\n[2/9] 观众入场与校验');
    const playerA = await browser.newPage({ label: '小橘的手机', url: invite, width: 390, height: 844, mobile: true });
    await playerA.waitForVisible('#entryView');
    await playerA.waitFor(`location.protocol === ${JSON.stringify(new URL(base).protocol)} && document.readyState === 'complete'`, { label: '小橘页面加载' });
    check(await playerA.isVisible('#nameInput'), '邀请链接打开后显示入场页');
    await playerA.click('#joinBtn');
    await playerA.waitText('#entryError', '先取一个代号，再入场。');
    await playerA.typeInto('#nameInput', '小橘');
    await playerA.click('#joinBtn');
    await playerA.waitForVisible('#seatView');
    await playerA.waitText('#playerName', '小橘');
    await playerA.waitFor(READY.idle, { label: '小橘进入座位并等待发令' });
    await playerA.waitText('#netText', /可抢答/);
    await playerA.waitText('#footerClockText', /时钟已校准/);
    await playerA.waitForVisible('#buzzerArea');
    check(await host.isVisible('#playerList'), '主播台出现小橘的席位');
    await host.waitText('#playerCount', '1 / 12');
    await host.waitFor(`document.querySelector('#playerList').textContent.includes('小橘')`, { label: '主播台名单包含小橘' });
    // 手机端先拿到足够样本就会显示“可抢答”，而主播台要等服务器收到首个
    // probe.pong 后的广播快照才从“正在校准”变为“已就绪”。公网往返较慢时
    // 这中间会有一小段正常延迟，所以等待主播台追上，而不是立刻断言。
    await host.waitFor(`document.querySelector('#rosterOnline').textContent.trim() === '1 在线 · 1 已就绪'`, { label: '主播台看到小橘完成网络延迟测量' });
    eq(await host.trimmedText('#rosterOnline'), '1 在线 · 1 已就绪', '小橘已完成网络延迟测量，星位就绪');
    await shot(playerA, '03-player-ready-phone.png');

    const guest = await browser.newPage({ label: '重名访客', url: invite, width: 390, height: 844, mobile: true });
    await guest.waitForVisible('#entryView');
    await guest.typeInto('#nameInput', '小橘');
    await guest.click('#joinBtn');
    await guest.waitText('#entryError', '这个代号已经被使用了，换一个吧。');
    check(await guest.isVisible('#entryView'), '重名入场被服务器拒绝并停留在入场页');
    eq(await guest.evaluate(`localStorage.getItem(${JSON.stringify(`xiansheng.player.v1.${room}`)})`), null, '失败的入场尝试不会写入本地会话');
    await guest.reload();
    await guest.waitForVisible('#entryView');
    await delay(300);
    check(await guest.isVisible('#entryView'), '重名失败后刷新不会自动重试或留下幽灵会话');
    await guest.close();

    const playerB = await browser.newPage({ label: '阿澈的手机', url: invite, width: 390, height: 844, mobile: true });
    await playerB.waitForVisible('#entryView');
    await playerB.typeInto('#nameInput', '阿澈');
    await playerB.click('#joinBtn');
    await playerB.waitForVisible('#seatView');
    await playerB.waitText('#playerName', '阿澈');
    await playerB.waitFor(READY.idle, { label: '阿澈进入座位并等待发令' });
    await playerB.waitText('#netText', /可抢答/);
    await host.waitText('#playerCount', '2 / 12');
    await host.waitText('#rosterOnline', '2 在线 · 2 已就绪');
    await host.waitFor(`!document.querySelector('#armBtn').disabled`, { label: '两位选手就绪后可开始' });
    eq(await host.trimmedText('#deckHostState'), '全员就绪 · 可开始', '主播台判断全员就绪');
    eq(await host.trimmedText('#armHint'), '2 位伙伴全部就位，可以开始了。', '主持台给出就位提示');

    // 把倒计时调到 5 秒：真实点击抢跑需要稳定地落在 armed 阶段。
    await selectOption(host, '#settingCountdown', '5000');
    await host.waitText('#settingsHint', '有未保存的更改，点“保存”后生效。');
    await host.click('#saveSettingsBtn');
    await host.waitText('#settingsHint', '已保存，下一题生效。');
    await host.waitText('#rulesSummary', '5 秒后亮星 · 30 ms 并列范围 · 超时 60 秒');
    check(true, '主播修改倒计时为 5 秒并保存成功，下一轮生效');
    await delay(4500);
    await shot(host, '04-host-ready.png', { scrollTo: '__top__' });

    // ------------------------------------------------------------------
    // 3. 第 1 题：倒计时抢跑 + 另一人有效抢答
    // ------------------------------------------------------------------
    log('\n[3/9] 第 1 题：按早失格与有效抢答');
    await host.click('#armBtn');
    await host.waitForVisible('#stateArmed');
    await host.waitText('#roundStageTag', '第 1 题 · 星号倒计时');
    await Promise.all([
      playerA.waitFor(READY.armed, { label: '小橘手机进入倒计时' }),
      playerB.waitFor(READY.armed, { label: '阿澈手机进入倒计时' }),
    ]);
    eq(await playerA.trimmedText('#buzzerHeadline'), '先别按，等星号亮起。', '倒计时阶段观众看到「先别按」');
    check(await playerA.evaluate(`document.querySelector('#buzzerBtn').classList.contains('is-armed')`), '倒计时阶段手机抢答键显示待命状态');
    await shot(playerA, '05-player-countdown-phone.png');

    // 小橘在星号亮起前真实点击抢答键，应被服务器判按早且本题失格。
    await playerA.click('#buzzerBtn');
    await playerA.waitFor(READY.foul, { label: '小橘被判按早失格' });
    await playerA.waitText('#buzzerHeadline', '本题已失去抢答资格。');
    await host.waitText('#armedFouls', '已按早：小橘（本题失去抢答资格）');
    eq(await playerA.trimmedText('#buzzerHint'), '下题再来', '按早后小橘手机按钮显示失格与「下题再来」');
    check(true, '倒计时内按下会被判按早，主持台实时显示按早名单');

    // 倒计时归零后，阿澈的按钮点亮；截图后再按。
    await host.waitForVisible('#stateOpen', { timeout: 9000 });
    await host.waitText('#roundStageTag', '第 1 题 · 星号已亮');
    await playerB.waitFor(READY.open, { label: '阿澈手机抢答键点亮可抢答' });
    eq(await playerB.trimmedText('#buzzerHeadline'), '就是现在，按！', '倒计时结束时阿澈手机按钮自动点亮');
    check(await playerA.evaluate(READY.foul), '倒计时结束后小橘本题仍保持失格、不能抢答');
    await shot(host, '06-host-open.png', { scrollTo: '__top__' });
    await shot(playerB, '07-player-open-phone.png');
    await playerB.click('#buzzerBtn');
    await playerB.waitFor(READY.accepted, { label: '阿澈抢答获服务器确认' });
    await playerB.waitText('#buzzerHeadline', '抢到了，等揭晓！');

    await Promise.all([
      host.waitForVisible('#stateResult', { timeout: 9000 }),
      playerA.waitForVisible('#playerResult', { timeout: 9000 }),
      playerB.waitForVisible('#playerResult', { timeout: 9000 }),
    ]);
    await host.waitText('#winnerName', '阿澈');
    await host.waitText('#winnerBadge', '有效回应 · 最快');
    await host.waitText('#rankingCount', '1 位有效回应 · 1 人按早');
    await host.waitForVisible('#hostFoulsCard');
    eq(await host.trimmedText('#hostFoulsText'), '小橘。本题失去抢答资格，下一题可正常参加。', '主持结果页注明按早伙伴本题失格、下题可参加');
    eq(await playerB.trimmedText('#playerResultTitle'), '星号为你亮起，抢到啦！', '阿澈看到自己获胜的结果页');
    eq(await playerA.trimmedText('#playerResultTitle'), '按早了一点，这题可惜啦。', '小橘看到按早惜败的结果页');
    eq(await playerA.trimmedText('#playerOutcomeName'), '阿澈', '小橘的结果页显示本轮胜者是阿澈');
    eq(await playerA.trimmedText('#playerOutcomeBadge'), '本轮最快', '小橘看到胜者标记');
    check(await host.evaluate(`!document.querySelector('#nextRoundBtn').disabled`), '结果公布后「下一题」按钮可用');
    let rows = await hostRanking(host);
    eq(rows.length, 1, '第 1 题只有 1 条有效抢答记录');
    eq(rows[0].name, '阿澈', '唯一有效抢答者是阿澈');
    eq(rows[0].delta, '最快', '唯一有效抢答标记为最快');
    let hostMeta = await host.trimmedText('#winnerMeta');
    check(hostMeta.includes('校正用时') && hostMeta.includes('1 人按早'), '胜者信息同时展示校正用时与按早人数');
    await shot(host, '08-host-result-round1.png', { scrollTo: '__top__' });
    await shot(playerB, '09-player-result-winner-phone.png', { scrollTo: '#playerResult' });
    await shot(playerA, '10-player-result-foul-phone.png', { scrollTo: '#playerResult' });

    // ------------------------------------------------------------------
    // 4. 第 2 题：两人都有效抢答，展示校正后顺序与差值
    // ------------------------------------------------------------------
    log('\n[4/9] 第 2 题：两位有效抢答与校正后排名');
    await selectOption(host, '#settingCountdown', '3000');
    await selectOption(host, '#settingCollect', '700');
    await host.click('#saveSettingsBtn');
    await host.waitText('#settingsHint', '已保存，下一题生效。');
    await host.waitText('#rulesSummary', '3 秒后亮星 · 30 ms 并列范围 · 超时 60 秒');
    check(true, '两题之间主持可更新下一题参数（倒计时 3 秒、收尾等待 700 ms）');

    await host.click('#nextRoundBtn');
    await host.waitForVisible('#stateArmed');
    await host.waitText('#roundStageTag', '第 2 题 · 星号倒计时');
    await Promise.all([
      playerA.waitFor(READY.armed, { label: '第 2 题小橘进入倒计时' }),
      playerB.waitFor(READY.armed, { label: '第 2 题阿澈进入倒计时' }),
    ]);
    eq(await playerA.trimmedText('#buzzerHeadline'), '先别按，等星号亮起。', '第 2 题小橘可正常参赛（按早只影响本题）');
    await host.waitForVisible('#stateOpen', { timeout: 8000 });
    await Promise.all([
      playerA.waitFor(READY.open, { label: '第 2 题小橘可抢答' }),
      playerB.waitFor(READY.open, { label: '第 2 题阿澈可抢答' }),
    ]);
    // 小橘先按，刻意隔约 150ms 后阿澈再按；700ms 收卷窗口足以让两条都有效。
    await playerA.click('#buzzerBtn');
    await delay(150);
    await playerB.click('#buzzerBtn');
    await Promise.all([
      playerA.waitFor(READY.accepted, { label: '小橘第 2 题抢答被接受' }),
      playerB.waitFor(READY.accepted, { label: '阿澈第 2 题抢答被接受' }),
    ]);
    await Promise.all([
      host.waitForVisible('#stateResult', { timeout: 9000 }),
      playerA.waitForVisible('#playerResult', { timeout: 9000 }),
      playerB.waitForVisible('#playerResult', { timeout: 9000 }),
    ]);
    await host.waitText('#winnerName', '小橘');
    await host.waitText('#rankingCount', '2 位有效回应');
    check(await host.evaluate(`document.querySelector('#hostFoulsCard').hidden`), '第 2 题无人按早，按早卡片隐藏');
    eq(await playerA.trimmedText('#playerResultTitle'), '星号为你亮起，抢到啦！', '小橘看到第 2 题获胜结果页');
    eq(await playerB.trimmedText('#playerResultTitle'), '就差一点，这题被抢走了。', '阿澈看到第 2 题惜败的结果页');
    eq(await playerB.trimmedText('#playerOutcomeName'), '小橘', '阿澈结果页显示本轮胜者为小橘');
    rows = await hostRanking(host);
    eq(rows.length, 2, '主播台显示两条有效抢答');
    eq(rows[0].name, '小橘', '校正后排名第 1 是小橘');
    eq(rows[1].name, '阿澈', '校正后排名第 2 是阿澈');
    eq(rows[0].delta, '最快', '第 1 名标记最快');
    const r1 = secondsOf(rows[0].reaction);
    const r2 = secondsOf(rows[1].reaction);
    check(Number.isFinite(r1) && Number.isFinite(r2) && r1 > 0 && r1 < r2, `校正后反应时间递增（${rows[0].reaction} < ${rows[1].reaction}）`);
    const deltaText = await host.trimmedText('#hostRanking .ranking-row:nth-child(2) .ranking-delta');
    const deltaMs = Number(deltaText.replace('+', '').replace('ms', '').trim());
    check(Number.isFinite(deltaMs) && deltaMs > 30, `两人差距 ${deltaText} 超出 30 ms 同时窗口，未触发随机抽签`);
    eq(await host.trimmedText('#winnerBadge'), '有效回应 · 最快', '超出并列范围时按校正用时直接判胜');
    const resultNote = await host.trimmedText('#resultNote');
    check(resultNote.includes('小橘 比第二名 阿澈 快') && resultNote.includes('超过 30 ms 的并列范围') && resultNote.includes('直接胜出'), '主持结果说明解释胜者与第二名的差距和并列范围');
    const aRows = await playerRanking(playerA);
    eq(aRows.length, 2, '小橘手机显示完整两人排名');
    check(aRows[0].me && aRows[0].pos === '01' && aRows[0].delta === '最快', '小橘在排名中高亮自己且显示第 1、最快');
    check(aRows[1].name === '阿澈' && !aRows[1].me && aRows[1].delta.startsWith('+'), '小橘手机显示阿澈第 2 及其时间差');
    const bRows = await playerRanking(playerB);
    check(bRows.length === 2 && bRows[0].name === '小橘' && bRows[1].me && bRows[1].pos === '02', '阿澈手机高亮自己第 2，并显示小橘第 1');
    check((await playerB.trimmedText('#playerResultExplain')).includes('晚了'), '阿澈结果说明给出自己比最快者晚了多少');
    await shot(host, '11-host-result-round2.png', { scrollTo: '__top__' });
    await shot(playerA, '12-player-result-winner-phone.png', { scrollTo: '#playerResult' });
    await shot(playerB, '13-player-result-runnerup-phone.png', { scrollTo: '#playerResult' });

    // ------------------------------------------------------------------
    // 5. 选手刷新后凭本地会话回到原席位，并保留本轮结果
    // ------------------------------------------------------------------
    log('\n[5/9] 刷新恢复席位');
    await playerB.reload();
    await playerB.waitForVisible('#seatView');
    await playerB.waitText('#playerName', '阿澈');
    await playerB.waitForVisible('#playerResult');
    eq(await playerB.trimmedText('#playerResultTitle'), '就差一点，这题被抢走了。', '阿澈刷新页面后自动回到原星位并保留本轮结果');
    await host.waitText('#rosterOnline', '2 在线 · 2 已就绪');
    await host.waitFor(`!document.querySelector('#nextRoundBtn').disabled`, { label: '刷新重连且重新校准后下一题按钮恢复可用' });
    check(true, '刷新重连完成后主播台恢复 2 位选手就绪状态');

    // ------------------------------------------------------------------
    // 6. 第 3 题：无人抢答，主播提前截止；进行中不能改设置/移除选手
    // ------------------------------------------------------------------
    log('\n[6/9] 第 3 题：无人抢答与主播提前截止');
    await selectOption(host, '#settingCountdown', '2000');
    await selectOption(host, '#settingCollect', '450');
    await host.click('#saveSettingsBtn');
    await host.waitText('#settingsHint', '已保存，下一题生效。');
    await host.waitText('#rulesSummary', '2 秒后亮星 · 30 ms 并列范围 · 超时 60 秒');
    await host.click('#nextRoundBtn');
    await host.waitForVisible('#stateArmed');
    await host.waitText('#roundStageTag', '第 3 题 · 星号倒计时');
    await host.waitForVisible('#stateOpen', { timeout: 7000 });
    await Promise.all([
      playerA.waitFor(READY.open, { label: '第 3 题小橘可抢答（不按）' }),
      playerB.waitFor(READY.open, { label: '第 3 题阿澈可抢答（不按）' }),
    ]);
    check(await host.evaluate(`document.querySelector('#settingCountdown').disabled && document.querySelector('#saveSettingsBtn').disabled`), '一轮进行中主播不能修改判定设置');
    check(await host.evaluate(`document.querySelectorAll('.roster-kick').length === 2 && Array.from(document.querySelectorAll('.roster-kick')).every((b) => b.disabled)`), '一轮进行中主播不能移除选手');
    await host.click('#closeBtn');
    await Promise.all([
      host.waitForVisible('#stateResult', { timeout: 6000 }),
      playerA.waitForVisible('#playerResult', { timeout: 6000 }),
      playerB.waitForVisible('#playerResult', { timeout: 6000 }),
    ]);
    await host.waitText('#winnerName', '本题无人胜出');
    eq(await host.trimmedText('#winnerMeta'), '还没有人有效回应，本轮被提前截止。', '主持提前截止且无人抢答时显示准确原因');
    check(await host.evaluate(`document.querySelector('#winnerBadge').hidden`), '无人抢答结果页不显示胜者徽章');
    eq(await host.trimmedText('#rankingCount'), '0 位有效回应', '无人抢答时有效回应数为 0');
    check(await host.evaluate(`document.querySelectorAll('#hostRanking .ranking-row').length === 0 && !document.querySelector('#rankingEmpty').hidden`), '主播台显示空排名提示且不编造胜者');
    eq(await playerA.trimmedText('#playerResultTitle'), '这题，没人抢到。', '小橘看到无人抢到结果页');
    eq(await playerB.trimmedText('#playerResultTitle'), '这题，没人抢到。', '阿澈看到无人抢到结果页');
    eq(await playerA.trimmedText('#playerOutcomeName'), '无人胜出', '无人抢答时观众页显示无人胜出');
    eq(await playerA.trimmedText('#playerOutcomeBadge'), '无人抢到', '无人抢答时观众页徽章正确');
    check(await host.evaluate(`!document.querySelector('#nextRoundBtn').disabled`), '无人抢答结束后仍可进入下一题');
    await delay(4500);
    await shot(host, '14-host-result-empty.png', { scrollTo: '__top__' });
    await shot(playerA, '15-player-result-empty-phone.png', { scrollTo: '#playerResult' });

    // ------------------------------------------------------------------
    // 7. 第 4 题：倒计时中主播取消本轮
    // ------------------------------------------------------------------
    log('\n[7/9] 取消倒计时中的题目');
    await host.click('#nextRoundBtn');
    await host.waitForVisible('#stateArmed');
    await host.waitText('#roundStageTag', '第 4 题 · 星号倒计时');
    await Promise.all([
      playerA.waitFor(READY.armed, { label: '第 4 题小橘进入倒计时' }),
      playerB.waitFor(READY.armed, { label: '第 4 题阿澈进入倒计时' }),
    ]);
    await host.click('#cancelBtn');
    await host.waitForVisible('#stateIdle', { timeout: 5000 });
    await host.waitText('#roundStageTag', '等待出题');
    await Promise.all([
      playerA.waitFor(READY.idle, { label: '取消后小橘回到等待发令' }),
      playerB.waitFor(READY.idle, { label: '取消后阿澈回到等待发令' }),
    ]);
    eq(await playerA.trimmedText('#buzzerHeadline'), '等主持发令。', '主持取消后观众手机回到等待发令');
    await host.waitFor(`!document.querySelector('#armBtn').disabled`, { label: '取消后主播可重新开始' });
    check(true, '主播可取消倒计时中的本轮，双方回归空闲且可重新出题');

    // ------------------------------------------------------------------
    // 8. 第 5 题：两人同时有效抢答，落在同一窗口内由服务器随机抽签
    // ------------------------------------------------------------------
    log('\n[8/9] 第 5 题：同时窗口内由服务器随机抽签');
    await selectOption(host, '#settingCountdown', '2000');
    await selectOption(host, '#settingTieWindow', '150');
    await selectOption(host, '#settingCollect', '450');
    await host.click('#saveSettingsBtn');
    await host.waitText('#settingsHint', '已保存，下一题生效。');
    await host.waitText('#rulesSummary', '2 秒后亮星 · 150 ms 并列范围 · 超时 60 秒');
    await host.click('#armBtn');
    await host.waitForVisible('#stateArmed');
    await host.waitText('#roundStageTag', '第 5 题 · 星号倒计时');
    await Promise.all([
      playerA.waitFor(READY.armed, { label: '第 5 题小橘进入倒计时' }),
      playerB.waitFor(READY.armed, { label: '第 5 题阿澈进入倒计时' }),
    ]);
    await Promise.all([
      playerA.waitFor(READY.open, { timeout: 7000, label: '第 5 题小橘按钮变绿' }),
      playerB.waitFor(READY.open, { timeout: 7000, label: '第 5 题阿澈按钮变绿' }),
    ]);
    // Dispatch both presses from the test harness in the same turn instead of
    // pacing them with human-speed Click calls; this reliably produces a gap
    // well inside the 150 ms tie window on loopback. The production buttons
    // still run their normal click handlers and send ordinary buzz messages.
    await Promise.all([
      playerA.evaluate(`document.querySelector('#buzzerBtn').click()`),
      playerB.evaluate(`document.querySelector('#buzzerBtn').click()`),
    ]);
    await Promise.all([
      playerA.waitFor(READY.accepted, { label: '小橘的并列抢答被服务器接受' }),
      playerB.waitFor(READY.accepted, { label: '阿澈的并列抢答被服务器接受' }),
    ]);
    await Promise.all([
      host.waitForVisible('#stateResult', { timeout: 9000 }),
      playerA.waitForVisible('#playerResult', { timeout: 9000 }),
      playerB.waitForVisible('#playerResult', { timeout: 9000 }),
    ]);
    const tieWinner = await host.trimmedText('#winnerName');
    check(tieWinner === '小橘' || tieWinner === '阿澈', '同时窗口内收齐两条有效抢答并由服务器随机选出胜者');
    const tieLoser = tieWinner === '小橘' ? '阿澈' : '小橘';
    const tieWinnerPage = tieWinner === '小橘' ? playerA : playerB;
    const tieLoserPage = tieWinner === '小橘' ? playerB : playerA;
    await host.waitText('#rankingCount', '2 位有效回应');
    eq(await host.trimmedText('#winnerBadge'), '并列随机 · 2 人', '并列范围内主持台明确标注随机抽签胜者');
    const tieMeta = await host.trimmedText('#winnerMeta');
    check(tieMeta.includes('2 人几乎同时按下 · 随机选出') && !tieMeta.includes('领先第二名'), '随机胜者信息说明并列抽签而非误称领先第二名');
    check((await host.trimmedText('#resultNote')).includes('按规则由服务器随机抽签'), '主持结果说明解释并列随机规则');
    const tieRows = await hostRanking(host);
    eq(tieRows.length, 2, '并列随机结果展示两条有效抢答');
    check(tieRows[0].name.includes('随机选中') && tieRows[1].name.includes('并列'), '主持排名区分随机选中者与并列选手');
    check(tieRows.every((row) => row.delta === '并列'), '并列组内选手不再被误标为最快或落后');
    await delay(3300); // 让上一轮取消/保存设置的提示条淡出，再拍干净的直播结果画面。
    await shot(host, '16-host-result-tie-random.png', { scrollTo: '__top__' });

    await tieWinnerPage.waitText('#playerResultTitle', '同时抵达！好运选中了你。');
    eq(await tieWinnerPage.trimmedText('#playerOutcomeName'), `${tieWinner}（你）`, '并列抽中的观众看到自己获胜');
    eq(await tieWinnerPage.trimmedText('#playerOutcomeBadge'), '并列 · 随机', '并列抽中的观众看到随机胜者徽章');
    await tieWinnerPage.waitText('#playerResultSub', /蓝星随机把答题权交给了你/);
    check(!(await tieWinnerPage.trimmedText('#playerResultSub')).includes('最快'), '并列抽中者的说明不误称其校正时间最快');
    await tieWinnerPage.waitText('#playerResultExplain', /由服务器随机选中你为本轮胜者/);
    const tieWinnerRows = await playerRanking(tieWinnerPage);
    check(tieWinnerRows.length === 2 && tieWinnerRows.every((row) => row.tie && row.delta === '并列'), '并列抽中者看到两人都标为并列');
    await shot(tieWinnerPage, '17-player-result-tie-winner-phone.png', { scrollTo: '#playerResult' });

    await tieLoserPage.waitText('#playerResultTitle', '同时抵达！只差一点运气。');
    eq(await tieLoserPage.trimmedText('#playerOutcomeName'), tieWinner, '并列落选的观众看到随机抽中的胜者');
    eq(await tieLoserPage.trimmedText('#playerOutcomeBadge'), '并列随机', '并列落选观众看到随机判定徽章');
    await tieLoserPage.waitText('#playerResultSub', /几乎同时按下/);
    check((await tieLoserPage.trimmedText('#playerResultSub')).includes(`${tieWinner} 被随机选中`), '并列落选说明指出胜者由随机选中而非抢先');
    await tieLoserPage.waitText('#playerResultExplain', /也落在本轮并列范围内/);
    check((await tieLoserPage.trimmedText('#playerResultExplain')).includes(`本轮由服务器随机抽中 ${tieWinner}`), '并列落选说明给出并列抽签原因');
    const tieLoserRows = await playerRanking(tieLoserPage);
    check(tieLoserRows.length === 2 && tieLoserRows.every((row) => row.tie && row.delta === '并列'), '并列落选观众看到完整并列排名');
    await shot(tieLoserPage, '18-player-result-tie-loser-phone.png', { scrollTo: '#playerResult' });

    // ------------------------------------------------------------------
    // 9. 主播刷新后凭浏览器凭证回房
    // ------------------------------------------------------------------
    log('\n[9/9] 主播刷新后恢复房间');
    await host.reload();
    await host.waitForVisible('#controlDeck');
    await host.waitText('#hostConnText', '已连接');
    await host.waitText('#roomCode', room);
    await host.waitText('#rosterOnline', '2 在线 · 2 已就绪');
    eq(await host.trimmedText('#invitePreview'), invite, '主播刷新后凭本地凭证回到同一房间并保留邀请链接');
    check(await host.evaluate(`location.pathname === '/host' && new URLSearchParams(location.search).get('room') === ${JSON.stringify(room)}`), '主播刷新后地址栏仍指向同一房间');
    await delay(300);
    check(await host.evaluate(`!document.querySelector('#armBtn').disabled`), '主播刷新重连后可以继续下一题');

    // 页面错误与最终状态
    const pages = [
      ['主播台', host],
      ['小橘', playerA],
      ['阿澈', playerB],
    ];
    for (const [label, page] of pages) {
      check(page.pageErrors.length === 0, `${label}页面无未捕获 JS 异常${page.pageErrors.length ? `：${page.pageErrors.join(' | ')}` : ''}`);
      check(page.consoleErrors.length === 0, `${label}页面无 console.error${page.consoleErrors.length ? `：${page.consoleErrors.join(' | ')}` : ''}`);
      check(page.dialogs.length === 0, `${label}页面无意外原生弹窗`);
    }

    log(`\nE2E PASS：${checks.length} 项断言全部通过，截图 ${screenshots.length} 张。`);
  } catch (error) {
    console.error('\nE2E FAILED：', error?.stack || error);
    if (browser) {
      for (const page of browser.pages) {
        try {
          const safeLabel = page.label.replace(/[^\w\u4e00-\u9fff-]+/g, '_');
          const file = path.join(ARTIFACTS, `failure-${safeLabel}.png`);
          await page.screenshot(file);
          console.error(`失败现场截图：${file}`);
        } catch {
          // ignore
        }
      }
    }
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
    if (app) await app.close();
  }
}

await main();
