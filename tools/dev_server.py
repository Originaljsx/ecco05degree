"""Serve the repo locally and run the Lambda handler in-process.

    uv run --with icechunk --with zarr python tools/dev_server.py 8765
    open http://localhost:8765/?proxy=local

Static files come from the repo root; /ecco/ic/... goes to
proxy/handler.py exactly as Lambda would call it, with your X-EDL-Token
passed through. Outside AWS the handler reads the store's .https twin.
Without ?proxy=local the page uses the deployed proxy instead (its CORS
policy allows http://localhost:8000).
"""
import base64
import os
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "proxy"))
import handler  # noqa: E402


class Dev(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def do_GET(self):
        if not self.path.startswith("/ecco/"):
            return super().do_GET()
        headers = {k.lower(): v for k, v in self.headers.items()}
        r = handler.handler({"rawPath": self.path.split("?")[0], "headers": headers}, None)
        body = r["body"]
        body = base64.b64decode(body) if r.get("isBase64Encoded") else body.encode()
        self.send_response(r["statusCode"])
        for k, v in r.get("headers", {}).items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        if "/ecco/" in str(args[0] if args else ""):
            sys.stderr.write("%s\n" % (fmt % args))


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    ThreadingHTTPServer(("127.0.0.1", port), Dev).serve_forever()
