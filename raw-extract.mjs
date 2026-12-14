#!/usr/bin/env node
/**
 * Agent Archaeology raw archive layer.
 * Copies discovered provider artifacts byte-for-byte; never mutates source data.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const HOME=os.homedir();
const argv=process.argv.slice(2);
const value=(k,d)=>{const i=argv.indexOf(k);return i>=0&&argv[i+1]&&!argv[i+1].startsWith('--')?argv[i+1]:d;};
const has=k=>argv.includes(k);
const out=path.resolve(value('--out',path.join(process.cwd(),'agent-raw-archive')));
const maxBytes=Number(value('--max-file-mb','512'))*1024*1024;
const maxFiles=Number(value('--max-files','100000'));
const excluded=new Set(['node_modules','.git','Caches','cache','GPUCache','Code Cache','.next','dist','build','scratch']);
const roots=[
 ['claude-code',discoverClaude()],
 ['gemini-cli',[path.join(HOME,'.gemini','tmp')]],
 ['antigravity',[path.join(HOME,'.gemini','antigravity'),path.join(HOME,'.gemini','antigravity-ide')]],
 ['codex-cli',[path.join(process.env.CODEX_HOME||path.join(HOME,'.codex'),'sessions'),path.join(process.env.CODEX_HOME||path.join(HOME,'.codex'),'archived_sessions')]],
 ['cursor',[path.join(HOME,'Library','Application Support','Cursor','User'),path.join(HOME,'.config','Cursor','User'),path.join(process.env.APPDATA||'','Cursor','User')].filter(Boolean)],
 ['windsurf',[path.join(HOME,'Library','Application Support','Windsurf'),path.join(HOME,'.config','Windsurf'),path.join(process.env.APPDATA||'','Windsurf')].filter(Boolean)],
 ['aider',[process.cwd()]]
];
function discoverClaude(){const dirs=[];try{for(const e of fs.readdirSync(HOME,{withFileTypes:true}))if(e.isDirectory()&&/^\.claude(?:[-_.].+)?$/i.test(e.name))dirs.push(path.join(HOME,e.name,'projects'));}catch{}if(process.env.CLAUDE_CONFIG_DIR)dirs.push(path.join(path.resolve(process.env.CLAUDE_CONFIG_DIR),'projects'));return dirs;}
function allowed(provider,p){const n=path.basename(p).toLowerCase();if(provider==='aider')return n.endsWith('.chat.history.md')||n==='.aider.chat.history.md';return /\.(jsonl|json|md|pb|db|sqlite|vscdb|zst)$/i.test(n)||n==='conversation_summaries.db'||/\.(db-wal|db-shm)$/i.test(n);}
function walk(root,provider,seen,files){const stack=[root];while(stack.length&&files.length<maxFiles){const dir=stack.pop();let entries;try{entries=fs.readdirSync(dir,{withFileTypes:true});}catch{continue;}for(const e of entries){const p=path.join(dir,e.name);if(e.isSymbolicLink())continue;if(e.isDirectory()){if(!excluded.has(e.name)&&!e.name.startsWith('.Trash'))stack.push(p);continue;}if(!e.isFile()||!allowed(provider,p)||seen.has(p))continue;seen.add(p);let st;try{st=fs.statSync(p);}catch{continue;}files.push({provider,path:p,size_bytes:st.size,mtime:st.mtime.toISOString(),extension:path.extname(p).toLowerCase()});if(files.length>=maxFiles)break;}}}
function mkdir(p){fs.mkdirSync(p,{recursive:true});}
function sha(file){const h=crypto.createHash('sha256');const fd=fs.openSync(file,'r');const b=Buffer.alloc(1024*1024);try{let n;while((n=fs.readSync(fd,b,0,b.length,null))>0)h.update(b.subarray(0,n));}finally{fs.closeSync(fd);}return h.digest('hex');}
if(fs.existsSync(out)&&!has('--overwrite'))throw new Error('Output exists: '+out+' (choose another --out or pass --overwrite)');
mkdir(out);const rawDir=path.join(out,'raw');mkdir(rawDir);
const files=[];for(const [provider,dirs] of roots){const seen=new Set();for(const root of dirs){if(!root||!fs.existsSync(root))continue;let st;try{st=fs.statSync(root);}catch{continue;}if(st.isFile()){if(allowed(provider,root))files.push({provider,path:root,size_bytes:st.size,mtime:st.mtime.toISOString(),extension:path.extname(root).toLowerCase()});}else walk(root,provider,seen,files);}}
const manifest={format:'agent-archaeology-raw-archive',schema_version:1,created_at:new Date().toISOString(),platform:process.platform,architecture:process.arch,privacy:{local_only:true,uploads:false,raw_content_redacted:false},limits:{max_file_bytes:maxBytes,max_files:maxFiles},totals:{discovered:files.length,copied:0,skipped:0,errors:0,bytes:0},artifacts:[]};
const index=path.join(out,'index.jsonl');const stream=fs.createWriteStream(index,{flags:'w',mode:0o600});
for(let i=0;i<files.length;i++){const f=files[i];process.stderr.write('[Raw archive] '+(i+1)+'/'+files.length+' '+f.provider+' '+path.basename(f.path)+'\n');const item={...f,status:'pending'};try{if(f.size_bytes>maxBytes){item.status='skipped';item.reason='over_size_limit';manifest.totals.skipped++;}else{const digest=sha(f.path);const ext=f.extension||'.bin';const dest=path.join(rawDir,f.provider,digest.slice(0,2),digest+ext);mkdir(path.dirname(dest));if(!fs.existsSync(dest))fs.copyFileSync(f.path,dest,fs.constants.COPYFILE_EXCL);item.archive_path=path.relative(out,dest);item.sha256=digest;item.status='copied';manifest.totals.copied++;manifest.totals.bytes+=f.size_bytes;}}catch(e){item.status='error';item.reason=e.message;manifest.totals.errors++;}manifest.artifacts.push(item);stream.write(JSON.stringify(item)+'\n');}
await new Promise((resolve,reject)=>stream.end(err=>err?reject(err):resolve()));
fs.writeFileSync(path.join(out,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{mode:0o600});
fs.writeFileSync(path.join(out,'README.md'),'# Agent Archaeology raw archive\n\nByte-preserving local archive. Raw files may contain secrets and private conversations. Do not share without review. Source files were not modified. No uploads occur.\n',{mode:0o600});
console.log(JSON.stringify(manifest.totals,null,2));console.log('Raw archive: '+out);
