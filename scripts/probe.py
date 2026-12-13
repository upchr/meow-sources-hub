#!/usr/bin/env python3
"""探测点播各子仓站点的连通性，输出 docs/health.json。

两种数据源：
  - LunaTV 子仓（type:1 苹果CMS）：纯 HTTP 请求 {api}?ac=detail&pg=1，不需要引擎
  - Park 子仓（park:<key>）：走应用后端 /api/{key}/home（需要 drpy/Node 运行时）

用法：
    # 本地全量（Park 走后端）
    python3 scripts/probe.py --api http://127.0.0.1:19846
    # 只测 LunaTV（CI 用，纯 HTTP）
    python3 scripts/probe.py --kind lunatv
    # 只测 Park（需要 --api）
    python3 scripts/probe.py --kind park --api http://127.0.0.1:19846

输出结构：
{
  "probed_at": "...", "total": 153, "usable": N, "poster": M,
  "packs": {"lunatv": {"total": 69, "usable": X}, "park": {"total": 84, "usable": Y}},
  "sites": [{"key","name","pack","ok","n","ms","msg"}]
}
"""
import argparse
import gzip
import json
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path

sys.stdout.reconfigure(encoding='utf-8')

ROOT = Path(__file__).resolve().parent.parent
DOCS = ROOT / 'docs'
UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/120.0 Safari/537.36')


def http_get(url: str, timeout: int = 10) -> bytes:
    req = urllib.request.Request(url, headers={
        'User-Agent': UA,
        'Accept': 'application/json, text/plain, */*',
        'Accept-Encoding': 'gzip',
    })
    with urllib.request.urlopen(req, timeout=timeout) as r:
        data = r.read()
        if (r.headers.get('Content-Encoding') or '').lower() == 'gzip':
            data = gzip.decompress(data)
        return data


def probe_type1(site: dict, timeout: int = 10) -> dict:
    """苹果CMS 直连站：拉第一页详情列表，list 非空即可用。"""
    api = str(site.get('api') or '').strip()
    t0 = time.time()
    if not api.startswith('http'):
        return {'ok': False, 'n': 0, 'ms': 0, 'msg': 'api 不是 http'}
    url = api + ('&' if '?' in api else '?') + 'ac=detail&pg=1'
    try:
        raw = http_get(url, timeout)
        d = json.loads(raw.decode('utf-8', 'replace'))
        lst = d.get('list') or []
        return {'ok': bool(lst), 'n': len(lst), 'ms': int((time.time() - t0) * 1000),
                'msg': '' if lst else '空列表'}
    except Exception as e:  # noqa: BLE001
        return {'ok': False, 'n': 0, 'ms': int((time.time() - t0) * 1000), 'msg': str(e)[:70]}


def probe_park(site: dict, api_base: str, timeout: int = 25) -> dict:
    """Park 站：走应用后端的 home（后端把请求转发给 drpy 的 Park 引擎）。"""
    key = str(site.get('key') or '')
    t0 = time.time()
    try:
        req = urllib.request.Request(
            f'{api_base}/api/{key}/home',
            data=json.dumps({'page': 1}).encode(),
            headers={'Content-Type': 'application/json'},
        )
        with urllib.request.urlopen(req, timeout=timeout) as r:
            d = json.loads(r.read().decode('utf-8'))
        if isinstance(d, str):
            try:
                d = json.loads(d)
            except Exception:
                d = {'code': -1, 'msg': d}
        lst = d.get('list') or []
        return {'ok': bool(lst), 'n': len(lst), 'ms': int((time.time() - t0) * 1000),
                'msg': '' if lst else str(d.get('msg') or '空列表')[:70]}
    except Exception as e:  # noqa: BLE001
        return {'ok': False, 'n': 0, 'ms': int((time.time() - t0) * 1000), 'msg': str(e)[:70]}


def load_pack(name: str) -> list:
    f = DOCS / 'packs' / name / 'config.all.json'
    if not f.exists():
        return []
    try:
        d = json.loads(f.read_text(encoding='utf-8'))
    except Exception:
        return []
    return [s for s in (d.get('sites') or []) if isinstance(s, dict)]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--api', default='', help='应用后端地址（Park 站需要）')
    ap.add_argument('--kind', default='all', choices=['all', 'lunatv', 'park'])
    ap.add_argument('--out', default=str(DOCS / 'health.json'))
    ap.add_argument('--workers', type=int, default=12)
    ap.add_argument('--timeout', type=int, default=10)
    args = ap.parse_args()

    rows = []
    packs = {}

    # type1 直连仓：lunatv / fndepot，都是 {api}?ac=detail&pg=1，纯 HTTP
    if args.kind in ('all', 'lunatv'):
        for type1_name in ('lunatv', 'fndepot'):
            sites = load_pack(type1_name)
            packs[type1_name] = {'total': len(sites), 'usable': 0}
            print(f'探测 {type1_name} {len(sites)} 站（纯 HTTP）…')
            with ThreadPoolExecutor(max_workers=args.workers) as ex:
                futs = {ex.submit(probe_type1, s, args.timeout): s for s in sites}
                for f in as_completed(futs):
                    s = futs[f]
                    r = f.result()
                    rows.append({'key': str(s.get('key') or ''), 'name': str(s.get('name') or ''),
                                 'pack': type1_name, **r})
            packs[type1_name]['usable'] = sum(1 for r in rows if r['pack'] == type1_name and r['ok'])
        # 跳过下面原来单 lunatv 的探测块
        sites = []

    if args.kind in ('all', 'park'):
        sites = load_pack('park')
        packs['park'] = {'total': len(sites), 'usable': 0}
        if not args.api:
            print('[ERROR] 测 Park 需要 --api（应用后端 + drpy 运行时）', file=sys.stderr)
            return 1
        print(f'探测 Park {len(sites)} 站（后端 {args.api}）…')
        with ThreadPoolExecutor(max_workers=max(1, min(8, args.workers))) as ex:
            futs = {ex.submit(probe_park, s, args.api.rstrip('/'), 25): s for s in sites}
            for f in as_completed(futs):
                s = futs[f]
                r = f.result()
                rows.append({'key': str(s.get('key') or ''), 'name': str(s.get('name') or ''),
                             'pack': 'park', **r})
        packs['park']['usable'] = sum(1 for r in rows if r['pack'] == 'park' and r['ok'])

    rows.sort(key=lambda x: (x['pack'], x['key']))
    total = len(rows)
    usable = sum(1 for r in rows if r['ok'])
    out = {
        'probed_at': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
        'total': total,
        'usable': usable,
        'packs': packs,
        'sites': rows,
    }
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(out, ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
    print(f'[OK] 可用 {usable}/{total} → {args.out}')
    for p, v in packs.items():
        print(f'  {p}: {v["usable"]}/{v["total"]}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
