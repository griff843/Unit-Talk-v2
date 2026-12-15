# WORK-2026121221: transform query 3 (ids per class) + query 2 representative URLs into dry-run-input.json.
# Usage: python3 -I dry-run-build-input.py <query3-connector-output.json> dry-run-input.json
import json, re, sys, uuid
src, out = sys.argv[1], sys.argv[2]
raw = json.load(open(src, encoding='utf-8'))['result']
arr = json.loads(re.search(r'<untrusted-data-[^>]+>\s*(\[.*\])\s*</untrusted-data', raw, re.S).group(1))
# Representative stored URL per (sport|type|origin) class, from the class-sample query (min(url) per class).
REP = {
 'https://img.mlbstatic.com': 'https://img.mlbstatic.com/mlb-photos/image/upload/w_213,d_people:generic:headshot:silo:current.png,q_auto:best,f_auto/v1/people/471911/headshot/67/current',
 'https://cdn.nba.com': 'https://cdn.nba.com/headshots/nba/latest/1040x760/1626157.png',
 'https://cms.nhl.bamgrid.com': 'https://cms.nhl.bamgrid.com/images/headshots/current/168x168/8444919.jpg',
}
ESPN = {'MLB':'https://a.espncdn.com/i/teamlogos/mlb/500/ari.png','NBA':'https://a.espncdn.com/i/teamlogos/nba/500/atl.png',
        'NFL':'https://a.espncdn.com/i/teamlogos/nfl/500/ari.png','NHL':'https://a.espncdn.com/i/teamlogos/nhl/500/ana.png'}
rows, classes = [], {}
for c in arr:
    sport, t, origin = c['k'].split('|')
    rep = ESPN[sport] if origin == 'https://a.espncdn.com' else REP.get(origin) if origin else None
    if origin and not rep: raise SystemExit('no representative for ' + c['k'])
    ids = c['ids'].split(',')
    classes[c['k']] = len(ids)
    for i in ids:
        r = {'canonicalId': str(uuid.UUID(i)), 'sport': sport, 'league': sport, 'participantType': t}
        if rep: r['storedArtUrl'] = rep
        rows.append(r)
json.dump(rows, open(out, 'w', encoding='utf-8'), separators=(',',':'))
print(len(rows)); print(json.dumps(classes, separators=(',',':')))
