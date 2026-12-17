"""Runs only against the lab's isolated nginx on port 43871 and its lab container."""
import json,os,pathlib,subprocess,threading,time
from bench import reset,start,ROOT,digest
bodydir=ROOT/'nginx-body'

def temp_bytes():
 total=0;seen=set();master=int((ROOT/'nginx.pid').read_text())
 children=pathlib.Path(f'/proc/{master}/task/{master}/children').read_text().split()
 for w in children:
  for f in pathlib.Path(f'/proc/{w}/fd').glob('*'):
   try:
    if 'nginx-body/' in os.readlink(f):
     st=os.stat(f);key=(st.st_dev,st.st_ino)
     if key not in seen:seen.add(key);total+=st.st_size
   except OSError:pass
 return total
try:
 for mode in ('stream','buffered'):
  reset();start();stop=threading.Event();peak=[0]
  def sample():
   while not stop.is_set():
    try:peak[0]=max(peak[0],temp_bytes())
    except OSError:pass
    time.sleep(.02)
  t=threading.Thread(target=sample);t.start()
  env={**os.environ,'LAB_FILE':str(ROOT/'fixture.bin'),'LAB_PREFIX':'/'+mode+'/native','LAB_STATS':'/'+mode+'/stats'}
  p=subprocess.run(['node',str(ROOT/'client.mjs'),'native','64','2','http://127.0.0.1:43871'],capture_output=True,text=True,env=env,timeout=120)
  stop.set();t.join()
  if p.returncode:raise RuntimeError(p.stderr[-500:])
  x=json.loads(p.stdout);x['proxyMode']=mode;x['nginxPeakTempBytes']=peak[0];x['storedBytes']=sum(p.stat().st_size for p in (ROOT/'data').rglob('*.part'));print(json.dumps(x),flush=True)
finally:reset()
