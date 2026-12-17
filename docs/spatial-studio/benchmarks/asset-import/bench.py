"""Run only against a disposable lab. Requires local Docker image and npm dependencies."""
import hashlib,json,os,pathlib,shutil,subprocess,time
ROOT=pathlib.Path(os.environ.get('ASSET_IMPORT_LAB_ROOT','/var/tmp/spatial-asset-import-lab'))
NAME='spatial-import-upload-lab'
IMAGE=os.environ.get('LAB_IMAGE','spatial-studio-editor:c494f832')

def cmd(*args,check=True,**kw): return subprocess.run(args,check=check,text=True,**kw)
def reset():
    if not (ROOT/'.asset-import-lab').is_file():raise RuntimeError('missing lab marker; refusing cleanup')
    cmd('docker','stop','-t','1',NAME,check=False,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    target=ROOT/'data'
    if target.exists(): shutil.rmtree(target)
    target.mkdir();os.chown(target,65534,65534)
def digest(p):
    h=hashlib.sha256()
    with p.open('rb') as f:
        for c in iter(lambda:f.read(1024*1024),b''):h.update(c)
    return h.hexdigest()
def start():
    cmd('docker','run','-d','--rm','--name',NAME,'--memory','512m','--cpus','2','--pids-limit','128','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--user','65534:65534','--tmpfs','/tmp:rw,nosuid,nodev,size=64m','-v',str(ROOT)+':/work','-p','127.0.0.1:43870:3000','--entrypoint','node',IMAGE,'/work/server.mjs',stdout=subprocess.DEVNULL)
    for _ in range(100):
        p=cmd('curl','--max-time','1','-fsS','http://127.0.0.1:43870/stats',check=False,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        if p.returncode==0:return
        time.sleep(.1)
    raise RuntimeError('server failed to start')

def run(mode,mi,con):
    reset();start()
    fixture=ROOT/'fixture.bin';size=mi*1024*1024
    h=hashlib.sha256()
    for _ in range(mi): h.update(bytes(1024*1024))
    expected=h.hexdigest()
    env={**os.environ,'LAB_FILE':str(fixture)}
    p=cmd('node',str(ROOT/'client.mjs'),mode,str(mi),str(con),env=env,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=180)
    result=json.loads(p.stdout.strip().splitlines()[-1])
    files=[p for p in (ROOT/'data').rglob('*') if p.is_file()]
    payloads=[p for p in files if p.stat().st_size==size]
    result.update(verifiedFiles=sum(digest(p)==expected for p in payloads),apparentBytes=sum(p.stat().st_size for p in files),allocatedBytes=sum(p.stat().st_blocks*512 for p in files),labImage=IMAGE)
    print(json.dumps(result),flush=True)
    expected_status=201 if mode=='native' else 200
    if result['verifiedFiles']!=con or len(result['result'])!=con or any(r['status']!=expected_status for r in result['result']):
        raise RuntimeError('upload status or independently verified file count failed')
    reset()

if __name__=='__main__':
    try:
        for mode in ('native','tus'):
            for size in (16,64,128,256):
                for _ in range(int(os.environ.get('LAB_REPEAT','1'))):run(mode,size,2)
    finally:reset()
