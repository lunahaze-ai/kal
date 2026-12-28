import {test} from 'node:test';
import assert from 'node:assert/strict';
import {pack,unpack,collectProfiles,importRequest} from './extension/transfer.mjs';

test('transfer encrypts multiple profiles, checks password and preserves overrides',async()=>{
 const source={values:{notice:'1 week',sponsor:'No',remote:'Yes'},extra:{Question:'Shared'},version:'v1',conflicts:['private']};
 const call=async(op,{applicant,offset})=>op==='profile-load'?
  {fields:{name:applicant,version:'rev',globalVersion:'v1',filename:'test.pdf',extra:{Custom:'Individual'},overrides:['remote'],...source.values}}:
  {chunk:offset?'ZA==':'YWJj',nextOffset:offset?4:3,size:4,digest:'x'};
 const data=await collectProfiles(call,['Test Person','Other Person'],source,()=>{});
 assert.equal(data.people[0].pdf,'YWJjZA==');
 assert.ok(!('conflicts' in data));
 const password='test passphrase';
 const file=await pack(data,password);
 assert.ok(!(await file.text()).includes('Test Person'));
 assert.deepEqual(await unpack(file,password),data);
 await assert.rejects(unpack(file,'incorrect password'));
 const tampered=new Uint8Array(await file.arrayBuffer());tampered[tampered.length-1]^=1;
 await assert.rejects(unpack(new Blob([tampered]),password));
 const request=importRequest(data.people[0],data,{version:'v2',values:{...source.values,notice:'2 weeks'},extra:{}});
 assert.deepEqual(request.overrides,['notice','remote']);
 assert.deepEqual(request.extra,[['Question','Shared'],['Custom','Individual']]);
 assert.equal(request.version,undefined);
 assert.equal(request.globalVersion,'v2');
});
