import json
d = json.load(open('docs/packs/park/config.all.json', encoding='utf-8'))
print('=== hub park 前 5 站 ===')
for s in d['sites'][:5]:
    print(s)
print('总数', len(d['sites']))
