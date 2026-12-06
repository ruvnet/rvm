"""Stage or serve a byte-verified, offline RVM workbench using Python 3.11+."""
import argparse
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import shutil
import tempfile
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent

def assets():
    rows = {}
    for line in (HERE / "assets.tsv").read_text().splitlines():
        digest, size, path, source = line.split("\t")
        rows[path] = (digest, int(size), source)
    return rows

def verify(root, rows):
    for name, (digest, size, _) in rows.items():
        file = root / name
        if file.stat().st_size != size:
            raise ValueError("Size mismatch: " + name)
        with file.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                raise ValueError("Digest mismatch: " + name)

def prepare(workbench, destination, rows):
    if destination.exists():
        raise FileExistsError(destination)
    with tempfile.TemporaryDirectory(dir=destination.parent) as tmp:
        stage = Path(tmp) / "stage"
        for name, (_, _, source) in rows.items():
            target = stage / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(workbench / source, target)
        verify(stage, rows)
        stage.rename(destination)

def serve(root, port, rows):
    verify(root, rows)
    class Handler(BaseHTTPRequestHandler):
        def do_HEAD(self):
            self.respond(False)
        def do_GET(self):
            self.respond(True)
        def log_message(self, *args):
            pass
        def respond(self, body):
            name = urlsplit(self.path).path.removeprefix("/") or "index.html"
            if name not in rows:
                self.send_error(404)
                return
            digest, size, _ = rows[name]
            start, end = 0, size - 1
            requested = self.headers.get("Range")
            if requested:
                match = re.fullmatch(r"bytes=(\d+)-(\d*)", requested)
                if match:
                    start = int(match[1])
                    end = min(int(match[2]), end) if match[2] else end
                if not match or start > end:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.end_headers()
                    return
            self.send_response(206 if requested else 200)
            mime = {".mjs":"text/javascript",".js":"text/javascript",".wasm":"application/wasm",
                    ".css":"text/css",".html":"text/html",".json":"application/json"}.get(Path(name).suffix,"application/octet-stream")
            for key, value in {"Content-Type":mime,"Content-Length":str(end-start+1),
                               "Accept-Ranges":"bytes","ETag":f'"{digest}"',
                               "Cross-Origin-Opener-Policy":"same-origin","Cross-Origin-Embedder-Policy":"require-corp",
                               "Cross-Origin-Resource-Policy":"same-origin","Content-Security-Policy":"connect-src 'self' blob: data:"}.items():
                self.send_header(key,value)
            if requested:
                self.send_header("Content-Range",f"bytes {start}-{end}/{size}")
            self.end_headers()
            if body:
                with (root/name).open("rb") as f:
                    f.seek(start)
                    remaining = end-start+1
                    try:
                        while remaining:
                            block = f.read(min(256*1024,remaining))
                            if not block: raise OSError("Asset shortened during serving")
                            self.wfile.write(block)
                            remaining -= len(block)
                    except (BrokenPipeError,ConnectionResetError):
                        pass
    with ThreadingHTTPServer(("127.0.0.1",port),Handler) as server:
        print(json.dumps({"origin":f"http://127.0.0.1:{server.server_port}","assets":len(rows),
                          "bytes":sum(v[1] for v in rows.values())}),flush=True)
        server.serve_forever()

if __name__ == "__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    sub=parser.add_subparsers(dest="action",required=True)
    p=sub.add_parser("prepare")
    p.add_argument("workbench",type=Path)
    p.add_argument("destination",type=Path)
    p=sub.add_parser("serve")
    p.add_argument("root",type=Path)
    p.add_argument("--port",type=int,default=0)
    args=parser.parse_args()
    if args.action=="prepare":
        prepare(args.workbench,args.destination,assets())
    else:
        serve(args.root,args.port,assets())
