import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';import path from 'node:path';import { pathToFileURL } from 'node:url';import { chromium } from 'playwright';
test('archive frames round-trip and reject damaged, truncated, trailing and count-mismatched archives',{timeout:30000},async()=>{
const root=await mkdtemp(path.join(os.tmpdir(),'backdrop-archive-')),html=path.join(root,'test.html'),browser=await chromium.launch({headless:true});
try{await writeFile(html,'<!doctype html><meta charset="utf-8">');const page=await browser.newPage();await page.goto(pathToFileURL(html).href);await page.addScriptTag({path:path.resolve(process.cwd(),'../../js/backdrop-phase0-archive-frames.js')});
const out=await page.evaluate(async()=>{const h={format:'douyin-backdrop-archive',formatVersion:2,encodingVersion:1,exporterVersion:'test',createdAt:'2026-12-16T00:00:00.000Z',databases:[{name:'db',version:1,stores:[{name:'store',count:2}]}],limits:{chunkTargetBytes:1048576,maxRecordBytes:16777216,oversizeSingleRecord:true},consistency:'operational-freeze-non-atomic-cross-database'};
const payload=new Uint8Array([0,0,0,1,65,0,0,0,1,66]),hash=async b=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',b)),x=>x.toString(16).padStart(2,'0')).join('');
const m={sequence:0,databaseName:'db',storeName:'store',recordCount:2,firstKey:{type:'number',value:1},lastKey:{type:'number',value:2},payloadLength:payload.length,payloadSha256:await hash(payload),previousChain:'0'.repeat(64)};
const chain=await hash(new TextEncoder().encode(JSON.stringify(m))),chunk={header:{...m,chainSha256:chain},payload},parts=[],sink={async write(v){parts.push(new Uint8Array(v).slice());},async close(){},async abort(){}};
const w=BackdropPhase0ArchiveFrames.createWriter(sink,h);await w.writeChunk(chunk);const footer={complete:true,chunkCount:1,totalRecords:2,finalChain:chain,endCounts:[{databaseName:'db',storeName:'store',count:2}]};await w.finish(footer);
const bytes=new Uint8Array(parts.reduce((n,x)=>n+x.length,0));let at=0;for(const p of parts){bytes.set(p,at);at+=p.length;}const stream=b=>new ReadableStream({start(c){for(let i=0;i<b.length;i+=3)c.enqueue(b.slice(i,i+3));c.close();}});
let seen=0;const parsed=await BackdropPhase0ArchiveFrames.createReader(stream(bytes)).read(()=>{seen++;});
let trailing=false;try{const b=new Uint8Array(bytes.length+1);b.set(bytes);await BackdropPhase0ArchiveFrames.createReader(stream(b)).read();}catch(e){trailing=/尾随|额外/.test(e.message);}
let truncated=false;try{await BackdropPhase0ArchiveFrames.createReader(stream(bytes.slice(0,-7))).read();}catch(e){truncated=/截断|结束/.test(e.message);}
let tampered=false;try{const b=bytes.slice();let pos=8;const headerLength=new DataView(b.buffer,b.byteOffset+pos+1,4).getUint32(0,false);pos+=5+headerLength;const metaLength=new DataView(b.buffer,b.byteOffset+pos+5,4).getUint32(0,false);const payloadOffset=pos+5+4+metaLength;b[payloadOffset+4]^=255;await BackdropPhase0ArchiveFrames.createReader(stream(b)).read();}catch(e){tampered=true;}
const legacyHeader={...h,formatVersion:1},legacyHeaderBytes=new TextEncoder().encode(JSON.stringify(legacyHeader));
const legacyMetaBytes=new TextEncoder().encode(JSON.stringify(chunk.header)),legacyPayload=payload;
const legacyFooterBytes=new TextEncoder().encode(JSON.stringify(footer));
const frame=(type,length)=>{const b=new Uint8Array(5);b[0]=type;new DataView(b.buffer).setUint32(1,length,false);return b;};
const lengthPrefix=new Uint8Array(4);new DataView(lengthPrefix.buffer).setUint32(0,legacyMetaBytes.length,false);
const legacyChunkLength=4+legacyMetaBytes.length+legacyPayload.length;
const pieces=[new Uint8Array([68,89,67,66,65,75,48,10]),frame(1,legacyHeaderBytes.length),legacyHeaderBytes,frame(2,legacyChunkLength),lengthPrefix,legacyMetaBytes,legacyPayload,frame(3,legacyFooterBytes.length),legacyFooterBytes,frame(255,0)];
const legacyBytes=new Uint8Array(pieces.reduce((sum,item)=>sum+item.length,0));let legacyAt=0;for(const piece of pieces){legacyBytes.set(piece,legacyAt);legacyAt+=piece.length;}
const legacyRead=await BackdropPhase0ArchiveFrames.createReader(stream(legacyBytes)).read();
let headerTampered=false;try{const b=bytes.slice();const headerStart=13;const headerLength=new DataView(b.buffer,b.byteOffset+8,5).getUint32(1,false);const text=new TextDecoder().decode(b.slice(headerStart,headerStart+headerLength));const offset=text.indexOf('test');if(offset<0)throw Error('test header field missing');b[headerStart+offset]=98;await BackdropPhase0ArchiveFrames.createReader(stream(b)).read();}catch(e){headerTampered=/Header摘要/.test(e.message);}
let wrongCount=false;try{const bad={...footer,endCounts:[{databaseName:'db',storeName:'store',count:1}]};await BackdropPhase0ArchiveFrames.createWriter(sink,h).finish(bad);}catch(e){wrongCount=true;}
return{seen,chunks:parsed.chunkCount,records:parsed.totalRecords,trailing,truncated,tampered,headerTampered,wrongCount,legacyIntegrity:legacyRead.headerIntegrity};});
assert.equal(out.seen,1);assert.equal(out.chunks,1);assert.equal(out.records,2);assert.equal(out.trailing,true);assert.equal(out.truncated,true);assert.equal(out.tampered,true);assert.equal(out.headerTampered,true);assert.equal(out.wrongCount,true);assert.equal(out.legacyIntegrity,'legacy-unanchored');
}finally{await browser.close();await rm(root,{recursive:true,force:true});}});