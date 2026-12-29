import unittest
from tempfile import TemporaryDirectory
from pathlib import Path
from pilot_store import PilotStore
from sheet_sync import handle


class Sheets(unittest.TestCase):
    def test_restart_and_retry(self):
        with TemporaryDirectory() as tmp:
            store=PilotStore(Path(tmp)/'pilot.db')
            name='Demo'
            url='https://job-boards.greenhouse.io/example/jobs/123'
            def run(command,**kw):
                return handle(store,dict(applicant=name,command=command,**kw))
            run('bind',version='v1',settings={'enabled':True,'one-page':[1],'complex':[]})
            store.scrape_upsert(dict(id='abc',title='Engineer',company='Example',
                sourceUrl='https://jobright.ai/jobs/info/abc',applyUrl=url),applicant=name)
            self.assertFalse(run('pending')['pending'])
            store.scrape_classify('abc',url,'one-page','',url,applicant=name)
            store=PilotStore(Path(tmp)/'pilot.db')
            job,=run('pending')['pending']
            op=job['operation']
            self.assertEqual(job['url'],url)
            run('ack',results={op:dict(status='paused')},versions={op:'v1'})
            self.assertFalse(run('pending')['pending'])
            run('bind',version='v2',settings={'enabled':True,'one-page':[2],'complex':[]},resume=True)
            self.assertEqual(run('pending')['pending'][0]['version'],'v2')
            run('ack',results={op:dict(status='distributed',tab=2)},versions={op:'v2'})
            self.assertFalse(run('pending')['pending'])
            job['id']='row'
            self.assertEqual(run('check',jobs=[job])['available'],['row'])
            self.assertEqual(run('import',jobs=[job])['available'],['row'])
            self.assertEqual(run('import',jobs=[job])['counts']['queued'],1)
            owner='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
            self.assertEqual(store.shared_sync(owner,name,[],[])['pull'][0]['canonical'],url)
            self.assertFalse(store.shared_sync(owner,'Other',[],[])['pull'])
