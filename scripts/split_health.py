#!/usr/bin/env python3
"""把 probe.py --kind lunatv 的输出拆成 lunatv / fndepot 两个 health 文件。

probe 对两种 type1 仓（lunatv、fndepot）用同一套 HTTP 探测，一次跑完写进
一个文件；CI 里拆开是为了让 merge_health 按 pack 汇总、面板按 pack 着色。
"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
D = ROOT / 'docs'


def main() -> int:
    f = D / 'health-lunatv.json'
    if not f.exists():
        print('[ERROR] 缺 health-lunatv.json', file=sys.stderr)
        return 1
    d = json.loads(f.read_text(encoding='utf-8'))
    fd = [s for s in d.get('sites', []) if s.get('pack') == 'fndepot']
    # 幂等：probe 每次会重跑覆盖 health-lunatv.json；若已拆过（fndepot 为 0），
    # 复用上次 health-fndepot.json，避免 CI 重试时把 fndepot 探测结果清空
    if not fd:
        fp = D / 'health-fndepot.json'
        if fp.exists():
            try:
                fd = json.loads(fp.read_text(encoding='utf-8')).get('sites', [])
            except Exception:
                fd = []
    lu = [s for s in d.get('sites', []) if s.get('pack') not in ('fndepot',)]

    def doc(sites, packs):
        return {
            'probed_at': d.get('probed_at', ''),
            'total': len(sites),
            'usable': sum(1 for s in sites if s.get('ok')),
            'packs': packs,
            'sites': sites,
        }

    if fd:
        (D / 'health-fndepot.json').write_text(
            json.dumps(doc(fd, {'fndepot': {'total': len(fd),
                       'usable': sum(1 for s in fd if s.get('ok'))}}),
                       ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
    (D / 'health-lunatv.json').write_text(
        json.dumps(doc(lu, {'lunatv': {'total': len(lu),
                   'usable': sum(1 for s in lu if s.get('ok'))}}),
                   ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
    print(f'[OK] 拆分: lunatv {len(lu)}, fndepot {len(fd)}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
