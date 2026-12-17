"""Disposable zip extraction experiment; not production hardened or a general archive tool."""
import os, shutil, stat, tempfile, unicodedata, zipfile
from pathlib import Path

def extract(source, destination, *, max_entries=100, max_total=4*1024*1024, max_file=2*1024*1024):
    dest=Path(destination)
    if dest.exists() or dest.is_symlink(): raise ValueError('destination exists')
    stage=Path(tempfile.mkdtemp(prefix='.extract-',dir=dest.parent))
    root=os.open(stage,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    seen=set();total=0
    try:
        with zipfile.ZipFile(source) as archive:
            infos=archive.infolist()
            if len(infos)>max_entries: raise ValueError('entry count')
            for info in infos:
                name=unicodedata.normalize('NFC',info.filename)
                if not name or '\\' in name or '\0' in name or name.startswith('/') or ':' in name:
                    raise ValueError('unsafe path')
                parts=name.rstrip('/').split('/')
                if any(p in ('','.','..') or len(p.encode())>255 for p in parts): raise ValueError('unsafe component')
                key='/'.join(parts).casefold()
                if key in seen: raise ValueError('duplicate')
                seen.add(key)
                mode=(info.external_attr>>16)&0xffff
                if stat.S_ISLNK(mode) or (stat.S_IFMT(mode) not in (0,stat.S_IFREG,stat.S_IFDIR)):
                    raise ValueError('link or special file')
                if info.file_size>max_file or total+info.file_size>max_total: raise ValueError('size')
                fd=os.dup(root)
                try:
                    for part in parts[:-1] if not info.is_dir() else parts:
                        try:os.mkdir(part,0o700,dir_fd=fd)
                        except FileExistsError:pass
                        new=os.open(part,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=fd)
                        os.close(fd);fd=new
                    if info.is_dir():continue
                    out=os.open(parts[-1],os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600,dir_fd=fd)
                    with os.fdopen(out,'wb') as target, archive.open(info) as stream:
                        count=0
                        while True:
                            block=stream.read(65536)
                            if not block:break
                            count+=len(block);total+=len(block)
                            if count>max_file or total>max_total:raise ValueError('expanded size')
                            target.write(block)
                        if count!=info.file_size:raise ValueError('size mismatch')
                finally:os.close(fd)
        os.close(root);root=None
        os.rename(stage,dest)
        return {'files':len(seen),'bytes':total}
    finally:
        if root is not None:os.close(root)
        if stage.exists():shutil.rmtree(stage)
