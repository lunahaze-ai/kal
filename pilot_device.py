"""Windows-user scoped Pilot grant. Never return the bearer to Chrome."""
import ctypes
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import time
from contextlib import closing
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener


class Blob(ctypes.Structure):
    _fields_ = [("size",ctypes.c_uint32),("data",ctypes.c_void_p)]


def protect(raw, decrypt=False):
    buf=ctypes.create_string_buffer(raw)
    source=Blob(len(raw),ctypes.addressof(buf))
    output=Blob()
    crypt=ctypes.windll.crypt32
    fn=crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    if not fn(ctypes.byref(source),None,None,None,None,1,ctypes.byref(output)):
        raise OSError("Windows account protection unavailable")
    try:
        return ctypes.string_at(output.data,output.size)
    finally:
        ctypes.windll.kernel32.LocalFree(ctypes.c_void_p(output.data))


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*args):
        return None


def fetch(device,path,body=None):
    headers={"User-Agent":"OfferPathBidCompanion/0.7.3 (+https://github.com/lunahaze-ai/kal)",
             "Authorization":"Bearer pilot_"+device["secret"],
             "X-OfferPath-Workspace":device["workspace"],"Content-Type":"application/json",
             "Cache-Control":"no-store"}
    req=Request("https://app.offerpath.bid/api/pilot/"+path,
                data=None if body is None else json.dumps(body).encode(),headers=headers)
    with build_opener(NoRedirect()).open(req,timeout=15) as response:
        raw=response.read(4_000_001)
        if len(raw)>4_000_000:
            raise ValueError("Oversize response")
        return json.loads(raw)


def handle(message,sync_profile):
    try:
        folder=Path(os.environ["LOCALAPPDATA"])/"OfferPathPilot"/"Device"
        if message["command"]!="start" and not (folder/"connection.db").exists():
            return {"state":"unpaired"}
        folder.mkdir(parents=True,exist_ok=True)
        with closing(sqlite3.connect(folder/"connection.db",timeout=4)) as db:
            return dispatch(db,message,sync_profile)
    except HTTPError as exc:
        if exc.code==403:
            with exc:
                reason=exc.read(1024)
            return {"state":"edge-blocked" if b"error code: 1010" in reason else "device-forbidden"}
        return {"state":{401:"revoked",409:"conflict",422:"conflict"}.get(exc.code,"server")}
    except (OSError,sqlite3.Error,ValueError,KeyError,TypeError):
        return {"state":"offline"}


def dispatch(db,m,sync_profile):
    cmd=m["command"]
    db.execute("CREATE TABLE IF NOT EXISTS pairing(slot TEXT PRIMARY KEY, payload BLOB NOT NULL)")
    def read(slot):
        row=db.execute("SELECT payload FROM pairing WHERE slot=?",(slot,)).fetchone()
        return json.loads(protect(row[0],True)) if row else None
    def save(slot,obj):
        db.execute("INSERT OR REPLACE INTO pairing VALUES(?,?)",(slot,protect(json.dumps(obj).encode())))
    if cmd in ("start","finish","forget"):
        db.execute("BEGIN IMMEDIATE")
    if cmd=="forget":
        db.execute("DELETE FROM pairing")
        db.commit()
        return {"state":"unpaired"}
    device=read("current")
    if cmd=="start" and not device:
        secret=secrets.token_hex(32)
        digest=hashlib.sha256(secret.encode()).hexdigest()
        save("pending",dict(secret=secret,digest=digest,until=time.time()+120))
        db.commit()
        return dict(state="pending",digest=digest,name=os.environ.get("COMPUTERNAME","Windows PC")[:64])
    if cmd=="finish" and not device:
        pending=read("pending")
        if not pending or pending["until"]<time.time() or pending["digest"]!=m["digest"]:
            return {"state":"changed"}
        device=dict(secret=pending["secret"],workspace=m["workspace"],user=m["user"],id=m["id"])
        fetch(device,"directory")
        save("current",device)
        db.execute("DELETE FROM pairing WHERE slot='pending'")
        db.commit()
    if not device:
        return {"state":"unpaired"}
    scope=json.dumps([device["workspace"],device["user"]],separators=(",",":"),ensure_ascii=False)
    if cmd in ("status","start","finish"):
        return dict(state="paired",id=device["id"],workspace=device["workspace"])
    if m.get("expected") not in (None,scope):
        return {"state":"changed"}
    path=m["path"]
    body=m.get("body")
    if not (path=="waits" or path=="directory" and body is None or
            re.fullmatch(r"sheets/[0-9]+",path) and isinstance(body,dict) or
            re.fullmatch(r"profiles/[0-9]+",path) and body is None):
        return {"state":"denied"}
    data=fetch(device,path,body)
    if path.startswith("profiles/"):
        if data["revision"]!=m["revision"] or data["defaults"]["version"]!=m["version"]:
            return {"state":"changed"}
        data=sync_profile(dict(m["args"],profile=data))
    if len(json.dumps(data))>900000:
        return {"state":"oversize"}
    return dict(state="connected",scope=scope,workspace_id=device["workspace"],data=data)
