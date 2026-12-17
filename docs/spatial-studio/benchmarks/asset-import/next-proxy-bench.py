"""Local TLS -> nginx -> Next fixture. Test CA and fixtures are disposable."""
import hashlib,json,os,pathlib,shutil,subprocess,threading,time
ROOT=pathlib.Path(os.environ.get('ASSET_IMPORT_LAB_ROOT','/var/tmp/spatial-asset-import-lab'))
PROJECT=pathlib.Path(os.environ.get('ASSET_IMPORT_PROJECT','/root/projects/spatial-studio'))
NAME='spatial-next-upload-lab'
def cmd(*a,check=True,**kw):return subprocess.run(a,check=check,text=True,**kw)
def temp_bytes():
 total=0;seen=set();master=int((ROOT/'nginx.pid').read_text())
 for w in pathlib.Path(f'/proc/{master}/task/{master}/children').read_text().split():
  for f in pathlib.Path(f'/proc/{w}/fd').glob('*'):
   try:
    if 'nginx-body/' in os.readlink(f):
     st=os.stat(f);key=(st.st_dev,st.st_ino)
     if key not in seen:seen.add(key);total+=st.st_size
   except OSError:pass
 return total
def restart():
 if not (ROOT/'.asset-import-lab').is_file():raise RuntimeError('missing lab marker; refusing cleanup')
 cmd('docker','stop','-t','1',NAME,check=False,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
 cmd('docker','rm',NAME,check=False,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
 data=ROOT/'next-data'
 if data.exists():shutil.rmtree(data)
 data.mkdir();os.chown(data,65534,65534)
 cmd('docker','run','-d','--name',NAME,'--memory','512m','--cpus','2','--pids-limit','128','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--user','65534:65534','--tmpfs','/tmp:rw,nosuid,nodev,size=64m','-e','HOME=/tmp','-e','NEXT_TELEMETRY_DISABLED=1','-v',str(ROOT)+':/work','-v',str(PROJECT/'node_modules')+':/work/next/node_modules:ro','-v','/root/.nvm/versions/node/v22.23.2/bin/node:/usr/local/bin/node:ro','-w','/work/next','-p','127.0.0.1:43872:3000','--entrypoint','node','spatial-import-eval:numpy','node_modules/next/dist/bin/next','start','--hostname','0.0.0.0','--port','3000',stdout=subprocess.DEVNULL)
 for _ in range(100):
  p=cmd('curl','--max-time','1','-fsS','http://127.0.0.1:43872/api/stats',check=False,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
  if p.returncode==0:return
  time.sleep(.1)
 raise RuntimeError('Next fixture failed to start')
try:
 for mode in ('stream','buffered'):
  restart();stop=threading.Event();peak=[0]
  def sample():
   while not stop.is_set():
    try:peak[0]=max(peak[0],temp_bytes())
    except OSError:pass
    time.sleep(.02)
  t=threading.Thread(target=sample);t.start()
  env={**os.environ,'NODE_EXTRA_CA_CERTS':str(ROOT/'test.crt'),'LAB_FILE':str(ROOT/'fixture.bin'),'LAB_PREFIX':'/'+mode+'/api/unmatched','LAB_STATS':'/'+mode+'/api/stats'}
  p=cmd('node',str(ROOT/'client.mjs'),'native','64','2','https://127.0.0.1:43874',env=env,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=120,check=False)
  stop.set();t.join()
  if p.returncode:raise RuntimeError(p.stderr[-500:])
  result=json.loads(p.stdout);data=ROOT/'next-data';files=[f for f in data.iterdir() if f.is_file()]
  h=hashlib.sha256()
  for _ in range(64):h.update(bytes(1024*1024))
  expected=h.hexdigest();count=0
  for f in files:
   h=hashlib.sha256()
   with f.open('rb') as fd:
    for b in iter(lambda:fd.read(1024*1024),b''):h.update(b)
   count+=h.hexdigest()==expected
  result.update(proxyMode=mode,nginxPeakTempBytes=peak[0],storedBytes=sum(x.stat().st_size for x in files),verifiedFiles=count)
  print(json.dumps(result),flush=True)
  if count!=2 or any(r['status']!=201 for r in result['result']):raise RuntimeError('upload status or independently verified file count failed')
finally:
 cmd('docker','stop','-t','2',NAME,check=False,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
 cmd('docker','rm',NAME,check=False,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
