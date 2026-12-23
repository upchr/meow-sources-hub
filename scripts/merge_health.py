#!/usr/bin/env python3
"""合并 health-lunatv.json / health-park.json → docs/health.json。

CI 分两路探测（LunaTV 纯 HTTP、Park 走引擎），这里只做合并与汇总，
不再发请求。缺哪个就只用有的那个。
"""
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DOCS = ROOT / 'docs'


def load(name: str) -> dict | None:
    f = DOCS / name
    if not f.exists():
        return None
    try:
        return json.loads(f.read_text(encoding='utf-8'))
    except Exception:
        return None


def main() -> int:
    parts = [p for p in (load('health-lunatv.json'), load('health-park.json'),
                         load('health-hpp.json'), load('health-fndepot.json')) if p]
    if not parts:
        print('[ERROR] 没有可合并的 health-*.json', file=sys.stderr)
        return 1

    sites = []
    packs = {}
    for p in parts:
        sites.extend(p.get('sites') or [])
        for k, v in (p.get('packs') or {}).items():
            packs[k] = v

    sites.sort(key=lambda x: (x.get('pack') or '', x.get('key') or ''))
    total = len(sites)
    usable = sum(1 for r in sites if r.get('ok'))
    out = {
        'probed_at': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
        'total': total,
        'usable': usable,
        'packs': packs,
        'sites': sites,
    }
    (DOCS / 'health.json').write_text(
        json.dumps(out, ensure_ascii=False, indent=1) + '\n', encoding='utf-8'
    )
    print(f'[OK] 合并 {total} 站，可用 {usable} → docs/health.json')
    for k, v in packs.items():
        print(f'  {k}: {v.get("usable")}/{v.get("total")}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
