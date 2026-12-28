"""Local applicant editor. The selected name is the identity and cannot be renamed here."""
import base64
import hashlib
import json
from urllib.parse import urlsplit
import io
import os
from pathlib import Path
import re
import tempfile

import applicant_sources
from onboarding import candidate_paths
from application_decisions import STANDARD_PATTERNS

PROFILE = {"email":"Email", "phone":"Phone", "address":"Address"}
ANSWERS = {"languages":"Spoken languages", "english":"English proficiency",
           "authorized":STANDARD_PATTERNS["us-work-authorization"][0],
           "unrestricted":STANDARD_PATTERNS["us-all-employers-full-time-authorization"][0],
           "sponsor":STANDARD_PATTERNS["us-employment-sponsorship"][0]}
SAME = "My mailing address and residence are the same."
MANAGED = "pilot-confirmed-profile: true"
EXTRAS = "## Pilot custom answers"
LIMIT = 10*1024*1024
LINKS = {"linkedin":"LinkedIn","github":"GitHub","portfolio":"Portfolio URL","website":"Personal website"}
SHARED = {**ANSWERS, "salary":"Desired compensation", "notice":"Notice period",
          "remote":"Open to remote positions", "hybrid":"Open to hybrid positions",
          "onsite":"Open to onsite positions", "relocation":"Willing to relocate within the United States"}
DEFAULTS = dict(authorized="Yes", unrestricted="Yes", sponsor="No", languages="English", english="Fluent",
                salary="$170,000 – $230,000", notice="1 week", remote="Yes", hybrid="Yes", onsite="Yes", relocation="Yes")


def shared_path(workspace):
    return workspace/"auto_bid/data/global-answers.json"


def globals_read(workspace):
    path=shared_path(workspace)
    if not path.exists():
        return dict(version="",values=DEFAULTS.copy(),extra={},baseline={})
    data=path.read_bytes()
    return dict(json.loads(data),version=hashlib.sha256(data).hexdigest())


def validate_shared(values):
    result={k:clean(values[k]) for k in SHARED}
    for k in SHARED.keys()-{"languages","english","salary","notice"}:
        if result[k] not in ("Yes","No",""):
            raise ValueError("Choose Yes, No or manual review.")
    if result["unrestricted"]=="Yes" and result["authorized"]!="Yes":
        raise ValueError("Full-time authorization requires U.S. work authorization.")
    if result["notice"] not in ("1 week","2 weeks","3 weeks","4 weeks",""):
        raise ValueError("Choose a notice period of one to four weeks.")
    if result["salary"]:
        m=re.fullmatch(r"\$?(\d{4,7})\s*[-–]\s*\$?(\d{4,7})",result["salary"].replace(",",""))
        if not m or not 0<int(m[1])<=int(m[2]):
            raise ValueError("Enter a valid annual USD range, for example 170000 – 230000.")
        result["salary"]="$%s – $%s" % tuple(format(int(n),",") for n in m.groups())
    return result


def overrides(setup,settings,name):
    marker=re.search(r"^pilot-overrides: (.*)$",setup,re.M)
    if marker:
        return set(marker[1].split(",")) & SHARED.keys()
    original=settings.get("baseline",{}).get(name,{})
    return {k for k,v in parse(setup,SHARED).items() if v and original.get(k)!=v}


def answers_for(setup,settings,name):
    personal=parse(setup,SHARED)
    keys=overrides(setup,settings,name)
    values={k:personal[k] if k in keys else settings["values"][k] for k in SHARED}
    if values["authorized"]!="Yes" and values["unrestricted"]=="Yes":
        values["unrestricted"]=""
    return values


def effective(setup,settings,name):
    values=answers_for(setup,settings,name)
    values["start"]="In "+values["notice"] if values["notice"] else ""
    note=update(setup,{**SHARED,"start":"Start date"},values,"Application Answers")
    if values["sponsor"]!="No":
        note=re.sub(r"(?m)^- \*\*Sponsorship questions\.\*\*.*answer No.*\n?","",note)
    return note


def save_global(workspace,message):
    current=globals_read(workspace)
    if current["version"]!=message.get("globalVersion"):
        raise ValueError("Global answers changed in another window. Reload to review them.")
    values=validate_shared(message["values"])
    extra=extra_answers(set_extras("",message.get("extra",[])))
    for q in extra:
        if re.search(r"(?i)\b(name|address|email|phone|github|linkedin|website|portfolio|gender|race|religion|citizenship|disability|veteran|pronouns?|ssn|password|referral|birth|ethnicity|salary|compensation|sponsorship|notice period|start date)\b",q):
            raise ValueError("Keep personal questions and built-in answers out of global custom rows.")
    baseline=current["baseline"]
    if not current["version"]:
        for name in applicant_sources.discover(workspace):
            try:
                setup=load(workspace,name)[2]
            except (OSError,ValueError):
                continue
            baseline[name]={k:v for k,v in parse(setup,SHARED).items() if v==values[k]}
    replace(shared_path(workspace),json.dumps(dict(values=values,extra=extra,baseline=baseline),sort_keys=True).encode())
    return globals_read(workspace)


def link(key,value):
    value=clean(value)
    if not value:
        return ""
    if "://" not in value:
        value="https://"+value
    url=urlsplit(value)
    domain=(url.hostname or "").removeprefix("www.")
    if (url.scheme not in ("https","http") or "." not in domain or url.username is not None
            or re.search(r"[\s\\]",value)
            or key=="linkedin" and (domain!="linkedin.com" or not url.path.startswith("/in/"))
            or key=="github" and (domain!="github.com" or not re.fullmatch(r"/[\w-]+/?",url.path))):
        raise ValueError("Check the "+LINKS[key]+" link.")
    return value


def clean(value):
    if not isinstance(value, str) or len(value)>240 or re.search(r"[\x00-\x1f|<>\[\]]",value):
        raise ValueError("Enter a single plain text value per field.")
    return value.strip()


def pdf_info(message, contacts):
    filename = clean(message.get("filename",""))
    if (not filename.lower().endswith(".pdf") or re.search(r'[:*?"/\\]',filename)
            or len(filename)>100 or os.path.isreserved(filename)):
        raise ValueError("Choose a PDF with a valid Windows filename.")
    try:
        from pypdf import PdfReader
        raw = base64.b64decode(message["pdf"],validate=True)
        if not raw.startswith(b"%PDF-") or len(raw)>LIMIT or b"%%EOF" not in raw[-1024:]:
            raise ValueError()
        reader=PdfReader(io.BytesIO(raw))
        if reader.is_encrypted or not 1 <= len(reader.pages) <= 80:
            raise ValueError()
        text="\n".join(page.extract_text() or "" for page in reader.pages)
    except Exception as exc:
        raise ValueError("Choose a readable, unlocked PDF up to 10 MiB and 80 pages.") from exc
    values=contacts("",text)
    data={k:values.get(k,"") for k in ("email","phone")}
    urls=re.findall(r"(?i)(?:https?://|www\.|linkedin\.com/in/|github\.com/)[^\s|<>]+",text)
    for page in reader.pages:
        try:
            for annotation in page.get("/Annots",[]) or []:
                action=annotation.get_object().get("/A")
                if action:
                    urls.append(str(action.get_object().get("/URI","")))
        except (ValueError,TypeError,AttributeError,KeyError):
            continue
    for url in urls:
        candidate=url.rstrip(".,;)")
        for key in ("linkedin","github"):
            try:
                if candidate and key not in data:
                    data[key]=link(key,candidate)
            except ValueError:
                pass
    lines=[line.strip() for line in text.splitlines() if line.strip()]
    for line in lines[:4]:
        name=re.split(r"[|•·]|\s{3,}",line)[0].strip()
        if re.fullmatch(r"[^\W\d_][^\W\d_.'’\-]*(?:[ .’'\-]+[^\W\d_]+){1,4}",name):
            data["name"]=name
            break
    addr=re.search(r"(?m)^\s*(\d{1,6} [^|\n,]{2,65}, *[A-Za-z .'-]+, *[A-Z]{2} +\d{5}(?:-\d{4})?)\s*$",text)
    if addr:
        data["address"]=addr[1]
    return raw,filename,data


def row(label):
    return re.compile(r"^\|[ \t]*"+re.escape(label)+r"[ \t]*\|[ \t]*([^|\r\n]*)\|[ \t]*\r?$",re.M|re.I)


def parse(note,labels):
    fields={}
    for key,label in labels.items():
        found=row(label).findall(note)
        if len(found)>1:
            raise ValueError("Duplicate rows for "+label+". Resolve them before editing.")
        fields[key]=found[0].strip() if found else ""
    return fields


def update(note,labels,values,heading):
    additions=[]
    for key,label in labels.items():
        line=f"| {label} | {values[key]} |"
        if row(label).search(note):
            note=row(label).sub(lambda _:line,note)
        else:
            additions.append(line)
    if additions:
        block="\n".join(additions)+"\n"
        table=re.search(r"(?im)^## "+heading+r"[ \t]*\n\s*\|[^\n]+\n\|[^\n]+\n",note)
        if table:
            note=note[:table.end()]+block+note[table.end():]
        else:
            note+=f"\n## {heading}\n\n| Field | Value |\n| --- | --- |\n"+block
    return note


def load(workspace,name):
    links=applicant_sources.resolve(name,workspace)
    p,s,r=(Path(links[k]) for k in ("profile","setup","resume"))
    profile=p.read_text(encoding="utf-8-sig")
    setup=s.read_text(encoding="utf-8-sig")
    version=hashlib.sha256(p.read_bytes()+b"\0"+s.read_bytes()+b"\0"+r.read_bytes()).hexdigest()
    data=dict(name=name,filename=r.name,version=version,same=SAME in setup,
              **parse(profile,PROFILE),**parse(setup,ANSWERS))
    data["extra"]=extra_answers(setup)
    data.update(parse(setup,LINKS))
    settings=globals_read(workspace)
    data.update(answers_for(setup,settings,name) if settings["version"] else parse(setup,SHARED))
    data["overrides"]=sorted(overrides(setup,settings,name))
    data["globalVersion"]=settings["version"]
    return data,profile,setup


def extra_answers(setup):
    if EXTRAS not in setup.splitlines():
        return {}
    section=setup.split(EXTRAS+"\n",1)[-1].split("\n#",1)[0]
    return {q.strip():a.strip() for q,a in re.findall(r"^\| ([^|\n]+) \| ([^|\n]+) \|$",section,re.M)
            if q not in ("Question","---")}


def set_extras(setup,rows):
    if not isinstance(rows,list) or len(rows)>60:
        raise ValueError("Keep up to 60 custom answers.")
    lines=[EXTRAS,"","| Question | Answer |","| --- | --- |"]
    seen=set()
    for pair in rows:
        question,answer=map(clean,pair)
        key=" ".join(question.casefold().split())
        if not question or not answer or key in seen or key in ("question","---") or "#" in key:
            raise ValueError("Each custom row needs a unique question and an answer.")
        seen.add(key)
        lines.append(f"| {question} | {answer} |")
    section="\n".join(lines)+"\n"
    if EXTRAS in setup.splitlines():
        return re.sub(r"(?m)^## Pilot custom answers\n\n(?:\|[^\n]*\n)*",lambda _:section,setup,count=1)
    return setup.rstrip()+"\n\n"+section


def replace(path,content):
    with tempfile.NamedTemporaryFile(dir=path.parent,delete=False) as f:
        tmp=Path(f.name)
        f.write(content)
    try:
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)


def save(workspace,message,contacts,states,email_pattern):
    import msvcrt
    lock=workspace/"auto_bid/data/applicant-edit.lock"
    lock.parent.mkdir(parents=True,exist_ok=True)
    with lock.open("a+b") as f:
        msvcrt.locking(f.fileno(),msvcrt.LK_LOCK,1)
        if message.get("operation")=="global-save":
            return save_global(workspace,message)
        return commit(workspace,message,contacts,states,email_pattern)


def commit(workspace,message,contacts,states,email_pattern):
    fields=message["fields"]
    name=clean(fields["name"])
    p,s,ref=candidate_paths(workspace,name)
    if len(name.split())<2 or os.path.isreserved(name) or len(name)>75:
        raise ValueError("Enter a first and last name.")
    vals={k:clean(fields.get(k,"")) for k in (*PROFILE,*ANSWERS)}
    shared=globals_read(workspace)
    if "overrides" in message:
        if not shared["version"] or shared["version"]!=message.get("globalVersion"):
            raise ValueError("Review Global Answers first. Reload if another window changed them.")
        keys=set(message["overrides"]) & SHARED.keys()
        selected={k:fields[k] if k in keys else shared["values"][k] for k in SHARED}
        if selected["authorized"]!="Yes" and "unrestricted" not in keys:
            selected["unrestricted"]=""
        vals.update(validate_shared(selected))
        if not vals["address"]:
            raise ValueError("Enter a mailing address.")
    if not email_pattern.fullmatch(vals["email"]):
        raise ValueError("Enter a valid email address.")
    if vals["phone"] and not re.fullmatch(r"[0-9+() .-]{7,28}",vals["phone"]):
        raise ValueError("Check the phone number.")
    address=re.fullmatch(r"[^,]+, *([^,0-9]+), *([A-Z]{2}) +\d{5}(?:-\d{4})?",vals["address"])
    if vals["address"] and (not address or address[2] not in states):
        raise ValueError("Use street, city, two-letter US state and ZIP. Leave blank for manual entry.")
    if any(vals[k] not in ("Yes","No","") for k in ("authorized","unrestricted","sponsor")):
        raise ValueError("Invalid eligibility answer.")
    if vals["unrestricted"]=="Yes" and vals["authorized"]!="Yes":
        raise ValueError("Check the work authorization answers.")
    editing=bool(message.get("version"))
    if editing:
        existing,profile,setup=load(workspace,name)
        if existing["version"]!=message["version"]:
            raise ValueError("This applicant changed in another window. Reopen the profile.")
        links=applicant_sources.resolve(name,workspace)
        p,s=Path(links["profile"]),Path(links["setup"])
        old=existing["filename"]
    else:
        if any(x.exists() for x in (p,s,ref)):
            raise ValueError("This applicant already exists. Choose the existing profile to edit it.")
        profile=f"# {name}\n\n## Personal Information\n\n| Field | Value |\n| --- | --- |\n| Full name | {name} |\n"
        setup=f'---\ntype: job-application\nprofile: "[[{name}]]"\nresume: "[[new.pdf]]"\n---\n\n# {name} - Application\n\n## Application Answers\n\n| Question | Answer |\n| --- | --- |\n'
        old="new.pdf"
    folder=workspace.parent/"Resumes/Attachments"
    if message.get("pdf"):
        raw,filename,detected=pdf_info(message,contacts)
        if (folder/filename).exists() and (folder/filename).read_bytes()!=raw:
            filename=filename[:-4]+"-"+hashlib.sha256(raw).hexdigest()[:10]+".pdf"
    elif editing:
        filename=old
        raw=(folder/old).read_bytes()
        _,_,detected=pdf_info(dict(filename=old,pdf=base64.b64encode(raw)),contacts)
    else:
        raise ValueError("Choose a résumé first.")
    if detected.get("email") and detected["email"].casefold()!=vals["email"].casefold():
        raise ValueError("The résumé email differs from this profile. Check the PDF and email.")
    profile=update(profile,PROFILE,vals,"Personal Information")
    if MANAGED not in setup.splitlines():
        setup=setup.replace("---\n","---\n"+MANAGED+"\n",1)
    setup=update(setup,ANSWERS,vals,"Application Answers").replace("[["+old+"]]","[["+filename+"]]")
    if "overrides" in message:
        setup=re.sub(r"(?m)^pilot-overrides:.*\n","",setup)
        setup=setup.replace("---\n","---\npilot-overrides: "+",".join(sorted(keys))+"\n",1)
        setup=update(setup,LINKS,{k:link(k,fields.get(k,"")) for k in LINKS},"Application Answers")
        setup=update(setup,SHARED,vals,"Application Answers")
        setup=effective(setup,shared,name)
    if fields.get("same") is True and vals["address"]:
        if SAME not in setup:
            setup+="\n"+SAME+"\n"
    else:
        setup=setup.replace(SAME,"")
    if vals["sponsor"]!="No":
        setup=re.sub(r"(?m)^- \*\*Sponsorship questions\.\*\*.*answer No.*\n?","",setup)
    setup=set_extras(setup,message.get("extra",[]))
    backups={}
    try:
        pdf=folder/filename
        for path,content in ((pdf,raw),(p,profile.encode()),(s,setup.encode())):
            path.parent.mkdir(parents=True,exist_ok=True)
            if path.is_symlink() or path.resolve().parent!=path.parent.resolve():
                raise ValueError("Redirected files are not supported.")
            if path==pdf and path.exists():
                if path.read_bytes()!=raw:
                    raise ValueError("Choose another résumé filename.")
                continue
            backups[path]=path.read_bytes() if path.exists() else None
            replace(path,content)
        return load(workspace,name)[0]
    except Exception:
        for path,original in reversed(backups.items()):
            if original is None:
                path.unlink(missing_ok=True)
            else:
                replace(path,original)
        raise

def export_chunk(workspace, message):
    """Read the linked PDF only, with a consistent profile revision across chunks."""
    name = message["applicant"]
    offset = message.get("offset", 0)
    block = 384 * 1024  # divisible by three so Base64 segments concatenate
    if name not in applicant_sources.discover(workspace):
        raise ValueError("Choose an existing applicant.")
    links = applicant_sources.resolve(name, workspace)
    if not 0 < links["resume_bytes"] <= LIMIT or type(offset) is not int or not 0 <= offset < links["resume_bytes"] or offset % block:
        raise ValueError("Check the approved PDF size and start the backup again.")
    data, _, _ = load(workspace, name)
    raw = Path(links["resume"]).read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    if (data["version"] != message.get("version") or data["globalVersion"] != message.get("globalVersion")
            or len(raw) != links["resume_bytes"] or (offset and digest != message.get("digest"))):
        raise ValueError("Applicant or shared answers changed. Start the backup again.")
    return dict(chunk=base64.b64encode(raw[offset:offset+block]).decode(), digest=digest,
                nextOffset=min(len(raw), offset+block), size=len(raw))
