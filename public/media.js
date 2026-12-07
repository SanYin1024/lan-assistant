import {playableTypes, relaySender, relayPlayer} from './relay.js';

export function createMedia({api,el,button,show,actions,toast,confirmAction,dialog,me,ticket,run}) {
  const local = new Map(), calls = new Map(), chains = new Map();
  const relaying = new Map();
  let shares = [], watching = null;
  const label = {screen:'屏幕共享',video:'摄像头视频',audio:'语音共享'};
  const post = (to,share,type,session,payload) => api('signal',{to,share,type,session,payload});
  function endCall(session,notify=false) {
    const call = calls.get(session);
    if (!call) return;
    clearTimeout(call.timer);
    calls.delete(session);
    call.pc.onicecandidate = call.pc.onconnectionstatechange = call.pc.ontrack = null;
    call.pc.close();
    if (notify) post(call.remote,call.share,'bye',session).catch(() => {});
  }
  function stopLocal(id) {
    const stream = local.get(id);
    if (stream) {
      local.delete(id);
      for (const track of stream.getTracks()) { track.onended = null; track.stop(); }
    }
    for (const [session,call] of calls) if (call.share === id) endCall(session);
    for (const [session,out] of relaying) if (out.share === id) { out.stop(); relaying.delete(session); }
  }
  function reset() {
    for (const id of local.keys()) stopLocal(id);
    for (const session of calls.keys()) endCall(session);
    if (watching) dialog.close();
  }
  function explain(kind) {
    const detail = !window.isSecureContext
      ? '浏览器要求在安全来源采集屏幕、摄像头或麦克风。请在运行服务的电脑上通过 localhost 打开发送页；其他发送设备可使用已配置信任证书的 HTTPS 地址。'
      : (kind === 'screen' ? '当前浏览器未提供屏幕采集。请使用桌面版 Chrome、Edge、Firefox 或 Safari，并允许系统录屏权限。' : '当前浏览器无法使用摄像头或麦克风。请检查设备及其浏览器权限。');
    show('无法开始共享',[el('p',detail),actions(button('知道了',() => dialog.close(),'primary'))]);
  }
  function onCaptureError(e) {
    const messages = {NotAllowedError:'未获得采集权限，或已取消选择。',NotReadableError:'采集设备被占用，或系统未允许录制。',NotFoundError:'没有找到可用的摄像头或麦克风。',OverconstrainedError:'所选设备不可用，请重新选择。'};
    toast(messages[e.name] || e.message || '无法开启共享');
  }
  async function publish(stream,kind) {
    let id;
    try { ({id} = await api('shares/add',{kind})); }
    catch (e) { stream.getTracks().forEach(t => t.stop()); throw e; }
    local.set(id,stream);
    const mainTrack = kind === 'audio' ? stream.getAudioTracks()[0] : stream.getVideoTracks()[0];
    const stop = () => {
      stopLocal(id);
      api('shares/remove',{ids:[id]}).catch(e => toast(e.message));
    };
    if (!mainTrack || mainTrack.readyState === 'ended') return stop();
    mainTrack.onended = stop;
    if (dialog.open) dialog.close();
    toast('已开始' + label[kind]);
  }
  async function addScreen() {
    if (!navigator.mediaDevices?.getDisplayMedia) return explain('screen');
    try { await publish(await navigator.mediaDevices.getDisplayMedia({video:true,audio:true}),'screen'); }
    catch (e) { onCaptureError(e); }
  }
  function option(value,name) {
    const opt = el('option',name); opt.value = value; return opt;
  }
  async function addVideo() {
    if (!navigator.mediaDevices?.getUserMedia) return explain('video');
    const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
    function select(type,title) {
      const wrap = el('label',title,'stack'), input = el('select',undefined,'field');
      input.append(option('default','系统默认'),option('none','关闭'));
      devices.filter(d => d.kind === type && d.deviceId && d.deviceId !== 'default').forEach((d,i) => input.append(option(d.deviceId,d.label || title + ' ' + (i+1))));
      wrap.append(input);
      return {wrap,input};
    }
    const camera = select('videoinput','摄像头'), mic = select('audioinput','麦克风');
    const stack = el('div',undefined,'stack'); stack.append(camera.wrap,mic.wrap);
    function constraint(s) { return s === 'default' ? true : s === 'none' ? false : {deviceId:{exact:s}}; }
    const start = button('开始共享',async () => {
      const video = constraint(camera.input.value), audio = constraint(mic.input.value);
      if (!video && !audio) return toast('请至少开启摄像头或麦克风');
      start.disabled = true;
      try { await publish(await navigator.mediaDevices.getUserMedia({video,audio}),video ? 'video' : 'audio'); }
      catch (e) { onCaptureError(e); }
      finally { start.disabled = false; }
    },'primary');
    show('选择摄像头或麦克风',[stack,actions(button('取消',() => dialog.close()),start)]);
  }
  function connect(session,remote,share) {
    endCall(session);
    const pc = new RTCPeerConnection({iceServers:[]});
    const call = {pc,remote,share,ice:[],session,timer:null};
    calls.set(session,call);
    pc.onicecandidate = ({candidate}) => {
      if (candidate) post(remote,share,'ice',session,candidate.toJSON()).catch(() => {});
    };
    pc.onconnectionstatechange = () => {
      if (!calls.has(session)) return;
      const text = document.getElementById('watch-status');
      if (pc.connectionState === 'connected' && watching?.session === session && text) text.textContent = '已连接 · 实时播放';
      if (['closed','failed'].includes(pc.connectionState)) {
        endCall(session);
        if (watching?.session === session) run(startRelay)(watching);
      }
    };
    call.timer = setTimeout(() => {
      if (pc.connectionState === 'connected') return;
      endCall(session);
      if (watching?.session === session) run(startRelay)(watching);
    },watching?.session === session ? 5500 : 30000);
    return call;
  }
  function sessionId() {
    return Array.from(crypto.getRandomValues(new Uint32Array(4)),v => v.toString(16).padStart(8,'0')).join('');
  }
  async function watch(share) {
    const player = el(share.kind === 'audio' ? 'audio' : 'video',undefined,'media-player');
    player.autoplay = true; player.playsInline = true; player.controls = true;
    const status = el('p','正在连接发送设备…'); status.id = 'watch-status';
    const own = share.owner === me(), session = sessionId();
    show(share.name + ' · ' + label[share.kind],[status,player],() => {
      endCall(session);
      watching?.stop?.();
      if (!own) post(share.owner,share.id,'bye',session).catch(() => {});
      player.srcObject = null; watching = null;
    });
    dialog.classList.add('watch-dialog'); watching = {session,share:share.id,owner:share.owner,kind:share.kind,player,status};
    if (own) {
      player.muted = true; player.srcObject = local.get(share.id);
      status.textContent = '本机预览 · 已静音'; return;
    }
    if (!window.RTCPeerConnection) { await startRelay(watching); return; }
    let call;
    try { call = connect(session,share.owner,share.id); }
    catch { await startRelay(watching); return; }
    call.pc.ontrack = e => {
      const stream = e.streams[0] || player.srcObject || new MediaStream();
      if (!e.streams.length) stream.addTrack(e.track);
      player.srcObject = stream;
      player.play().catch(e => { if (e.name === 'NotAllowedError' && !watching?.fallback) status.textContent = '点击播放按钮开始观看'; });
    };
    try { await post(share.owner,share.id,'watch',session); }
    catch (e) { endCall(session); status.textContent = e.message; }
  }
  async function startRelay(view) {
    if (view.fallback || view !== watching) return;
    view.fallback = true;
    view.player.srcObject = null;
    view.status.textContent = '正在通过局域网主机连接…';
    try {
      await post(view.owner,view.share,'relay',view.session,playableTypes(view.kind,view.player));
    } catch (e) { view.status.textContent = e.message; }
  }
  async function acceptSignal(msg) {
    const {session,share,from,type,payload} = msg;
    if (typeof session !== 'string' || session.length !== 32) return;
    if (type === 'relay') {
      endCall(session);
      const stream = local.get(share);
      const hasAudio = !!stream?.getAudioTracks().length;
      const mime = Array.isArray(payload) && payload.find(m => {
        if (m.startsWith('video/webm;')) {
          if (m.includes('opus') !== hasAudio) return false;
        }
        return window.MediaRecorder?.isTypeSupported(m);
      });
      const failed = message => {
        relaying.get(session)?.stop(); relaying.delete(session);
        post(from,share,'relay-error',session,message).catch(() => {});
      };
      if (!stream || !mime) return failed('两端没有共同支持的实时转发格式，请换用较新版本的浏览器。');
      try {
        await post(from,share,'relay-ready',session,mime);
        const stop = relaySender(stream,mime,session,ticket(),failed);
        relaying.set(session,{stop,share});
      } catch (e) { failed(e.message); }
      return;
    }
    if (type === 'relay-ready' || type === 'relay-error') {
      const view = watching;
      if (view?.session !== session || view.owner !== from) return;
      if (type === 'relay-error') { view.status.textContent = String(payload); return; }
      view.stop = relayPlayer(view.player,payload,session,ticket(),view.status);
      return;
    }
    if (type === 'bye' && relaying.has(session)) {
      relaying.get(session).stop(); relaying.delete(session); return;
    }
    if (type === 'watch') {
      if (!window.RTCPeerConnection) return;
      const stream = local.get(share);
      if (!stream) return;
      for (const [s,c] of calls) if (c.remote === from && c.share === share) endCall(s);
      const call = connect(session,from,share);
      for (const track of stream.getTracks()) call.pc.addTrack(track,stream);
      await call.pc.setLocalDescription(await call.pc.createOffer());
      await post(from,share,'offer',session,call.pc.localDescription.toJSON()); return;
    }
    const call = calls.get(session);
    if (!call || call.share !== share || call.remote !== from) return;
    const pc = call.pc;
    if (type === 'bye') {
      endCall(session);
      const status = document.getElementById('watch-status');
      if (watching?.session === session && status) status.textContent = '对方已结束连接';
    } else if (type === 'ice') {
      if (pc.remoteDescription) await pc.addIceCandidate(payload); else call.ice.push(payload);
    } else if (type === 'answer' || type === 'offer') {
      await pc.setRemoteDescription(payload);
      for (const ice of call.ice.splice(0)) await pc.addIceCandidate(ice);
      if (type === 'offer') {
        await pc.setLocalDescription(await pc.createAnswer());
        await post(from,share,'answer',session,pc.localDescription.toJSON());
      }
    }
  }
  function signal(msg) {
    const previous = chains.get(msg.session) || Promise.resolve();
    const task = previous.catch(() => {}).then(() => acceptSignal(msg));
    chains.set(msg.session,task);
    return task.finally(() => { if (chains.get(msg.session) === task) chains.delete(msg.session); });
  }
  function render(records,peers) {
    const lastShares = shares;
    shares = records;
    for (const id of local.keys()) {
      if (lastShares.some(s => s.id === id) && !shares.some(s => s.id === id)) stopLocal(id);
    }
    if (watching && !shares.some(s => s.id === watching.share)) { dialog.close(); toast('共享已结束'); }
    for (const group of ['screen','video']) {
      const selected = shares.filter(s => group === 'screen' ? s.kind === 'screen' : s.kind !== 'screen');
      document.getElementById(group + '-empty').hidden = !!selected.length;
      document.getElementById(group + '-list').replaceChildren(...selected.map(s => {
        const name = peers.find(p => p.id === s.owner)?.name || s.name;
        const row = el('li'), box = el('div',undefined,'media-info');
        box.append(el('span',name + ' · ' + label[s.kind]),el('small',s.owner === me() ? '本机正在共享' : '正在共享'));
        row.append(box,button(s.owner === me() ? '预览' : s.kind === 'audio' ? '收听' : '观看',() => watch(s),'inline-btn'));
        if (s.owner === me()) row.append(button('停止',() => api('shares/remove',{ids:[s.id]}),'inline-btn danger'));
        return row;
      }));
    }
  }
  document.querySelectorAll('[data-add-media]').forEach(b => {
    b.onclick = run(b.dataset.addMedia === 'screen' ? addScreen : addVideo);
  });
  document.querySelectorAll('[data-clear-media]').forEach(b => {
    b.onclick = () => {
      const screen = b.dataset.clearMedia === 'screen';
      const ids = shares.filter(s => (s.kind === 'screen') === screen).map(s => s.id);
      if (!ids.length) return toast('当前没有正在进行的共享');
      confirmAction('结束共享','结束该列表中的 ' + ids.length + ' 个共享？正在观看的设备也会断开。',() => api('shares/remove',{ids}));
    };
  });
  return {render,signal,reset};
}
