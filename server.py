#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Iron Sea（钢铁怒海）· 联机网关（静态文件 + 房间信令 + 启动权威战斗服务）

用法：
    python server.py                # 监听 0.0.0.0:8765
    python server.py --port 9000

功能：
  1. 把本目录作为静态网站提供（index.html / js / css / lib / vendor ...）
  2. 提供极简房间信令接口（无第三方依赖）：
     - GET  /api/ping                         服务探活
     - GET  /api/rooms                        局域网房间列表
     - POST /api/rooms                        {cid,name} 创建房间 → 4 位房间码
     - POST /api/rooms/<code>/join            {cid,name} 加入房间（最多 8 人）
     - POST /api/rooms/<code>/leave           {cid} 离开房间（房主离开则解散房间）
     - POST /api/rooms/<code>/signal          {from,to,data} 转发 WebRTC 信令
     - GET  /api/rooms/<code>/poll?cid=&since=&timeout=  长轮询获取房间事件

对局拓扑（默认，v0.2 服务器权威）：
  房间列表 / 房间码 / 大厅选边仍由房主浏览器的 WebRTC 房间管理；
  但战斗开始后，全部物理/武器/毁伤/舰载机模拟运行在本机启动的 Node 权威战斗服务
  （authority.mjs，默认端口 8766，WebSocket /ws）上。所有玩家（包括房主）都用浏览器
  连接它、发送输入并接收 20Hz 快照做插值渲染 —— 房主浏览器不再参与战斗计算。
  旧版兼容模式：--no-authority 时回退为房主浏览器权威 + WebRTC P2P（仅局域网）。
"""
import argparse
import atexit
import json
import os
import random
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from urllib.parse import urlparse, parse_qs

ROOT = os.path.dirname(os.path.abspath(__file__))
ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
MAX_MEMBERS = 8
PEER_TTL = 28.0     # 玩家心跳超时（秒）：客户端长轮询期间至少每 12 秒一次请求
ROOM_TTL = 24.0     # 房主心跳超时：超时后房间自动解散
POLL_MAX = 15.0

# 权威战斗服务（本机 Node 子进程，authority.mjs）的运行状态
AUTHORITY = {'proc': None, 'port': None, 'ok': False, 'check_at': 0.0}


def authority_health(port, timeout=0.4):
    try:
        with urllib.request.urlopen('http://127.0.0.1:%d/api/health' % port, timeout=timeout) as r:
            j = json.loads(r.read().decode('utf-8'))
        return bool(j.get('ok') and j.get('service') == 'iron-sea-authority')
    except Exception:
        return False


def authority_status():
    """当前权威战斗服务是否在线（1 秒缓存）"""
    if not AUTHORITY['port']:
        return False
    now = time.time()
    if now - AUTHORITY['check_at'] < 1.0:
        return AUTHORITY['ok']
    proc = AUTHORITY['proc']
    if proc is not None and proc.poll() is not None:
        AUTHORITY['ok'] = False
    else:
        AUTHORITY['ok'] = authority_health(AUTHORITY['port'])
    AUTHORITY['check_at'] = now
    return AUTHORITY['ok']


def authority_public_url():
    """可选：反向代理 / 公网部署时用 AUTHORITY_PUBLIC_URL 指定外部可访问的权威服务地址（如 https://battle.example.com）"""
    return (os.environ.get('AUTHORITY_PUBLIC_URL') or '').strip() or None


def start_authority(port, host):
    """启动 Node 权威战斗服务（authority.mjs）；端口已有同类服务则直接复用。"""
    AUTHORITY['port'] = port
    if authority_health(port):
        print('  权威战斗服务: 端口 %d 已有 Iron Sea 权威服务在运行（复用）' % port)
        AUTHORITY['ok'] = True; AUTHORITY['check_at'] = time.time()
        return True
    node = shutil.which('node')
    script = os.path.join(ROOT, 'authority.mjs')
    if not node:
        print('  [警告] 未找到 Node.js：权威战斗服务未启动，联机将回退到旧版房主浏览器权威模式。')
        AUTHORITY['port'] = None
        return False
    if not os.path.exists(script):
        print('  [警告] 缺少 authority.mjs：权威战斗服务未启动，联机将回退到旧版模式。')
        AUTHORITY['port'] = None
        return False
    if not os.path.isdir(os.path.join(ROOT, 'node_modules', 'ws')):
        print('  [警告] 尚未安装 Node 依赖 ws：请先在项目根目录执行 npm install。权威战斗服务未启动，联机将回退到旧版模式。')
        AUTHORITY['port'] = None
        return False
    try:
        proc = subprocess.Popen([node, script, '--port', str(port), '--host', host], cwd=ROOT)
    except Exception as e:
        print('  [警告] 权威战斗服务启动失败：%s' % e)
        AUTHORITY['port'] = None
        return False
    AUTHORITY['proc'] = proc
    for _ in range(80):
        if proc.poll() is not None:
            break
        if authority_health(port):
            AUTHORITY['ok'] = True; AUTHORITY['check_at'] = time.time()
            print('  权威战斗服务: 已启动（端口 %d，战斗模拟运行在网关机器上）' % port)
            return True
        time.sleep(0.1)
    print('  [警告] 权威战斗服务未能就绪（可单独运行 node authority.mjs 排查）；联机将回退到旧版模式。')
    AUTHORITY['port'] = None
    return False


def stop_authority():
    proc = AUTHORITY.get('proc')
    if proc is not None and proc.poll() is None:
        try:
            proc.terminate(); proc.wait(timeout=3)
        except Exception:
            try: proc.kill()
            except Exception: pass


def now():
    return time.time()


class Hub:
    """线程安全的房间/信令中心"""

    def __init__(self):
        self.lock = threading.RLock()
        self.cond = threading.Condition(self.lock)
        self.rooms = {}
        self.seq = 1

    # ---------- 内部 ----------
    def _push_locked(self, room, ev):
        ev = dict(ev)
        ev['seq'] = self.seq
        self.seq += 1
        room['events'].append(ev)
        if len(room['events']) > 400:
            room['events'] = room['events'][-240:]
        self.cond.notify_all()

    def _broadcast_locked(self, room, ev):
        self._push_locked(room, ev)

    def _close_room_locked(self, room, reason='closed'):
        if room.get('closed'):
            return
        room['closed'] = True
        self._broadcast_locked(room, {'type': 'closed', 'reason': reason})
        self.rooms.pop(room['code'], None)

    def _remove_member_locked(self, room, cid):
        m = room['members'].pop(cid, None)
        if not m:
            return False
        if cid == room['host']:
            self._close_room_locked(room, 'host_left')
        else:
            self._broadcast_locked(room, {'type': 'leave', 'id': cid})
            if not room['members']:
                self.rooms.pop(room['code'], None)
        return True

    def _sweep_locked(self):
        t = now()
        for code in list(self.rooms.keys()):
            room = self.rooms.get(code)
            if not room:
                continue
            host = room['members'].get(room['host'])
            if (not host) or (t - host['last'] > ROOM_TTL):
                self._close_room_locked(room, 'host_timeout')
                continue
            for cid in list(room['members'].keys()):
                if cid == room['host']:
                    continue
                if t - room['members'][cid]['last'] > PEER_TTL:
                    self._remove_member_locked(room, cid)

    def _last_seq(self):
        return self.seq - 1

    # ---------- 房间操作 ----------
    def list_rooms(self):
        with self.lock:
            self._sweep_locked()
            out = []
            for room in self.rooms.values():
                host = room['members'].get(room['host'])
                out.append({
                    'code': room['code'],
                    'host': host['name'] if host else '房主',
                    'count': len(room['members']),
                    'max': MAX_MEMBERS,
                    'created': int(room['created']),
                })
            out.sort(key=lambda r: -r['created'])
            return {'ok': True, 'rooms': out}

    def create_room(self, cid, name):
        with self.lock:
            self._sweep_locked()
            if not cid or not name:
                return {'ok': False, 'error': '缺少昵称'}
            # 同一 cid 之前残留的房间先清理
            for r in list(self.rooms.values()):
                if r['host'] == cid:
                    self._close_room_locked(r, 'replaced')
            code = ''
            for _ in range(200):
                c = ''.join(random.choice(ROOM_CHARS) for _ in range(4))
                if c not in self.rooms:
                    code = c
                    break
            if not code:
                return {'ok': False, 'error': '房间已满，请稍后再试'}
            t = now()
            room = {
                'code': code, 'host': cid, 'created': t, 'events': [], 'closed': False,
                'members': {cid: {'id': cid, 'name': name[:16], 'host': True, 'last': t}},
            }
            self.rooms[code] = room
            return {'ok': True, 'code': code, 'seq': self._last_seq(), 'host': {'id': cid, 'name': name[:16]}}

    def join_room(self, code, cid, name):
        code = (code or '').strip().upper()
        with self.lock:
            self._sweep_locked()
            room = self.rooms.get(code)
            if not room or room.get('closed'):
                return {'ok': False, 'error': '房间不存在或已关闭'}
            if not cid or not name:
                return {'ok': False, 'error': '缺少昵称'}
            if cid == room['host']:
                return {'ok': False, 'error': '房主无需加入自己的房间'}
            if cid not in room['members'] and len(room['members']) >= MAX_MEMBERS:
                return {'ok': False, 'error': '房间已满（最多 %d 人）' % MAX_MEMBERS}
            t = now()
            is_new = cid not in room['members']
            room['members'][cid] = {'id': cid, 'name': name[:16], 'host': False, 'last': t}
            if is_new:
                self._push_locked(room, {'type': 'join', 'peer': {'id': cid, 'name': name[:16]}, 'to': room['host']})
            host = room['members'].get(room['host'])
            return {
                'ok': True, 'code': code, 'seq': self._last_seq(),
                'host': {'id': host['id'], 'name': host['name']},
                'count': len(room['members']), 'max': MAX_MEMBERS,
            }

    def leave_room(self, code, cid):
        code = (code or '').strip().upper()
        with self.lock:
            room = self.rooms.get(code)
            if not room:
                return {'ok': True}
            removed = self._remove_member_locked(room, cid)
            return {'ok': True, 'removed': removed}

    def signal(self, code, frm, to, data):
        code = (code or '').strip().upper()
        with self.lock:
            self._sweep_locked()
            room = self.rooms.get(code)
            if not room or room.get('closed'):
                return {'ok': False, 'error': '房间不存在或已关闭'}
            if frm not in room['members']:
                return {'ok': False, 'error': '你已不在房间中'}
            if to not in room['members']:
                return {'ok': False, 'error': '对方已离开房间'}
            t = now()
            room['members'][frm]['last'] = t
            self._push_locked(room, {'type': 'sig', 'from': frm, 'to': to, 'data': data})
            return {'ok': True}

    def poll(self, code, cid, since, timeout):
        code = (code or '').strip().upper()
        timeout = max(0.0, min(POLL_MAX, float(timeout or 0)))
        with self.cond:
            room = self.rooms.get(code)
            if not room or room.get('closed'):
                return {'ok': True, 'closed': True, 'events': [], 'seq': since}
            if cid not in room['members']:
                return {'ok': False, 'error': 'not_in_room'}
            room['members'][cid]['last'] = now()
            deadline = now() + timeout
            while True:
                room = self.rooms.get(code)
                if not room or room.get('closed'):
                    return {'ok': True, 'closed': True, 'events': [], 'seq': self._last_seq()}
                if cid not in room['members']:
                    return {'ok': False, 'error': 'not_in_room'}
                evs = [e for e in room['events']
                       if e['seq'] > since and (e.get('to') is None or e.get('to') == cid)]
                if evs:
                    room['members'][cid]['last'] = now()
                    return {'ok': True, 'events': evs, 'seq': self._last_seq()}
                rem = deadline - now()
                if rem <= 0:
                    room['members'][cid]['last'] = now()
                    return {'ok': True, 'events': [], 'seq': max(since, self._last_seq()), 'timeout': True}
                # 每 0.5~1 秒醒来一次，刷新心跳并处理房间变化
                self.cond.wait(timeout=min(rem, 1.0))
                room = self.rooms.get(code)
                if room and cid in room['members']:
                    room['members'][cid]['last'] = now()


HUB = Hub()


# 静态文件 MIME（Windows 注册表有时会把 .js 识别成 text/plain，必须显式指定）
MIME = {
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.wasm': 'application/wasm',
    '.txt': 'text/plain; charset=utf-8',
}


class Handler(SimpleHTTPRequestHandler):
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, **MIME}
    protocol_version = 'HTTP/1.1'

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def log_message(self, fmt, *args):
        # 对局期间轮询较频繁，只打印 API 错误与静态 404
        msg = fmt % args
        if ' 404 ' in msg or ' 500 ' in msg or msg.startswith('API-ERR'):
            sys.stderr.write('[server] %s\n' % msg)

    def log_request(self, code='-', size='-'):
        # 只记录关键访问（谁打开了页面 / 谁探活 / 谁建房或加入），方便排查“客户端连不上服务器”
        try:
            p = urlparse(self.path).path
            if p in ('/', '/index.html', '/api/ping', '/api/rooms') or p.endswith('/join'):
                ip = self.client_address[0] if self.client_address else '?'
                sys.stdout.write('[%s] %s %s %s -> %s\n' % (time.strftime('%H:%M:%S'), ip, self.command, p, code))
                sys.stdout.flush()
        except Exception:
            pass

    # ---------- 通用 ----------
    def _cors(self):
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')
        self.send_header('Access-Control-Allow-Methods', 'GET,POST,OPTIONS')
        self.send_header('Cache-Control', 'no-store')

    def _json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self._cors()
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def _body(self):
        try:
            n = int(self.headers.get('Content-Length') or 0)
        except Exception:
            n = 0
        if n <= 0:
            return {}
        raw = self.rfile.read(min(n, 2 * 1024 * 1024))
        try:
            return json.loads(raw.decode('utf-8'))
        except Exception:
            try:
                return json.loads(raw.decode('utf-8', 'ignore'))
            except Exception:
                return {}

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header('Content-Length', '0')
        self.end_headers()

    def end_headers(self):
        # 静态文件也禁止缓存，避免更新后浏览器还跑旧脚本
        try:
            if not any(b'Cache-Control' in x for x in self._headers_buffer):
                self.send_header('Cache-Control', 'no-store')
        except Exception:
            pass
        super().end_headers()

    # ---------- GET ----------
    def do_GET(self):
        u = urlparse(self.path)
        p = u.path
        if not p.startswith('/api/'):
            return super().do_GET()
        q = parse_qs(u.query)
        try:
            if p == '/api/ping':
                auth_ok = authority_status()
                return self._json({
                    'ok': True, 'app': 'iron-sea-signal', 'version': 1, 'rooms': len(HUB.rooms),
                    'authority': {'ok': auth_ok, 'port': AUTHORITY['port'] if auth_ok else None, 'url': authority_public_url()},
                })
            if p == '/api/rooms':
                return self._json(HUB.list_rooms())
            parts = [x for x in p.split('/') if x]
            # /api/rooms/<code>/poll
            if len(parts) == 4 and parts[0] == 'api' and parts[1] == 'rooms' and parts[3] == 'poll':
                code = parts[2]
                cid = (q.get('cid') or [''])[0]
                since = int((q.get('since') or ['0'])[0] or 0)
                timeout = float((q.get('timeout') or ['12'])[0] or 12)
                return self._json(HUB.poll(code, cid, since, timeout))
            return self._json({'ok': False, 'error': 'not found'}, 404)
        except Exception as e:
            sys.stderr.write('API-ERR %s\n' % e)
            return self._json({'ok': False, 'error': str(e)}, 500)

    # ---------- POST ----------
    def do_POST(self):
        u = urlparse(self.path)
        p = u.path
        body = self._body()
        try:
            if p == '/api/rooms':
                return self._json(HUB.create_room(str(body.get('cid') or ''), str(body.get('name') or '').strip()))
            parts = [x for x in p.split('/') if x]
            if len(parts) == 4 and parts[0] == 'api' and parts[1] == 'rooms':
                code, act = parts[2], parts[3]
                if act == 'join':
                    return self._json(HUB.join_room(code, str(body.get('cid') or ''), str(body.get('name') or '').strip()))
                if act == 'leave':
                    return self._json(HUB.leave_room(code, str(body.get('cid') or '')))
                if act == 'signal':
                    return self._json(HUB.signal(code, str(body.get('from') or ''), str(body.get('to') or ''), body.get('data')))
            return self._json({'ok': False, 'error': 'not found'}, 404)
        except Exception as e:
            sys.stderr.write('API-ERR %s\n' % e)
            return self._json({'ok': False, 'error': str(e)}, 500)


def lan_ips():
    ips = []
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect(('10.255.255.255', 1))
            ip = s.getsockname()[0]
            if ip and not ip.startswith('127.'):
                ips.append(ip)
        finally:
            s.close()
    except Exception:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip and not ip.startswith('127.') and ip not in ips:
                ips.append(ip)
    except Exception:
        pass
    return ips


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def handle_error(self, request, client_address):
        # 浏览器取消长轮询 / 预连接被关闭属于正常现象，不打印整段堆栈
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionResetError, ConnectionAbortedError, BrokenPipeError, TimeoutError)):
            return
        ip = client_address[0] if client_address else '?'
        sys.stderr.write('[server] 请求处理异常 %s: %s\n' % (ip, exc))


def main():
    ap = argparse.ArgumentParser(description='Iron Sea（钢铁怒海）联机网关（静态文件 + 房间信令 + 权威战斗服务）')
    ap.add_argument('--port', type=int, default=int(os.environ.get('PORT', '8765')))
    ap.add_argument('--host', default='0.0.0.0')
    ap.add_argument('--authority-port', type=int, default=int(os.environ.get('AUTHORITY_PORT', '0') or '0'),
                    help='权威战斗服务端口（默认 主端口+1，例如 8766）')
    ap.add_argument('--authority-host', default=os.environ.get('AUTHORITY_HOST', '0.0.0.0'))
    ap.add_argument('--no-authority', action='store_true',
                    help='不启动服务器权威战斗服务，回退旧版房主浏览器权威 WebRTC 模式')
    args = ap.parse_args()
    auth_port = args.authority_port or (args.port + 1)
    if not args.no_authority:
        start_authority(auth_port, args.authority_host)
        atexit.register(stop_authority)
    httpd = Server((args.host, args.port), Handler)
    print('=' * 56)
    print('Iron Sea（钢铁怒海）· 联机网关已启动')
    print('  本机访问:   http://127.0.0.1:%d/index.html' % args.port)
    for ip in lan_ips():
        print('  局域网访问: http://%s:%d/index.html' % (ip, args.port))
    if authority_status():
        print('  权威战斗服务: 端口 %d（战斗模拟运行在本机，房主浏览器不参与计算）' % AUTHORITY['port'])
        for ip in lan_ips():
            print('    权威战斗 WS: ws://%s:%d/ws' % (ip, AUTHORITY['port']))
    else:
        print('  权威战斗服务: 不可用 → 联机将回退到旧版房主浏览器权威模式（请检查 Node.js 与 npm install）')
    print('  同一 Wi-Fi/局域网内的玩家用浏览器打开上面的局域网地址，即可在联机弹窗里看到房间列表，或输入房间码加入。')
    print('  公网部署：请把 %d/tcp 设为网关，%s/tcp 设为权威战斗服务端口并放行防火墙/安全组。' % (args.port, AUTHORITY['port'] or auth_port))
    print('  按 Ctrl+C 停止服务')
    print('=' * 56, flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print('\n服务器已停止')
    finally:
        stop_authority()


if __name__ == '__main__':
    main()
