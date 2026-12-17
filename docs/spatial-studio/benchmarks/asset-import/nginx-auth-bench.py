import json,pathlib,subprocess,threading,time,os
bodydir=pathlib.Path('/var/tmp/spatial-asset-import-lab/nginx-body')
fixture='/var/tmp/spatial-asset-import-lab/fixture64.bin'
for mode in ['stream','buffered']:
 stop=threading.Event();peak=[0]
 def sample():
  while not stop.is_set():
   total=0
   for p in bodydir.rglob('*'):
    try:
     if p.is_file():total+=p.stat().st_size
    except FileNotFoundError:pass
   # Nginx can unlink the temporary path while keeping its descriptor open.
   master=int(pathlib.Path('/var/tmp/spatial-asset-import-lab/nginx.pid').read_text())
   workers=pathlib.Path(f'/proc/{master}/task/{master}/children').read_text().split()
   for worker in workers:
    for fd in pathlib.Path(f'/proc/{worker}/fd').glob('*'):
     try:
      if 'nginx-body/' in os.readlink(fd):total=max(total,os.stat(fd).st_size)
     except (FileNotFoundError,PermissionError,OSError):pass
   peak[0]=max(peak[0],total);time.sleep(.02)
 t=threading.Thread(target=sample);t.start()
 p=subprocess.run(['curl','--max-time','30','--limit-rate','8m','-sS','-o','/dev/null','-w','%{http_code} %{size_upload} %{time_total}','-T',fixture,'http://127.0.0.1:43871/'+mode+'/native/0123456789abcdef'],capture_output=True,text=True)
 stop.set();t.join()
 print(json.dumps({'mode':mode,'curlExit':p.returncode,'result':p.stdout,'stderr':p.stderr[-250:],'peakNginxTempBytes':peak[0]}),flush=True)
