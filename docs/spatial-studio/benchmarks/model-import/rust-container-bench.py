import subprocess,resource,time,sys,json,os,struct
f=sys.argv[1];o='/tmp/out.glb';start=time.perf_counter()
p=subprocess.run(['/usr/local/bin/dwg-to-gltf',f,o],capture_output=True,text=True)
r=resource.getrusage(resource.RUSAGE_CHILDREN)
a={'name':f,'exit':p.returncode,'seconds':round(time.perf_counter()-start,5),'peak_rss_kib':r.ru_maxrss,'input_bytes':os.path.getsize(f),'output_bytes':os.path.getsize(o) if p.returncode==0 and os.path.isfile(o) else None}
if a['output_bytes']:
 b=open(o,'rb').read();j=json.loads(b[20:20+struct.unpack_from('<I',b,12)[0]])
 a.update(meshes=len(j.get('meshes',[])),modes=[q.get('mode',4) for m in j.get('meshes',[]) for q in m['primitives']])
print(json.dumps(a))
