"""Public video discovery and download for KinoCut's optional online workspace."""

from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import contextmanager
from email.utils import parsedate_to_datetime
from html import unescape
from html.parser import HTMLParser
from http.client import HTTPSConnection, HTTPException
from ipaddress import ip_address
import json
from pathlib import PurePosixPath
import re
import socket
import ssl
from threading import Lock
from time import monotonic, time
from urllib.parse import parse_qs, quote, unquote, urlencode, urldefrag, urljoin, urlsplit

VIDEO_TYPES = {".mp4", ".m4v", ".mov", ".webm", ".mkv", ".ogv", ".ogg"}
USER_AGENT = "KinoCut-Excavator/1.0 (interactive video research)"
SSL = ssl.create_default_context()
MAX_SCAN = 3 * 1024 * 1024
MAX_IMPORT = 2 * 1024**3
MAX_YOUTUBE_COOKIES = 128 * 1024
COOLDOWNS = {}
NETWORK_LOCK = Lock()


class RateLimited(ValueError):
    def __init__(self, host, seconds):
        self.seconds = max(1,int(seconds + .999))
        super().__init__(f"{host} asked KinoCut to wait {self.seconds} seconds before retrying.")


class YouTubeSignInRequired(ValueError):
    pass


def retry_seconds(value):
    try:
        return max(1,int(value))
    except (ValueError,TypeError):
        try:
            return max(1,parsedate_to_datetime(value).timestamp()-time())
        except (ValueError,TypeError,OverflowError):
            return 60


class PublicConnection(HTTPSConnection):
    def connect(self):
        endpoints = socket.getaddrinfo(self.host, self.port, type=socket.SOCK_STREAM)
        targets = list(dict.fromkeys(address[0] for _, _, _, _, address in endpoints))
        if not targets or any(not ip_address(address).is_global or ip_address(address).is_multicast
                              for address in targets):
            raise ValueError("Excavator opens public web addresses only.")
        error = None
        for address in targets:
            try:
                sock = socket.create_connection((address, self.port), timeout=self.timeout)
                try:
                    self.sock = SSL.wrap_socket(sock, server_hostname=self.host)
                    return
                except Exception:
                    sock.close()
                    raise
            except OSError as exc:
                error = exc
        raise error


def checked_url(value):
    parts = urlsplit(urldefrag(value)[0])
    if (parts.scheme != "https" or not parts.hostname or parts.username or parts.password or
            parts.port not in (None, 443) or any(ord(ch) < 32 for ch in value)):
        raise ValueError("Use a public HTTPS address.")
    return parts


@contextmanager
def public_get(url, accept="*/*", byte_range=None):
    for _ in range(5):
        parts = checked_url(url)
        host = parts.hostname.encode("idna").decode()
        with NETWORK_LOCK:
            wait = COOLDOWNS.get(host,0) - monotonic()
        if wait > 0:
            raise RateLimited(host,wait)
        conn = PublicConnection(host, timeout=9)
        path = quote(parts.path or "/", safe="/:+%~!$&'()*,;=@")
        if parts.query:
            path += "?" + quote(parts.query, safe="/:+%~!$&'()*,;=@?[]")
        try:
            headers = {"User-Agent":USER_AGENT,"Accept":accept}
            if byte_range:
                headers["Range"] = byte_range
            conn.request("GET",path,headers=headers)
            response = conn.getresponse()
            if response.status == 429:
                wait = retry_seconds(response.getheader("Retry-After"))
                with NETWORK_LOCK:
                    COOLDOWNS[host] = monotonic() + wait
                raise RateLimited(host,wait)
            if response.status in (301,302,303,307,308) and response.getheader("Location"):
                url = urljoin(url,response.getheader("Location"))
                continue
            if not 200 <= response.status < 300:
                raise ValueError(f"{host} returned HTTP {response.status}.")
            yield url, response
            return
        finally:
            conn.close()
    raise ValueError("The website redirected too many times.")


def read_small(url, accept):
    with public_get(url, accept) as (final, response):
        data = response.read(MAX_SCAN+1)
        if len(data) > MAX_SCAN:
            raise ValueError("This page exceeds the scan limit.")
        return final, response.getheader("Content-Type",""), data


def api_json(url):
    _, _, data = read_small(url, "application/json")
    return json.loads(data)


def clean(value):
    if isinstance(value, list):
        value = ", ".join(str(item) for item in value)
    return re.sub(r"\s+", " ", unescape(re.sub(r"<[^>]+>", "", str(value or "")))).strip()[:280]


def duration_value(value):
    try:
        if isinstance(value,str) and ":" in value:
            result = 0
            for component in value.split(":"):
                result = result*60 + float(component)
        elif isinstance(value,str) and value.startswith("PT"):
            fields = re.fullmatch(r"PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?",value)
            if not fields:
                return None
            result = sum(float(part or 0)*factor for part,factor in zip(fields.groups(),(3600,60,1)))
        else:
            result = float(value)
    except (TypeError,ValueError,OverflowError):
        return None
    return result if 0 < result < 86400 else None


def item(title, provider, page, media="", license_note="", credit="", reference="", thumbnail="", duration=None):
    return {"title":clean(title) or "Untitled video", "provider":provider, "page":page,
            "media":media, "license":clean(license_note), "credit":clean(credit), "reference":reference,
            "thumbnail":thumbnail if thumbnail.startswith("https://") else "", "duration":duration_value(duration)}


def commons(query):
    params = {"action":"query","generator":"search","gsrsearch":query + " filetype:video",
              "gsrnamespace":6,"gsrlimit":12,"prop":"imageinfo","format":"json","formatversion":2,
              "iiprop":"url|mime|size|metadata|extmetadata","iiurlwidth":320,
              "iiextmetadatafilter":"Artist|LicenseShortName"}
    data = api_json("https://commons.wikimedia.org/w/api.php?" + urlencode(params))
    out = []
    for page in data.get("query",{}).get("pages",[]):
        info = (page.get("imageinfo") or [{}])[0]
        mime = info.get("mime","")
        if not info.get("url") or not (mime.startswith("video/") or mime == "application/ogg"):
            continue
        meta = info.get("extmetadata",{})
        metadata = {row.get("name","").lower():row.get("value") for row in info.get("metadata",[])}
        out.append(item(page.get("title","").removeprefix("File:"),"Wikimedia Commons",info.get("descriptionurl",""),
                        info["url"],meta.get("LicenseShortName",{}).get("value"),meta.get("Artist",{}).get("value"),
                        thumbnail=info.get("thumburl",""),duration=info.get("duration") or metadata.get("duration") or metadata.get("length")))
    return out


def archive(query):
    terms = re.findall(r"[\w'-]+", query)[:20]
    if not terms:
        return []
    query = ' AND '.join(f'("{word}")' for word in terms)
    params = [("q",f"({query}) AND mediatype:movies AND -access-restricted-item:true"),
              ("output","json"),("rows","12"),("page","1")] + [
              ("fl[]",field) for field in ("identifier","title","creator","licenseurl","runtime","duration")]
    data = api_json("https://archive.org/advancedsearch.php?" + urlencode(params))
    out = []
    for row in data.get("response",{}).get("docs",[]):
        identifier = row.get("identifier","")
        if re.fullmatch(r"[\w.-]{1,180}",identifier):
            out.append(item(row.get("title"),"Internet Archive","https://archive.org/details/"+identifier,
                            license_note=row.get("licenseurl"),credit=row.get("creator"),reference=identifier,
                            thumbnail="https://archive.org/services/img/"+identifier,duration=row.get("runtime") or row.get("duration")))
    return out


def nasa(query):
    params = {"q":query,"media_type":"video","page_size":12}
    data = api_json("https://images-api.nasa.gov/search?" + urlencode(params))
    out = []
    for entry in data.get("collection",{}).get("items",[])[:12]:
        row = (entry.get("data") or [{}])[0]
        identifier = row.get("nasa_id","")
        thumb = next((link.get("href","") for link in entry.get("links",[]) if link.get("rel") == "preview"),"")
        if thumb.startswith("http://images-assets.nasa.gov/"):
            thumb = "https" + thumb[4:]
        if identifier:
            out.append(item(row.get("title"),"NASA","https://images.nasa.gov/details/" + quote(identifier,safe=""),
                            license_note="NASA usage guidelines",credit=row.get("photographer") or row.get("center"),
                            reference=identifier,thumbnail=thumb,duration=row.get("duration")))
    return out


def _youtube_data(resource, parameters, key):
    if not isinstance(key, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{20,100}", key):
        raise ValueError("Enter a valid YouTube Data API key.")
    connection = PublicConnection("www.googleapis.com", timeout=9)
    try:
        connection.request("GET", "/youtube/v3/" + resource + "?" + urlencode(parameters),
                           headers={"Accept":"application/json","x-goog-api-key":key,"User-Agent":USER_AGENT})
        response = connection.getresponse()
        if response.status == 400:
            raise ValueError("YouTube rejected the API key. Check that you copied the full key.")
        if response.status == 403:
            raise ValueError("YouTube denied access. Check that YouTube Data API v3 is enabled and allowed by the key’s restrictions, and that you have quota left.")
        if response.status == 429:
            raise ValueError("YouTube is rate limiting requests. Try again shortly.")
        if response.status != 200:
            raise ValueError(f"YouTube returned HTTP {response.status}.")
        data = response.read(MAX_SCAN + 1)
        if len(data) > MAX_SCAN:
            raise ValueError("YouTube returned too much data.")
        return json.loads(data)
    finally:
        connection.close()


def validate_youtube_key(key):
    _youtube_data("videos", {"part":"id","id":"M7lc1UVf-VE"}, key)


def youtube_link(address):
    parsed = urlsplit(address)
    if parsed.scheme != "https" or parsed.netloc.lower() not in {
        "youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be",
    }:
        return None
    if parsed.netloc.lower() == "youtu.be":
        video = parsed.path.removeprefix("/").removesuffix("/")
    elif parsed.path == "/watch":
        video = parse_qs(parsed.query).get("v", [""])[0]
    else:
        match = re.fullmatch(r"/(?:shorts|live)/([^/]+)/?", parsed.path)
        video = match[1] if match else ""
    if not re.fullmatch(r"[A-Za-z0-9_-]{11}", video):
        raise ValueError("Paste a link to one YouTube video or Short.")
    return video


def youtube_cookies(data):
    try:
        lines = data.decode("utf-8-sig").splitlines()
    except UnicodeDecodeError:
        raise ValueError("Choose a UTF-8 YouTube cookies file.") from None
    if not lines or lines[0].strip() not in {"# Netscape HTTP Cookie File", "# HTTP Cookie File"}:
        raise ValueError("Choose a Netscape-format YouTube cookies file.")
    cookies = []
    for line in lines[1:]:
        if line.startswith("#") and not line.startswith("#HttpOnly_"):
            continue
        fields = line.split("\t")
        if len(fields) != 7:
            continue
        domain = fields[0].removeprefix("#HttpOnly_").lstrip(".").lower()
        if domain == "youtube.com" or domain.endswith(".youtube.com"):
            cookies.append(line)
    if not cookies:
        raise ValueError("This file has no YouTube cookies. Export cookies for youtube.com after signing in.")
    return ("\n".join(["# Netscape HTTP Cookie File", *cookies]) + "\n").encode("utf-8")


def youtube(query, key):
    results = _youtube_data("search",{"part":"snippet","type":"video","maxResults":12,"q":query[:200]},key).get("items",[])
    video_ids = [entry.get("id",{}).get("videoId","") for entry in results]
    video_ids = [id_ for id_ in video_ids if re.fullmatch(r"[a-zA-Z0-9_-]{11}",id_)]
    details = _youtube_data("videos",{"part":"snippet,contentDetails","id":",".join(video_ids)},key) if video_ids else {}
    by_id = {entry["id"]:entry for entry in details.get("items",[])}
    out = []
    for id_ in video_ids:
        entry = by_id.get(id_)
        if not entry:
            continue
        snippet = entry.get("snippet",{})
        images = snippet.get("thumbnails",{})
        thumb = (images.get("medium") or images.get("default") or {}).get("url","")
        out.append(item(snippet.get("title"),"YouTube","https://www.youtube.com/watch?v="+id_,
                        credit=snippet.get("channelTitle"),thumbnail=thumb,
                        duration=entry.get("contentDetails",{}).get("duration")))
    return out


def search(query, choice):
    providers = {"archive":archive,"nasa":nasa,"commons":commons}
    sources = providers if choice == "all" else {choice:providers[choice]}
    groups, errors = {}, []
    with ThreadPoolExecutor(max_workers=len(sources)) as pool:
        futures = {pool.submit(scan,query):name for name,scan in sources.items()}
        for result in as_completed(futures):
            name = futures[result]
            try:
                groups[name] = result.result()
            except (ValueError, OSError, HTTPException) as exc:
                errors.append(f"{name.title()} · {exc}")
    # Interleave collections so each has a place near the start of the list.
    items = []
    for index in range(12):
        for name in sources:
            group = groups.get(name,[])
            if index < len(group):
                items.append(group[index])
    return items, errors


class VideoLinks(HTMLParser):
    def __init__(self):
        super().__init__()
        self.video = []
        self.pages = []
        self.license = ""
        self.title = []
        self.in_title = False

    def handle_data(self, data):
        if self.in_title:
            self.title.append(data)

    def handle_endtag(self, tag):
        if tag == "title":
            self.in_title = False

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "title":
            self.in_title = True
        if tag in ("video","source") and attrs.get("src"):
            mime = attrs.get("type","")
            if not mime or mime.startswith("video/"):
                self.video.append(attrs["src"])
        if tag == "meta" and (attrs.get("property") or attrs.get("name")) in (
                "og:video","og:video:url","og:video:secure_url","twitter:player:stream"):
            if attrs.get("content"):
                self.video.append(attrs["content"])
        if tag == "a" and attrs.get("href"):
            if suffix(attrs["href"]) in VIDEO_TYPES:
                self.video.append(attrs["href"])
            elif len(self.pages) < 100:
                self.pages.append(attrs["href"])
        if tag in ("link","a") and "license" in (attrs.get("rel") or "").split():
            self.license = attrs.get("href") or ""


def suffix(url):
    return PurePosixPath(unquote(urlsplit(url).path)).suffix.lower()


def scan_site(seed, follow):
    root = checked_url(seed)
    found, visited, queue = {}, set(), [seed]
    while queue and len(visited) < (6 if follow else 1) and len(found) < 30:
        page = urldefrag(queue.pop(0))[0]
        if page in visited:
            continue
        visited.add(page)
        try:
            with public_get(page, "text/html,video/*,*/*;q=.5") as (final,response):
                mime = response.getheader("Content-Type","").split(";",1)[0]
                if mime.startswith("video/") or suffix(final) in VIDEO_TYPES:
                    found[final] = item(PurePosixPath(unquote(urlsplit(final).path)).name,
                                        root.hostname,page,final)
                    continue
                if mime not in ("text/html","application/xhtml+xml"):
                    if len(visited) == 1:
                        raise ValueError("This address did not return a video or a web page.")
                    continue
                content = response.read(MAX_SCAN+1)
        except (ValueError,OSError,HTTPException):
            if len(visited) == 1:
                raise
            continue
        parser = VideoLinks()
        parser.feed(content[:MAX_SCAN].decode("utf-8",errors="replace"))
        title = clean("".join(parser.title))
        for link in parser.video[:30]:
            direct = urldefrag(urljoin(final,link))[0]
            if urlsplit(direct).scheme != "https":
                continue
            basename = PurePosixPath(unquote(urlsplit(direct).path)).name
            found.setdefault(direct,item(title or basename,root.hostname,final,direct,
                                         urljoin(final,parser.license) if parser.license else "License not listed"))
        if follow:
            for link in parser.pages:
                next_page = urldefrag(urljoin(final,link))[0]
                parts = urlsplit(next_page)
                if (parts.hostname == root.hostname and parts.scheme == "https" and not parts.query and
                        not suffix(next_page) and next_page not in visited and next_page not in queue):
                    queue.append(next_page)
    return list(found.values())[:30], []


def mp4_duration(data):
    for match in re.finditer(b"mvhd",data):
        index = match.start()
        if index < 4 or index+32 > len(data):
            continue
        size = int.from_bytes(data[index-4:index],"big")
        version = data[index+4]
        if size < 32 or size > 1024 or version not in (0,1):
            continue
        rate_at = index + (24 if version else 16)
        rate = int.from_bytes(data[rate_at:rate_at+4],"big")
        length = int.from_bytes(data[rate_at+4:rate_at+(12 if version else 8)],"big")
        result = duration_value(length/rate) if rate else None
        if result:
            return result
    return None


def media_duration(result):
    if result.get("duration"):
        return result["duration"]
    if result["provider"] == "YouTube":
        return None
    url = resolve(result)
    if suffix(url) not in (".mp4",".m4v",".mov"):
        return None
    limit = 256 * 1024
    with public_get(url,"video/*",f"bytes=0-{limit-1}") as (_,response):
        found = mp4_duration(response.read(limit))
        if found:
            return found
        content_range = response.getheader("Content-Range","")
        total = content_range.rsplit("/",1)[-1]
    if total.isdecimal() and int(total) > limit:
        with public_get(url,"video/*",f"bytes=-{limit}") as (_,response):
            return mp4_duration(response.read(limit))
    return None


def thumbnail_bytes(result):
    if not result.get("thumbnail"):
        raise ValueError("This result has no thumbnail.")
    _,mime,image = read_small(result["thumbnail"],"image/avif,image/webp,image/png,image/jpeg")
    mime = mime.split(";",1)[0].lower()
    if mime not in ("image/jpeg","image/png","image/webp","image/gif","image/avif"):
        raise ValueError("The source did not return a thumbnail.")
    return mime,image


def resolve(result):
    if result["media"]:
        return result["media"]
    identifier = result["reference"]
    if result["provider"] == "NASA":
        data = api_json("https://images-api.nasa.gov/asset/" + quote(identifier,safe=""))
        assets = [entry.get("href","") for entry in data.get("collection",{}).get("items",[])]
        assets = ["https" + url[4:] if url.startswith("http://images-assets.nasa.gov/") else url for url in assets]
        files = [url for url in assets if url.startswith("https://") and suffix(url) in VIDEO_TYPES]
        for label in ("~medium", "~large", "~small", "~orig"):
            preferred = next((url for url in files if label in url),None)
            if preferred:
                return preferred
        if files:
            return files[0]
    elif result["provider"] == "Internet Archive":
        data = api_json("https://archive.org/metadata/" + quote(identifier,safe=""))
        files = [entry for entry in data.get("files",[]) if suffix(entry.get("name","")) in VIDEO_TYPES and
                 str(entry.get("private","")).lower() != "true"]
        def rank(entry):
            name = entry.get("name","")
            try:
                size = int(entry.get("size",0))
            except ValueError:
                size = 0
            return (size > MAX_IMPORT, suffix(name) != ".mp4", size == 0, size)
        if files:
            name = min(files,key=rank)["name"]
            return "https://archive.org/download/" + quote(identifier,safe="") + "/" + quote(name,safe="/")
    raise ValueError("No downloadable video file was listed for this result.")


def download(url, folder, job):
    with public_get(url, "video/*,application/octet-stream") as (final,response):
        mime = response.getheader("Content-Type","").split(";",1)[0]
        ext = suffix(final) or suffix(url) or ".mp4"
        if mime in ("text/html","application/json") or ext not in VIDEO_TYPES:
            raise ValueError("The source did not return a directly downloadable video.")
        length = response.length
        if length is not None and length > MAX_IMPORT:
            raise ValueError("The source is over the 2 GB import limit.")
        path = folder / ("video" + ext)
        with path.open("wb") as output:
            copied = 0
            while data := response.read(256 * 1024):
                copied += len(data)
                if copied > MAX_IMPORT:
                    raise ValueError("The source is over the 2 GB import limit.")
                output.write(data)
                if length:
                    job["progress"] = min(96,round(copied / length * 96))
        if length is not None and copied != length:
            raise ValueError("The video transfer was interrupted.")
        return path

