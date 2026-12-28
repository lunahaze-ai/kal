"""Exercise the actual setup payload and native launcher without touching Chrome registration."""
from pathlib import Path
import base64, io, json, struct, subprocess, tempfile, sys, uuid
from pypdf import PdfWriter
from pypdf.generic import NameObject, DictionaryObject, DecodedStreamObject
folder=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(folder))
from test_host import request,field

def resume():
    pdf=PdfWriter()
    page=pdf.add_blank_page(612,792)
    font=DictionaryObject({NameObject('/Type'):NameObject('/Font'),NameObject('/Subtype'):NameObject('/Type1'), NameObject('/BaseFont'):NameObject('/Helvetica')})
    page['/Resources'][NameObject('/Font')]=DictionaryObject({NameObject('/F1'):pdf._add_object(font)})
    stream=DecodedStreamObject()
    stream.set_data(b'BT /F1 12 Tf 50 740 Td (Alex Example) Tj 0 -20 Td (alex@example.com) Tj 0 -20 Td (512-555-0123) Tj 0 -20 Td (123 Example St, Austin, TX 78701) Tj ET')
    page[NameObject('/Contents')]=pdf._add_object(stream)
    buf=io.BytesIO()
    pdf.write(buf)
    return base64.b64encode(buf.getvalue()).decode()


def verify(home):
    app=home/'OfferPath-bid/auto_bid'
    manifest=json.loads((app/'host-build/manifest.json').read_text())
    print('Testing',manifest['allowed_origins'],flush=True)
    with subprocess.Popen([manifest["path"],manifest['allowed_origins'][0]],stdin=subprocess.PIPE,stdout=subprocess.PIPE) as proc:
        def call(op,expected=True,**data):
            msg=json.dumps(dict(operation=op,message_id=str(uuid.uuid4()),**data)).encode()
            proc.stdin.write(struct.pack('<I',len(msg))+msg)
            proc.stdin.flush()
            header=proc.stdout.read(4)
            assert len(header)==4,op
            reply=json.loads(proc.stdout.read(struct.unpack('<I',header)[0]))
            assert reply['ok']==expected,reply
            return reply
        assert call('applicants')['applicants']==[]
        local = 'pilot:local-links'
        job = dict(id='example1', title='Engineer', company='Example', applyUrl='https://example.org/jobs/1',
                   sourceUrl='https://jobright.ai/jobs/info/example1')
        call('scrape-upsert',applicant=local,job=job)
        assert call('scrape-list',applicant=local)['jobs'][0]['applyUrl']==job['applyUrl']
        call('scrape-handoff-add',False,applicant=local,jobIds=['example1'])
        assert call('applicants')['applicants']==[]
        print('Local collection without a profile passed',flush=True)
        defaults=call('global-load')['values']
        cfg=call('global-save',values=defaults,globalVersion='',extra=[['Example preference','Shared']])
        call('global-save',False,values=defaults,globalVersion='')
        upload=dict(pdf=resume(),filename='Alex Example.pdf')
        call('profile-extract',False,pdf='bad',filename='bad.pdf')
        fields=call('profile-extract',**upload)['fields']
        print('Extracted',fields,flush=True)
        assert fields['name']=='Alex Example' and fields['email']=='alex@example.com' and fields['phone'] and fields['address']
        fields.update(same=True,authorized='Yes',unrestricted='Yes',sponsor='No',languages='English',english='Fluent')
        fields.update(github='github.com/example',linkedin='linkedin.com/in/example')
        custom=[['Example preference', 'Individual']]
        saved=call('profile-save',fields=fields,extra=custom,globalVersion=cfg['version'],overrides=[],**upload)
        assert saved['applicant']['readiness']=='ready',saved
        call('profile-save',False,fields=fields,**upload)
        assert call('profile-load',applicant=fields['name'])['fields']==saved['fields']
        export_args=dict(applicant=fields['name'],version=saved['fields']['version'],globalVersion=cfg['version'])
        part=call('profile-export',**export_args)
        assert part['chunk']==upload['pdf'] and part['nextOffset']==part['size']
        call('profile-export',False,**dict(export_args,version='stale'))
        call('profile-export',False,offset=-1,**export_args)
        def check(sponsor,extra):
            q=request(field('f1','Home Address'),field('f2','Languages spoken'),
                      field('f3','Will you require visa sponsorship?', 'radio',['Yes','No']),
                      field('f4','Are you authorized to work in the US?', 'select',['Yes','No']),
                      field('f5','What is your notice period?'), field('f6','GitHub URL','url'),
                      field('f7','Desired salary','number'),field('f8','Example preference'))
            q.update(applicant=fields['name'],use_codex=False)
            values=[item['value'] for item in call('preview',**q)['answers']]
            print('Preview',values,flush=True)
            assert values==[fields['address'],'English',sponsor,'Yes',extra,'https://github.com/example','170000','Individual']
            rid=str(uuid.uuid4())
            q['binding']['request_id']=rid
            q['pilot']=dict(phase='local',remaining_ms=7500,attempt=rid+':1780000000000')
            assert [z['value'] for z in call('preview',**q)['answers']]==values
        check('No','1 week')
        fields.update(sponsor='Yes',address='987 Main St, Austin, TX 78702')
        call('profile-save',fields=fields,extra=custom,version=saved['fields']['version'],globalVersion=cfg['version'],overrides=['sponsor'])
        defaults.update(notice='2 weeks')
        call('global-save',values=defaults,globalVersion=cfg['version'])
        call('profile-save',False,fields=fields,version=saved['fields']['version'])
        check('Yes','2 weeks')
        proc.stdin.close()
    print('Passed',flush=True)

if __name__=='__main__':
    with tempfile.TemporaryDirectory(dir=folder/'dist') as tmp:
        home=Path(tmp)/'New operator'
        subprocess.run([folder/'dist/OfferPathPilotSetup.exe','--test-extract',home],check=True)
        verify(home)
