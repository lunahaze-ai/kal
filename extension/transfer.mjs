const header = new TextEncoder().encode('PilotTransfer1');
const limit = 96 * 1024 * 1024;
async function keyFor(password, salt) {
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({name:'PBKDF2', salt, iterations:600000, hash:'SHA-256'}, material,
    {name:'AES-GCM', length:256}, false, ['encrypt','decrypt']);
}

export async function pack(data, password) {
  if (password.length < 12) throw Error('Use at least 12 characters.');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  if (bytes.length + 100 > limit) throw Error('Select fewer applicants per file.');
  const encrypted = await crypto.subtle.encrypt({name:'AES-GCM', iv}, await keyFor(password,salt), bytes);
  return new Blob([header,salt,iv,encrypted], {type:'application/octet-stream'});
}

export async function unpack(file, password) {
  if (!file || file.size > limit) throw Error('Choose a Pilot transfer file up to 96 MiB.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const i = header.length;
  if (!header.every((v,n)=>bytes[n]===v)) throw Error('This is not a supported Pilot transfer file.');
  let data;
  try {
    const key = await keyFor(password, bytes.slice(i,i+16));
    const plain = await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes.slice(i+16,i+28)},key,bytes.slice(i+28));
    data = JSON.parse(new TextDecoder().decode(plain));
  } catch { throw Error('Incorrect password or damaged transfer file.'); }
  if (!data?.values || !data.extra || !Array.isArray(data.people) || !data.people.length ||
      data.people.some(p=>typeof p?.fields?.name!=='string' || typeof p.pdf!=='string' ||
        !Array.isArray(p.fields.overrides) || !p.fields.extra)) throw Error('Invalid applicant data.');
  return data;
}

export async function collectProfiles(call,names,shared,notify) {
  const people = [];
  let total = 0;
  for (const applicant of names) {
    notify('Reading '+applicant+'…');
    const {fields} = await call('profile-load',{applicant});
    const {version,globalVersion,...profile} = fields;
    if (globalVersion!==shared.version) throw Error('Global Answers changed. Reopen the transfer.');
    let offset=0, digest, pdf='';
    for (;;) {
      const part=await call('profile-export',{applicant,version,globalVersion,offset,digest});
      if (part.nextOffset<=offset || !part.chunk || part.nextOffset>part.size) throw Error('Incomplete résumé transfer.');
      total+=part.chunk.length;
      if(total>limit) throw Error('Select fewer applicants per file.');
      pdf+=part.chunk;
      offset=part.nextOffset;
      digest=part.digest;
      if(offset===part.size) break;
    }
    people.push({fields:profile,pdf});
  }
  return {values:shared.values,extra:shared.extra,people};
}

export function importRequest({fields,pdf}, source, target) {
  const overrides = Object.keys(target.values).filter(k=>fields.overrides.includes(k) || fields[k]!==target.values[k]);
  const custom = new Map();
  const normalize = q=>q.toLowerCase().trim().replace(/\s+/g,' ');
  for (const [q,a] of Object.entries(source.extra)) {
    if (target.extra[q]!==a) custom.set(normalize(q),[q,a]);
  }
  for (const [q,a] of Object.entries(fields.extra)) custom.set(normalize(q),[q,a]);
  return {fields, pdf, filename:fields.filename, globalVersion:target.version, overrides, extra:[...custom.values()]};
}
