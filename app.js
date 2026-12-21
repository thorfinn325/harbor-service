// Harbor (Node.js): Railway single-container deployment.
// Downloads Mihomo + Caddy from official GitHub releases (sha256 pinned),
// generates fresh UUID + feed token in-container (nothing secret baked in),
// writes configs for JP/KR/US/TW, starts core+edge, keeps VPN Gate pool
// refreshed (dual-source, hot-reload), prints subscription URL to stdout.
// Env (all optional, none secret): DOMAIN, COUNTRIES=JP,KR,US,TW,
// WORKDIR=/tmp/harbor, EDGE_PORT=8080, CORE_PORT_BASE=18100, CTL_PORT=19090,
// REFRESH_SECONDS=2700, FIRST_REFRESH_DELAY=5, MAX_PER_COUNTRY=3
const fs=require('fs'),path=require('path'),crypto=require('crypto'),zlib=require('zlib'),
 net=require('net'),{spawn,spawnSync}=require('child_process');
const log=(...a)=>console.log('[harbor]',...a);
const WORK=process.env.WORKDIR||'/tmp/harbor';
const EDGE_PORT=+(process.env.PORT||process.env.EDGE_PORT||8080);
const CORE_BASE=+(process.env.CORE_PORT_BASE||18100);
const CTL_PORT=+(process.env.CTL_PORT||19090);
const COUNTRIES=(process.env.COUNTRIES||'JP,KR,US,TW').split(',').map(s=>s.trim().toUpperCase()).filter(Boolean);
const REFRESH_SECONDS=+(process.env.REFRESH_SECONDS||2700);
const FIRST_DELAY=+(process.env.FIRST_REFRESH_DELAY||5);
const MAXN=+(process.env.MAX_PER_COUNTRY||5);
// plain amd64 build (with_gvisor tag, GOAMD64=v3) — the build verified for
// Unikraft; the -compatible (GOAMD64=v1) build died at `core -t` in-container.
const CORE_URL='https://github.com/MetaCubeX/mihomo/releases/download/v1.19.33/mihomo-linux-amd64-v1.19.33.gz';
const CORE_SHA256='132f6f3edf9a65e62f04853aed3358472e0b2b7666daa8419edfa2ddf5bb6323';
const EDGE_URL='https://github.com/caddyserver/caddy/releases/download/v2.10.2/caddy_2.10.2_linux_amd64.tar.gz';
const EDGE_SHA256='5c218bc34c9197369263da7e9317a83acdbd80ef45d94dca5eff76e727c67cdd';
const FEED_SRC=process.env.FEED_SOURCE||'https://www.vpngate.net/api/iphone/';
const MIRROR_INDEX=process.env.MIRROR_INDEX||'https://raw.githubusercontent.com/GeorgeXie2333/vpngate-list-mirror/main/pool/servers.json';
const MIRROR_BASE=process.env.MIRROR_BASE||'https://raw.githubusercontent.com/GeorgeXie2333/vpngate-list-mirror/main/';
const UUID=crypto.randomUUID();
const TOKEN=crypto.randomBytes(24).toString('base64url');
const state={domain:(process.env.RAILWAY_PUBLIC_DOMAIN||process.env.DOMAIN||'').trim()};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function fetchBuf(url,timeout=120000){
 const r=await fetch(url,{headers:{'User-Agent':'Mozilla/5.0'},signal:AbortSignal.timeout(timeout),redirect:'follow'});
 if(!r.ok)throw new Error('HTTP '+r.status+' '+url);
 return Buffer.from(await r.arrayBuffer());
}
const sha256=b=>crypto.createHash('sha256').update(b).digest('hex');
// Stream downloads to disk (hash while streaming, gunzip via pipeline):
// holding archives + inflated binaries in Node buffers peaked near the
// 512MiB instance limit and the follow-up `core -t` got killed (rc=null).
const {pipeline}=require('stream/promises');
const {Readable,Transform}=require('stream');
async function downloadToFile(url,dest,timeout=180000){
 const r=await fetch(url,{headers:{'User-Agent':'Mozilla/5.0'},signal:AbortSignal.timeout(timeout),redirect:'follow'});
 if(!r.ok)throw new Error('HTTP '+r.status+' '+url);
 const hash=crypto.createHash('sha256');let bytes=0;
 const meter=new Transform({transform(c,e,cb){hash.update(c);bytes+=c.length;cb(null,c);}});
 await pipeline(Readable.fromWeb(r.body),meter,fs.createWriteStream(dest));
 return{sha256:hash.digest('hex'),bytes};
}
async function gunzipFile(src,dest){
 await pipeline(fs.createReadStream(src),zlib.createGunzip(),fs.createWriteStream(dest));
}
// minimal tar reader over a file: copy out the entry whose basename matches
function tarExtractFile(tarPath,name,dest){
 const fd=fs.openSync(tarPath,'r'),hdr=Buffer.alloc(512);let off=0;
 try{
  while(fs.readSync(fd,hdr,0,512,off)===512){
   const fname=hdr.subarray(0,100).toString().replace(/\0.*$/,'');
   if(!fname)break;
   const size=parseInt(hdr.subarray(124,136).toString().replace(/\0.*$/,'').trim()||'0',8);
   if(path.basename(fname)===name){
    const out=fs.openSync(dest,'w'),chunk=Buffer.alloc(1<<20);let done=0;
    while(done<size){
     const n=fs.readSync(fd,chunk,0,Math.min(chunk.length,size-done),off+512+done);
     if(!n)break;
     fs.writeSync(out,chunk,0,n);done+=n;
    }
    fs.closeSync(out);
    if(done!==size)throw new Error(name+' truncated in tar');
    return;
   }
   off+=512+Math.ceil(size/512)*512;
  }
 }finally{fs.closeSync(fd);}
 throw new Error(name+' not found in tar');
}
async function downloadBinaries(){
 fs.mkdirSync(WORK+'/bin',{recursive:true});
 // Binaries baked into the image at build time (BIN_DIR) are preferred;
 // runtime download remains as fallback for plain `node app.js` runs.
 const binDir=process.env.BIN_DIR||'';
 for(const name of['core','edge']){
  const src=binDir&&path.join(binDir,name),dest=WORK+'/bin/'+name;
  if(src&&fs.existsSync(src)&&!fs.existsSync(dest)){
   try{fs.symlinkSync(src,dest);}catch(e){fs.copyFileSync(src,dest);}
   fs.chmodSync(dest,0o755);
  }
 }
 const core=WORK+'/bin/core';
 if(!fs.existsSync(core)){
  log('downloading core ...');
  const gz=WORK+'/bin/core.gz';
  const{sha256:sum,bytes}=await downloadToFile(CORE_URL,gz);
  log('core archive sha256',sum,bytes);
  if(sum!==CORE_SHA256){fs.rmSync(gz,{force:true});throw new Error('core sha256 mismatch');}
  await gunzipFile(gz,core+'.tmp');fs.rmSync(gz,{force:true});
  fs.renameSync(core+'.tmp',core);fs.chmodSync(core,0o755);
 }
 const edge=WORK+'/bin/edge';
 if(!fs.existsSync(edge)){
  log('downloading edge ...');
  const tgz=WORK+'/bin/edge.tar.gz',tar=WORK+'/bin/edge.tar';
  const{sha256:sum,bytes}=await downloadToFile(EDGE_URL,tgz);
  log('edge archive sha256',sum,bytes);
  if(sum!==EDGE_SHA256){fs.rmSync(tgz,{force:true});throw new Error('edge sha256 mismatch');}
  await gunzipFile(tgz,tar);fs.rmSync(tgz,{force:true});
  tarExtractFile(tar,'caddy',edge+'.tmp');fs.rmSync(tar,{force:true});
  fs.renameSync(edge+'.tmp',edge);fs.chmodSync(edge,0o755);
 }
 log('binaries ready');
}
function nodeLinks(domain){
 return COUNTRIES.map(cc=>{
  const q=new URLSearchParams({encryption:'none',security:'tls',sni:domain,fp:'chrome',type:'ws',host:domain,path:'/ch/'+cc.toLowerCase()});
  return `vless://${UUID}@${domain}:443?${q}#${encodeURIComponent(cc+'-Home')}`;
 });
}
function writeFeed(){
 const domain=state.domain||'DOMAIN-PENDING';
 const plain=nodeLinks(domain).join('\n')+'\n';
 fs.writeFileSync(WORK+'/feed/list.txt',Buffer.from(plain).toString('base64'));
}
function writeConfigs(){
 fs.mkdirSync(WORK+'/lists',{recursive:true});
 fs.mkdirSync(WORK+'/feed',{recursive:true});
 for(const cc of COUNTRIES){
  const p=`${WORK}/lists/${cc.toLowerCase()}.yaml`;
  if(!fs.existsSync(p))fs.writeFileSync(p,'proxies: []\n');
 }
 const L=[],P=[],G=[],R=[];
 COUNTRIES.forEach((cc,i)=>{
  const port=CORE_BASE+i,low=cc.toLowerCase();
  L.push(`  - name: in-${low}\n    type: vless\n    port: ${port}\n    listen: 127.0.0.1\n    udp: true\n    allow-insecure: true\n    users:\n      - username: u\n        uuid: "${UUID}"\n    ws-path: "/ch/${low}"`);
  P.push(`  ${low}:\n    type: file\n    path: ${WORK}/lists/${low}.yaml\n    health-check:\n      enable: true\n      url: http://www.gstatic.com/generate_204\n      interval: 60\n      timeout: 5000\n      lazy: false`);
  G.push(`  - name: HOME-${cc}\n    type: url-test\n    use: [${low}]\n    url: "http://www.gstatic.com/generate_204"\n    interval: 60\n    tolerance: 50\n    lazy: false`);
  R.push(`  - IN-NAME,in-${low},HOME-${cc}`);
 });
 fs.writeFileSync(WORK+'/core.yaml',
`mode: rule\nlog-level: error\nipv6: false\ngeodata-mode: false\ngeo-auto-update: false\ntcp-concurrent: true\nunified-delay: true\nprofile:\n  store-selected: false\n  store-fake-ip: false\nexternal-controller: 127.0.0.1:${CTL_PORT}\ndns:\n  enable: true\n  ipv6: false\n  cache-algorithm: arc\n  nameserver: [1.1.1.1, 8.8.8.8]\nlisteners:\n${L.join('\n')}\nproxy-providers:\n${P.join('\n')}\nproxy-groups:\n${G.join('\n')}\nrules:\n${R.join('\n')}\n  - MATCH,REJECT\n`);
 const handles=COUNTRIES.map((cc,i)=>`\thandle /ch/${cc.toLowerCase()} {\n\t\treverse_proxy 127.0.0.1:${CORE_BASE+i}\n\t}`).join('\n');
 fs.writeFileSync(WORK+'/edge.conf',
`{\n\tauto_https off\n\tadmin off\n\tlog {\n\t\toutput file ${WORK}/edge-access.log\n\t\tformat json\n\t}\n}\n:${EDGE_PORT} {\n\tlog\n\thandle /feed-${TOKEN} {\n\t\troot * ${WORK}/feed\n\t\trewrite * /list.txt\n\t\theader Content-Type "text/plain; charset=utf-8"\n\t\tfile_server\n\t}\n${handles}\n\thandle {\n\t\theader Content-Type "text/html; charset=utf-8"\n\t\trespond "<!doctype html><html><head><meta charset=utf-8><title>Harbor</title></head><body><h1>Harbor</h1><p>Service is running.</p></body></html>" 200\n\t}\n}\n`);
 writeFeed();
}
function announce(){
 console.log('BOOTSTRAP_READY');
 console.log('FEED_PATH=/feed-'+TOKEN);
 console.log('UUID='+UUID);
 if(state.domain){
  console.log(`SUBSCRIPTION_URL=https://${state.domain}/feed-${TOKEN}`);
  COUNTRIES.forEach((cc,i)=>console.log(`NODE_${cc}=${nodeLinks(state.domain)[i]}`));
 }else{
  console.log('SUBSCRIPTION_URL=https://<instance-domain>/feed-'+TOKEN);
  console.log('DOMAIN_PENDING open the cover page once; the full URL will be printed here after the first request');
 }
}
async function watchDomain(){
 if(state.domain)return;
 const p=WORK+'/edge-access.log';let pos=0,buf='';
 while(!state.domain){
  await sleep(2000);
  try{
   const st=fs.statSync(p);
   if(st.size>pos){
    const fd=fs.openSync(p,'r');const b=Buffer.alloc(st.size-pos);
    fs.readSync(fd,b,0,b.length,pos);fs.closeSync(fd);pos=st.size;
    buf+=b.toString();
    const lines=buf.split('\n');buf=lines.pop();
    for(const line of lines){
     try{
      const host=(JSON.parse(line).request.host||'').split(':')[0];
      if(host&&host!=='127.0.0.1'&&host!=='localhost'){
       state.domain=host;writeFeed();log('domain learned:',host);announce();return;
      }
     }catch(e){}
    }
   }
  }catch(e){}
 }
}
// ---------- pool refresh (dual-source) ----------
function parseMeta(cfg){
 let server='',port=0,proto='udp';
 for(const line of cfg.split('\n')){
  const f=line.trim().split(/\s+/);
  if(f.length>=3&&f[0]==='remote'){server=f[1];port=/^\d+$/.test(f[2])?+f[2]:0;}
  if(f.length>=2&&f[0]==='proto')proto=f[1].toLowerCase().replace(/[46]+$/,'');
 }
 return{server,port,proto};
}
function block(cfg,tag){
 const a=cfg.indexOf(`<${tag}>`),b=cfg.indexOf(`</${tag}>`);
 if(a<0||b<0||b<a)return'';
 return cfg.slice(a+tag.length+2,b).trim();
}
function validCand(cc,cfg,speed,meta){
 const{server,port,proto}=parseMeta(cfg);
 if(!net.isIPv4(server)||!port||proto!=='tcp')return null;
 if(!['ca','cert','key'].every(t=>block(cfg,t)))return null;
 return{cc,server,port,speed,cfg,...(meta||{})};
}
// Composite quality score. VPN Gate's published Speed is the volunteer's
// line speed (often inflated), so weight it logarithmically and penalize
// high ping, many concurrent sessions, and slow TCP connect from here.
function quality(c){
 const mbps=Math.max(1,(c.speed||0)/1e6);
 let q=Math.log10(mbps)*30;
 if(c.ping>0)q-=Math.min(40,c.ping/10);
 if(c.sessions>0)q-=Math.min(30,c.sessions*1.5);
 if(c.connectMs>0)q-=Math.min(40,c.connectMs/25);
 if(c.verified)q+=10;
 return q;
}
function parseCSV(text){
 const rows=[];let row=[],cur='',q=false;
 for(let i=0;i<text.length;i++){
  const c=text[i];
  if(q){if(c==='"'){if(text[i+1]==='"'){cur+='"';i++;}else q=false;}else cur+=c;}
  else if(c==='"')q=true;
  else if(c===','){row.push(cur);cur='';}
  else if(c==='\n'){row.push(cur);rows.push(row);row=[];cur='';}
  else if(c!=='\r')cur+=c;
 }
 if(cur||row.length){row.push(cur);rows.push(row);}
 return rows;
}
async function fetchApi(want){
 const out={};
 let text;
 try{text=(await fetchBuf(FEED_SRC,60000)).toString('utf8');}
 catch(e){log('primary source warn:',e.message);return out;}
 if(text.startsWith('*'))text=text.slice(text.indexOf('\n')+1);
 for(const r of parseCSV(text)){
  if(r.length<15||r[0].startsWith('#')||r[0].startsWith('*'))continue;
  const cc=r[6].trim().toUpperCase();
  if(!want.has(cc))continue;
  let cfg,speed;
  try{cfg=Buffer.from(r[14].trim(),'base64').toString('utf8');speed=r[4]?Math.trunc(parseFloat(r[4])):0;}
  catch(e){continue;}
  const c=validCand(cc,cfg,speed,{ping:parseFloat(r[3])||0,sessions:parseInt(r[7])||0});
  if(c)(out[cc]=out[cc]||[]).push(c);
 }
 return out;
}
async function fetchMirror(want){
 const out={};
 let doc;
 try{doc=JSON.parse((await fetchBuf(MIRROR_INDEX,60000)).toString());}
 catch(e){log('mirror source warn:',e.message);return out;}
 for(const s of doc.servers||[]){
  const cc=(s.country_code||'').toUpperCase();
  const targets=s.probe_targets||[];
  const p=((s.config||{}).path||'').replace(/^\/+/,'');
  if(!want.has(cc)||(s.probe_reason||'').toLowerCase()!=='tcp'||!targets.length||!p)continue;
  (out[cc]=out[cc]||[]).push({server:targets[0].ip||'',port:targets[0].port||0,
   speed:s.speed_bps||0,last:s.last_seen_at||'',path:p,
   ping:s.ping_ms||0,sessions:s.num_vpn_sessions||0,
   verified:((s.vpn_probe||{}).status==='verified')});
 }
 for(const cc in out)out[cc].sort((a,b)=>quality(b)-quality(a));
 return out;
}
async function fetchMirrorCfg(cc,m){
 try{
  const doc=JSON.parse((await fetchBuf(MIRROR_BASE+m.path,20000)).toString());
  const cfg=Buffer.from(doc.openvpn_config_base64,'base64').toString('utf8');
  return validCand(cc,cfg,m.speed,{ping:m.ping,sessions:m.sessions,verified:m.verified,connectMs:m.connectMs});
 }catch(e){return null;}
}
function reachable(server,port){
 return new Promise(res=>{
  const t0=Date.now();
  const s=net.createConnection({host:server,port});
  const done=v=>{s.destroy();res(v);};
  s.setTimeout(4000);s.on('connect',()=>done(Math.max(1,Date.now()-t0)));
  s.on('timeout',()=>done(0));s.on('error',()=>done(0));
 });
}
async function filterReachable(items){
 const ok=[];
 for(let i=0;i<items.length;i+=12){
  const chunk=items.slice(i,i+12);
  const res=await Promise.all(chunk.map(c=>reachable(c.server,c.port)));
  chunk.forEach((c,j)=>{if(res[j]){c.connectMs=res[j];ok.push(c);}});
 }
 return ok;
}
function render(c,name){
 let s=`  - name: ${name}\n    type: openvpn\n    server: ${c.server}\n    port: ${c.port}\n    proto: tcp\n    cipher: AES-128-CBC\n    auth: SHA1\n`;
 for(const t of['ca','cert','key']){
  const body=block(c.cfg,t).split('\n').map(l=>l.trim()).filter(Boolean)
   .map(l=>'      '+l+'\n').join('');
  s+=`    ${t}: |\n${body}`;
 }
 return s;
}
async function providerAlive(cc){
 // Map name -> last health-check delay ms (0 = alive, delay unknown).
 try{
  const doc=JSON.parse((await fetchBuf(`http://127.0.0.1:${CTL_PORT}/providers/proxies/${cc.toLowerCase()}`,10000)).toString());
  const m=new Map();
  for(const p of doc.proxies||[]){
   if(!p.alive)continue;
   const h=(p.history||[]).filter(x=>x.delay>0);
   m.set(p.name,h.length?h[h.length-1].delay:0);
  }
  return m;
 }catch(e){return new Map();}
}
function readList(p){
 const entries={},order=[];let cur=null,buf=[];
 let lines;
 try{lines=fs.readFileSync(p,'utf8').split('\n');}catch(e){return{entries,order};}
 for(const ln of lines){
  if(ln.startsWith('  - name: ')){
   if(cur)entries[cur]=buf.join('\n')+'\n';
   cur=ln.split(':').slice(1).join(':').trim();order.push(cur);buf=[];
  }
  if(cur)buf.push(ln);
 }
 if(cur)entries[cur]=buf.join('\n')+'\n';
 return{entries,order};
}
function serverOf(entry){
 for(const ln of entry.split('\n')){
  const t=ln.trim();
  if(t.startsWith('server: '))return t.slice(8);
 }
 return'';
}
async function reloadProvider(cc){
 const r=await fetch(`http://127.0.0.1:${CTL_PORT}/providers/proxies/${cc.toLowerCase()}`,
  {method:'PUT',signal:AbortSignal.timeout(15000)});
 if(r.status>=300)throw new Error('reload HTTP '+r.status);
}
async function refreshOnce(){
 const want=new Set(COUNTRIES);
 const api=await fetchApi(want);
 const mirror=await fetchMirror(want);
 if(!Object.keys(api).length&&!Object.keys(mirror).length){
  log('refresh skipped: all sources failed or empty');return;
 }
 log(`sources ready: api_countries=${Object.keys(api).length} mirror_countries=${Object.keys(mirror).length}`);
 for(const cc of COUNTRIES){
  const p=`${WORK}/lists/${cc.toLowerCase()}.yaml`;
  const{entries:old,order}=readList(p);
  const alive=await providerAlive(cc);
  const entries=[],used=new Set();
  // Keep healthy incumbents, but evict ones whose health-check delay is
  // very high so better candidates can take their slot (previously alive
  // nodes were kept forever regardless of speed).
  const incumbents=order.filter(n=>alive.has(n))
   .sort((a,b)=>(alive.get(a)||9999)-(alive.get(b)||9999));
  for(const n of incumbents){
   if(entries.length>=MAXN)break;
   if((alive.get(n)||0)>1800&&entries.length>=2)continue;
   entries.push(old[n]);used.add(serverOf(old[n]));
  }
  const kept=entries.length;let added=0;
  if(kept<MAXN&&api[cc]){
   const cands=api[cc].filter(c=>!used.has(c.server))
    .sort((a,b)=>quality(b)-quality(a)).slice(0,60);
   const ok=await filterReachable(cands);
   ok.sort((a,b)=>quality(b)-quality(a));
   for(const c of ok){
    if(entries.length>=MAXN)break;
    if(used.has(c.server))continue;
    added++;entries.push(render(c,`${cc}-N${added}-${c.server}`));used.add(c.server);
   }
  }
  if(entries.length<MAXN&&mirror[cc]){
   const items=mirror[cc].slice(0,24).filter(m=>!used.has(m.server));
   const ok=await filterReachable(items);
   ok.sort((a,b)=>quality(b)-quality(a));
   for(const m of ok){
    if(entries.length>=MAXN)break;
    if(used.has(m.server))continue;
    const c=await fetchMirrorCfg(cc,m);
    if(!c)continue;
    added++;entries.push(render(c,`${cc}-M${added}-${c.server}`));used.add(c.server);
   }
  }
  if(!entries.length){
   log(`${cc}: no healthy or reachable entries; keeping existing list (${order.length})`);continue;
  }
  if(kept===order.length&&added===0)continue;
  const content='proxies:\n'+entries.map(e=>e.endsWith('\n')?e:e+'\n').join('');
  const prev=fs.existsSync(p)?fs.readFileSync(p,'utf8'):null;
  const tmp=p+'.new';
  fs.writeFileSync(tmp,content);fs.renameSync(tmp,p);
  try{await reloadProvider(cc);}
  catch(e){
   log(`${cc}: reload failed, restoring previous list: ${e.message}`);
   if(prev!==null){
    fs.writeFileSync(tmp,prev);fs.renameSync(tmp,p);
    try{await reloadProvider(cc);}catch(e2){}
   }
   continue;
  }
  log(`${cc}: kept_healthy=${kept} added=${added} total=${entries.length}`);
 }
}
async function refreshLoop(){
 await sleep(FIRST_DELAY*1000);
 for(;;){
  try{await refreshOnce();}catch(e){log('refresh error:',e.message);}
  await sleep(REFRESH_SECONDS*1000);
 }
}
// ---------- main ----------
(async()=>{
 fs.mkdirSync(WORK,{recursive:true});
 await downloadBinaries();
 writeConfigs();
 const core=WORK+'/bin/core',edge=WORK+'/bin/edge';
 // Full child diagnostics: rc=null alone cannot tell OOM/SIGILL/exec failure
 // apart, so always log status, signal, spawn error and both output streams.
 function runChecked(label,cmd,args,mem){
  const r=spawnSync(cmd,args,{encoding:'utf8',timeout:60000,maxBuffer:1<<20,
   env:{...process.env,GOMEMLIMIT:mem,GOGC:'50'}});
  log(label,'status=',r.status,'signal=',r.signal||'-',
   'error=',r.error?(r.error.code||'')+' '+r.error.message:'-');
  const out=((r.stdout||'')+(r.stderr||'')).trim();
  if(out)log(label,'output:\n'+out.slice(-4000));
  if(r.status!==0)throw new Error(label+' failed status='+r.status+' signal='+(r.signal||'-'));
  return r;
 }
 runChecked('core -v',core,['-v'],'192MiB');
 runChecked('core -t',core,['-t','-d',WORK,'-f',WORK+'/core.yaml'],'192MiB');
 runChecked('edge validate',edge,['validate','--config',WORK+'/edge.conf','--adapter','caddyfile'],'48MiB');
 const procs={};
 const specs={
  core:{cmd:[core,'-d',WORK,'-f',WORK+'/core.yaml'],mem:'192MiB'},
  edge:{cmd:[edge,'run','--config',WORK+'/edge.conf','--adapter','caddyfile'],mem:'48MiB'}};
 function spawnProc(name){
  const{cmd,mem}=specs[name];
  procs[name]=spawn(cmd[0],cmd.slice(1),
   {env:{...process.env,GOMEMLIMIT:mem,GOGC:'50'},stdio:'inherit'});
  log(name,'started pid',procs[name].pid);
 }
 spawnProc('core');spawnProc('edge');
 refreshLoop();watchDomain();
 announce();
 setInterval(()=>{
  for(const name of['core','edge']){
   if(procs[name].exitCode!==null||procs[name].signalCode){
    log(name,'exited rc=',procs[name].exitCode,'signal=',procs[name].signalCode||'-','restarting');spawnProc(name);
   }
  }
 },5000);
})().catch(e=>{console.error('[harbor] fatal:',e);process.exit(1);});
