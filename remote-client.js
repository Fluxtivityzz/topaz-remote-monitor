const role = document.documentElement.dataset.remoteRole;
const authErrors = {
  pairing_expired: '配对已过期。请在 Windows 客户端生成新二维码。',
  pairing_used: '这张二维码已提交过申请。请在 Windows 客户端生成新二维码。',
  rate_limited: '请求过于频繁，请稍后重试。',
  test_expired: '测试链接已失效。请在 Windows 客户端重新生成。',
  external_device_required: '请用另一台设备的蜂窝网络进行外网测试。',
  unpaired: '请在 Windows 客户端添加设备，再用此浏览器打开配对链接。',
};

async function api(path, data) {
  const response = await fetch('/remote/' + path, { method: 'POST', credentials: 'same-origin',
    cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    signal: AbortSignal.timeout(7500) });
  const value = await response.json().catch(() => null);
  if (!response.ok) throw Object.assign(new Error(authErrors[value?.error] ?? '暂时无法连接远程入口。'), { status: response.status });
  return value;
}

function deviceRecord(value, key = 'device') {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('topaz-remote', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('identity');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction('identity', value !== undefined ? 'readwrite' : 'readonly');
        const store = tx.objectStore('identity');
        const request = value === undefined ? store.get(key) : value === null ? store.delete(key) : store.put(value, key);
        tx.oncomplete = () => { db.close(); resolve(request.result); };
        tx.onabort = () => { db.close(); reject(tx.error ?? request.error); };
      } catch (error) { db.close(); reject(error); }
    };
  });
}

async function login(record) {
  if (!record?.id || !record.privateKey) throw Object.assign(new Error(authErrors.unpaired), { status: 401 });
  const { id, privateKey } = record;
  const { nonce } = await api('challenge', { id });
  const input = new TextEncoder().encode(`Topaz Remote Session v1\n${location.origin}\n${id}\n${nonce}`);
  const proof = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, input);
  const signature = btoa(String.fromCharCode(...new Uint8Array(proof))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  return api('session', { id, nonce, signature });
}

function setupDashboard() {
  const fallback = document.documentElement.dataset.remoteFallback;
  const notice = document.querySelector('#remote-fallback-notice');
  if (fallback) {
    document.querySelector('#remote-fallback-home').href = fallback;
    document.addEventListener('topaz-remote-connection', event => { notice.hidden = Boolean(event.detail); });
  }
  let timer, active = false, failed = 0, expiry = 0;
  const activity = () => {
    if (!document.hidden && (!expiry || expiry - Date.now() < 5 * 60_000)) void renew();
  };
  async function renew() {
    if (active || document.hidden) return;
    active = true;
    clearTimeout(timer);
    try {
      const session = await login(await deviceRecord());
      if (session.role !== role) return location.reload();
      expiry = session.expires;
      failed = 0;
      document.dispatchEvent(new CustomEvent('topaz-remote-connection', { detail: true }));
      timer = setTimeout(renew, Math.max(30_000, expiry - Date.now() - 5 * 60_000));
    } catch (error) {
      if (error.status === 401) return location.reload();
      if (++failed >= 2) document.dispatchEvent(new CustomEvent('topaz-remote-connection', { detail: false }));
      timer = setTimeout(renew, failed > 2 ? 30_000 : 8000);
    } finally { active = false; }
  }
  document.addEventListener('visibilitychange', activity);
  document.addEventListener('topaz-remote-session-required', () => { expiry = 0; void renew(); });
  window.addEventListener('online', activity);
  window.addEventListener('pageshow', activity);
  window.addEventListener('focus', activity);
  window.addEventListener('offline', () => {
    document.dispatchEvent(new CustomEvent('topaz-remote-connection', { detail: false }));
  });
  void renew();
}

function setupEntry() {
  const title = document.querySelector('#remote-title');
  const message = document.querySelector('#remote-message');
  const form = document.querySelector('#remote-pair-form');
  const name = document.querySelector('#remote-device-name');
  const code = document.querySelector('#remote-code');
  const retry = document.querySelector('#remote-retry');
  const token = location.hash.slice(1);
  retry.addEventListener('click', () => location.reload());

  async function test() {
    title.textContent = '测试 IPv6 访问';
    message.textContent = '正在验证此设备到 Windows 主机的 IPv6 路径。';
    try {
      await api('test', { token });
      history.replaceState(null, '', '/remote/test');
      title.textContent = 'IPv6 已连通';
      message.textContent = '测试结果已发送到 Windows 客户端。';
    } catch (error) { message.textContent = error.status ? error.message : '未能完成 IPv6 验证。'; }
  }

  function pair() {
    title.textContent = '配对此浏览器';
    if (!/^[\w-]{32}$/.test(token)) { message.textContent = authErrors.pairing_expired; return; }
    message.textContent = '填写设备名称，并在 Windows 客户端确认。';
    form.hidden = false;
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const submit = form.querySelector('button');
      submit.disabled = true;
      try {
        const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
        const { x, y } = await crypto.subtle.exportKey('jwk', keys.publicKey);
        const enrollment = await api('pair', { invite: token, name: name.value.trim(), x, y });
        form.hidden = true;
        code.hidden = false;
        code.textContent = enrollment.code;
        message.textContent = '请核对 Windows 客户端上的确认码，并批准此设备。';
        const record = { id: enrollment.id, privateKey: keys.privateKey };
        await deviceRecord({ ...record, expires: enrollment.expires }, 'pending');
        let approved = false;
        while (Date.now() < enrollment.expires && !approved) {
          await new Promise(resolve => setTimeout(resolve, 3500));
          try { ({ approved } = await api('pair-status', { id: enrollment.id, invite: token })); }
          catch (error) { if (error.status && error.status !== 429) throw error; }
        }
        if (!approved) throw Error(authErrors.pairing_expired);
        await login(record);
        await deviceRecord(record);
        await deviceRecord(null, 'pending');
        location.replace('/');
      } catch (error) {
        code.hidden = true;
        message.textContent = error.message || '配对失败，请重新生成二维码。';
        submit.disabled = false;
      }
    });
  }

  async function enter() {
    try {
      try { await login(await deviceRecord()); }
      catch (error) {
        if (error.status !== 401) throw error;
        const pending = await deviceRecord(undefined, 'pending');
        if (!pending || pending.expires + 60_000 < Date.now()) throw error;
        await login(pending);
        await deviceRecord({ id: pending.id, privateKey: pending.privateKey });
        await deviceRecord(null, 'pending');
      }
      location.reload();
    }
    catch (error) {
      title.textContent = error.status === 401 ? '请先配对' : '暂时无法连接';
      message.textContent = error.message || '请稍后重试。';
      retry.hidden = error.status === 401;
    }
  }
  if (location.pathname === '/remote/test') void test();
  else if (location.pathname === '/remote/pair') pair();
  else void enter();
}

if (role) setupDashboard();
else setupEntry();
