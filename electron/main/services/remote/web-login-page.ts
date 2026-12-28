function escapeHtml(input: string): string {
  return String(input || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 浏览器访问登录页：输入 A 端设置页显示的 6 位配对码换会话 Cookie */
export function renderWebLoginPage(options: { hostName: string }): string {
  const hostName = escapeHtml(options.hostName || 'WorkAvatar')
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content" />
<meta name="theme-color" content="#f4f6fb" media="(prefers-color-scheme: light)" />
<meta name="theme-color" content="#0b0d12" media="(prefers-color-scheme: dark)" />
<title>WorkAvatar · 远程访问</title>
<style>
  :root {
    color-scheme: light;
    --bg: #f4f6fb;
    --card: #ffffff;
    --text: #16181d;
    --muted: #667085;
    --border: rgba(16, 24, 40, 0.12);
    --accent: #3b5bdb;
    --accent-ink: #ffffff;
    --danger: #d92d20;
    --input-bg: #ffffff;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      color-scheme: dark;
      --bg: #0b0d12;
      --card: #151821;
      --text: #e8eaef;
      --muted: #98a2b3;
      --border: rgba(255, 255, 255, 0.1);
      --accent: #6c8cff;
      --accent-ink: #0b0d12;
      --danger: #f97066;
      --input-bg: #0f1218;
    }
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: calc(24px + env(safe-area-inset-top)) calc(24px + env(safe-area-inset-right)) calc(24px + env(safe-area-inset-bottom)) calc(24px + env(safe-area-inset-left));
    background: var(--bg);
    color: var(--text);
    font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  .card {
    width: 100%;
    max-width: 380px;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 28px 24px 22px;
    box-shadow: 0 12px 40px rgba(16, 24, 40, 0.08);
  }
  .brand { display: flex; align-items: center; gap: 10px; margin-bottom: 18px; }
  .mark {
    width: 34px; height: 34px; border-radius: 8px;
    display: inline-flex; align-items: center; justify-content: center;
    background: var(--text); color: var(--card);
    font-weight: 800; font-size: 15px;
  }
  .brand-name { font-weight: 600; letter-spacing: 0.6px; font-size: 14px; }
  h1 { font-size: 18px; margin: 0 0 6px; font-weight: 600; }
  .sub { font-size: 13px; color: var(--muted); margin: 0 0 18px; line-height: 1.5; }
  label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 6px; }
  .input-wrap { position: relative; }
  input {
    width: 100%;
    height: 48px;
    padding: 0 14px;
    font-size: 18px;
    letter-spacing: 2px;
    text-align: center;
    font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
    color: var(--text);
    background: var(--input-bg);
    border: 1px solid var(--border);
    border-radius: 10px;
    outline: none;
  }
  .input-wrap input { padding-left: 60px; padding-right: 60px; }
  input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 22%, transparent); }
  button {
    width: 100%;
    height: 42px;
    margin-top: 14px;
    border: none;
    border-radius: 10px;
    background: var(--accent);
    color: var(--accent-ink);
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
  }
  button:disabled { opacity: 0.6; cursor: default; }
  .eye {
    position: absolute;
    right: 6px;
    top: 50%;
    transform: translateY(-50%);
    width: auto;
    height: 36px;
    margin: 0;
    padding: 0 10px;
    border-radius: 8px;
    background: transparent;
    color: var(--muted);
    font-size: 12px;
    font-weight: 500;
  }
  .eye:hover { background: var(--border); color: var(--text); }
  .error { min-height: 18px; margin-top: 10px; font-size: 12px; color: var(--danger); }
  .hint { margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--border); font-size: 12px; color: var(--muted); line-height: 1.6; }
  .host { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; }
</style>
</head>
<body>
  <div class="card">
    <div class="brand">
      <span class="mark">W</span>
      <span class="brand-name">WorkAvatar</span>
    </div>
    <h1 id="title">远程访问</h1>
    <p class="sub" id="subtitle">输入配对码或固定配对码以登录</p>
    <label for="code" id="codeLabel">配对码</label>
    <div class="input-wrap">
      <input id="code" data-testid="web-login-code" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="15" placeholder="••••••" autofocus />
      <button id="toggle" type="button" class="eye" data-testid="web-login-toggle" aria-label="显示配对码" aria-pressed="false">显示</button>
    </div>
    <button id="submit" data-testid="web-login-submit" type="button">登录</button>
    <div id="error" class="error" data-testid="web-login-error"></div>
    <div class="hint">
      <span id="hintPrefix">配对码位于主机</span> <span class="host">${hostName}</span>
      <span id="hintSuffix">的「设置 → 远程访问」中，一次性配对码 5 分钟内有效且只能使用一次；若管理员已设置固定配对码，可直接输入固定配对码登录。绑定成功后会在本浏览器保存设备登录凭证，后续访问自动验证，无需再次输入配对码；网络或 IP 变化不影响凭证。</span>
    </div>
  </div>
<script>
(function () {
  var zh = (navigator.language || 'zh').toLowerCase().indexOf('zh') === 0;
  var texts = zh ? {
    title: '远程访问',
    subtitle: '输入配对码或固定配对码以登录',
    codeLabel: '配对码',
    submit: '登录',
    hintPrefix: '配对码位于主机',
    hintSuffix: '的「设置 → 远程访问」中，一次性配对码 5 分钟内有效且只能使用一次；若管理员已设置固定配对码，可直接输入固定配对码登录。绑定成功后会在本浏览器保存设备登录凭证，后续访问自动验证，无需再次输入配对码；网络或 IP 变化不影响凭证。',
    errEmpty: '请输入配对码',
    errInvalid: '配对码错误，请核对后重试',
    errExpired: '配对码已失效，请在主机上重新生成',
    errLocked: '错误次数过多，主机已暂时锁定配对，请稍后再试',
    errRateLimited: '尝试次数过多，请稍后再试',
    errNetwork: '无法连接到主机，请确认服务仍在线',
    errFailed: '登录失败',
    showCode: '显示',
    hideCode: '隐藏',
    showCodeLabel: '显示配对码',
    hideCodeLabel: '隐藏配对码'
  } : {
    title: 'Remote access',
    subtitle: 'Enter the pairing code or fixed pairing code to sign in',
    codeLabel: 'Pairing code',
    submit: 'Sign in',
    hintPrefix: 'Find the code on host',
    hintSuffix: 'under Settings → Remote Access. The one-time code expires in 5 minutes and works once; if a fixed pairing code is set, enter it directly. After pairing, a device credential is stored in this browser so future visits are verified automatically; changing networks or IPs does not invalidate it.',
    errEmpty: 'Enter the pairing code',
    errInvalid: 'Wrong pairing code, please check and try again',
    errExpired: 'Pairing code expired, generate a new one on the host',
    errLocked: 'Too many attempts, pairing is temporarily locked on the host',
    errRateLimited: 'Too many attempts, please try again later',
    errNetwork: 'Cannot reach the host, make sure the service is running',
    errFailed: 'Sign in failed',
    showCode: 'Show',
    hideCode: 'Hide',
    showCodeLabel: 'Show pairing code',
    hideCodeLabel: 'Hide pairing code'
  };
  document.documentElement.lang = zh ? 'zh-CN' : 'en';
  document.title = 'WorkAvatar · ' + texts.title;
  document.getElementById('title').textContent = texts.title;
  document.getElementById('subtitle').textContent = texts.subtitle;
  document.getElementById('codeLabel').textContent = texts.codeLabel;
  document.getElementById('submit').textContent = texts.submit;
  document.getElementById('hintPrefix').textContent = texts.hintPrefix;
  document.getElementById('hintSuffix').textContent = texts.hintSuffix;
  var codeInput = document.getElementById('code');
  var toggleBtn = document.getElementById('toggle');
  var errorEl = document.getElementById('error');
  var submitBtn = document.getElementById('submit');
  var busy = false;
  toggleBtn.textContent = texts.showCode;
  toggleBtn.setAttribute('aria-label', texts.showCodeLabel);
  toggleBtn.addEventListener('click', function () {
    var reveal = codeInput.type === 'password';
    codeInput.type = reveal ? 'text' : 'password';
    toggleBtn.textContent = reveal ? texts.hideCode : texts.showCode;
    toggleBtn.setAttribute('aria-pressed', reveal ? 'true' : 'false');
    toggleBtn.setAttribute('aria-label', reveal ? texts.hideCodeLabel : texts.showCodeLabel);
    codeInput.focus();
  });
  function mapError(code) {
    if (code === 'REMOTE_PAIR_CODE_INVALID') return texts.errInvalid;
    if (code === 'REMOTE_PAIR_CODE_EXPIRED') return texts.errExpired;
    if (code === 'REMOTE_PAIR_LOCKED') return texts.errLocked;
    if (code === 'REMOTE_TOO_MANY_ATTEMPTS') return texts.errRateLimited;
    return texts.errFailed;
  }
  async function submit() {
    if (busy) return;
    var code = String(codeInput.value || '').trim().slice(0, 15);
    codeInput.value = code;
    if (!code) { errorEl.textContent = texts.errEmpty; return; }
    busy = true;
    submitBtn.disabled = true;
    errorEl.textContent = '';
    try {
      var res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: code })
      });
      var data = await res.json().catch(function () { return {}; });
      if (data && data.success) {
        window.location.reload();
        return;
      }
      errorEl.textContent = mapError(data && data.error);
    } catch (err) {
      errorEl.textContent = texts.errNetwork;
    } finally {
      busy = false;
      submitBtn.disabled = false;
    }
  }
  submitBtn.addEventListener('click', submit);
  codeInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') submit(); });
  codeInput.addEventListener('input', function () {
    codeInput.value = String(codeInput.value || '').slice(0, 15);
    errorEl.textContent = '';
  });
})();
</script>
</body>
</html>`
}
