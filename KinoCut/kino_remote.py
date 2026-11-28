"""An opt-in local network phone remote for KinoCut transport controls."""

import hmac
import json
import secrets
import socket
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ipaddress import ip_address
from threading import Lock, Thread


PAGE = b"""<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>KinoCut Remote</title><style>body{background:#171717;color:#eee;font:18px system-ui;margin:32px auto;
max-width:480px;padding:0 16px}button,input{font:inherit}button{padding:10px;margin:4px}input{width:100%}</style>
<h1>KinoCut Remote</h1><label>Scrub timeline<input id=scrub type=range min=0 max=1000 value=0></label>
<p><button data-action=back>Back 1 s</button><button data-action=play>Play / pause</button>
<button data-action=forward>Forward 1 s</button><button data-action=marker>Drop marker</button></p>
<output id=status role=status></output><script>
const token=location.hash.slice(1), statusLine=document.querySelector('#status'), scrub=document.querySelector('#scrub');
async function send(action,value){
  try{
    const reply=await fetch('/control',{method:'POST',headers:{'X-KinoCut-Remote':token},body:JSON.stringify({action,value})});
    statusLine.value=reply.ok?'Sent':'Open the current pairing link from KinoCut.';
  }catch{statusLine.value='Could not reach KinoCut.';}
}
for(const button of document.querySelectorAll('[data-action]'))button.onclick=()=>send(button.dataset.action);
let pulse;
scrub.oninput=()=>{clearTimeout(pulse);pulse=setTimeout(()=>send('scrub',Number(scrub.value)/1000),70);};
scrub.onchange=()=>{clearTimeout(pulse);send('scrub',Number(scrub.value)/1000);};
</script>"""


class RemoteHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def result(self, code, data=b"", kind="text/plain"):
        self.send_response(code)
        self.send_header("Content-Type",kind)
        self.send_header("Cache-Control","no-store")
        self.send_header("Content-Length",str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def local_client(self):
        client = ip_address(self.client_address[0])
        return client.is_private or client.is_link_local

    def do_GET(self):
        if self.path != "/" or not self.local_client():
            self.result(404)
        else:
            self.result(200,PAGE,"text/html; charset=utf-8")

    def do_POST(self):
        token = self.headers.get("X-KinoCut-Remote","").encode("utf-8")
        if self.path != "/control" or not self.local_client() or not hmac.compare_digest(token,self.server.token.encode()):
            self.result(403)
            return
        try:
            size = int(self.headers.get("Content-Length","0"))
            if not 0 < size <= 256:
                raise ValueError
            data = json.loads(self.rfile.read(size))
            action = data["action"]
            if action not in ("back","forward","play","marker","scrub"):
                raise ValueError
            value = float(data.get("value",0)) if action == "scrub" else 0
            if not 0 <= value <= 1:
                raise ValueError
        except (ValueError,KeyError,TypeError):
            self.result(400)
            return
        with self.server.queue_lock:
            self.server.commands.append([action,value])
        self.result(204)


class PhoneRemote:
    def __init__(self):
        self.server = None
        self.lock = Lock()

    def start(self):
        with self.lock:
            if self.server is None:
                with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as probe:
                    probe.connect(("192.0.2.1",80))
                    address = probe.getsockname()[0]
                self.server = ThreadingHTTPServer(("0.0.0.0",0),RemoteHandler)
                self.server.token = secrets.token_urlsafe(18)
                self.server.address = address
                self.server.commands = deque(maxlen=32)
                self.server.queue_lock = Lock()
                Thread(target=self.server.serve_forever,daemon=True).start()
            return f"http://{self.server.address}:{self.server.server_port}/#{self.server.token}"

    def stop(self):
        with self.lock:
            if self.server is None:
                return
            self.server.shutdown()
            self.server.server_close()
            self.server = None

    def drain(self):
        with self.lock:
            if self.server is None:
                return []
            with self.server.queue_lock:
                commands = list(self.server.commands)
                self.server.commands.clear()
                return commands
