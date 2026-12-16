"""Against disposable localhost port 43870, never production."""
import hashlib,http.client,json,socket,subprocess,time,os
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
host='127.0.0.1';port=43870;data=Path(os.environ.get('ASSET_IMPORT_LAB_ROOT','/var/tmp/spatial-asset-import-lab'))/'data'
token='Bearer lab-only-token';tus={'authorization':token,'tus-resumable':'1.0.0'}
def call(method,path,body=None,headers=None):
 c=http.client.HTTPConnection(host,port,timeout=30);c.request(method,path,body,headers or {});r=c.getresponse();value=(r.status,{k.lower():v for k,v in r.getheaders()},r.read());c.close();return value
def check(name,condition):
 print(json.dumps({'test':name,'pass':bool(condition)}),flush=True)
 if not condition:raise AssertionError(name)
check('unauthorized-tus-create',call('POST','/tus',headers={'tus-resumable':'1.0.0','upload-length':'2097152'})[0]==401)
h={**tus,'upload-length':str(2*1024*1024)}
a,headers,_=call('POST','/tus',headers=h);check('create',a==201)
location=headers['location'];p=bytes([42])*1024*1024
h={**tus,'upload-offset':'0','content-type':'application/offset+octet-stream'}
check('first-chunk',call('PATCH',location,p,h)[0]==204)
check('wrong-offset',call('PATCH',location,b'x',h)[0]==409)
check('wrong-token',call('HEAD',location,headers={'authorization':'Bearer incorrect','tus-resumable':'1.0.0'})[0]==401)
check('offset-before-restart',call('HEAD',location,headers=tus)[1].get('upload-offset')=='1048576')
subprocess.run(['docker','restart','-t','2','spatial-import-upload-lab'],check=True,stdout=subprocess.DEVNULL)
for _ in range(100):
 try:
  if call('GET','/stats')[0]==200:break
 except OSError:time.sleep(.1)
else:raise RuntimeError('restart')
check('offset-after-restart',call('HEAD',location,headers=tus)[1].get('upload-offset')=='1048576')
h['upload-offset']='1048576'
check('resume',call('PATCH',location,p,h)[0]==204)
check('offset-complete',call('HEAD',location,headers=tus)[1].get('upload-offset')=='2097152')
stored=data/'tus'/location.rsplit('/',1)[-1]
check('resumed-content-sha256',hashlib.sha256(stored.read_bytes()).digest()==hashlib.sha256(p+p).digest())
# An interrupted PATCH can leave a partially advanced offset. The resumed client
# must consult HEAD and continue from the server's offset, not assume chunk atomicity.
a,headers,_=call('POST','/tus',headers={**tus,'upload-length':'1048576'})
check('interrupt-create',a==201)
interrupted=headers['location'];body=bytes([19])*1048576
wire=(f'PATCH {interrupted} HTTP/1.1\r\nHost: localhost\r\nAuthorization: {token}\r\nTus-Resumable: 1.0.0\r\nUpload-Offset: 0\r\nContent-Type: application/offset+octet-stream\r\nContent-Length: 1048576\r\n\r\n').encode()
sock=socket.create_connection((host,port));sock.sendall(wire);sock.sendall(body[:262144]);sock.close();time.sleep(1)
resp=call('HEAD',interrupted,headers=tus);offset=int(resp[1].get('upload-offset','-1'))
check('interrupted-patch-offset',resp[0]==200 and 0<=offset<=262144)
print(json.dumps({'test':'observed-interrupted-offset','offset':offset,'bytesSent':262144}),flush=True)
h2={**tus,'upload-offset':str(offset),'content-type':'application/offset+octet-stream'}
check('resume-interrupted-patch',call('PATCH',interrupted,body[offset:],h2)[0]==204)
stored2=data/'tus'/interrupted.rsplit('/',1)[-1]
check('interrupted-patch-sha256',hashlib.sha256(stored2.read_bytes()).digest()==hashlib.sha256(body).digest())
# Two simultaneous requests to one offset must not interleave bytes.
a,headers,_=call('POST','/tus',headers={**tus,'upload-length':'2097152'})
check('race-create',a==201)
race=headers['location'];barrier=Barrier(2)
def race_write(byte):
 barrier.wait()
 return call('PATCH',race,bytes([byte])*2097152,{**tus,'upload-offset':'0','content-type':'application/offset+octet-stream'})[0]
with ThreadPoolExecutor(max_workers=2) as pool:
 statuses=list(pool.map(race_write,[21,22]))
check('race-one-winner',statuses.count(204)==1 and all(status in (204,409,423) for status in statuses))
print(json.dumps({'test':'race-observed-statuses','statuses':statuses}),flush=True)
race_bytes=(data/'tus'/race.rsplit('/',1)[-1]).read_bytes()
check('race-content-not-mixed',race_bytes in (bytes([21])*2097152,bytes([22])*2097152))
wrong={'authorization':token,'x-sha256':'0'*64,'content-length':str(len(p))}
check('native-wrong-hash',call('PUT','/native/0000000000000001',p,wrong)[0]==422)
check('native-wrong-hash-cleaned',not (data/'0000000000000001.part').exists())
req=(f'PUT /native/0000000000000002 HTTP/1.1\r\nHost: localhost\r\nAuthorization: {token}\r\nContent-Length: 8388608\r\nX-Sha256: '+('0'*64)+'\r\n\r\n').encode()
s=socket.create_connection((host,port));s.sendall(req);s.sendall(p);s.close();time.sleep(1)
check('native-interrupted-cleaned',not (data/'0000000000000002.part').exists())
