// The publishing browser encodes the stream once per fallback viewer. The server
// forwards short chunks in memory, so no recording is stored in the file space.
const MediaSourceClass = window.MediaSource || window.ManagedMediaSource;
export function playableTypes(kind, player) {
  const options = kind === 'audio' ? ['audio/webm;codecs=opus','audio/mp4','audio/webm']
    : ['video/webm;codecs=vp8,opus','video/webm;codecs=vp8','video/mp4','video/webm'];
  return options.filter(mime => MediaSourceClass?.isTypeSupported(mime) || player.canPlayType(mime));
}
export function relaySender(stream, mime, session, ticket, fail) {
  const recorder = new MediaRecorder(stream,{mimeType:mime,videoBitsPerSecond:1800000,audioBitsPerSecond:96000});
  const controller = new AbortController();
  const backlog = [];
  let sending = false, stopped = false;
  function stop() {
    stopped = true; backlog.length = 0; controller.abort();
    if (recorder.state !== 'inactive') recorder.stop();
  }
  async function send() {
    if (sending) return;
    sending = true;
    try {
      while (backlog.length && !stopped) {
        const res = await fetch('/api/chunk/' + session,{method:'POST',headers:{'X-Peer':ticket},body:backlog.shift(),signal:controller.signal});
        if (!res.ok) throw new Error('转发中断，请重新观看');
      }
    } catch (e) { if (!stopped) { stop(); fail(e.message); } }
    finally { sending = false; }
  }
  recorder.ondataavailable = e => {
    if (stopped || !e.data.size) return;
    if (backlog.length >= 10) { stop(); fail('网络带宽不足，请重新观看'); return; }
    backlog.push(e.data); send();
  };
  recorder.onerror = () => { stop(); fail('浏览器无法编码此共享'); };
  recorder.start(350);
  return stop;
}

export function relayPlayer(player,mime,session,ticket,status) {
  const url = '/api/live/' + session + '?ticket=' + encodeURIComponent(ticket);
  const controller = new AbortController();
  let objectUrl, stopped = false;
  const playing = () => { status.textContent = '已连接 · 局域网转发'; };
  const failed = () => { if (!stopped) status.textContent = '转发播放中断，请关闭后重新观看。'; };
  player.addEventListener('playing',playing);
  player.addEventListener('error',failed);
  player.disableRemotePlayback = true;
  if (MediaSourceClass?.isTypeSupported(mime)) {
    const source = new MediaSourceClass();
    objectUrl = URL.createObjectURL(source);
    source.addEventListener('sourceopen', async () => {
      try {
        const buf = source.addSourceBuffer(mime);
        const res = await fetch(url,{signal:controller.signal});
        if (!res.ok || !res.body) throw new Error();
        const reader = res.body.getReader();
        const update = operation => new Promise((resolve,reject) => {
          function cleanup() {
            buf.removeEventListener('updateend',done);
            buf.removeEventListener('error',error);
            controller.signal.removeEventListener('abort',error);
          }
          function done() { cleanup(); resolve(); }
          function error() { cleanup(); reject(new Error()); }
          buf.addEventListener('updateend',done);
          buf.addEventListener('error',error);
          controller.signal.addEventListener('abort',error,{once:true});
          try { operation(); } catch { error(); }
        });
        while (!stopped) {
          const {value,done} = await reader.read();
          if (done) break;
          await update(() => buf.appendBuffer(value));
          if (!buf.buffered.length) continue;
          const end = buf.buffered.end(buf.buffered.length-1);
          if (end - player.currentTime > 4) player.currentTime = Math.max(0,end-0.65);
          if (player.currentTime > 18 && buf.buffered.start(0) < player.currentTime-18) {
            await update(() => buf.remove(0,player.currentTime-12));
          }
        }
        if (!stopped && source.readyState === 'open') source.endOfStream();
        if (!stopped) failed();
      } catch { failed(); }
    },{once:true});
    player.src = objectUrl;
  } else { player.src = url; }
  player.play().catch(e => { if (!stopped && e.name === 'NotAllowedError') status.textContent = '点击播放按钮开始观看'; });
  return () => {
    stopped = true; controller.abort();
    player.removeEventListener('playing',playing); player.removeEventListener('error',failed);
    player.pause(); player.removeAttribute('src'); player.load();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  };
}
