'use strict';
const byId = id => document.getElementById(id);
const result = byId('result');
const statusBox = byId('status');
let link = '';
function clearResult() {
  result.hidden = true;
  link = '';
  byId('install').removeAttribute('href');
  byId('copied').textContent = '';
  statusBox.textContent = '';
}

function explain(code) {
  const hints = {
    token_missing: 'In your hosting dashboard, add ADDON_TOKEN with a separate random value of at least 24 characters. Save and deploy.',
    wrong_token: 'The addon token did not match. Copy ADDON_TOKEN from the saved secret for this deployment.',
    credentials_missing: 'Set FILELIST_USERNAME and FILELIST_PASSKEY in your hosting dashboard, then save and deploy.',
    api_401: 'FileList rejected the login. Check your username and API passkey in your hosting dashboard.',
    api_403: 'FileList denied the request. Verify the API passkey and check whether this host is allowed.',
    api_credentials: 'FileList rejected the username or passkey. In your hosting dashboard, check FILELIST_USERNAME and FILELIST_PASSKEY against your FileList profile. Save and deploy after correcting them.',
    api_login_limit: 'FileList reported too many login attempts. The addon has paused requests for an hour. Check your credentials before trying again.',
    api_host_denied: 'FileList denied access from the server’s IP address. Check with FileList about allowed hosts.',
    api_403_html: 'FileList returned a web access block. Check whether FileList allows requests from this host.',
    api_429: 'FileList has rate-limited the account. Wait before retrying.',
    hourly_limit: 'The addon reached its hourly API budget. Try again later.',
    api_timeout: 'FileList did not respond in time. Try again in a minute.',
    api_network: 'The addon could not connect to FileList.io.',
    api_rejected: 'FileList returned an API error. Check account API access and credentials in your hosting dashboard.',
    http_only: 'Only HTTP trackers were available. Review the HTTP option above before deciding whether to reinstall.',
    no_tracker: 'No supported FileList tracker was found.',
    episode_unmatched: 'No matching video file was found for this episode.',
    no_video: 'This release has no supported video file.',
    torrent_format: 'FileList did not return valid torrent metadata.',
    tb_identity: 'TorBox returned a different transfer. Retry from a fresh stream list.',
    tb_queued: 'TorBox queued the transfer. Check available download slots.',
    tb_no_id: 'TorBox did not return a transfer ID.',
    tb_bad_link: 'TorBox did not return a usable HTTPS video link.',
    tb_cdn_range: 'TorBox returned an invalid video range. Reopen the episode.',
    tb_cdn_network: 'The Worker could not reach the TorBox video server.',
    tb_cdn_format: 'The TorBox server did not return video data.',
    tb_cdn_403: 'The TorBox video server denied the request.',
    tb_redirect_loop: 'TorBox redirected the video too many times.',
    tb_private_link: 'The video link contained a credential. The addon blocked it to protect your account.',
    tb_429: 'TorBox is limiting requests. Wait before trying again.',
    tb_auth: 'TorBox rejected the API key. Check TORBOX_API_KEY in your hosting dashboard.',
    tb_plan: 'Your TorBox plan does not allow this feature.',
    tb_pending: 'The torrent is still downloading on TorBox. Wait a minute and press play again.',
    tb_active_limit: 'TorBox active download limit reached. Delete something in TorBox or wait.',
    tb_cooldown_limit: 'TorBox is rate limiting new downloads. Wait a few minutes.',
    tb_file_unmatched: 'The video file was not found in the TorBox torrent.',
    tb_timeout: 'TorBox did not respond in time.',
    tb_network: 'The addon could not connect to TorBox.',
    torrent_timeout: 'The torrent metadata request timed out.'
  };
  return (hints[code] || 'Unable to complete this request.') + ' (' + code + ')';
}

byId('setup').addEventListener('input', clearResult);
byId('setup').addEventListener('submit', async event => {
  event.preventDefault();
  clearResult();
  for (const id of ['token','http','test']) byId(id).disabled = true;
  statusBox.className = '';
  statusBox.textContent = 'Checking FileList.io…';
  try {
    const response = await fetch('/check' + (byId('http').checked ? '?http=1' : ''), {
      method: 'POST', headers: { Authorization: 'Bearer ' + byId('token').value.trim() },
      redirect: 'error', cache: 'no-store'
    });
    const data = await response.json();
    if (!response.ok) {
      statusBox.className = 'error';
      statusBox.textContent = explain(data.error);
      return;
    }
    link = location.origin + data.path;
    byId('install').href = 'stremio://' + location.host + data.path;
    statusBox.textContent = 'FileList API connected.';
    if (data.torbox === 'ok') statusBox.textContent += '\nTorBox connected.';
    else if (data.torbox && data.torbox !== 'off') statusBox.textContent += '\nTorBox check failed: ' + explain(data.torbox);
    if (data.playback) {
      const { at_ms, result } = data.playback;
      const message = result === 'redirected' ? 'Sent the video link to the player.'
        : result === 'streaming' ? 'TorBox responded to the private video request.'
        : result === 'probe' ? 'The player checked file details. Waiting for a video request.'
        : result === 'resolving' ? 'Requested a video link. No result yet.' : explain(result);
      statusBox.textContent += '\nLast playback at ' + new Date(at_ms).toLocaleTimeString() + ' — ' + message;
    }
    if (data.last && data.last.type !== 'play') {
      const { type, matches, playable, errors } = data.last;
      statusBox.textContent += '\nLast ' + type + ' lookup' +
        (matches === undefined ? ' failed.' : ' found ' + matches + ' releases and returned ' + playable + ' direct streams.');
      for (const code of errors) statusBox.textContent += '\n' + explain(code);
    }
    if (data.last?.type === 'play' && !data.playback) {
      statusBox.textContent += '\nLast playback — ' + (data.last.errors.map(explain).join(' ') || 'Sent the video link to the player.');
    }
    result.hidden = false;
  } catch {
    statusBox.className = 'error';
    statusBox.textContent = 'The addon did not respond. Check the latest deployment and try again.';
  } finally {
    for (const id of ['token','http','test']) byId(id).disabled = false;
  }
});
byId('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(link);
    byId('copied').textContent = 'Copied. Paste into the Stremio Addons search field.';
  } catch {
    byId('copied').textContent = 'Clipboard permission is required. Allow copying or use Install in Stremio.';
  }
});
