from pathlib import Path
p = Path('scripts/sync_park.py')
b = p.read_bytes()
nl = b'\r\n' if b'\r\n' in b else b'\n'
print('行尾:', repr(nl), 'CRLF数:', b.count(b'\r\n'))

def rep(old, new):
    global b
    o = old.replace('\n', nl.decode()).encode('utf-8')
    n = new.replace('\n', nl.decode()).encode('utf-8')
    assert o in b, f'未匹配: {old[:60]!r}'
    b = b.replace(o, n, 1)

rep('''    names = []
    skipped = []''', '''    names = []
    skipped = []
    # 上游 index 自带显示名（如 "Chub AI"）；站点表用 name，不再拿英文 key 顶
    name_by_key = {}''')

rep('''        key = str(item.get("key", "")).strip()
        url = str(item.get("url", "")).strip()''', '''        key = str(item.get("key", "")).strip()
        display = str(item.get("name", "")).strip()
        url = str(item.get("url", "")).strip()''')

rep('''        (OUT_DIR / filename).write_bytes(data)
        names.append(filename)''', '''        (OUT_DIR / filename).write_bytes(data)
        names.append(filename)
        if display:
            name_by_key[key] = display''')

rep('''        sites.append({"key": key, "name": key, "type": 3, "api": f"park:{key}", "searchable": 1})''',
    '''        sites.append({"key": key, "name": name_by_key.get(key, key), "type": 3, "api": f"park:{key}", "searchable": 1})''')

p.write_bytes(b)
print('[OK] sync_park 用上游 name 作站点显示名')
