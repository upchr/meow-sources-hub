#!/usr/bin/env python3
"""本地探测 Park 站点可用性，输出 docs/health.json（不跑 CI）。

用法：
    python3 scripts/probe.py --api http://127.0.0.1:19846
    python3 scripts/probe.py --api http://127.0.0.1:19846 --only xhamster,pornhub

前提：后端已导入 Park 仓，且 drpy/Node 运行时可达（policy.json 的 parkRuntimeAddr）。
CI 不跑：GitHub Actions 是海外 IP（403/风控结果和国内用户不同），
且本仓没有 Park 引擎；探测结果按"国内网络 + 本机引擎"口径入库。
"""
import argparse
import json
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path

sys.stdout.reconfigure(encoding='utf-8')

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / 'docs' / 'health.json'


def post(url: str, body: dict, timeout: int = 25) -> dict:
    req = urllib.request.Request(
        url, data=json.dumps(body).encode(), headers={'Content-Type': 'application/json'}
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        d = json.loads(r.read().decode('utf-8'))
        if isinstance(d, str):
            try:
                d = json.loads(d)
            except Exception:
                d = {'code': -1, 'msg': d}
        return d if isinstance(d, dict) else {'code': -1, 'msg': str(d)[:80]}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--api', default='http://127.0.0.1:19846')
    ap.add_argument('--only', default='', help='逗号分隔的 key，只测这些')
    ap.add_argument('--out', default=str(OUT))
    ap.add_argument('--workers', type=int, default=8)
    args = ap.parse_args()

    base = args.api.rstrip('/')
    sites = json.loads(urllib.request.urlopen(base + '/api/sites', timeout=15).read().decode('utf-8'))
    park = [s for s in sites.get('sites', []) if str(s.get('api', '')).startswith('park:')]
    if args.only:
        want = {x.strip() for x in args.only.split(',') if x.strip()}
        park = [s for s in park if s['key'] in want]
    if not park:
        print('[ERROR] 没有 park 站点：先导入 Park 仓', file=sys.stderr)
        return 1
    print(f'探测 {len(park)} 个 park 站 → {base}')

    def test(s):
        key = s['key']
        row = {'key': key, 'name': s.get('name') or key, 'home': 0, 'search': 0, 'pic': False, 'ms': 0, 'msg': ''}
        t0 = time.time()
        for act, body in (('home', {'page': 1}), ('search', {'wd': 'test', 'page': 1})):
            try:
                d = post(f'{base}/api/{key}/{act}', body)
                lst = d.get('list') or []
                row[act] = len(lst)
                if lst and not row['pic']:
                    row['pic'] = bool(str(lst[0].get('vod_pic') or ''))
                if not lst and d.get('msg') and not row['msg']:
                    row['msg'] = str(d['msg'])[:80]
            except Exception as e:  # noqa: BLE001
                if not row['msg']:
                    row['msg'] = 'ERR ' + str(e)[:80]
        row['ms'] = int((time.time() - t0) * 1000)
        return row

    rows = []
    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as ex:
        futs = [ex.submit(test, s) for s in park]
        for f in as_completed(futs):
            rows.append(f.result())

    rows.sort(key=lambda x: x['key'])
    usable = [r for r in rows if r['home'] or r['search']]
    poster = [r for r in usable if r['pic']]
    out = {
        'probed_at': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
        'total': len(rows),
        'usable': len(usable),
        'poster': len(poster),
        'sites': rows,
    }
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(out, ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
    print(f'[OK] 可用 {len(usable)}/{len(rows)}，有海报 {len(poster)} → {args.out}')
    for r in sorted(rows, key=lambda x: (0 if (x['home'] or x['search']) else 1, x['key'])):
        mark = 'OK ' if (r['home'] or r['search']) else '-- '
        print(f"  {mark}{r['key']:26} home={r['home']:3} search={r['search']:3} "
              f"{'海报' if r['pic'] else '    '} {r['msg']}")
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
