import { createMedia } from './media.js';

const $ = id => document.getElementById(id);
const dialog = $('dialog');
const editor = $('note');
let state = {files: [], peers: [], shares: []};
let info, peer, events, media, guestToken = '';
let dialogCleanup, toastTimer, reconnectTimer, refreshing = false, refreshAgain = false;
let deviceName = localStorage.getItem('deviceName') || (/iPad/i.test(navigator.userAgent) ? 'iPad' : /iPhone/i.test(navigator.userAgent) ? 'iPhone' : /Android/i.test(navigator.userAgent) ? '安卓设备' : /Mac/i.test(navigator.userAgent) ? 'Mac' : /Windows/i.test(navigator.userAgent) ? 'Windows' : '本机');
const fragment = new URLSearchParams(location.hash.slice(1));

function el(tag, value, className) {
  const element = document.createElement(tag);
  if (value !== undefined) element.textContent = value;
  if (className) element.className = className;
  return element;
}
function run(fn) {
  return (...args) => Promise.resolve().then(() => fn(...args)).catch(e => toast(e.message || '操作失败，请重试'));
}
function button(label, fn, style = 'secondary') {
  const b = el('button', label, style);
  b.type = 'button';
  b.addEventListener('click', run(fn));
  return b;
}
function toast(text) {
  const target = dialog.open ? $('dialog-feedback') : $('toast');
  if (!target) return;
  target.textContent = text;
  target.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { target.hidden = true; }, 4200);
}
function disposeDialog() {
  const cleanup = dialogCleanup;
  dialogCleanup = null;
  cleanup?.();
  dialog.classList.remove('watch-dialog');
}
function show(title, children, cleanup) {
  disposeDialog();
  $('dialog-title').textContent = title;
  const feedback = el('div', '', 'dialog-message');
  feedback.id = 'dialog-feedback';
  feedback.setAttribute('role','status');
  feedback.hidden = true;
  $('dialog-body').replaceChildren(...children, feedback);
  dialogCleanup = cleanup;
  if (!dialog.open) dialog.showModal();
}
function actions(...buttons) {
  const box = el('div', undefined, 'actions');
  box.append(...buttons);
  return box;
}
function confirmAction(title, question, done) {
  show(title, [el('p', question), actions(button('取消', () => dialog.close()), button('确定', async () => {
    await done(); dialog.close();
  }, 'primary'))]);
}
$('dialog-close').onclick = () => dialog.close();
dialog.addEventListener('close', () => { if (!dialog.open) disposeDialog(); });
dialog.addEventListener('click', e => {
  if (e.target !== dialog) return;
  const r = dialog.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dialog.close();
});
function view(id, title) {
  for (const section of ['loading','gate','space','guest']) $(section).hidden = section !== id;
  $('site-header').hidden = id !== 'space';
  document.title = id === 'space' ? title : title + ' · 局域网小助手';
}
async function api(path, body) {
  const headers = {};
  if (peer) headers['X-Peer'] = peer.id + '.' + peer.secret;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch('/api/' + path, {method: body === undefined ? 'GET' : 'POST', headers, body: JSON.stringify(body), cache:'no-store'});
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error || '内容已更新'), {status: res.status, data});
  return data;
}
async function copyValue(text) {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return; } catch {}
  }
  const active = document.activeElement;
  const helper = el('textarea', undefined, 'clipboard-helper');
  helper.value = text;
  (dialog.open ? $('dialog-body') : document.body).append(helper);
  helper.select();
  const ok = document.execCommand('copy');
  helper.remove();
  active?.focus({preventScroll:true});
  if (!ok) throw new Error('请选中文本后使用系统复制');
}
function shareDialog(title, url, description, ...extraActions) {
  const canvas = el('canvas', undefined, 'qr');
  canvas.setAttribute('aria-label', '连接二维码');
  const qr = window.qrcode(0,'M');
  qr.addData(url); qr.make();
  const size = qr.getModuleCount();
  canvas.width = canvas.height = (size + 8) * 5;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0,0,canvas.width,canvas.height);
  ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--teal-ink').trim();
  for (let r=0;r<size;r++) for (let c=0;c<size;c++) if (qr.isDark(r,c)) ctx.fillRect((c+4)*5,(r+4)*5,5,5);
  const field = el('input', undefined, 'field share-url');
  field.readOnly = true; field.value = url;
  field.setAttribute('aria-label', '连接链接');
  field.onclick = () => field.select();
  show(title,[el('p', description),canvas,field,actions(...extraActions,button('复制链接',async () => {
    await copyValue(url); toast('已复制链接');
  }, 'primary'))]);
}
async function nameDialog() {
  const input = el('input', undefined, 'field');
  input.maxLength = 32; input.value = deviceName; input.setAttribute('aria-label','设备名称');
  async function save() {
    const name = input.value.trim();
    if (!name) return toast('请输入设备名称');
    await api('rename',{name});
    deviceName = name; localStorage.setItem('deviceName',name);
    dialog.close();
  }
  show('设备名称',[el('p','其他设备会在文件和共享列表中看到这个名称。'),input,actions(button('保存',save,'primary'))]);
  input.onkeydown = e => { if (e.key === 'Enter') run(save)(); };
  input.select();
}
function devicesDialog() {
  const list = el('div', undefined, 'dialog-list');
  list.id = 'device-list';
  show('在线设备',[list,actions(button('修改本机名称',nameDialog),button('连接其他设备',connectDialog,'primary'))]);
  renderDevices();
}
function renderDevices() {
  const list = $('device-list');
  if (!list) return;
  list.replaceChildren(...state.peers.map(p => {
    const row = el('div', undefined, 'list-row');
    row.append(el('span',undefined,'online-dot'),el('span',p.name,'grow'),el('small',p.id === peer?.id ? '本机' : '已连接','muted'));
    return row;
  }));
}
function connectDialog() {
  shareDialog('扫码连接',info.link,'手机、平板或电脑连入同一局域网后，扫码或打开下方链接即可共享此空间的内容。',button('在线设备',devicesDialog));
}
async function inboxDialog() {
  const records = await api('inboxes');
  const input = el('input', undefined, 'field');
  input.placeholder = '收件箱名称'; input.maxLength = 60; input.setAttribute('aria-label','收件箱名称');
  const list = el('div', undefined, 'dialog-list');
  for (const record of records) {
    const row = el('div', undefined, 'list-row');
    const url = info.base + '/receive#r=' + record.token;
    row.append(el('span',record.name,'grow'), button('收件码',() => shareDialog(record.name,url,'将收件码发给同一局域网的人。对方可以投递文件，收到的文件会显示在文件列表中。'),'inline-btn'),
      button('停用',() => confirmAction('停用收件链接','停用后，对方将无法继续通过这个链接投递文件。',() => api('inboxes/remove',{id:record.id})),'inline-btn danger'));
    list.append(row);
  }
  show('管理收件',[el('p','创建收件链接，让同一局域网内的人向你投递文件。持有收件链接的人只能上传。'),list,input,
    actions(button('创建收件链接',async () => {
      await api('inboxes/add',{name:input.value.trim() || '文件收件箱'});
      await inboxDialog();
    },'primary'))]);
}
document.querySelectorAll('[data-action]').forEach(b => {
  b.onclick = run(({connect:connectDialog,inbox:inboxDialog})[b.dataset.action]);
});

let known = null, competing = null, deferred = null, saving = false, saveTimer;
function count() {
  $('count').textContent = String(Array.from(editor.value).length);
}
function applyNote(n) {
  if (!n || (known && n.rev <= known.rev)) return;
  if (saving) {
    if (!deferred || deferred.rev < n.rev) deferred = n;
    return;
  }
  if (!known || editor.value === known.body || editor.value === n.body) {
    known = n; competing = null;
    if (editor.value !== n.body) editor.value = n.body;
    count(); $('conflict').hidden = true; $('save-state').textContent = '';
  } else {
    competing = n; $('conflict').hidden = false; $('save-state').textContent = '修改待合并';
  }
}
function changed() {
  count(); clearTimeout(saveTimer);
  if (Array.from(editor.value).length > 50000) {
    $('save-state').textContent = '已超出 5 万字';
    return;
  }
  if (!competing) $('save-state').textContent = '等待同步';
  saveTimer = setTimeout(save,250);
}
async function save() {
  if (saving || competing || !known || editor.value === known.body || Array.from(editor.value).length > 50000) return;
  saving = true; $('save-state').textContent = '同步中…';
  let retryDelay = 0;
  try {
    const n = await api('text',{body:editor.value,rev:known.rev});
    known = n; $('save-state').textContent = '';
  } catch (e) {
    if (e.status === 409) deferred = !deferred || deferred.rev < e.data.rev ? e.data : deferred;
    else { $('save-state').textContent = '等待重新同步'; retryDelay = 2200; }
  } finally {
    saving = false;
    if (deferred) { const n = deferred; deferred = null; applyNote(n); }
    if (!competing && editor.value !== known.body) {
      clearTimeout(saveTimer); saveTimer = setTimeout(save,retryDelay || 120);
    }
  }
}
editor.oninput = changed;
$('keep').onclick = () => { known = competing; competing = null; $('conflict').hidden = true; changed(); };
$('accept').onclick = () => {
  if (!competing) return;
  known = competing; competing = null; editor.value = known.body;
  $('conflict').hidden = true; $('save-state').textContent = ''; count();
};
function toggleExpanded() {
  const expanded = $('text-module').classList.toggle('expanded');
  document.body.classList.toggle('has-expanded',expanded);
  $('full').textContent = expanded ? '退出全屏' : '全屏';
  editor.focus();
}
$('full').onclick = toggleExpanded;
document.addEventListener('keydown',e => { if (e.key === 'Escape' && !dialog.open && $('text-module').classList.contains('expanded')) toggleExpanded(); });
$('copy').onclick = run(async () => { await copyValue(editor.value); toast('文本已复制'); });
function insertText(text,start,end) {
  editor.setRangeText(text,start,end,'end'); editor.focus(); changed();
}
$('paste').onclick = run(async () => {
  const start = editor.selectionStart, end = editor.selectionEnd;
  if (navigator.clipboard?.readText) {
    try { const text = await navigator.clipboard.readText(); insertText(text,start,end); return; } catch {}
  }
  const box = el('textarea'); box.setAttribute('aria-label','待粘贴文本');
  show('粘贴文本',[el('p','请在下方长按粘贴，或使用 Ctrl / ⌘ + V。'),box,actions(button('插入文本',() => {
    dialog.close(); insertText(box.value,start,end);
  },'primary'))]); box.focus();
});
$('clear-text').onclick = () => { if (editor.value) confirmAction('清空共享文本','清空后，所有已连接设备都会同步此修改。',() => { editor.value = ''; changed(); }); };
$('wrap').checked = localStorage.getItem('wrap') !== 'off';
function setWrap() { editor.wrap = $('wrap').checked ? 'soft' : 'off'; }
$('wrap').onchange = () => { setWrap(); localStorage.setItem('wrap',editor.wrap); }; setWrap();

function size(bytes) {
  const units = ['B','KB','MB','GB'];
  let n=bytes, i=0;
  while (n>=1024 && i<units.length-1) { n/=1024; i++; }
  return (i && n<10 ? n.toFixed(1) : Math.round(n)) + ' ' + units[i];
}
function renderFiles() {
  const files = state.files;
  $('file-empty').hidden = files.length > 0;
  $('clear-files').disabled = !files.length;
  $('download-all').setAttribute('aria-disabled', String(!files.length));
  $('files').replaceChildren(...files.map(f => {
    const row = el('li');
    const link = el('a', f.name, 'file-name');
    link.href = '/download/' + encodeURIComponent(f.id);
    link.download = f.name.split('/').pop();
    link.title = f.source ? '下载 ' + f.name + '（来源：' + f.source + '）' : '下载 ' + f.name;

    const remove = button('', () => confirmAction('移除文件', '从互传空间移除「' + f.name + '」？',
      () => api('files/remove', {ids:[f.id]})), 'file-remove');
    remove.title = '移除 ' + f.name;
    remove.setAttribute('aria-label', remove.title);
    remove.append($('file-trash-icon').content.cloneNode(true));
    row.append(link, el('span', size(f.size), 'file-size'), remove);
    return row;
  }));
}
$('download-all').onclick = e => {
  if (!state.files.length) {
    e.preventDefault(); toast('还没有文件'); return;
  }
  if (info.bulkDownload) return;
  // Servers started before the unified list can still serve their existing ZIP routes.
  const groups = [...new Set(state.files.map(file => file.area))];
  const archiveUrl = group => '/download/all?area=' + encodeURIComponent(group);
  if (groups.length === 1) { e.currentTarget.href = archiveUrl(groups[0]); return; }
  e.preventDefault();
  const links = groups.map((group,index) => {
    const count = state.files.filter(file => file.area === group).length;
    const link = el('a','下载第 ' + (index + 1) + ' 份 ZIP（' + count + ' 个文件）','secondary');
    link.href = archiveUrl(group); link.download = '';
    return link;
  });
  show('下载所有文件',[el('p','本次下载包含两份 ZIP 文件。'),actions(...links)]);
};
$('clear-files').onclick = () => {
  const ids = state.files.map(f => f.id);
  if (!ids.length) return toast('当前空间还没有文件');
  confirmAction('清空文件', '移除文件列表中的全部 ' + ids.length + ' 个文件？', () => api('files/remove',{ids}));
};

async function readEntry(entry, prefix='') {
  if (entry.isFile) {
    const file = await new Promise((ok,fail) => entry.file(ok,fail));
    return [{file, name:prefix + file.name}];
  }
  const reader = entry.createReader(), result = [];
  while (true) {
    const batch = await new Promise((ok,fail) => reader.readEntries(ok,fail));
    if (!batch.length) break;
    for (const child of batch) result.push(...await readEntry(child,prefix + entry.name + '/'));
  }
  return result;
}
const MIME_EXT = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif',
  'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/bmp': 'bmp',
  'application/pdf': 'pdf', 'application/zip': 'zip'
};
function clipboardFileName(type, index) {
  const ext = MIME_EXT[type] || type.split('/')[1]?.split('+')[0]?.replace(/[^a-z0-9]/gi, '') || 'bin';
  const now = new Date();
  const stamp = [now.getHours(), now.getMinutes(), now.getSeconds()].map(n => String(n).padStart(2, '0')).join('');
  return (type.startsWith('image/') ? '粘贴图片-' : '粘贴文件-') + stamp + (index ? '-' + (index + 1) : '') + '.' + ext;
}
async function extractTransferItems(transfer) {
  if (!transfer) return [];
  const entries = [...(transfer.items || [])].map(i => i.webkitGetAsEntry?.()).filter(Boolean);
  if (entries.length) return (await Promise.all(entries.map(entry => readEntry(entry)))).flat();
  const files = [...(transfer.files || [])];
  if (!files.length && transfer.items) {
    for (const item of transfer.items) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  return files.map((file, i) => ({file, name: file.name || ('粘贴文件-' + (i + 1))}));
}
async function readClipboardFiles() {
  if (!navigator.clipboard?.read) return [];
  const clipItems = await navigator.clipboard.read();
  const result = [];
  for (const item of clipItems) {
    const fileType = item.types.find(t => !t.startsWith('text/'));
    if (!fileType) continue;
    const blob = await item.getType(fileType);
    const name = clipboardFileName(fileType, result.length);
    result.push({file: new File([blob], name, {type: fileType}), name});
  }
  return result;
}
function openPasteFileDialog() {
  const box = el('div', undefined, 'paste-box');
  box.contentEditable = 'true';
  box.setAttribute('role', 'textbox');
  box.setAttribute('aria-label', '粘贴文件区域');
  box.dataset.placeholder = '点击此处后按 Ctrl / ⌘ + V，或长按选择“粘贴”';
  box.oninput = () => { box.textContent = ''; };
  const onPaste = run(async e => {
    e.preventDefault();
    const items = await extractTransferItems(e.clipboardData);
    if (!items.length) return toast('剪贴板中没有可粘贴的文件或图片');
    dialog.close();
    await uploadBatch(items);
  });
  dialog.addEventListener('paste', onPaste);
  show('粘贴文件', [el('p', '请直接按 Ctrl / ⌘ + V，或在下方区域长按粘贴剪贴板中的文件或截图。'), box], () => {
    dialog.removeEventListener('paste', onPaste);
  });
  box.focus();
}
function dragArea(zone) {
  for (const type of ['dragover','dragenter']) zone.addEventListener(type,e => { e.preventDefault(); zone.classList.add('dragging'); });
  zone.addEventListener('dragleave',e => { if (!zone.contains(e.relatedTarget)) zone.classList.remove('dragging'); });
  zone.addEventListener('drop', e => {
    e.preventDefault(); zone.classList.remove('dragging');
    run(async () => { await uploadBatch(await extractTransferItems(e.dataTransfer)); })();
  });
}
dragArea($('file-drop')); dragArea($('guest-drop'));
function pick() { $('picker').click(); }
for (const id of ['add-file','file-empty','guest-drop']) $(id).onclick = pick;
$('paste-file').onclick = run(async () => {
  try {
    const items = await readClipboardFiles();
    if (items.length) return await uploadBatch(items);
  } catch {}
  openPasteFileDialog();
});
document.addEventListener('paste', e => {
  if (dialog.open || ($('space').hidden && $('guest').hidden)) return;
  if (e.target?.closest?.('input,textarea,[contenteditable]')) return;
  const hasFile = [...(e.clipboardData?.items || [])].some(i => i.kind === 'file') || (e.clipboardData?.files?.length > 0);
  if (!hasFile) return;
  e.preventDefault();
  run(async () => { await uploadBatch(await extractTransferItems(e.clipboardData)); })();
});
$('picker').onchange = () => {
  const items = [...$('picker').files].map(file => ({file,name:file.webkitRelativePath || file.name}));
  $('picker').value = '';
  run(uploadBatch)(items);
};
function uploadOne(item,progress,cancel) {
  return new Promise((resolve,reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST','/api/upload');
    xhr.responseType = 'json';
    xhr.setRequestHeader('X-File-Name',encodeURIComponent(item.name));
    if (guestToken) xhr.setRequestHeader('X-Inbox',guestToken);
    else {
      xhr.setRequestHeader('X-Area','offline');
      xhr.setRequestHeader('X-Peer',peer.id + '.' + peer.secret);
    }
    xhr.upload.onprogress = e => { if (e.lengthComputable) progress.value = e.total ? e.loaded/e.total : 1; };
    cancel.onclick = () => xhr.abort();
    xhr.onerror = () => reject(new Error('网络中断，请重试'));
    xhr.onabort = () => reject(new Error('上传已取消'));
    xhr.onload = () => {
      if (xhr.status === 201) return resolve();
      reject(new Error(xhr.response?.error || '上传失败'));
    };
    xhr.send(item.file);
  });
}
async function uploadBatch(items) {
  const parent = $(guestToken ? 'guest-progress' : 'upload-progress');
  if (!items.length) return toast('没有可添加的文件');
  for (const item of items) {
    const row = el('div',undefined,'progress-row');
    const progress = el('progress'); progress.max = 1; progress.value = 0;
    const cancel = el('button','取消','inline-btn');
    row.append(el('span',item.name,'grow'),progress,cancel); parent.append(row);
    try {
      await uploadOne(item,progress,cancel);
      if (guestToken) $('guest-sent').prepend(el('li','已发送 · ' + item.name));
      row.remove();
    } catch (e) {
      row.replaceChildren(el('span',item.name + '：' + e.message,'grow'),button('重试',() => {
        row.remove(); return uploadBatch([item]);
      },'inline-btn'),button('关闭',() => row.remove(),'inline-btn'));
    }
  }
}

async function refresh() {
  if (refreshing) { refreshAgain = true; return; }
  refreshing = true;
  try {
    do {
      refreshAgain = false;
      state = await api('state');
      applyNote(state.note); renderFiles(); renderDevices();
      media?.render(state.shares,state.peers);
    } while (refreshAgain);
  } finally { refreshing = false; }
}
function attachEvents() {
  events?.close();
  events = new EventSource('/api/events?ticket=' + encodeURIComponent(peer.id + '.' + peer.secret));
  events.onopen = () => {
    $('network').hidden = true; run(refresh)();
    if (known && known.body !== editor.value) changed();
  };
  events.addEventListener('refresh',run(refresh));
  events.addEventListener('note',e => applyNote(JSON.parse(e.data)));
  events.addEventListener('signal',e => run(media.signal)(JSON.parse(e.data)));
  events.onerror = () => {
    events.close(); $('network').hidden = false;
    clearTimeout(reconnectTimer); reconnectTimer = setTimeout(reconnect,1200);
  };
}
async function reconnect() {
  try {
    try { await api('peer/renew',{}); }
    catch (e) {
      if (e.status !== 410) throw e;
      media.reset();
      peer = await api('peer',{name:deviceName});
    }
    attachEvents();
  } catch { reconnectTimer = setTimeout(reconnect,2200); }
}
async function openSpace() {
  info = await api('info');
  peer = await api('peer',{name:deviceName});
  media = createMedia({api,el,button,show,actions,toast,confirmAction,dialog,me:() => peer.id,ticket:() => peer.id + '.' + peer.secret,run});
  await refresh(); attachEvents(); view('space','局域网小助手');
}
$('join-form').onsubmit = run(async e => {
  let url;
  try { url = new URL($('join-link').value.trim()); } catch { throw new Error('请粘贴完整的空间连接链接'); }
  const key = new URLSearchParams(url.hash.slice(1)).get('k');
  if (!key) throw new Error('链接中缺少空间连接码');
  await api('join',{key}); await openSpace();
});
// Cancel native submission synchronously before the async handler runs.
$('join-form').addEventListener('submit', e => e.preventDefault());
window.addEventListener('beforeunload',e => {
  if (known && editor.value !== known.body) { e.preventDefault(); e.returnValue = ''; }
});
async function boot() {
  if (location.pathname === '/receive') {
    guestToken = fragment.get('r') || sessionStorage.getItem('inboxToken') || '';
    const data = await api('inbox/check',{token:guestToken});
    sessionStorage.setItem('inboxToken',guestToken); history.replaceState(null,'','/receive');
    $('guest-name').textContent = data.name; view('guest','投递文件');return;
  }
  if (fragment.has('k')) history.replaceState(null,'','/');
  await openSpace();
}
boot().catch(e => {
  $('loading').replaceChildren(el('p',e.message || '连接失败'),button('重新连接',() => location.reload()));
});
