"""Portable KinoCut files contain edit metadata and the original media bytes."""

import json
import re
import shutil
from pathlib import Path
from zipfile import ZIP_STORED, BadZipFile, ZipFile

MAX_PROJECT = 30 * 1024**3
ASSET_ID = re.compile(r"[0-9a-f]{24}\Z")


def clean_name(name):
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", str(name)).strip(" .")[:100]
    return re.sub(r"\.kino$", "", name, flags=re.I) or "KinoCut project"


def write(file, project, selected_media):
    assets = {}
    with ZipFile(file, "w", compression=ZIP_STORED, allowZip64=True) as package:
        for id_, (path, info, _, _) in selected_media.items():
            extension = path.suffix.lower()
            if not re.fullmatch(r"\.[a-z0-9]{1,10}", extension):
                extension = ".bin"
            path_in_zip = f"media/{id_}{extension}"
            assets[id_] = {"path":path_in_zip, "name":info["name"],
                           **{key:info[key] for key in ("source","license","credit") if key in info}}
            package.write(path, path_in_zip)
        package.writestr("project.json",json.dumps({"version":1, "assets":assets, "edit":project},
                                                 ensure_ascii=False,separators=(",",":")))


def extract(file, folder):
    try:
        with ZipFile(file) as package:
            manifest = package.getinfo("project.json")
            if manifest.file_size > 24 * 1024**2:
                raise ValueError("The KinoCut project header is too large.")
            data = json.loads(package.read(manifest))
            if data.get("version") != 1 or not isinstance(data.get("edit"),dict):
                raise ValueError("This KinoCut project version is unsupported.")
            assets = data["assets"]
            if not isinstance(assets,dict) or len(assets) > 512:
                raise ValueError("The project contains too many media files.")
            extracted, total = {}, 0
            for id_, asset in assets.items():
                filename = asset["path"]
                if not ASSET_ID.fullmatch(id_) or not re.fullmatch(rf"media/{id_}\.[a-z0-9]{{1,10}}",filename):
                    raise ValueError("The project contains an invalid media reference.")
                info = package.getinfo(filename)
                total += info.file_size
                if total > MAX_PROJECT or info.compress_type != ZIP_STORED:
                    raise ValueError("The project exceeds the media limit or uses an unsupported encoding.")
                target = folder / Path(filename).name
                with package.open(info) as source, target.open("xb") as output:
                    shutil.copyfileobj(source,output,1024*1024)
                name = str(asset.get("name",target.name))[:200] or target.name
                credit = {key:str(asset[key])[:1000] for key in ("source","license","credit") if key in asset}
                extracted[id_] = target, name, credit
            return data["edit"], extracted
    except (BadZipFile,KeyError,TypeError,AttributeError,NotImplementedError) as exc:
        raise ValueError("This file is not a complete KinoCut project.") from exc

