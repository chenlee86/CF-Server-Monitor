import base64, gzip, os, sys, time
from pathlib import Path
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
os.umask(0o077)
key = X25519PrivateKey.generate()
name = sys.argv[1]
Path(name+'.pub').write_bytes(base64.b64encode(key.public_key().public_bytes_raw()))
for _ in range(900):
    if Path(name+'.ready').exists():
        raw = Path(name+'.enc').read_bytes()
        shared = key.exchange(X25519PublicKey.from_public_bytes(raw[:32]))
        data = gzip.decompress(AESGCM(shared).decrypt(raw[32:44],raw[44:],None))
        if name.startswith('delta'):
            import json, sqlite3
            rows = json.loads(data)
            db = sqlite3.connect('file:live.sqlite?mode=rw',uri=True,timeout=20)
            columns = [r[1] for r in db.execute('pragma table_info(metrics_history)')]
            statement = 'INSERT INTO metrics_history VALUES ('+','.join('?' for _ in columns)+') ON CONFLICT(id) DO NOTHING'
            with db:
                for row in rows:
                    assert set(columns) == set(row)
                    db.execute(statement,[row[c] for c in columns])
            Path(name+'.count').write_text(str(db.total_changes))
        else:
            with open(name+'.sqlite','xb') as out:
                out.write(data)
        break
    time.sleep(1)
