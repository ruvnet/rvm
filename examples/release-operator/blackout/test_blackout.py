import hashlib
from pathlib import Path
import tempfile
import unittest
from blackout import prepare, verify

class BlackoutTests(unittest.TestCase):
    def test_recovery_rejects_same_size_corruption_and_incomplete_inputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            source=root/"input"
            source.write_bytes(b"original")
            rows={"asset":(hashlib.sha256(b"original").hexdigest(),8,"input")}
            dst=root/"verified"
            prepare(root,dst,rows)
            self.assertEqual((dst/"asset").read_bytes(),b"original")
            with self.assertRaises(FileExistsError):
                prepare(root,dst,rows)
            (dst/"asset").write_bytes(b"modified")
            with self.assertRaisesRegex(ValueError,"Digest"):
                verify(dst,rows)
            source.unlink()
            with self.assertRaises(FileNotFoundError):
                prepare(root,root/"incomplete",rows)
            self.assertFalse((root/"incomplete").exists())

    def test_offline_server_serves_ranges_without_an_upstream(self):
        import json
        import subprocess
        import sys
        from urllib.request import Request, urlopen
        from urllib.error import HTTPError
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            (root/"data").write_bytes(b"abcdef")
            fixture="from blackout import serve; from pathlib import Path; import sys; serve(Path(sys.argv[1]),0,{'data':('%s',6,'data')})" % hashlib.sha256(b"abcdef").hexdigest()
            child=subprocess.Popen([sys.executable,"-c",fixture,tmp],cwd=Path(__file__).parent,stdout=subprocess.PIPE,text=True)
            try:
                base=json.loads(child.stdout.readline())["origin"]
                with urlopen(Request(base+"/data",headers={"Range":"bytes=1-3"}),timeout=3) as r:
                    self.assertEqual((r.status,r.headers["Content-Range"],r.read()),(206,"bytes 1-3/6",b"bcd"))
                with urlopen(Request(base+"/data",method="HEAD"),timeout=3) as r:
                    self.assertEqual(r.read(),b"")
                    self.assertEqual(r.headers["Content-Length"],"6")
                for request,code in [(Request(base+"/data",headers={"Range":"bytes=9-12"}),416),(Request(base+"/unlisted"),404)]:
                    with self.assertRaises(HTTPError) as error:
                        urlopen(request,timeout=3)
                    self.assertEqual(error.exception.code,code)
            finally:
                child.terminate()
                child.wait(timeout=3)
                child.stdout.close()
