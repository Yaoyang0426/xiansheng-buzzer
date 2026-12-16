import { $, $$, SoundKit, bindSoundToggle, showToast } from './shared.js';

const sound = new SoundKit();
bindSoundToggle(sound, $('#soundToggle'));

const createButtons = $$('[data-create-room]');
let creating = false;

function setCreating(value) {
  creating = value;
  for (const button of createButtons) {
    button.disabled = value;
    const label = button.querySelector('[data-label]');
    if (label) label.textContent = value ? '正在接通蓝星…' : '开启问答';
    button.setAttribute('aria-busy', String(value));
  }
}

async function createRoom() {
  if (creating) return;
  sound.unlock();
  sound.click();
  setCreating(true);
  try {
    const response = await fetch('/api/rooms', {
      method: 'POST',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (!data || typeof data.code !== 'string' || typeof data.hostKey !== 'string') {
      throw new Error('服务器返回的数据格式不正确');
    }
    const url = `/host?room=${encodeURIComponent(data.code)}&key=${encodeURIComponent(data.hostKey)}&fresh=1`;
    location.assign(url);
  } catch (error) {
    showToast('蓝星暂时没有回应，请稍后再试一次。', { tone: 'error', duration: 4200 });
    setCreating(false);
  }
}

for (const button of createButtons) {
  button.addEventListener('click', createRoom);
}
