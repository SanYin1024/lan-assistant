#!/usr/bin/env python3
"""局域网互传服务。仅使用 Python 标准库。"""
import argparse
import contextlib
import hmac
import ipaddress
import json
import mimetypes
import os
from pathlib import Path
import queue
import re
import secrets
import shutil
import socket
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import webbrowser
import zipfile
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, unquote, urlsplit

ROOT = Path(__file__).resolve().parent
PUBLIC = ROOT / 'public'
LOCK = threading.RLock()
PEERS = {}
SHARES = {}
RELAYS = {}
MEDIA_TYPES = {"video/webm;codecs=vp8,opus", "video/webm;codecs=vp8", "video/webm", "video/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/mp4"}
MAX_TEXT = 50000
LIMIT = 20 * 1024 ** 3
RESERVED = 0
STOP = object()


class Problem(Exception):
    def __init__(self, code, message):
        self.code, self.message = code, message


def uid():
    return uuid.uuid4().hex


def addresses():
    ips = []
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(('192.0.2.1', 9))
            ips.append(sock.getsockname()[0])
    except OSError:
        pass
    with contextlib.suppress(OSError):
        ips.extend(socket.gethostbyname_ex(socket.gethostname())[2])
    if sys.platform == 'darwin':
        with contextlib.suppress(OSError):
            data = subprocess.run(['/sbin/ifconfig'], capture_output=True, text=True).stdout
            ips.extend(re.findall(r'\binet (\d+\.\d+\.\d+\.\d+)', data))
    networks = [ipaddress.ip_network(net) for net in ('192.168.0.0/16', '10.0.0.0/8', '172.16.0.0/12', '169.254.0.0/16')]
    return list(dict.fromkeys(ip for ip in ips if any(ipaddress.ip_address(ip) in net for net in networks)))


def init_store(directory):
    global DB, BLOBS, TMP, SPACE_KEY, GUARD
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    GUARD = sqlite3.connect(directory / 'instance.lock', timeout=0)
    try:
        GUARD.execute('BEGIN EXCLUSIVE')
    except sqlite3.OperationalError:
        sys.exit('这个数据目录已由另一服务使用。请打开已有服务，或用 --data 指定独立目录。')
    BLOBS, TMP = directory / 'files', directory / 'partial'
    BLOBS.mkdir(exist_ok=True)
    TMP.mkdir(exist_ok=True)
    DB = sqlite3.connect(directory / 'space.sqlite3', check_same_thread=False, isolation_level=None)
    DB.row_factory = sqlite3.Row
    DB.executescript("""
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS note (id INTEGER PRIMARY KEY, body TEXT, rev INTEGER);
      INSERT OR IGNORE INTO note VALUES (1,'',0);
      CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, name TEXT, size INTEGER,
        area TEXT, owner TEXT, source TEXT, created REAL);
      CREATE TABLE IF NOT EXISTS inboxes (id TEXT PRIMARY KEY, name TEXT, token TEXT, created REAL);
    """)
    DB.execute("INSERT OR IGNORE INTO settings VALUES ('key',?)", (secrets.token_urlsafe(24),))
    SPACE_KEY = DB.execute("SELECT value FROM settings WHERE key='key'").fetchone()[0]
    known = {row[0] for row in DB.execute('SELECT id FROM files')}
    for item in BLOBS.iterdir():
        if item.is_file() and item.name not in known:
            item.unlink()
    for item in TMP.iterdir():
        if item.is_dir():
            shutil.rmtree(item)
        else:
            item.unlink()


def note():
    return dict(DB.execute('SELECT body,rev FROM note WHERE id=1').fetchone())


def snapshot():
    return dict(files=[dict(r) for r in DB.execute('SELECT id,name,size,area,source,created FROM files ORDER BY created DESC')],
                peers=[dict(id=k, name=v['name']) for k, v in PEERS.items() if v['queue'] is not None],
                shares=list(SHARES.values()), note=note())


def send(peer, kind, data=None):
    channel = peer.get('queue')
    if channel is None:
        return
    try:
        channel.put_nowait((kind, data))
    except queue.Full:
        # A reconnect obtains a fresh complete snapshot.
        while not channel.empty():
            with contextlib.suppress(queue.Empty):
                channel.get_nowait()
        channel.put_nowait(STOP)


def broadcast(kind='refresh', data=None):
    for peer in PEERS.values():
        send(peer, kind, data)


def remove_files(rows):
    ids = [(row['id'],) for row in rows]
    DB.executemany('DELETE FROM files WHERE id=?', ids)
    for (file_id,) in ids:
        with contextlib.suppress(OSError):
            (BLOBS / file_id).unlink()


def close_relay(session):
    relay = RELAYS.pop(session, None)
    if relay:
        while not relay['chunks'].empty():
            with contextlib.suppress(queue.Empty):
                relay['chunks'].get_nowait()
        relay['chunks'].put_nowait(STOP)


def expire():
    while True:
        time.sleep(4)
        with LOCK:
            gone = [k for k, v in PEERS.items() if v['queue'] is None and time.monotonic() - v['last'] > 25]
            for k in gone:
                del PEERS[k]
                for share in list(SHARES.values()):
                    if share['owner'] == k:
                        del SHARES[share['id']]
            for session, relay in list(RELAYS.items()):
                if (relay['share'] not in SHARES or relay['viewer'] in gone or relay['owner'] in gone
                        or time.monotonic() - relay['last'] > 40):
                    close_relay(session)
            if gone:
                broadcast()


def clean_name(raw):
    parts = []
    for part in str(raw).replace('\\', '/').split('/'):
        part = re.sub(r'[\x00-\x1f\x7f<>:"|?*]', '_', part).strip().strip('.')
        if part:
            parts.append(part[:180])
    return '/'.join(parts[-32:]) or '未命名文件'


def zip_names(rows):
    used = set()
    for row in rows:
        name = row['name']
        candidate, number = name, 2
        stem, ext = os.path.splitext(name)
        while candidate.casefold() in used:
            candidate = f'{stem} ({number}){ext}'
            number += 1
        used.add(candidate.casefold())
        yield row['id'], candidate


class Handler(BaseHTTPRequestHandler):
    server_version = 'LanSpace/1'
    timeout = 30
    def log_message(self, *_):
        pass

    def respond(self, status, body=b'', mime='application/json; charset=utf-8', headers=None):
        self.send_response(status)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(len(body)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
        super().end_headers()

    def result(self, obj, status=200, headers=None):
        self.respond(status, json.dumps(obj, ensure_ascii=False).encode(), headers=headers)

    def read_json(self):
        n = self.length(1024 * 1024)
        if self.headers.get_content_type() != 'application/json':
            raise Problem(415, '需要 JSON 请求')
        try:
            obj = json.loads(self.rfile.read(n))
        except (ValueError, UnicodeError):
            raise Problem(400, '请求格式无效')
        if not isinstance(obj, dict):
            raise Problem(400, '请求格式无效')
        return obj

    def length(self, limit):
        v = self.headers.get('Content-Length', '')
        if not re.fullmatch(r'[0-9]{1,18}', v):
            raise Problem(411, '请求缺少文件长度')
        if int(v) > limit:
            raise Problem(413, '超过空间容量限制')
        return int(v)

    def local_owner(self):
        return self.hostname in ('localhost','127.0.0.1') and ipaddress.ip_address(self.client_address[0]).is_loopback

    def authorized(self):
        return True

    def require_space(self):
        return

    def lan_base(self):
        host = LAN_HOST or (self.hostname if self.hostname not in ('localhost', '127.0.0.1', '::1') else (addresses() or ['127.0.0.1'])[0])
        if ':' in host and not host.startswith('['):
            host = f'[{host}]'
        return f'{SCHEME}://{host}:{self.server.server_port}'

    def dispatch(self, method):
        try:
            self.path_only = urlsplit(self.path).path
            self.args = parse_qs(urlsplit(self.path).query)
            host = self.headers.get('Host', '')
            self.hostname = urlsplit('//' + host).hostname
            if not self.hostname:
                raise Problem(400, '请求缺少 Host 头')
            origin = self.headers.get('Origin')
            if method == 'POST' and origin and origin != f'{SCHEME}://{host}':
                raise Problem(403, '请求来源无效')
            if method == 'GET':
                self.get()
            else:
                self.post()
        except Problem as e:
            self.result({'error': e.message}, e.code)
        except (ConnectionResetError, BrokenPipeError, TimeoutError):
            pass
        except Exception as e:
            print('服务错误', type(e).__name__, str(e), file=sys.stderr, flush=True)
            with contextlib.suppress(OSError):
                self.result({'error': '服务处理失败，请检查磁盘空间后重试'}, 500)

    def do_GET(self):
        self.dispatch('GET')

    def do_POST(self):
        self.dispatch('POST')

    def get(self):
        path = self.path_only
        if path == '/api/status':
            return self.result({'joined': self.authorized(), 'host': self.local_owner()})
        if path.startswith(('/api/', '/download/')):
            self.require_space()
            if path.startswith('/api/live/'):
                return self.live(path.rsplit('/',1)[1])
            if path == '/api/events':
                return self.events()
            if path == '/api/info':
                base = self.lan_base()
                return self.result({'link': base + '/', 'base': base, 'bulkDownload': True})
            with LOCK:
                if path == '/api/state':
                    return self.result(snapshot())
                if path == '/api/inboxes':
                    return self.result([dict(r) for r in DB.execute('SELECT * FROM inboxes ORDER BY created DESC')])
            if path.startswith('/download/'):
                return self.download(path.rsplit('/',1)[-1])
            raise Problem(404, '地址不存在')
        name = 'index.html' if path in ('/', '/receive') else path.lstrip('/')
        if name not in ('index.html','style.css','app.js','media.js','relay.js','vendor/qrcode.js','logo.png','boat.png'):
            raise Problem(404, '地址不存在')
        file = PUBLIC / name
        self.respond(200, file.read_bytes(), mimetypes.guess_type(name)[0] or 'application/octet-stream')

    def post(self):
        path = self.path_only
        if path == '/api/join':
            return self.result({})
        if path.startswith('/api/chunk/'):
            self.require_space()
            return self.chunk(path.rsplit('/',1)[1])
        if path == '/api/upload':
            return self.upload()
        if path == '/api/inbox/check':
            payload = self.read_json()
            with LOCK:
                found = self.inbox(payload.get('token'))
                return self.result({'name': found['name']})
        self.require_space()
        d = self.read_json()
        with LOCK:
            if path == '/api/peer':
                key = uid()
                name = str(d.get('name') or '浏览器')[:32]
                PEERS[key] = dict(name=name, queue=None, last=time.monotonic(), secret=uid())
                return self.result(dict(id=key, secret=PEERS[key]['secret']))
            if path == '/api/text':
                current = note()
                if d.get('rev') != current['rev']:
                    return self.result(current, 409)
                body = d.get('body')
                if not isinstance(body, str) or len(body) > MAX_TEXT:
                    raise Problem(400, '文本最多支持 5 万个字符')
                DB.execute('UPDATE note SET body=?,rev=rev+1 WHERE id=1',(body,))
                current = note()
                broadcast('note', current)
                return self.result(current)
            if path == '/api/files/remove':
                ids = d.get('ids')
                if not isinstance(ids, list) or not all(isinstance(v,str) for v in ids):
                    raise Problem(400, '文件列表无效')
                remove_files([{'id': v} for v in ids if re.fullmatch('[a-f0-9]{32}', v)])
            elif path == '/api/inboxes/add':
                name = str(d.get('name') or '文件收件箱').strip()[:60]
                DB.execute('INSERT INTO inboxes VALUES (?,?,?,?)',(uid(), name or '文件收件箱', secrets.token_urlsafe(24), time.time()))
            elif path == '/api/inboxes/remove':
                DB.execute('DELETE FROM inboxes WHERE id=?',(d.get('id'),))
            else:
                key, peer = self.peer()
                if path == '/api/peer/renew':
                    peer['last'] = time.monotonic()
                    return self.result({})
                if path == '/api/rename':
                    peer['name'] = str(d.get('name') or '浏览器')[:32]
                elif path == '/api/shares/add':
                    kind = d.get('kind')
                    if kind not in ('screen','video','audio'):
                        raise Problem(400, '无效的共享类型')
                    sid = uid()
                    SHARES[sid] = dict(id=sid, owner=key, kind=kind, name=peer['name'])
                    broadcast()
                    return self.result({'id': sid})
                elif path == '/api/shares/remove':
                    for sid in d.get('ids',[]):
                        SHARES.pop(sid, None)
                elif path == '/api/signal':
                    dest = PEERS.get(d.get('to'))
                    share = SHARES.get(d.get('share'))
                    if not dest or dest['queue'] is None or not share:
                        raise Problem(410, '共享设备已离开')
                    if share['owner'] not in (key,d.get('to')) or d.get('type') not in ('watch','offer','answer','ice','bye','relay','relay-ready','relay-error'):
                        raise Problem(400, '无效的连接请求')
                    session = d.get('session')
                    if not isinstance(session,str) or not re.fullmatch('[0-9a-f]{32}',session):
                        raise Problem(400, '连接编号无效')
                    msg = d['type']
                    if msg in ('watch','answer','relay') and d.get('to') != share['owner']:
                        raise Problem(403, '连接方向无效')
                    if msg in ('offer','relay-ready','relay-error') and key != share['owner']:
                        raise Problem(403, '连接方向无效')
                    relay = RELAYS.get(session)
                    if relay and (set((key,d.get('to'))) != {relay['owner'],relay['viewer']} or d['share'] != relay['share']):
                        raise Problem(403, '该连接属于其他设备')
                    if msg == 'relay':
                        if len(RELAYS) >= 24 or relay:
                            raise Problem(409, '转发通道正忙，请稍后重试')
                        RELAYS[session] = dict(share=d['share'], viewer=key, owner=share['owner'], chunks=queue.Queue(8),
                                               mime=None, last=time.monotonic())
                    elif msg == 'relay-ready':
                        if not relay or d.get('payload') not in MEDIA_TYPES:
                            raise Problem(400, '转发格式无效')
                        relay['mime'] = d['payload']
                    elif msg in ('bye','relay-error'):
                        close_relay(session)
                    send(dest, 'signal', {**d, 'from': key})
                    return self.result({})
                else:
                    raise Problem(404, '地址不存在')
            broadcast()
            self.result({})

    def peer(self, event=False):
        token = self.args.get('ticket',[''])[0] if event else self.headers.get('X-Peer','')
        key, _, secret = token.partition('.')
        peer = PEERS.get(key)
        if not peer or not hmac.compare_digest(peer['secret'].encode(), secret.encode()):
            raise Problem(410, '设备连接已过期')
        return key, peer

    def events(self):
        with LOCK:
            key, peer = self.peer(True)
            send(peer, 'replaced')
            channel = queue.Queue(maxsize=128)
            peer['queue'] = channel
            broadcast()
        try:
            self.send_response(200)
            self.send_header('Content-Type','text/event-stream')
            self.end_headers()
            self.wfile.write(b': connected\n\n')
            self.wfile.flush()
            while True:
                try:
                    item = channel.get(timeout=5)
                except queue.Empty:
                    item = ('ping',{})
                if item is STOP or item[0] == 'replaced':
                    break
                kind, data = item
                content = json.dumps(data, ensure_ascii=False, separators=(',',':'))
                self.wfile.write(f'event: {kind}\ndata: {content}\n\n'.encode())
                self.wfile.flush()
        finally:
            with LOCK:
                if peer['queue'] is channel:
                    peer.update(queue=None, last=time.monotonic())
                    broadcast()

    def inbox(self, token):
        row = DB.execute('SELECT id,name FROM inboxes WHERE token=?',(str(token or ''),)).fetchone()
        if not row:
            raise Problem(404, '收件链接已停用或无效')
        return row

    def upload(self):
        global RESERVED
        token = self.headers.get('X-Inbox')
        size = self.length(LIMIT)
        with LOCK:
            if token:
                source = self.inbox(token)['name']
                owner, area = '', 'offline'
            else:
                self.require_space()
                owner, peer = self.peer()
                source = peer['name']
                area = self.headers.get('X-Area', 'offline')
                if area not in ('online','offline'):
                    raise Problem(400, '请选择文件空间')
            used = DB.execute('SELECT COALESCE(SUM(size),0) FROM files').fetchone()[0]
            if used + RESERVED + size > LIMIT or size + RESERVED + 16 * 1024**2 > shutil.disk_usage(BLOBS).free:
                raise Problem(507, '空间剩余容量不足')
            RESERVED += size
        file_id = uid()
        temp = TMP / file_id
        self.connection.settimeout(120)
        try:
            name = clean_name(unquote(self.headers.get('X-File-Name','')))
            with temp.open('xb') as output:
                remaining = size
                while remaining:
                    block = self.rfile.read(min(remaining, 256 * 1024))
                    if not block:
                        raise Problem(400, '文件上传中断')
                    output.write(block)
                    remaining -= len(block)
            with LOCK:
                if token:
                    self.inbox(token)
                temp.replace(BLOBS / file_id)
                try:
                    DB.execute('INSERT INTO files VALUES (?,?,?,?,?,?,?)',(file_id,name,size,area,owner,source,time.time()))
                except Exception:
                    (BLOBS / file_id).unlink()
                    raise
                broadcast()
            self.result({'id': file_id}, 201)
        finally:
            temp.unlink(missing_ok=True)
            with LOCK:
                RESERVED -= size

    def chunk(self, session):
        size = self.length(4 * 1024 * 1024)
        with LOCK:
            key, _ = self.peer()
            relay = RELAYS.get(session)
            if not relay or relay['owner'] != key or relay['share'] not in SHARES:
                raise Problem(410, '观看已结束')
        block = self.rfile.read(size)
        if len(block) != size:
            raise Problem(400, '视频片段不完整')
        with LOCK:
            if RELAYS.get(session) is not relay:
                raise Problem(410, '观看已结束')
            try:
                relay['chunks'].put_nowait(block)
            except queue.Full:
                close_relay(session)
                raise Problem(409, '接收端网络过慢，请重新观看')
            relay['last'] = time.monotonic()
        self.result({})

    def live(self, session):
        with LOCK:
            key, _ = self.peer(event=True)
            relay = RELAYS.get(session)
            if not relay or relay['viewer'] != key or not relay['mime']:
                raise Problem(410, '转发通道已关闭')
        self.send_response(200)
        self.send_header('Content-Type', relay['mime'])
        self.end_headers()
        try:
            while True:
                try:
                    block = relay['chunks'].get(timeout=30)
                except queue.Empty:
                    break
                if block is STOP:
                    break
                self.wfile.write(block)
                self.wfile.flush()
        finally:
            with LOCK:
                if RELAYS.get(session) is relay:
                    close_relay(session)

    def download(self, file_id):
        if file_id == 'all':
            area = self.args.get('area',[None])[0]
            with tempfile.TemporaryDirectory(dir=TMP) as tmp:
                with LOCK:
                    if area is None:
                        rows = DB.execute('SELECT id,name FROM files ORDER BY created').fetchall()
                    else:
                        rows = DB.execute('SELECT id,name FROM files WHERE area=? ORDER BY created', (area,)).fetchall()
                    if not rows:
                        raise Problem(404, '空间里还没有文件')
                    names = list(zip_names(rows))
                    for fid, _ in names:
                        os.link(BLOBS / fid, Path(tmp) / fid)
                self.send_response(200)
                self.send_header('Content-Type','application/zip')
                self.send_header('Content-Disposition','attachment; filename="lan-files.zip"')
                self.end_headers()
                with zipfile.ZipFile(self.wfile, 'w', zipfile.ZIP_STORED, allowZip64=True) as archive:
                    for fid, name in names:
                        archive.write(Path(tmp) / fid, name)
            return
        with LOCK:
            row = DB.execute('SELECT name,size FROM files WHERE id=?',(file_id,)).fetchone()
            if not row:
                raise Problem(404, '文件已移除')
            file = (BLOBS / file_id).open('rb')
        with file:
            self.send_response(200)
            self.send_header('Content-Type','application/octet-stream')
            self.send_header('Content-Disposition',"attachment; filename*=UTF-8''" + quote(row['name'].split('/')[-1],safe=''))
            self.send_header('Content-Length',str(row['size']))
            self.end_headers()
            shutil.copyfileobj(file,self.wfile,length=256*1024)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 64


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='轻松传 · 局域网互传空间')
    parser.add_argument('--port', type=int, default=8787)
    parser.add_argument('--data', type=Path, default=ROOT / 'data')
    parser.add_argument('--bind', default='0.0.0.0')
    parser.add_argument('--host', help='二维码使用的局域网 IP 或主机名')
    parser.add_argument('--cert', help='HTTPS 证书链')
    parser.add_argument('--key', help='HTTPS 证书私钥')
    parser.add_argument('--open', action='store_true', help='打开本机浏览器')
    args = parser.parse_args()
    if bool(args.cert) != bool(args.key):
        parser.error('--cert 与 --key 需同时指定')
    SCHEME = 'https' if args.cert else 'http'
    LAN_HOST = args.host
    try:
        server = Server((args.bind, args.port), Handler)
    except OSError as e:
        sys.exit(f'启动失败，端口 {args.port} 无法使用：{e}')
    if args.cert:
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(args.cert,args.key)
        server.socket = tls.wrap_socket(server.socket,server_side=True)
    init_store(args.data)
    threading.Thread(target=expire,daemon=True).start()
    local = f'{SCHEME}://localhost:{server.server_port}'
    print(f'本机打开 {local}\n点击顶栏右侧的二维码图标，邀请同一局域网的设备。按 Ctrl+C 停止。',flush=True)
    if args.open:
        webbrowser.open(local)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
