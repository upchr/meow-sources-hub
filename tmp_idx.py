import json
d = json.load(open('tmp-up-idx.json', encoding='utf-8'))
print('顶层 keys:', list(d.keys()))
print(json.dumps(d['sources'][:3], ensure_ascii=False, indent=2)[:900])
