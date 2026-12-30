#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Iron Sea（钢铁怒海）· 联机网关（静态文件 + 房间信令 + 公网中继 + 启动权威战斗服务）

用法：
    python server.py                # 监听 0.0.0.0:8765
    python server.py --port 9000
    python server.py --public-url https://boat.example.com
    python server.py --turn turn:1.2.3.4:3478 --turn-user u --turn-pass p

功能：
  1. 把本目录作为静态网站提供（index.html / js / css / lib / vendor ...）
  2. 提供房间信令接口（无第三方依赖）：
     - GET  /api/ping                         服务探活
     - GET  /api/ice                          STUN/TURN 配置（供公网 WebRTC 直连穿透 NAT）
     - GET  /api/rooms                        房间列表
     - POST /api/rooms                        {cid,name} 创建房间 → 4 位房间码
     - POST /api/rooms/<code>/join            {cid,name} 加入房间（最多 8 人）
     - POST /api/rooms/<code>/leave           {cid} 离开房间（房主离开则解散房间）
     - POST /api/rooms/<code>/signal          {from,to,data} 转发 WebRTC 信令（offer/answer/候选）
     - GET  /api/rooms/<code>/poll?cid=&since=&timeout=  长轮询获取房间事件
  3. 提供 WebSocket 中继（GET /ws/relay?code=&cid=&role=host|guest[&target=]）：
     当双方位于严格 NAT / 防火墙后导致 WebRTC 点对点直连失败时，对局数据自动改经本服务器中继，
     公网也能连上（无需额外部署 TURN）。

对局拓扑（默认，服务器权威）：
  战斗开始后，全部物理/武器/毁伤/舰载机模拟运行在本机启动的 Node.exe 权威战斗服务
  authority.mjs（默认端口 8766，WebSocket /ws）上。所有玩家（包括房主）的浏览器都连接它、
  发送输入并接收 20Hz 快照做插值渲染 —— 房主浏览器不再参与战斗计算，房主退出对局继续。
  大厅（选边/准备/换船）仍走房间信令 + 房主浏览器的 DataChannel（WebRTC 优先，失败自动走本服务器中继）。
  旧版兼容模式：--no-authority 时回退为房主浏览器权威（WebRTC/中继）。
"""
import argparse
import atexit
import base64
import hashlib
import json
import os
import random
import shutil
import socket
import struct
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
WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

# 公网 WebRTC 默认 STUN（国内/国际各取几个实测可用的；客户端连不上时自动回退服务器中继）
DEFAULT_STUN = [
    'stun:stun.miwifi.com:3478',
    'stun:stun.chat.bilibili.com:3478',
    'stun:stun.cloudflare.com:3478',
    'stun:stun.nextcloud.com:443',
    'stun:global.stun.twilio.com:3478',
]
ICE_SERVERS = [{'urls': u} for u in DEFAULT_STUN]
PUBLIC_URL = ''
LAN_URLS = []

# ================= 权威战斗服务（本机 Node 子进程，authority.mjs）状态 =================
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
    nowt = time.time()
    if nowt - AUTHORITY['check_at'] < 1.0:
        return AUTHORITY['ok']
    proc = AUTHORITY['proc']
    if proc is not None and proc.poll() is not None:
        AUTHORITY['ok'] = False
    else:
        AUTHORITY['ok'] = authority_health(AUTHORITY['port'])
    AUTHORITY['check_at'] = nowt
    return AUTHORITY['ok']


def authority_public_url():
    """可选：公网/反代时用 AUTHORITY_PUBLIC_URL 指定外部可访问的权威服务地址（如 https://battle.example.com）"""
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


class WSConn:
    """极简 RFC6455 WebSocket 连接（仅用于中继，二进制/text 帧透传，无第三方依赖）"""

    def __init__(self, handler, role, code, cid, target=''):
        self.sock = handler.connection
        self.rfile = handler.rfile
        self.role = role
        self.code = code
        self.cid = cid
        self.target = target
        self.lock = threading.Lock()
        self.alive = True
        self._frag_op = None
        self._frag = bytearray()

    # ---------- 发送 ----------
    def _send_frame(self, opcode, payload):
        n = len(payload)
        head = bytearray()
        head.append(0x80 | (opcode & 0x0F))
        if n < 126:
            head.append(n)
        elif n < 65536:
            head.append(126)
            head.extend(struct.pack('>H', n))
        else:
            head.append(127)
            head.extend(struct.pack('>Q', n))
        with self.lock:
            if not self.alive:
                return False
            try:
                self.sock.sendall(bytes(head) + payload)
                return True
            except Exception:
                self.alive = False
                return False

    def send_payload(self, data):
        return self._send_frame(0x2, data)

    def close(self):
        try:
            self._send_frame(0x8, struct.pack('>H', 1000))
        except Exception:
            pass
        self.kill()

    def kill(self):
        self.alive = False
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except Exception:
            pass
        try:
            self.sock.close()
        except Exception:
            pass

    # ---------- 接收 ----------
    def _read_exact(self, n):
        data = self.rfile.read(n)
        if data is None or len(data) < n:
            raise EOFError()
        return data

    def _read_frame(self):
        h = self._read_exact(2)
        b0, b1 = h[0], h[1]
        fin = (b0 & 0x80) != 0
        opcode = b0 & 0x0F
        masked = (b1 & 0x80) != 0
        ln = b1 & 0x7F
        if ln == 126:
            ln = struct.unpack('>H', self._read_exact(2))[0]
        elif ln == 127:
            ln = struct.unpack('>Q', self._read_exact(8))[0]
        if ln > 4 * 1024 * 1024:
            raise ValueError('frame too large')
        mask = self._read_exact(4) if masked else None
        data = bytearray(self._read_exact(ln)) if ln else bytearray()
        if masked and ln:
            for i in range(ln):
                data[i] ^= mask[i & 3]
        return fin, opcode, bytes(data)

    def serve(self, hub):
        try:
            while self.alive:
                fin, op, data = self._read_frame()
                if op == 0x8:       # close
                    break
                if op == 0x9:       # ping → pong
                    self._send_frame(0xA, data)
                    continue
                if op == 0xA:       # pong
                    continue
                if op in (0x1, 0x2):    # text / binary
                    if fin:
                        msg = data
                    else:
                        self._frag_op = op
                        self._frag = bytearray(data)
                        continue
                elif op == 0x0:         # continuation
                    if self._frag_op is None:
                        continue
                    self._frag.extend(data)
                    if not fin:
                        continue
                    msg = bytes(self._frag)
                    self._frag_op = None
                    self._frag = bytearray()
                else:
                    continue
                if msg:
                    hub.relay_forward(self, msg)
        except Exception:
            pass
        finally:
            self.alive = False
            try:
                hub.relay_detach(self)
            except Exception:
                pass
            try:
                self.sock.close()
            except Exception:
                pass


class Hub:
    """线程安全的房间/信令/中继中心"""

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

    def _relay_state_locked(self, room):
        rl = room.get('relay')
        if rl is None:
            rl = {'guests': {}, 'hosts': {}, 'pend_host': {}, 'pend_guest': {}}
            room['relay'] = rl
        return rl

    @staticmethod
    def _relay_push(pend, key, payload):
        q = pend.get(key)
        if q is None:
            q = pend[key] = []
        q.append(payload)
        if len(q) > 240:
            del q[:len(q) - 200]

    def _relay_drop_peer_locked(self, room, cid):
        rl = room.get('relay')
        if not rl:
            return
        g = rl['guests'].pop(cid, None)
        h = rl['hosts'].pop(cid, None)
        rl['pend_host'].pop(cid, None)
        rl['pend_guest'].pop(cid, None)
        for c in (g, h):
            if c is not None:
                try:
                    c.kill()
                except Exception:
                    pass

    def _relay_close_locked(self, room):
        rl = room.get('relay')
        if not rl:
            return
        for c in list(rl['guests'].values()) + list(rl['hosts'].values()):
            try:
                c.kill()
            except Exception:
                pass
        rl['guests'].clear()
        rl['hosts'].clear()
        rl['pend_host'].clear()
        rl['pend_guest'].clear()

    def _close_room_locked(self, room, reason='closed'):
        if room.get('closed'):
            return
        room['closed'] = True
        self._broadcast_locked(room, {'type': 'closed', 'reason': reason})
        self.rooms.pop(room['code'], None)
        self._relay_close_locked(room)

    def _remove_member_locked(self, room, cid):
        m = room['members'].pop(cid, None)
        if not m:
            return False
        if cid == room['host']:
            self._close_room_locked(room, 'host_left')
        else:
            self._relay_drop_peer_locked(room, cid)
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

    # ---------- WebSocket 中继 ----------
    def relay_check(self, code, cid, role, target=''):
        with self.lock:
            self._sweep_locked()
            room = self.rooms.get(code)
            if not room or room.get('closed'):
                return '房间不存在或已关闭'
            if cid not in room['members']:
                return '你已不在房间中'
            if role == 'host':
                if cid != room['host']:
                    return '只有房主可以建立中继'
                if target not in room['members'] or target == cid:
                    return '对方已离开房间'
            elif role == 'guest':
                if cid == room['host']:
                    return '房主无需客机中继'
            else:
                return '未知角色'
            return None

    def relay_attach(self, conn):
        """注册中继连接：先把之前积压的帧按顺序发给它，再注册为可接收新帧的对端。"""
        old = None
        while True:
            with self.lock:
                self._sweep_locked()
                room = self.rooms.get(conn.code)
                if not room or room.get('closed'):
                    return '房间不存在或已关闭'
                if conn.cid not in room['members']:
                    return '你已不在房间中'
                rl = self._relay_state_locked(room)
                if conn.role == 'host':
                    q = rl['pend_host'].pop(conn.target, None)
                    cur = rl['hosts'].get(conn.target)
                else:
                    q = rl['pend_guest'].pop(conn.cid, None)
                    cur = rl['guests'].get(conn.cid)
                if not q:
                    if cur is not None and cur is not conn:
                        old = cur
                    if conn.role == 'host':
                        rl['hosts'][conn.target] = conn
                    else:
                        rl['guests'][conn.cid] = conn
                    break
            for frame in q:
                conn.send_payload(frame)
        if old is not None:
            try:
                old.kill()
            except Exception:
                pass
        return None

    def relay_forward(self, src, payload):
        if not payload:
            return
        dst = None
        with self.lock:
            room = self.rooms.get(src.code)
            if not room or room.get('closed'):
                return
            rl = room.get('relay')
            if not rl:
                return
            if src.role == 'host':
                dst = rl['guests'].get(src.target)
                if dst is None:
                    self._relay_push(rl['pend_guest'], src.target, payload)
                    return
            else:
                dst = rl['hosts'].get(src.cid)
                if dst is None:
                    self._relay_push(rl['pend_host'], src.cid, payload)
                    return
        if dst is not None and dst is not src:
            dst.send_payload(payload)

    def relay_detach(self, conn):
        with self.lock:
            room = self.rooms.get(conn.code)
            if not room:
                return
            rl = room.get('relay')
            if not rl:
                return
            if conn.role == 'host':
                if rl['hosts'].get(conn.target) is conn:
                    rl['hosts'].pop(conn.target, None)
            else:
                if rl['guests'].get(conn.cid) is conn:
                    rl['guests'].pop(conn.cid, None)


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

    def _body(self, limit=2 * 1024 * 1024):
        try:
            n = int(self.headers.get('Content-Length') or 0)
        except Exception:
            n = 0
        if n <= 0:
            return {}
        raw = self.rfile.read(min(n, limit))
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

    # ---------- WebSocket 中继 ----------
    def _ws_relay(self, u):
        q = parse_qs(u.query)
        code = (q.get('code') or [''])[0].strip().upper()
        cid = (q.get('cid') or [''])[0]
        role = (q.get('role') or [''])[0]
        target = (q.get('target') or [''])[0] if role == 'host' else ''
        if role not in ('host', 'guest') or not code or not cid:
            return self._json({'ok': False, 'error': '参数错误'}, 400)
        if 'websocket' not in (self.headers.get('Upgrade') or '').lower():
            return self._json({'ok': False, 'error': '需要 WebSocket 升级'}, 400)
        key = self.headers.get('Sec-WebSocket-Key')
        if not key:
            return self._json({'ok': False, 'error': '缺少 Sec-WebSocket-Key'}, 400)
        err = HUB.relay_check(code, cid, role, target)
        if err:
            return self._json({'ok': False, 'error': err}, 403)
        try:
            accept = base64.b64encode(hashlib.sha1((key + WS_GUID).encode('ascii')).digest()).decode('ascii')
            resp = ('HTTP/1.1 101 Switching Protocols\r\n'
                    'Upgrade: websocket\r\n'
                    'Connection: Upgrade\r\n'
                    'Sec-WebSocket-Accept: %s\r\n\r\n' % accept)
            self.wfile.write(resp.encode('ascii'))
            self.wfile.flush()
        except Exception:
            return
        self.close_connection = True
        conn = WSConn(self, role, code, cid, target)
        err = HUB.relay_attach(conn)
        if err:
            try:
                conn.close()
            except Exception:
                pass
            return
        conn.serve(HUB)

    # ---------- GET ----------
    def do_GET(self):
        u = urlparse(self.path)
        p = u.path
        if p == '/ws/relay':
            return self._ws_relay(u)
        if not p.startswith('/api/'):
            return super().do_GET()
        q = parse_qs(u.query)
        try:
            if p == '/api/ping':
                auth_ok = authority_status()
                return self._json({'ok': True, 'app': 'iron-sea-signal', 'version': 1, 'rooms': len(HUB.rooms),
                                   'features': ['relay', 'ice'], 'public': PUBLIC_URL, 'lan': LAN_URLS,
                                   'authority': {'ok': auth_ok, 'port': AUTHORITY['port'] if auth_ok else None, 'url': authority_public_url()}})
            if p == '/api/ice':
                return self._json({'ok': True, 'iceServers': ICE_SERVERS, 'public': PUBLIC_URL, 'lan': LAN_URLS})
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

    # ---------- 实战诊断追踪器（js/diag.js）：POST /api/diag ----------
    # 客户端把“海面遮挡破洞 / 手动 F4 抓拍 / 遮挡漂移”的诊断包（含截图 dataURL）POST 上来，
    # 服务器把它存成 diag/diag_<时间>_<类型>.json，截图另存同名 .jpg，方便实战复现后离线分析。
    def _save_diag(self, body):
        if not isinstance(body, dict):
            return self._json({'ok': False, 'error': 'bad diag body'}, 400)
        try:
            d = os.path.join(ROOT, 'diag')
            os.makedirs(d, exist_ok=True)
            kind = ''.join(ch for ch in str(body.get('kind') or 'evt') if ch.isalnum() or ch in '-_')[:28] or 'evt'
            ts = time.strftime('%Y%m%d_%H%M%S', time.localtime())
            ms = int((time.time() % 1) * 1000)
            name = 'diag_%s_%03d_%s' % (ts, ms, kind)
            i = 1
            while os.path.exists(os.path.join(d, name + '.json')):
                name = 'diag_%s_%03d_%s_%d' % (ts, ms, kind, i); i += 1
            shot = body.pop('shot', None)
            body['savedAt'] = time.strftime('%Y-%m-%d %H:%M:%S', time.localtime())
            with open(os.path.join(d, name + '.json'), 'w', encoding='utf-8') as f:
                json.dump(body, f, ensure_ascii=False, separators=(',', ':'))
            if isinstance(shot, str) and shot.startswith('data:image/') and ',' in shot:
                try:
                    raw = base64.b64decode(shot.split(',', 1)[1])
                    if len(raw) > 64:  # 太短的通常是空白帧，不落盘
                        with open(os.path.join(d, name + '.jpg'), 'wb') as f:
                            f.write(raw)
                except Exception as e:
                    sys.stderr.write('[diag] shot decode fail: %s\n' % e)
            # 只保留最近 400 个文件，避免无限增长
            try:
                files = sorted(x for x in os.listdir(d) if x.startswith('diag_'))
                for x in files[:-400]:
                    try:
                        os.remove(os.path.join(d, x))
                    except Exception:
                        pass
            except Exception:
                pass
            hits = body.get('hits') or []
            sys.stdout.write('[diag] saved %s.json (%d hits%s)\n' % (name, len(hits), ', %s' % kind if kind != 'manual' else ''))
            sys.stdout.flush()
            return self._json({'ok': True, 'name': name})
        except Exception as e:
            sys.stderr.write('DIAG-ERR %s\n' % e)
            return self._json({'ok': False, 'error': str(e)}, 500)

    # ---------- POST ----------
    def do_POST(self):
        u = urlparse(self.path)
        p = u.path
        body = self._body(10 * 1024 * 1024 if p == '/api/diag' else 2 * 1024 * 1024)
        try:
            if p == '/api/diag':
                return self._save_diag(body)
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
    global ICE_SERVERS, PUBLIC_URL, LAN_URLS
    ap = argparse.ArgumentParser(description='Iron Sea（钢铁怒海）联机网关（局域网 / 公网 + 权威战斗服务）')
    ap.add_argument('--port', type=int, default=int(os.environ.get('PORT', '8765')))
    ap.add_argument('--host', default='0.0.0.0')
    ap.add_argument('--public-url', default=os.environ.get('BOAT_PUBLIC_URL', ''),
                    help='公网访问地址（如 https://boat.example.com），用于生成好友邀请链接')
    ap.add_argument('--turn', action='append', default=[],
                    help='额外下发的 TURN 地址（如 turn:1.2.3.4:3478），可多次指定')
    ap.add_argument('--turn-user', default=os.environ.get('BOAT_TURN_USER', ''))
    ap.add_argument('--turn-pass', default=os.environ.get('BOAT_TURN_PASS', ''))
    ap.add_argument('--no-stun', action='store_true', help='不下发默认公共 STUN 服务器')
    ap.add_argument('--authority-port', type=int, default=int(os.environ.get('AUTHORITY_PORT', '0') or '0'),
                    help='权威战斗服务端口（默认 主端口+1，例如 8766）')
    ap.add_argument('--authority-host', default=os.environ.get('AUTHORITY_HOST', '0.0.0.0'))
    ap.add_argument('--no-authority', action='store_true',
                    help='不启动服务器权威战斗服务，回退旧版房主浏览器权威 WebRTC/中继模式')
    args = ap.parse_args()

    servers = []
    if not args.no_stun:
        servers.extend({'urls': u} for u in DEFAULT_STUN)
    for t in (args.turn or []):
        o = {'urls': t}
        if args.turn_user:
            o['username'] = args.turn_user
        if args.turn_pass:
            o['credential'] = args.turn_pass
        servers.append(o)
    ICE_SERVERS = servers
    PUBLIC_URL = (args.public_url or '').strip().rstrip('/')
    LAN_URLS = ['http://%s:%d' % (ip, args.port) for ip in lan_ips()]
    auth_port = args.authority_port or (args.port + 1)
    if not args.no_authority:
        start_authority(auth_port, args.authority_host)
        atexit.register(stop_authority)

    httpd = Server((args.host, args.port), Handler)
    print('=' * 56)
    print('Iron Sea（钢铁怒海）· 联机网关已启动（静态页面 + 房间信令 + WebSocket 中继 + 权威战斗服务）')
    print('  本机访问:   http://127.0.0.1:%d/index.html' % args.port)
    for ip in lan_ips():
        print('  局域网访问: http://%s:%d/index.html' % (ip, args.port))
    if PUBLIC_URL:
        print('  公网访问:   %s/index.html' % PUBLIC_URL)
    if authority_status():
        print('  权威战斗服务: 端口 %d（战斗模拟运行在本机，房主浏览器不参与计算）' % AUTHORITY['port'])
        for ip in lan_ips():
            print('    权威战斗 WS: ws://%s:%d/ws' % (ip, AUTHORITY['port']))
    else:
        print('  权威战斗服务: 不可用 → 联机将回退到旧版房主浏览器权威模式（请检查 Node.js 与 npm install）')
    print('  公网部署：请把 %d/tcp 与权威战斗服务端口 %s/tcp 一并放行（必要时设置 AUTHORITY_PUBLIC_URL）。' % (args.port, AUTHORITY['port'] or auth_port))
    print('  局域网：同一 Wi-Fi 下的玩家打开上面地址，即可在联机弹窗看到房间列表 / 输入房间码加入。')
    print('  公网联机：把本程序运行在有公网 IP 的云服务器上，或在家用 frp/ngrok/cloudflared 等把本端口')
    print('            映射到公网，把公网地址发给好友打开即可；点对点直连失败会自动改走本服务器中继')
    print('            （WebRTC 已自动下发公共 STUN：%d 个%s）。' % (
        len(DEFAULT_STUN) if not args.no_stun else 0,
        ('，TURN：%d 个' % len(args.turn)) if args.turn else ''))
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
