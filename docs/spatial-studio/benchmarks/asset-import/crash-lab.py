"""Crash-boundary filesystem/SQLite research, not production recovery code."""
import hashlib,os,sqlite3,subprocess,sys,tempfile,unittest
from pathlib import Path
PAYLOAD=b'spatial-test-data'*65536
HASH=hashlib.sha256(PAYLOAD).hexdigest()
def db(root):
 c=sqlite3.connect(root/'state.db',timeout=5,isolation_level=None)
 c.execute('PRAGMA journal_mode=WAL');c.execute('CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, state TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL)')
 return c
def sync_dir(root):
 fd=os.open(root,os.O_RDONLY|os.O_DIRECTORY)
 try:os.fsync(fd)
 finally:os.close(fd)
def die(phase,point):
 if phase==point:os._exit(77)
def worker(root,phase):
 c=db(root);c.execute("INSERT INTO jobs VALUES ('test','validating',?,?)",(len(PAYLOAD),HASH));die(phase,'intent')
 part=root/'source.part';verified=root/'source.verified'
 with open(part,'xb') as f:
  f.write(PAYLOAD[:len(PAYLOAD)//2]);f.flush();os.fsync(f.fileno());die(phase,'partial')
  f.write(PAYLOAD[len(PAYLOAD)//2:]);f.flush();os.fsync(f.fileno())
 die(phase,'full')
 os.replace(part,verified);sync_dir(root);die(phase,'rename')
 c.execute("UPDATE jobs SET state='queued' WHERE id='test'");die(phase,'commit');c.close()
def digest(p):
 h=hashlib.sha256()
 with open(p,'rb') as f:
  for chunk in iter(lambda:f.read(65536),b''):h.update(chunk)
 return h.hexdigest()
def reconcile(root):
 # Assumes the previous writer was stopped. No concurrent worker or cleanup is modeled.
 c=db(root);row=c.execute('SELECT state,size,sha256 FROM jobs WHERE id=?',('test',)).fetchone()
 part=root/'source.part';verified=root/'source.verified'
 if verified.exists() and verified.stat().st_size==row[1] and digest(verified)==row[2]:
  c.execute("UPDATE jobs SET state='queued' WHERE id='test'")
 elif part.exists() and part.stat().st_size==row[1] and digest(part)==row[2]:
  os.replace(part,verified);sync_dir(root);c.execute("UPDATE jobs SET state='queued' WHERE id='test'")
 else:
  part.unlink(missing_ok=True);c.execute("UPDATE jobs SET state='uploading' WHERE id='test'")
 result=c.execute("SELECT state FROM jobs WHERE id='test'").fetchone()[0];c.close();return result
class RecoveryTests(unittest.TestCase):
 def test_kill_at_boundaries(self):
  for phase,expected in [('intent','uploading'),('partial','uploading'),('full','queued'),('rename','queued'),('commit','queued')]:
   with self.subTest(phase=phase), tempfile.TemporaryDirectory() as tmp:
    root=Path(tmp);p=subprocess.run([sys.executable,__file__,'worker',tmp,phase],capture_output=True,timeout=30)
    self.assertEqual(p.returncode,77);self.assertEqual(reconcile(root),expected)
    self.assertEqual(reconcile(root),expected)
    if expected=='queued':self.assertEqual(digest(root/'source.verified'),HASH)
    else:self.assertFalse((root/'source.part').exists())
 def test_corrupt_complete_part_is_not_queued(self):
  with tempfile.TemporaryDirectory() as tmp:
   root=Path(tmp);subprocess.run([sys.executable,__file__,'worker',tmp,'full'],capture_output=True,timeout=30)
   with open(root/'source.part','r+b') as f:f.write(b'bad')
   self.assertEqual(reconcile(root),'uploading');self.assertFalse((root/'source.verified').exists())
if __name__=='__main__':
 if len(sys.argv)==4 and sys.argv[1]=='worker':worker(Path(sys.argv[2]),sys.argv[3])
 else:unittest.main(verbosity=2)
