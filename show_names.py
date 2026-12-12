import json
d = json.load(open('docs/packs/park/config.all.json', encoding='utf-8'))
for s in d['sites'][:12]:
    print(s['key'], '->', s['name'])
