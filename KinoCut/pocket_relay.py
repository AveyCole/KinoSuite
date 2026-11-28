"""KinoPortal transport for the macOS KinoCut host."""
import base64
from hashlib import sha256
from http.client import HTTPSConnection
from ipaddress import IPv4Address, IPv4Network
import json
from pathlib import Path
import re
import secrets
import socket
import ssl
from threading import Event
from time import monotonic
from urllib.parse import urlsplit

PROTOCOL = "KINOCUT-RELAY/1"
PRIVATE_NETWORKS = tuple(map(IPv4Network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))
TOKEN32 = re.compile(r"[a-f0-9]{32}\Z")
PIN = re.compile(r"[a-f0-9]{64}\Z")
MAX_MEDIA = 30 * 1024**3


def private_address(host):
    try:
        address = IPv4Address(host)
    except (ValueError, TypeError):
        return False
    return any(address in network for network in PRIVATE_NETWORKS)


class PocketRelay:
    def __init__(self):
        self.devices = []
        self.pairing = None
        self.connected = None
        self.entries = {}
        self.cancel = Event()
        self.tls = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        # KinoPortal issues a certificate per share. The advertised or pasted
        # SHA-256 pin is checked before any HTTP request is sent.
        self.tls.check_hostname = False
        self.tls.verify_mode = ssl.CERT_NONE

    def request(self, device, path, timeout, receive, missing_ok=False, method="GET"):
        host, port, pin = device
        client = HTTPSConnection(host,port,timeout=timeout,context=self.tls)
        try:
            client.connect()
            actual = sha256(client.sock.getpeercert(binary_form=True)).hexdigest()
            if not secrets.compare_digest(actual,pin):
                raise ValueError("The phone certificate changed. Start a fresh pairing.")
            client.request(method,path,headers={"Connection":"close","Content-Length":"0"})
            with client.getresponse() as response:
                if missing_ok and response.status in (404,405):
                    return []
                if response.status != 200:
                    raise ValueError("KinoPortal declined the request or the share expired.")
                return receive(response)
        finally:
            client.close()

    def discover(self):
        nonce = secrets.token_hex(16)
        found = {}
        with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as discovery:
            discovery.setsockopt(socket.SOL_SOCKET,socket.SO_BROADCAST,1)
            for _ in range(2):
                discovery.sendto(f"{PROTOCOL} {nonce}".encode("ascii"),("255.255.255.255",48763))
                deadline = monotonic()+.85
                while monotonic() < deadline and len(found) < 16:
                    discovery.settimeout(max(.01,deadline-monotonic()))
                    try:
                        packet,(host,_) = discovery.recvfrom(256)
                    except TimeoutError:
                        break
                    try:
                        version,reply_nonce,port,pin,name = packet.decode("ascii").split(" ")
                        port = int(port)
                        name = base64.b64decode(name,validate=True).decode("utf-8")
                    except (ValueError,UnicodeError):
                        continue
                    if version == PROTOCOL and reply_nonce == nonce and private_address(host) and 1 <= port <= 65535 and PIN.fullmatch(pin):
                        found[(host,port,pin)] = "".join(c for c in name if c.isprintable())[:60] or "Android phone"
        self.devices = list(found)
        return [{"index":index,"name":found[device]} for index,device in enumerate(self.devices)]

    def start_pair(self,index):
        if type(index) is not int or not 0 <= index < len(self.devices):
            raise ValueError("Find your phone again.")
        device = self.devices[index]
        challenge = secrets.token_hex(16)
        self.cancel.clear()
        self.pairing = device,challenge
        code = sha256(f"{PROTOCOL} {device[2]} {challenge}".encode("ascii")).hexdigest()[:12].upper()
        return " ".join(code[i:i+4] for i in range(0,12,4))

    def finish_pair(self):
        pairing,self.pairing = self.pairing,None
        if pairing is None or self.cancel.is_set():
            raise ValueError("Find your phone again.")
        device,challenge = pairing
        credential = self.request(device,"/pair/"+challenge,47,lambda response:response.read(33).decode("ascii"))
        if self.cancel.is_set() or not TOKEN32.fullmatch(credential):
            raise ValueError("Pairing canceled or incomplete.")
        return self.connect(device,credential)

    def manual(self,link):
        uri = urlsplit(link.strip())
        if (uri.scheme != "https" or uri.username is not None or uri.query or not private_address(uri.hostname)
                or not TOKEN32.fullmatch(uri.path[1:]) or not PIN.fullmatch(uri.fragment)):
            raise ValueError("Paste the complete KinoPortal pairing link.")
        return self.connect((uri.hostname,uri.port or 443,uri.fragment),uri.path[1:])

    def connect(self,device,credential):
        self.connected = (device,credential)
        self.entries.clear()
        try:
            return self.list("root")
        except (ValueError,OSError):
            self.connected = None
            raise

    def list(self, item):
        if item not in ("root","queue") and not TOKEN32.fullmatch(item):
            raise ValueError("The phone folder reference is invalid.")
        if self.connected is None:
            raise ValueError("Connect to KinoPortal first.")
        device,credential = self.connected
        entries = self.request(device,f"/{credential}/list/{item}",20,
                               lambda response:json.loads(response.read(16*1024**2+1)),missing_ok=item=="queue")
        if not isinstance(entries,list):
            raise ValueError("Unexpected KinoPortal folder response.")
        clean = []
        for entry in entries:
            if not isinstance(entry,dict) or not TOKEN32.fullmatch(str(entry.get("id",""))):
                continue
            if not isinstance(entry.get("name"),str) or type(entry.get("size")) is not int:
                continue
            clean.append({**entry,"name":entry["name"][:200],"folder":entry.get("folder") is True})
            self.entries[entry["id"]] = clean[-1]
        return clean

    def acknowledge(self,item):
        if self.connected is None or not TOKEN32.fullmatch(item):
            raise ValueError("Invalid completed transfer.")
        device,credential = self.connected
        self.request(device,f"/{credential}/ack/{item}",10,lambda response:None,missing_ok=True,method="POST")

    def pull(self,item,workspace):
        entry = self.entries.get(item)
        if self.connected is None or not entry or entry["folder"] or not TOKEN32.fullmatch(item):
            raise ValueError("Choose a video file to import.")
        if entry["size"] > MAX_MEDIA:
            raise ValueError("Each imported video must be under 30 GB.")
        self.cancel.clear()
        device,credential = self.connected
        id_ = secrets.token_hex(16)
        folder = workspace / ("phone-"+id_)
        name = re.sub(r'[<>:"/\\|?*\x00-\x1f]','_',entry["name"]).strip(" .") or "Video.mp4"
        target = folder / name[:200]
        folder.mkdir()

        def save(response):
            with target.open("xb") as output:
                while block := response.read(128*1024):
                    if self.cancel.is_set():
                        raise ValueError("Transfer canceled.")
                    if output.tell()+len(block) > MAX_MEDIA:
                        raise ValueError("Each imported video must be under 30 GB.")
                    output.write(block)
                if output.tell() == 0 or (entry["size"] > 0 and output.tell() != entry["size"]):
                    raise ValueError("The phone transfer was incomplete.")

        try:
            self.request(device,f"/{credential}/file/{item}",20,save)
        except BaseException:
            target.unlink(missing_ok=True)
            folder.rmdir()
            raise
        return {"id":id_}
