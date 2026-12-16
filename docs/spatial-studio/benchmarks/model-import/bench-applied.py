import subprocess,resource,time,sys,json,os
name=sys.argv[1]
start=time.perf_counter()
p=subprocess.run(['blender','-b','--factory-startup','-Y','--python-exit-code','1','/work/'+name+'.blend','--python','/work/export-apply.py'],stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
r=resource.getrusage(resource.RUSAGE_CHILDREN)
print(json.dumps({'name':name,'exit':p.returncode,'seconds':round(time.perf_counter()-start,3),'peak_rss_kib':r.ru_maxrss,'user_s':round(r.ru_utime,3),'system_s':round(r.ru_stime,3),'input_bytes':os.path.getsize('/work/'+name+'.blend'),'output_bytes':os.path.getsize('/work/model-applied.glb') if p.returncode==0 else None,'log_tail':p.stdout.decode(errors='replace').splitlines()[-5:]}))
if p.returncode==0: os.replace('/work/model-applied.glb','/work/'+name+'.glb')
