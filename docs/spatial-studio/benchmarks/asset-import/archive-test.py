import importlib.util,io,os,stat,tempfile,unittest,warnings,zipfile
from pathlib import Path
spec=importlib.util.spec_from_file_location('archive_lab',Path(__file__).with_name('archive-lab.py'));m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
class ArchiveTests(unittest.TestCase):
 def setUp(self):self.temp=tempfile.TemporaryDirectory();self.dir=Path(self.temp.name);self.out=self.dir/'out'
 def tearDown(self):self.temp.cleanup()
 def archive(self,entries):
  b=io.BytesIO()
  with warnings.catch_warnings(),zipfile.ZipFile(b,'w',compression=zipfile.ZIP_DEFLATED) as z:
   warnings.simplefilter('ignore',UserWarning)
   for name,data in entries:z.writestr(name,data)
  b.seek(0);return b
 def reject(self,entries,**kw):
  with self.assertRaises((ValueError,FileExistsError,NotADirectoryError,OSError)):m.extract(self.archive(entries),self.out,**kw)
  self.assertFalse(self.out.exists());self.assertEqual(list(self.dir.iterdir()),[])
 def test_valid_nested_bundle(self):
  v=m.extract(self.archive([('scene/main.blend',b'blend'),('scene/textures/wood.png',b'png')]),self.out)
  self.assertEqual(v['bytes'],8);self.assertEqual((self.out/'scene/textures/wood.png').read_bytes(),b'png')
 def test_traversal(self):self.reject([('../escape',b'x')])
 def test_absolute(self):self.reject([('/etc/secret',b'x')])
 def test_windows(self):self.reject([('C:\\x',b'x')])
 def test_casefold_collision(self):self.reject([('A.png',b'a'),('a.png',b'b')])
 def test_duplicate(self):self.reject([('a',b'a'),('a',b'b')])
 def test_expansion_limit(self):self.reject([('huge',bytes(3000000))],max_total=2000000,max_file=2000000)
 def test_too_many(self):self.reject([('a',b'a'),('b',b'b')],max_entries=1)
 def test_symlink(self):
  x=zipfile.ZipInfo('link');x.create_system=3;x.external_attr=(stat.S_IFLNK|0o777)<<16
  self.reject([(x,b'/etc')])
 def test_file_directory_collision(self):self.reject([('a',b'x'),('a/x',b'y')])
 def test_nested_zip_is_not_extracted(self):
  m.extract(self.archive([('nested.zip',self.archive([('../escape',b'x')]).getvalue())]),self.out)
  self.assertTrue((self.out/'nested.zip').is_file());self.assertFalse((self.dir/'escape').exists())
if __name__=='__main__':unittest.main(verbosity=2)
