import os, sys, time, tomllib, requests, sqlite3, gzip, base64, secrets
from pathlib import Path
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

root = Path(os.environ['APPDATA']) / 'xdg.config/.wrangler/config/default.toml'
headers = {'Authorization': 'Bearer ' + tomllib.loads(root.read_text())['oauth_token']}
base = 'https://api.cloudflare.com/client/v4/accounts'
def api(path='', data=None):
    res = requests.request('GET' if data is None else 'POST', base+path, headers=headers, json=data, timeout=40)
    if not res.ok or not res.json()['success']:
        raise RuntimeError('Cloudflare request failed '+str(res.status_code))
    return res.json()['result']

def export():
    global base
    account = api()[0]['id']
    base += '/' + account
    bindings = {b['name']:b for b in api('/workers/scripts/cf-server-monitor/settings')['bindings']}
    db = '/d1/database/' + bindings['DB']['id']
    assert api(db)['name'] == 'server-monitor-db'
    if len(sys.argv) == 4:
        import json
        rows = api(db+'/query', {'sql':'SELECT * FROM metrics_history WHERE timestamp>=? ORDER BY timestamp LIMIT 1001','params':[int(sys.argv[3])]})[0]['results']
        assert len(rows)<1001
        print('History delta',len(rows))
        return encrypt(json.dumps(rows).encode())
    args = {'output_format':'polling'}
    for _ in range(90):
        result = api(db+'/export',args)
        if result.get('result',{}).get('signed_url'):
            break
        args['current_bookmark'] = result['at_bookmark']
        time.sleep(0.65)
    raw = requests.get(result['result']['signed_url'],timeout=120)
    if not raw.ok: raise RuntimeError('Export download failed')
    con = sqlite3.connect(':memory:')
    con.executescript(raw.content.decode('utf8'))
    con.execute('CREATE TABLE local_runtime (name TEXT PRIMARY KEY, value TEXT NOT NULL)')
    con.execute("INSERT INTO local_runtime VALUES('report',?)", (bindings['API_SECRET']['text'],))
    con.commit()
    for table in ['servers','settings','metrics_history','metrics_history_old']:
        if con.execute('SELECT 1 FROM sqlite_master WHERE name=?',(table,)).fetchone():
            print(table,con.execute('SELECT count(*) FROM '+table).fetchone()[0])
    assert con.execute('pragma integrity_check').fetchone()[0]=='ok'
    encrypt(con.serialize())

def encrypt(data):
    ephemeral = X25519PrivateKey.generate()
    shared = ephemeral.exchange(X25519PublicKey.from_public_bytes(base64.b64decode(sys.argv[1])))
    nonce = secrets.token_bytes(12)
    payload = ephemeral.public_key().public_bytes_raw()+nonce+AESGCM(shared).encrypt(nonce,gzip.compress(data,3),None)
    Path(sys.argv[2]).write_bytes(payload)
    print('Encrypted bytes',len(payload))
try:
    export()
except Exception as exc:
    print(type(exc).__name__, 'line',exc.__traceback__.tb_next.tb_lineno)
    sys.exit(1)
