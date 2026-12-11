const role = document.documentElement.dataset.remoteRole;
const authErrors = {
  pairing_expired: '配对已过期。请在 Windows 客户端生成新二维码。',
  device_name: '设备名称无效，请修改后重试。',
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
    open.onblocked = () => reject(Error('请关闭正在使用此网站的其他标签页后重试。'));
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
  const reloadPage = () => location.reload();
  retry.addEventListener('click', reloadPage);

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

  async function pair() {
    title.textContent = '配对此浏览器';
    if (!/^[\w-]{32}$/.test(token)) { message.textContent = authErrors.pairing_expired; return; }
    const submit = form.querySelector('button');
    let pending;
    let timer;
    let busy = false;
    let finished = false;
    const displayCode = (hint = '请在 Windows 客户端核对并批准。') => {
      form.hidden = true;
      code.hidden = false;
      code.textContent = pending.code;
      const seconds = Math.max(0, Math.ceil((pending.expires - Date.now()) / 1000));
      message.textContent = hint + ' 剩余 ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
    };
    function expired(hint) {
      finished = true;
      code.hidden = form.hidden = retry.hidden = true;
      message.textContent = hint;
      void deviceRecord(null, 'pending').catch(() => {});
    }
    async function check(nameValue) {
      if (busy || finished) return;
      busy = true;
      submit.disabled = retry.disabled = true;
      retry.hidden = true;
      clearTimeout(timer);
      try {
        if (!pending?.id) {
          if (!pending) {
            const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
            const { x, y } = await crypto.subtle.exportKey('jwk', keys.publicKey);
            pending = { invite: token, privateKey: keys.privateKey, x, y, name: nameValue };
            // Persist before consuming a single-use invitation so a lost response can be retried.
            await deviceRecord(pending, 'pending').catch(() => {
              pending = null;
              throw Error('浏览器无法保存配对记录。请允许此网站存储数据后重试。');
            });
          }
          const enrollment = await api('pair', { invite: token, name: pending.name, x: pending.x, y: pending.y });
          pending = { ...pending, ...enrollment };
          await deviceRecord(pending, 'pending');
        }
        displayCode();
        // First try to resume a successful approval whose final HTTP response was lost.
        if (pending.approved) return await finish();
        const { approved } = await api('pair-status', { id: pending.id, invite: token });
        if (approved) {
          pending.approved = true;
          await deviceRecord(pending, 'pending');
          return await finish();
        }
        retry.hidden = false;
        timer = setTimeout(check, 3500);
      } catch (error) {
        if ([409, 410].includes(error.status)) {
          if (pending?.id) {
            try { await finish(); return; }
            catch (failure) { if (failure.status !== 401) { retry.hidden = false; displayCode(failure.message); return; } }
          }
          expired(error.message);
        } else if (pending?.id) {
          displayCode('连接暂时中断，正在重试。');
          retry.hidden = false;
          timer = setTimeout(check, error.status === 429 ? 8000 : 3500);
        } else {
          message.textContent = error.message || '配对申请未发送成功。';
          retry.hidden = !pending;
          if (error.status === 400) {
            pending = null;
            void deviceRecord(null, 'pending').catch(() => {});
          }
        }
      } finally { busy = false; submit.disabled = retry.disabled = false; }
    }
    async function finish() {
      const record = { id: pending.id, privateKey: pending.privateKey };
      await login(record);
      await deviceRecord(record);
      await deviceRecord(null, 'pending');
      finished = true;
      location.replace('/');
    }
    retry.textContent = '重新检查';
    retry.onclick = () => { void check(name.value.trim()); };
    retry.removeEventListener('click', reloadPage);
    form.addEventListener('submit', event => { event.preventDefault(); void check(name.value.trim()); });
    try {
      pending = await deviceRecord(undefined, 'pending');
      if (pending?.invite === token) {
        name.value = pending.name ?? '';
        void check();
        return;
      }
      pending = null;
      message.textContent = '填写设备名称，并在 Windows 客户端确认。';
      form.hidden = false;
    } catch {
      message.textContent = '浏览器无法保存配对记录。请允许此网站存储数据后重试。';
      retry.removeEventListener('click', reloadPage);
      retry.onclick = reloadPage;
      retry.hidden = false;
    }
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
  else if (location.pathname === '/remote/pair') void pair();
  else void enter();
}

if (role) setupDashboard();
else setupEntry();
