// US map viewer. Vector tiles in PMTiles archives (Hilbert-ordered), drawn by MapLibre GL.
{
const $=id=>document.getElementById(id),esc=s=>String(s??'').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';'),fmt=n=>Number(n).toLocaleString('en-US')
const at=p=>new URL(p,document.baseURI).href
const phone=matchMedia('(max-width:700px),(pointer:coarse)').matches

// ---- Archive reader. Each archive is one PMTiles file cut into equal parts.
// It is read in blocks of 128 KB. Blocks are kept in memory, and on the website also in the browser's own storage,
// so a place already seen needs no new request. The wide view is loaded once and never dropped.
const local=/^(127\.|localhost)/.test(location.hostname),BLOCK=131072,ROOM=phone?160:480
const wait=ms=>new Promise(r=>setTimeout(r,ms))
async function get(url,opt,tries=3){
  for(let i=1;;i++){
    try{const r=await fetch(at(url),opt);if(r.ok)return r;if(r.status<500&&r.status!==429)throw Object.assign(Error(url+' '+r.status),{fatal:true})}
    catch(e){if(e.name==='AbortError'||e.fatal||i>=tries)throw e}
    if(i>=tries)throw Error(url+' unavailable')
    await wait(250*2**i)
  }
}
const partName=(name,i)=>'tiles/'+name+'-'+String(i).padStart(3,'0')+'.bin'
// One download, retried until it works. If the host refuses or the connection drops, everything waits behind a single
// probe that asks again with growing pauses, because many separate retries would keep a request limit switched on.
let gate=null
async function attempt(url,opt){
  try{
    const r=await fetch(at(url),{...opt,signal:AbortSignal.timeout(60000)});if(r.ok)return {r,b:await r.arrayBuffer()}
    if(r.status<500&&![403,408,425,429].includes(r.status))throw Object.assign(Error(url+' '+r.status),{fatal:true,status:r.status})
    return {status:r.status,later:Math.min(120,+r.headers.get('retry-after')||0)}
  }catch(e){if(e.fatal)throw e;return {status:0,later:0}}
}
async function load(url,opt){
  for(;;){
    while(gate)await gate
    let g=await attempt(url,opt);if(g.b)return g
    if(gate)continue
    let open;gate=new Promise(r=>open=r);const me={}
    try{
      for(let k=0;;k++){
        if(k)trouble(me,g.status);await nap(Math.max(g.later*1000,Math.min(30000,1000*2**k)))
        g=await attempt(url,opt);if(g.b)return g
        if(k>1&&(await attempt('archives.json',{method:'HEAD',cache:'no-store'})).b)break // the host is fine, only this piece is not
      }
    }finally{gate=null;open();settled(me)}
    await nap(15000)
  }
}
// At most eight downloads at a time, newest request first
const line=[];let busy=0
function next(){while(busy<8&&line.length){const f=line.pop();busy++;f().finally(()=>{busy--;next()})}}
const queued=f=>new Promise((yes,no)=>{line.push(()=>f().then(yes,no));next()})
const blocks=new Map();let store=null,ranged=null
const blockKey=(f,i,b)=>f.name+'|'+i+'|'+b
function keep(k,e){blocks.delete(k);blocks.set(k,e);if(blocks.size>ROOM)for(const [q,o] of blocks){if(blocks.size<=ROOM)break;if(!o.pin&&o.done&&q!==k)blocks.delete(q)}return e}
const storeKey=(f,i,b)=>at(partName(f.file,i)+'?v='+f.v+'&b='+b)
// Reads blocks from..to of one part with a single request and files each of them
async function fetchBlocks(f,i,from,to){
  const len=Math.min(f.part,f.size-i*f.part),a=from*BLOCK,z=Math.min(len,(to+1)*BLOCK),url=partName(f.file,i)
  const {r,b}=await load(url,{headers:{Range:'bytes='+a+'-'+(z-1)},cache:local?'default':'no-store'})
  let off=0,first=from,last=to
  if(r.status===206){ranged=true;if(b.byteLength!==z-a)throw Error(url+' came back short')}
  else{if(b.byteLength!==len)throw Error(url+' came back short');if(ranged===null)ranged=false;off=a;if(!ranged){first=0;last=Math.ceil(len/BLOCK)-1;off=0}}
  const out=[];for(let n=first;n<=last;n++){const p=off+(n-first)*BLOCK,d=b.slice(p,Math.min(p+BLOCK,off+(r.status===206||!ranged?b.byteLength:z-a)));out[n]=d;if(n<from||n>to)keep(blockKey(f,i,n),{p:Promise.resolve(d),refs:1,done:true})
    if(store&&n>=from&&n<=to)store.put(storeKey(f,i,n),new Response(d)).catch(()=>{})}
  return out
}
const whole=new Map()
function block(f,i,b,signal){
  const k=blockKey(f,i,b);let e=blocks.get(k)
  if(!e){
    e={refs:0,done:false};e.p=(async()=>{
      await null // lets the caller register first
      const s=store&&await store.match(storeKey(f,i,b)).then(r=>r&&r.arrayBuffer()).catch(()=>null);if(s&&s.byteLength===Math.min(BLOCK,f.part-b*BLOCK,f.size-i*f.part-b*BLOCK))return s
      return queued(async()=>{
        if(e.refs<=0)throw new DOMException('','AbortError')
        if(ranged!==false)return (await fetchBlocks(f,i,b,b))[b]
        const w=f.file+i;if(!whole.has(w)){const p=fetchBlocks(f,i,b,b);whole.set(w,p);p.finally(()=>whole.delete(w)).catch(()=>{})}
        const got=await whole.get(w);return got[b]||(await fetchBlocks(f,i,b,b))[b]
      })
    })();e.p.then(()=>e.done=true,()=>{if(blocks.get(k)===e)blocks.delete(k)})
  }
  keep(k,e);e.refs++;signal?.addEventListener('abort',()=>e.refs--,{once:true});return e.p
}
class Parts{
  constructor(name,info){this.name=name;this.file=info.file||name;this.size=info.size;this.part=info.part;this.v=info.v||info.size}
  getKey(){return this.name}
  async getBytes(offset,length,signal){
    const end=Math.min(this.size,offset+length),jobs=[]
    for(let p=offset;p<end;){const i=Math.floor(p/this.part),b=Math.floor((p-i*this.part)/BLOCK),base=i*this.part+b*BLOCK,q=Math.min(end,base+BLOCK,(i+1)*this.part),from=p-base,n=q-p;jobs.push(block(this,i,b,signal).then(d=>new Uint8Array(d,from,n)));p=q}
    const got=await Promise.all(jobs),out=new Uint8Array(end-offset);let o=0;for(const d of got){out.set(d,o);o+=d.byteLength}
    return {data:out.buffer}
  }
  // Loads the start of the archive, where the wide zoom levels are, and holds on to it
  async hold(bytes){
    const run=8;for(let i=0;i*this.part<Math.min(bytes,this.size);i++){const n=Math.ceil(Math.min(this.part,Math.min(bytes,this.size)-i*this.part)/BLOCK)
      for(let b=0;b<n;b+=run){const last=Math.min(n,b+run)-1,need=[];for(let q=b;q<=last;q++){const k=blockKey(this,i,q),e=blocks.get(k);if(e){e.pin=true;e.refs++;continue}
          const s=store&&await store.match(storeKey(this,i,q)).then(r=>r&&r.arrayBuffer()).catch(()=>null);if(s&&s.byteLength){keep(k,{p:Promise.resolve(s),refs:1,done:true,pin:true})}else need.push(q)}
        if(need.length){const got=await fetchBlocks(this,i,need[0],need.at(-1));for(let q=need[0];q<=need.at(-1);q++)keep(blockKey(this,i,q),{p:Promise.resolve(got[q]),refs:1,done:true,pin:true})}}}
  }
  // Data that cannot be unpacked is thrown away everywhere, so the next try downloads it afresh
  async drop(){for(const k of [...blocks.keys()])if(k.startsWith(this.name+'|'))blocks.delete(k);if(store)for(const r of await store.keys())if(r.url.includes('/'+this.file+'-'))await store.delete(r)}
}
async function openStore(){
  if(local||!self.caches)return
  try{const c=await caches.open('us-map-blocks'),k=await c.keys(),most=phone?500:1600;if(k.length>most)for(const r of k.slice(0,k.length-most/2))await c.delete(r);store=c}catch{}
}
const toast=(t,ms=4200)=>{const e=$('toast');e.textContent=t;e.style.display='block';clearTimeout(toast.t);toast.t=setTimeout(()=>e.style.display='none',ms)}

const st={states:true,c:false,t:false,l:true,d:false,h:false,r:false,hk:{i:true,t:true,u:true,s:true},w:false,num:false,wk:{r:true,l:true,res:true,pond:true,o:true,p:true},rk:{amtrak:true,class1:true},c1:{BNSF:true,UP:true,CSXT:true,NS:true,CN:true,CPKC:true},rn:true,rs:true,sys:{},short:{},muted:new Set()}
const sel=new Set();let SN={},SYS={sys:[],short:{}},arch={},map,picked=null
const SHORE={a:'Atlantic coast',g:'Gulf coast',p:'Pacific coast',b:'Bering Sea coast',r:'Arctic coast',l:'Great Lakes shore'},KN={i:'Interstate highway',u:'U.S. route',t:'Toll road / parkway',s:'State route'},RK=['Freeway or expressway','Main road','Connecting road','Local road','Ramp or connector','Service road','Unpaved track'],TN={lake:'Lake',pond:'Pond',res:'Reservoir',river:'River (wide section)',bay:'Bay or inlet',estuary:'Estuary',complex:'Braided river channels',sea:'Bay or coastal water'}
const C1={BNSF:['BNSF Railway','#f26722'],UP:['Union Pacific Railroad','#e8b300'],CSXT:['CSX Transportation','#3a74d6'],NS:['Norfolk Southern Railway','#5a5f6a'],CN:['Canadian National Railway','#d71920'],CPKC:['Canadian Pacific Kansas City (CPKC)','#b5179e']}
const SRC={Fish:'NJDEP Fish & Wildlife',Trout:'NJDEP Trout Stocked Lakes',NJDEP:'NJDEP Waterbody 2020',NHD:'USGS NHD High Resolution',Census:'Census TIGER/Line 2024',OSM:'© OpenStreetMap contributors (ODbL)',GNIS:'USGS GNIS'}
const FLOW=['Perennial stream','Intermittent stream','Connector','Artificial path through water','Stream, flow unverified','Canal or ditch'],NJS=['NJDEP Stream Network 2020','USGS NHD High Resolution','© OpenStreetMap contributors','Census TIGER/Line 2025']
const ESRI='https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/'
const LIVE={
  esri:{name:'Esri',host:'arcgisonline',url:ESRI+'{z}/{y}/{x}?blankTile=false',probe:ESRI+'0/0/0',maxzoom:19},
  s2:{name:'Sentinel-2',host:'maps.eox.at',url:'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/{z}/{y}/{x}.jpg',probe:'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/0/0/0.jpg',maxzoom:14}}
let mode='classic',satellite=false,live=false // live: online imagery is drawn over the stored wide view
// Stored wide view (tiles/backdrop.bin): about 1 km per pixel in the lower 48, 2 km in Alaska and Hawaii, 5 km around them
const BACK={wide:[0,5,[-180,-19,-45,79.2]],ak:[6,6,[-174.4,48.9,-106.9,72.4]],hi:[6,6,[-163.2,16.6,-151.8,27.1]],us:[6,7,[-126.6,24.5,-59,50.8]]}

// ---- Style. Colours, widths and type follow the original canvas map
const dark=()=>{const t=document.documentElement.dataset.theme;return t?t==='dark':matchMedia('(prefers-color-scheme:dark)').matches}
const basePal=()=>dark()?{bg:'#0f151c',land:'#232b36',off:'#19202a',ink:'#e8ecf1',state:'#c4ccd6',cty:'#b9a2dc',twn:'#55606e',lcty:'#d6c8ef',water:'#1b3953',river:'#4b8fc8',wlab:'#8cc3ee',i:'#6f9cf2',t:'#3fbf75',u:'#f0705f',s:'#e8b04a',acc:'#7cacf8',hcase:'#0f141b',rcase:'#e8ecf1',dfill:'#65717f',dcase:'#8492a3',dhalo:'#1c232d',tint:'22%,24%',sel:.22,hov:.14,thl:.16}
  :{bg:'#e4e9ee',land:'#f7f5f0',off:'#d9dde2',ink:'#1d232b',state:'#4a4f57',cty:'#8a6fb0',twn:'#a7a39a',lcty:'#4c3a6b',water:'#b6d8ee',river:'#4f97d1',wlab:'#2368a2',i:'#2563d9',t:'#178a4a',u:'#d23a2c',s:'#e09a1a',acc:'#1a73e8',hcase:'rgba(255,255,255,.95)',rcase:'#2a2f36',dfill:'#ffffff',dcase:'#8d949e',dhalo:'#ffffff',tint:'45%,90%',sel:.16,hov:.10,thl:.13}
// Over imagery: light lines and labels with dark halos, and only a soft shade on states outside the selection
const pal=()=>satellite?{...basePal(),state:'#ffffffd9',cty:'#ffe095',twn:'#e4edffbf',halo:'#101725da',dfill:'#ffffffb8',dcase:'#e6ebf2a0',dhalo:'#101725da',lcty:'#ffedc4',wlab:'#c6ebff',ink:'#ffffff',water:'#509ddf70',off:'#08111c55',hcase:'#101725b0',bg:'#0f1d36',land:'#0f1d36',tint:basePal().tint,sel:.22,hov:.12,thl:.22}:basePal()
const zoomed=(...a)=>['interpolate',['linear'],['zoom'],...a],G=k=>['get',k],oneOf=(k,a)=>['in',G(k),['literal',a]],NONE=['==',['id'],-1]
// Water names filed index-style ("Brantley, Lake") are shown the way they are said. Other commas are part of the name
const TURN=['Lake','The','Lake of the','Loch','Bay','Lago','Lac La','Lac du','La','Bogue','Bayou','River']
const flip=n=>{const m=/^([^,]+), ([^,]+)$/.exec(n||'');return m&&TURN.includes(m[2])?m[2]+' '+m[1]:n}
const NAME=['let','i',['index-of',', ',['coalesce',['get','n'],'']],['case',['all',['>',['var','i'],0],['in',['slice',['get','n'],['+',['var','i'],2]],['literal',TURN]]],['concat',['slice',['get','n'],['+',['var','i'],2]],' ',['slice',['get','n'],0,['var','i']]],['get','n']]]
const BOLD=['PS-Bold'],MED=['PS-Medium'],ITA=['PS-Italic'],ROADS=['s','u','i','t'],HW={i:[5.6,3.4],t:[5.6,3.4],u:[4.4,2.4],s:[3.4,1.7]},LO=6 // below this zoom, lines come from the national overview tiles
const big=min=>Object.keys(SN).filter(s=>(SN[s].a||0)>=min)
// Every road and its name is streamed from OpenFreeMap (OpenStreetMap data), only for the area on screen
const ROADURL='https://tiles.openfreemap.org/planet',RC=['motorway','trunk','primary','secondary','tertiary','minor','service','track']
const CLASS={motorway:0,trunk:0,primary:1,secondary:1,tertiary:2,minor:3,service:5,track:6},rank=['match',['get','class'],['motorway','trunk'],0,['primary','secondary'],1,'tertiary',2,'service',5,'track',6,3]
const roadKind=['case',['==',['get','ramp'],1],4,rank],STREET=['all',['in',['get','class'],['literal',RC]],['!',['in',['coalesce',['get','service'],''],['literal',['driveway','parking_aisle','drive-through']]]]]
// Highways from zoom 9 up come from the same live source, whose route numbers follow the signs: shared roads, new bypasses and renumberings.
// The stored highway layer draws wider views, small state routes the live source does not mark, and everything when there is no connection.
const SLOT=[1,2,3,4,5,6],NEAR=9,FULL=12,SUFFIX=['Business','Business:Loop','Business:Spur','Truck','Alternate','Bypass','Loop','Spur','Toll','Connector','Express','Scenic','Supplemental'],wayRef=['coalesce',['get','ref'],''],bareRef=['!',['has','route_1_network']]
const slotNet=i=>['coalesce',['get','route_'+i+'_network'],''],slotRef=i=>['coalesce',['get','route_'+i+'_ref'],''],kindOf=(net,k)=>k==='s'?['all',['==',['slice',net,0,3],'US:'],['!=',net,'US:I'],['!=',['slice',net,0,5],'US:I:'],['!=',['slice',net,0,5],'US:US'],['any',['==',['length',net],5],['in',['slice',net,6],['literal',SUFFIX]]]]:['all',['any',['==',net,k==='i'?'US:I':'US:US'],['==',['slice',net,0,k==='i'?5:6],k==='i'?'US:I:':'US:US:']],['!',['in','Future',net]],...(k==='i'?[['!',['in','Alternate',net]]]:[])] // an Interstate "Alternate" is only an emergency detour
const wayKind=k=>['all',bareRef,k==='i'?['==',['slice',wayRef,0,2],'I ']:k==='u'?['==',['slice',wayRef,0,3],'US ']:['any',['in',['slice',wayRef,0,2],['literal',['M-','K-']]],['in',['slice',wayRef,0,3],['literal',['SR ',...Object.values(SN).map(s=>s.ab+' ')]]]]]
const signed=k=>k==='t'?['all',['in',['get','class'],['literal',['motorway','trunk']]],['has','name'],['any',...['Turnpike','Thruway','Tollway','Toll Road'].map(w=>['in',w,['get','name']]),['all',['==',['get','class'],'motorway'],['in','Parkway',['get','name']]]]]:['all',['in',['get','class'],['literal',RC]],['any',...SLOT.map(i=>kindOf(slotNet(i),k)),wayKind(k)]]
const shownRef=k=>['case',...SLOT.flatMap(i=>[kindOf(slotNet(i),k),k==='s'?slotRef(i):['concat',slotRef(i),['case',['in','Business',slotNet(i)],' BUS',['in','Alternate',slotNet(i)],' ALT',['in','Truck',slotNet(i)],' TRK',['in','Bypass',slotNet(i)],' BYP','']]]),['slice',wayRef,k==='i'?2:3]]
const shaped=k=>['all',['in',['get','class'],['literal',RC]],['!=',['coalesce',['get','ramp'],0],1],k==='t'?['all',['==',['get','toll'],1],['in',['get','class'],['literal',['motorway','trunk','primary']]]]:['==',['get','network'],{i:'us-interstate',u:'us-highway',s:'us-state'}[k]]]
// One entry per signed route on a live road piece: {k class, n name, r number, s state, net, ref}
function routesOn(p,under){
  const L=[],add=(net,ref)=>{const q=net.split(':');if(q[0]!=='US'||!q[1]||!ref||q[2]==='Future'||q[1]==='I'&&q[2]==='Alternate')return;const x=q.slice(2).join(' '),t=x?' '+x:''
    if(q[1]==='I'){const h=/^H-?(\d)/.exec(ref),n=h?'H-'+h[1]:ref;L.push({k:'i',n:'I-'+n+t,r:n,net,ref})}else if(q[1]==='US')L.push({k:'u',n:'US '+ref+t,r:ref,net,ref})
    else if(!x||SUFFIX.includes(q.slice(2).join(':'))){const s=Object.keys(SN).find(s=>SN[s].ab===q[1]),pre=x==='Loop'||x==='Spur';if(s)L.push({k:'s',n:(q[1]==='NJ'?'Route':q[1])+' '+(pre?x+' ':'')+ref+(pre||x==='Supplemental'?'':t),r:ref,s,net,ref})}}
  for(const i of SLOT)if(p['route_'+i+'_network'])add(p['route_'+i+'_network'],String(p['route_'+i+'_ref']||''))
  if(!L.length&&!p.route_1_network&&p.ref)for(const w of String(p.ref).split(';')){const m=/^(I|US|SR|M|K|[A-Z]{2})[ -](\d+[A-Z]?)$/.exec(w.trim());if(!m)continue;const ab=m[1]==='SR'?SN[under]?.ab:m[1]==='M'?'MI':m[1]==='K'?'KS':m[1];if(ab){const n=L.length;add(ab==='I'?'US:I':ab==='US'?'US:US':'US:'+ab,m[2]);if(L.length>n)L.at(-1).way=p.ref}}
  return L
}
let roadLive=false,roadWait
function style(){
  const c=pal(),L=[],add=(id,type,source,layer,o={})=>L.push({id,type,...(source?{source}:{}),...(layer?{'source-layer':layer}:{}),...o})
  const line=(id,source,layer,color,width,o={})=>add(id,'line',source,layer,{...o,layout:{'line-join':'round','line-cap':'round',...o.layout},paint:{'line-color':color,'line-width':width,...o.paint}})
  const fill=(id,layer,color,o={})=>add(id,'fill','admin',layer,{...o,paint:{'fill-color':color,...o.paint}})
  const on=(k,yes,no=0)=>['case',['boolean',['feature-state',k],false],yes,no]
  const halo=c.halo||c.land
  const text=(id,source,layer,field,size,color,font,o={})=>add(id,'symbol',source,layer,{...o,layout:{'text-field':field,'text-size':size,'text-font':font,'text-max-width':14,'text-padding':2,...o.layout},paint:{'text-color':color,'text-halo-color':halo,'text-halo-width':1.7,...o.paint}})
  add('bg','background',null,null,{paint:{'background-color':c.bg}})
  if(satellite){for(const k in BACK)add('back-'+k,'raster','back-'+k,null,{paint:{'raster-fade-duration':0}});if(live)add('sat','raster','live')}
  fill('land','states',c.land,{paint:{'fill-opacity':satellite?0:1}})
  // Every county keeps its own hue, and towns take the hue of their county
  fill('tint','counties',['to-color',['concat','hsl(',['to-string',G('h')],','+c.tint+')'],c.land],{layout:{visibility:satellite?'none':'visible'}})
  line('towns','admin','towns',c.twn,.7,{minzoom:7})
  add('w-fill','fill','base','water',{paint:{'fill-color':c.water}})
  line('w-line','base','water',c.river,.55)
  // Close up, lakes and rivers come from the live tiles that also carry the roads. The stored shapes serve the wide view and act as backup
  add('wd-fill','fill','streets','water',{minzoom:WET,filter:NONE,paint:{'fill-color':c.water,'fill-opacity':['case',satellite?['boolean',['feature-state','great'],false]:false,0,['==',G('intermittent'),1],.45,1]}})
  line('wd-line','streets','water',c.river,.55,{minzoom:WET,filter:NONE})
  line('rivers-lo','overview','rivers',c.river,['max',.6,['min',2.8,['-',3.4,['*',.42,G('z')]]]],{maxzoom:4.4,filter:['<=',G('z'),6]})
  const order=f=>['*',f,['match',G('o'),1,.6,2,.65,3,.7,4,.9,5,1.15,6,1.5,7,1.9,8,2.3,2.7]]
  line('rivers','base','rivers',c.river,zoomed(4.4,order(1),6,order(1.15),7,order(1.35)),{minzoom:4.4,maxzoom:10})
  const flowW=zoomed(10,['match',G('c'),0,.9,3,.9,.6],13,['match',G('c'),0,1.6,3,1.4,1],17,3)
  for(const [id,src,ly] of [['reach','streams','reach'],['nj','nj','nj']]){
    line(id,src,ly,c.river,flowW,{minzoom:10,layout:{'line-cap':'butt'},paint:{'line-opacity':['match',G('c'),[2,3],.55,1]}})
    line(id+'-dash',src,ly,c.river,zoomed(10,.6,13,1.2,17,2.4),{minzoom:10,layout:{'line-cap':'butt'},paint:{'line-dasharray':[3,2.5]}})
  }
  // Outside the country: trims blocky offshore water, then shades the ocean and Great Lakes with exact coastlines
  fill('sea','outside',c.bg);add('sea-o','fill','coast','ocean',{paint:{'fill-color':c.water}});fill('sea-l','outside',c.water,{filter:['==',G('o'),2]})
  line('counties','admin','counties',c.cty,zoomed(3.9,.6,5,1.2))
  line('states','admin','states',c.state,1.4)
  const col=k=>k==='class1'?['match',G('own'),...Object.entries(C1).flatMap(([a,b])=>[a,b[1]]),'#777']:k==='amtrak'?'#1d4f91':['coalesce',G('c'),'#8a6440']
  const two=[['','base',{minzoom:LO}],['-lo','overview',{maxzoom:LO}]]
  // Every road, drawn under the numbered highways: a thin grey line far out, then a pale road with an edge
  const road=(...z)=>['interpolate',['exponential',1.5],['zoom'],...z.flatMap(([q,...w])=>[q,['match',roadKind,...w.slice(0,6).flatMap((v,i)=>[i,v]),w[6]]])]
  {const j={filter:STREET,layout:{'line-sort-key':['-',0,roadKind]}},T='transportation'
    line('st-case','streets',T,c.dcase,road([5,.7,.5,.4,.4,.3,.2,.2],[10,1.4,1.1,.8,.5,.5,.3,.3],[12,2.8,2.3,1.6,.8,.9,.4,.4],[14,7,6.2,5,3.6,3.8,2.2,1.4],[18,26,24,21,16,13,8,6]),{...j,minzoom:5})
    line('st','streets',T,c.dfill,road([12,1.4,1.1,.6,.1,.1,0,0],[14,5.4,4.6,3.5,2.2,2.4,1,.3],[18,23.5,21.5,18.5,13.7,11,6.2,4.2]),{...j,minzoom:12})
    line('hl-st','strand',null,c.acc,zoomed(8,3,14,7,18,18),{paint:{'line-opacity':.55}})
    text('l-st','streets','transportation_name',G('name'),zoomed(12,10.5,16,13),c.ink,MED,{minzoom:11.5,layout:{'symbol-placement':'line','symbol-spacing':320,'text-max-angle':35,'text-padding':4,'symbol-sort-key':rank},paint:{'text-halo-color':c.dhalo,'text-halo-width':1.5}})
    // Roads across the border are covered by one exact shape that leaves US bridges and causeways open
    add('st-out','fill','abroad',null,{paint:{'fill-color':c.bg}});line('st-edge','admin','states',c.state,1.4)}
  const shore=satellite||dark()?'#19f0f5':'#00a8c6'
  line('coast-glow','coast','coast',shore,zoomed(3,4,8,7,12,9),{paint:{'line-opacity':satellite||dark()?.28:.22,'line-blur':3}});line('coast','coast','coast',shore,zoomed(3,1.5,6,2,10,2.8))
  for(const pass of [0,1])for(const k of ROADS){const e=pass?'':'-case',col=pass?c[k]:c.hcase,w=HW[k][pass]
    for(const [x,src,z] of two)line('r-'+k+e+x,src,'roads',col,w,z)
    line('h-'+k+e,'streets','transportation',col,w,{minzoom:k==='t'?FULL:NEAR,filter:shaped(k),layout:{visibility:'none'}});line('hn-'+k+e,'streets','transportation_name',col,w,{minzoom:FULL,filter:signed(k),layout:{visibility:'none'}})}
  line('hl-hw','streets','transportation_name',c.acc,7,{minzoom:FULL,filter:NONE,paint:{'line-opacity':.6}})
  for(const k of ['short','class1','sys','amtrak'])for(const [x,src,z] of two){const s=k==='short',ly='rail',b={layout:{'line-cap':'butt'},...z}
    line('t-'+k+'-case'+x,src,ly,c.rcase,s?4.2:5.4,b);line('t-'+k+x,src,ly,col(k),s?2.4:3.4,b);line('t-'+k+'-tie'+x,src,ly,'#fff',1.2,{...b,paint:{'line-dasharray':s?[1.7,5]:[4.2,4.2]}})}
  for(const [x,src,z] of two){line('hl-line'+x,src,'roads',c.acc,7,{...z,filter:NONE,paint:{'line-opacity':.6}});line('hl-rail'+x,src,'rail',c.acc,7,{...z,filter:NONE,paint:{'line-opacity':.6}})}
  line('hl-river','base','rivers',c.acc,6,{maxzoom:10,filter:NONE,paint:{'line-opacity':.6}});line('hl-reach','streams','reach',c.acc,7,{minzoom:10,filter:NONE,paint:{'line-opacity':.55}});line('hl-nj','nj','nj',c.acc,7,{minzoom:10,filter:NONE,paint:{'line-opacity':.55}})
  add('hl-wet-fill','fill','streets','water',{minzoom:WET,filter:NONE,paint:{'fill-color':c.acc,'fill-opacity':c.sel}});line('hl-wet','streets','water',c.acc,2.6,{minzoom:WET,filter:NONE});add('hl-water-fill','fill','base','water',{filter:NONE,paint:{'fill-color':c.acc,'fill-opacity':c.sel}});line('hl-water','base','water',c.acc,2.6,{filter:NONE})
  line('hl-coast','coast','coast',c.acc,6,{filter:NONE,paint:{'line-opacity':.75}})
  // Names of features sit below the state mask, so names outside the selection stay hidden
  const along={'symbol-placement':'line','text-max-angle':60,'symbol-spacing':280}
  text('l-river','base','rivers',NAME,11.5,c.wlab,ITA,{minzoom:5.3,maxzoom:10,layout:along})
  text('l-reach','streams','reach',NAME,11.5,c.wlab,ITA,{minzoom:10.5,layout:along});text('l-nj','nj','nj',NAME,11.5,c.wlab,ITA,{minzoom:10.5,layout:along})
  const shield=(id,k,img,color,min)=>add(id,'symbol','base','roads',{minzoom:min,layout:{'symbol-placement':'line','symbol-spacing':k==='i'?300:380,'text-field':G('r'),'text-font':MED,'text-size':10.5,'icon-image':img,'icon-text-fit':'both','icon-text-fit-padding':[2,4,2,4],'text-rotation-alignment':'viewport','icon-rotation-alignment':'viewport','text-padding':8,'icon-padding':8},paint:{'text-color':color}})
  shield('l-s','s','sh-s','#1d232b',9);shield('l-u','u','sh-u','#1d232b',6.5);shield('l-i','i','sh-i','#fff',LO)
  for(const k of ['s','u','i']){shield('hs-'+k,k,'sh-'+k,k==='i'?'#fff':'#1d232b',FULL);const l=L.at(-1);l.source='streets';l['source-layer']='transportation_name';l.filter=signed(k);l.layout['text-field']=shownRef(k);l.layout.visibility='none'}
  add('pins','circle','base','pins',{minzoom:8,paint:{'circle-radius':zoomed(8,1.8,12,3.6,16,5),'circle-color':['case',['==',G('l'),1],c.river,satellite?'#101725':c.land],'circle-stroke-color':c.river,'circle-stroke-width':1.4}})
  text('l-pin','base','pins',NAME,11.5,c.wlab,ITA,{minzoom:11,layout:{'text-offset':[0,.9],'text-anchor':'top'}})
  text('l-water','base','waterpt',NAME,11.5,c.wlab,ITA,{layout:{'text-max-width':8,'symbol-sort-key':['-',0,['coalesce',G('km'),0]]}})
  text('l-sea','coast','names',G('n'),['match',G('r'),1,16,2,14,3,13,12],c.wlab,ITA,{filter:['>=',['zoom'],G('z')],layout:{'text-max-width':7,'text-letter-spacing':['match',G('r'),1,.12,2,.08,.02],'symbol-sort-key':G('r')}})
  // Selected-state mask: neighbours and everything outside the country are covered using the exact border shapes
  fill('mask-out','outside',c.bg);add('mask-o','fill','coast','ocean',{paint:{'fill-color':c.water}})
  fill('mask-off','states',c.off)
  line('states-off','admin','states',c.state,1.4)
  // Sections checked against the exact state shape stay visible where a simplified shoreline would cut a bridge
  const kc=['match',G('k'),'i',c.i,'u',c.u,'t',c.t,c.s];line('r-chk-case','base','roads',c.hcase,3.4);line('r-chk','base','roads',kc,1.7)
  fill('thl','towns',c.acc,{filter:NONE,paint:{'fill-opacity':c.thl}})
  for(const [k,ly] of [['state','states'],['county','counties'],['town','towns']]){fill('f-'+k,ly,c.acc,{paint:{'fill-opacity':on('sel',c.sel,on('hov',c.hov))}});line('o-'+k,'admin',ly,c.acc,2.6,{paint:{'line-opacity':on('sel',1)}})}
  add('hov-fill','fill','hov',null,{filter:['==',['geometry-type'],'Polygon'],paint:{'fill-color':c.acc,'fill-opacity':.2}});line('hov-line','hov',null,c.acc,7,{filter:['==',['geometry-type'],'LineString'],paint:{'line-opacity':.35}})
  add('hl-pin','circle','spot',null,{paint:{'circle-radius':11,'circle-color':c.acc,'circle-opacity':.2,'circle-stroke-color':c.acc,'circle-stroke-width':2.5}})
  text('l-town','admin','places',G('n'),12,c.ink,MED,{minzoom:7.2,layout:{'symbol-sort-key':['-',0,['coalesce',G('p'),0]]}})
  text('l-county','admin','places',G('n'),12.5,c.lcty,BOLD,{minzoom:4.8,layout:{'symbol-sort-key':['-',0,['coalesce',G('a'),0]]}})
  const full=min=>['case',oneOf('s',big(min)),G('n'),G('ab')];text('l-state','admin','places',['step',['zoom'],full(80000),2.6,full(36000),3.1,full(17000),3.7,full(8000),4.3,full(3000),5,full(800),6,G('n')],15,c.state,BOLD,{maxzoom:9,layout:{'text-padding':0,'symbol-sort-key':['-',0,['match',G('s'),...Object.keys(SN).flatMap(s=>[s,SN[s].a||0]),0]]}})
  const tiles=n=>({type:'vector',tiles:['us://'+n+'/{z}/{x}/{y}'],minzoom:arch[n].minzoom,maxzoom:arch[n].maxzoom,bounds:arch[n].bounds}),geo=data=>({type:'geojson',data})
  const sources={streets:{type:'vector',url:ROADURL},strand:geo(strand),abroad:geo(foreign),admin:tiles('admin'),base:tiles('base'),overview:tiles('overview'),coast:tiles('coast'),nj:tiles('nj'),streams:tiles('streams'),spot:geo(spot),hov:geo(EMPTY)}
  if(satellite){for(const k in BACK){const [minzoom,maxzoom,bounds]=BACK[k];sources['back-'+k]={type:'raster',tileSize:256,minzoom,maxzoom,bounds,tiles:['us-sat://{z}/{x}/{y}']}}
    if(live)sources.live={type:'raster',tileSize:256,maxzoom:LIVE[mode].maxzoom,tiles:[LIVE[mode].url]}}
  return {version:8,glyphs:'us-font://{fontstack}/{range}',sources,layers:L}
}
const EMPTY={type:'FeatureCollection',features:[]};let spot=EMPTY,strand=EMPTY,foreign=EMPTY

// ---- Visibility and filters
const sysOn=id=>st.sys[id]!==false,shOn=s=>st.short[s]!==false
const waterKinds=()=>[...(st.wk.l?['lake']:[]),...(st.wk.res?['res']:[]),...(st.wk.pond?['pond']:[]),...(st.wk.r?['river','complex']:[]),...(st.wk.o?['bay','estuary','sea']:[])]
// The Great Lakes are stored in county pieces with straight cuts, so their own shoreline is highlighted instead, and imagery shows the water itself
const LAKES=['Lake Superior','Lake Michigan','Lake Huron','Lake Erie','Lake Ontario'],GREAT=['all',oneOf('n',LAKES),['>',['coalesce',G('km'),0],1000]],great=h=>h?.kind==='water'&&LAKES.includes(h.p.n)&&h.p.km>1000
const WET=10,wetOn=()=>{const on=st.w&&roadLive;return {lake:on&&st.wk.l&&st.wk.res&&st.wk.pond,river:on&&st.wk.r}},wetTypes=w=>[...(w.lake?['lake','res','pond']:[]),...(w.river?['river','complex']:[])]
const OPEN=new Set(['bay','estuary','sea'])
const anyLake=()=>st.wk.l||st.wk.res||st.wk.pond
function refresh(){
  hint();if(!map?.style?._loaded||!map.getLayer('states'))return // a rebuilt style calls this again when it is ready
  const ids=[...sel],one=ids.length>0&&ids.length<51,S=one?[oneOf('s',ids)]:[],all=(...a)=>['all',...a.filter(Boolean)]
  const show=(id,v)=>{const x=v?'visible':'none';if((map.getLayoutProperty(id,'visibility')||'visible')!==x)map.setLayoutProperty(id,'visibility',x)}
  const put=(id,v,f)=>{show(id,v);if(v&&f)map.setFilter(id,f)},tone=(id,k,v)=>{if(JSON.stringify(map.getPaintProperty(id,k))!==JSON.stringify(v))map.setPaintProperty(id,k,v)}
  put('mask-off',one,['!',oneOf('s',ids)]);show('states-off',one&&st.states);show('mask-out',one&&!satellite);show('states',st.states)
  const ocean=st.w&&st.wk.o&&!satellite;show('sea',!satellite);show('sea-o',ocean);show('sea-l',st.w&&st.wk.l&&!satellite&&!one);show('mask-o',ocean&&one)
  const kinds=waterKinds().filter(k=>!satellite||k!=='sea'),W=st.w&&kinds.length;put('w-fill',W,all(oneOf('t',kinds),...S));put('w-line',W,all(oneOf('t',kinds.filter(k=>!OPEN.has(k))),['!',GREAT],...S));tone('w-fill','fill-color',satellite?['case',GREAT,'rgba(0,0,0,0)',pal().water]:pal().water)
  const shoreOn=st.w&&st.wk.o;for(const x of ['coast','coast-glow'])put(x,shoreOn,all(...S));show('l-sea',shoreOn&&st.l&&!one)
  {const w=wetOn(),K=[...(w.lake?['lake','pond']:[]),...(w.river?['river']:[])],T=wetTypes(w);put('wd-fill',K.length,oneOf('class',K));put('wd-line',K.length,oneOf('class',K))
    const out=satellite&&one?['boolean',['feature-state','out'],false]:false;tone('wd-fill','fill-opacity',['case',out,0,satellite?['boolean',['feature-state','great'],false]:false,0,['==',G('intermittent'),1],.45,1]);tone('wd-line','line-opacity',['case',out,0,1])
    const o=T.length?['step',['zoom'],1,WET,['case',['all',oneOf('t',T),['!',['boolean',['feature-state','solo'],false]]],0,1]]:1;tone('w-fill','fill-opacity',o);tone('w-line','line-opacity',o)}
  put('l-water',W,all(oneOf('t',kinds.filter(k=>k!=='river')),...S))
  const r=st.w&&st.wk.r
  show('rivers-lo',r);put('rivers',r,all(...S,anyLake()?['!=',G('a'),1]:null));put('l-river',r&&st.l,all(['has','n'],['>=',G('o'),3],...S))
  for(const x of ['reach','nj']){put(x,r,all(oneOf('c',[0,2,3]),...S));put(x+'-dash',r,all(['!',oneOf('c',[0,2,3])],...S));put('l-'+x,r&&st.l,all(['has','n'],...S))}
  put('pins',W&&st.wk.p&&one,all(oneOf('t',kinds),...S,['!',oneOf('s',[...st.muted])],['any',['==',G('l'),0],['<',['zoom'],12]]))
  put('l-pin',W&&st.wk.p&&one,all(oneOf('t',kinds),...S,['==',G('l'),0],['!',oneOf('s',[...st.muted])]))
  const roadS=one?[['any',['!',['has','s']],oneOf('s',ids)]]:[]
  for(const k of ROADS){const v=st.h&&st.hk[k],f=all(['==',G('k'),k],...roadS);for(const x of ['','-lo']){put('r-'+k+x,v,f);put('r-'+k+'-case'+x,v,f)}if(k!=='t'){put('l-'+k,v&&st.num,all(['==',G('k'),k],['has','r'],...roadS));map.setLayerZoomRange('l-'+k,k==='s'?9:k==='u'?6.5:LO,roadLive?FULL:24);show('hs-'+k,v&&st.num&&roadLive)}
    for(const e of ['','-case']){show('h-'+k+e,v&&roadLive);show('hn-'+k+e,v&&roadLive);tone('r-'+k+e,'line-opacity',!roadLive?1:k==='s'?['step',['zoom'],1,FULL,['case',LOCAL,1,0]]:k==='t'?['step',['zoom'],1,FULL,0]:['step',['zoom'],1,NEAR,['case',SIDE,1,0],FULL,0])}}
  tone('hl-line','line-opacity',roadLive?['step',['zoom'],.6,FULL,0]:.6);show('hl-hw',st.h&&roadLive)
  const chk=all(['==',G('v'),1],oneOf('s',ids),oneOf('k',ROADS.filter(k=>st.hk[k])));put('r-chk',st.h&&one,chk);put('r-chk-case',st.h&&one,chk)
  for(const x of ['st-case','st','hl-st'])show(x,st.d);show('st-out',st.d);show('st-edge',st.d&&st.states);tone('st-out','fill-color',satellite?'#08111c':st.w&&st.wk.o?['match',G('o'),1,pal().water,pal().bg]:pal().bg);tone('st-out','fill-opacity',satellite?zoomed(5,0,7,.86):1)
  // Over imagery, states outside the selection go nearly dark while roads are on, so only the selected ones read
  tone('mask-off','fill-color',satellite&&(st.d||st.h)?'#08111ce0':pal().off)
  put('l-st',st.d,['all',['has','name'],['step',['zoom'],['==',rank,0],12,['<=',rank,1],13,['<=',rank,2],14,['in',G('class'),['literal',RC]]]])
  const own=Object.keys(C1).filter(k=>st.c1[k]),inside=a=>['any',NONE,...a.map(s=>['in',','+s+',',['coalesce',G('st'),'']])]
  const rail={amtrak:[st.r&&st.rn&&st.rk.amtrak,all(['==',G('o'),'amtrak'])],class1:[st.r&&st.rn&&st.rk.class1,all(['==',G('o'),'class1'],oneOf('own',own))],
    sys:[st.r&&st.rs&&ids.length,all(['==',G('o'),'sys'],inside(ids),['!',oneOf('sys',Object.keys(st.sys).filter(k=>!sysOn(k)))])],
    short:[st.r&&st.rs&&ids.some(shOn),all(['==',G('o'),'short'],inside(ids.filter(shOn)))]}
  for(const k in rail)for(const x of ['','-lo'])for(const y of ['','-case','-tie'])put('t-'+k+y+x,...rail[k])
  put('tint',(st.c||st.t)&&!satellite,all(...S));put('counties',st.c,all(...S));put('towns',st.t,all(...S));put('f-county',st.c,all(...S));put('f-town',st.t,all(...S));show('o-county',st.c);show('o-town',st.t)
  put('l-state',st.states&&st.l,all(['==',G('k'),'state']));map.setLayerZoomRange('l-state',0,(st.c||st.t)&&ids.length?5.3:9);map.setPaintProperty('l-state','text-opacity',one?['case',oneOf('s',ids),.85,.35]:.85)
  put('l-county',st.c&&st.l,all(['==',G('k'),'county'],...S,['>=',['coalesce',G('a'),0],['step',['zoom'],3000,6,700,7,180,8,45,9,10,10,0]]));put('l-town',st.t&&st.l,all(['==',G('k'),'town'],...S))
  highlight()
}
// Stored pieces still drawn beside the live ones: business and other side routes, and unsigned four-digit local state routes
const SIDE=['any',...['Business','Alternate','Bypass','Truck','Spur','Loop','Connector','Express','Scenic'].map(w=>['in',w,['coalesce',['get','n'],'']])],LOCAL=['all',['in',['get','s'],['literal',['42','15']]],['>=',['length',['to-string',['coalesce',['get','r'],'']]],4]]
// ---- Close-up water. A stored lake that the detailed tiles do not have stays visible, and a detailed shape borrows its name from the stored one
const polysOf=g=>g.type==='Polygon'?[g.coordinates]:g.type==='MultiPolygon'?g.coordinates:[]
const inRing=(r,x,y)=>{let c=false;for(let i=0,j=r.length-1;i<r.length;j=i++){const a=r[i],b=r[j];if(a[1]>y!==b[1]>y&&x<(b[0]-a[0])*(y-a[1])/(b[1]-a[1])+a[0])c=!c}return c}
const inShape=(P,x,y)=>P.some(p=>inRing(p[0],x,y)&&!p.slice(1).some(h=>inRing(h,x,y)))
const boxOf=P=>{const b=[1e9,1e9,-1e9,-1e9];for(const p of P)for(const [x,y] of p[0]){if(x<b[0])b[0]=x;if(y<b[1])b[1]=y;if(x>b[2])b[2]=x;if(y>b[3])b[3]=y}return b}
const meets=(a,b)=>a[0]<=b[2]&&b[0]<=a[2]&&a[1]<=b[3]&&b[1]<=a[3]
// A few points inside a shape, on a grid that gets finer until it hits
function inside(P,b=boxOf(P)){for(const n of [3,6,12]){const o=[];for(let i=0;i<n&&o.length<9;i++)for(let j=0;j<n&&o.length<9;j++){const x=b[0]+(b[2]-b[0])*(i+.5)/n,y=b[1]+(b[3]-b[1])*(j+.5)/n;if(inShape(P,x,y))o.push([x,y])}if(o.length>1||n===12&&o.length)return o}return []}
const shapeOf=f=>{const P=polysOf(f.geometry);return {f,P,b:boxOf(P)}}
const judged=new Map(),named=new Map()
// With a state selected on imagery, water that never touches it is left out. The selected states are painted into a small
// grid of the screen, so each shape needs only a few lookups
const away=new Map();let awayFor=''
function trim(){
  const one=satellite&&sel.size>0&&sel.size<51,key=one?[...sel].sort().join():''
  if(key!==awayFor){for(const [id,o] of away)if(o)map.setFeatureState({source:'streets',sourceLayer:'water',id},{out:false});away.clear();awayFor=key}
  const w=wetOn();if(!one||!(w.lake||w.river)||map.getZoom()<WET)return
  const c=map.getContainer(),W=c.clientWidth,H=c.clientHeight,q=4,b=map.getBounds(),x0=b.getWest(),sx=W/(b.getEast()-x0),my=y=>Math.log(Math.tan(Math.PI/4+y*Math.PI/360)),y0=my(b.getNorth()),sy=H/(y0-my(b.getSouth()))
  const cv=document.createElement('canvas');cv.width=Math.ceil(W/q);cv.height=Math.ceil(H/q);const g=cv.getContext('2d',{willReadFrequently:true});g.fillStyle='#000'
  for(const f of map.queryRenderedFeatures({layers:['land']}))if(sel.has(f.properties.s))for(const p of polysOf(f.geometry)){g.beginPath();for(const r of p)r.forEach(([x,y],i)=>g[i?'lineTo':'moveTo']((x-x0)*sx/q,(y0-my(y))*sy/q));g.fill('evenodd')}
  const px=g.getImageData(0,0,cv.width,cv.height).data,seen=new Map()
  for(const f of map.queryRenderedFeatures({layers:['wd-fill']})){if(seen.get(f.id)||away.get(f.id)===false)continue
    let any=false,on=false;const at=([x,y])=>{const X=Math.floor((x-x0)*sx/q),Y=Math.floor((y0-my(y))*sy/q);if(X<0||Y<0||X>=cv.width||Y>=cv.height)return;any=true;if(px[(Y*cv.width+X)*4+3])on=true}
    for(const p of polysOf(f.geometry)){const r=p[0],n=Math.max(1,Math.floor(r.length/40));for(let i=0;i<r.length&&!on;i+=n)at(r[i])}
    if(any||on)seen.set(f.id,on)
  }
  for(const [id,on] of seen){const o=!on;if(away.get(id)!==o){if(o||away.get(id))map.setFeatureState({source:'streets',sourceLayer:'water',id},{out:o});away.set(id,o)}}
}
function judge(){
  trim()
  const w=wetOn(),T=new Set(wetTypes(w)),z=Math.floor(map.getZoom());if(!T.size||z<WET||!map.getLayer('wd-fill'))return
  const todo=new Map();for(const f of map.queryRenderedFeatures({layers:['w-fill']})){const q=judged.get(f.id);if(f.id==null||!T.has(f.properties.t)||q===true||q>=z)continue;(todo.get(f.id)||todo.set(f.id,[]).get(f.id)).push(f)}
  if(todo.size){
    const D=map.queryRenderedFeatures({layers:['wd-fill']}).map(shapeOf)
    for(const [id,fs] of todo){
      let n=0,k=0;for(const f of fs){const a=shapeOf(f),near=D.filter(d=>meets(a.b,d.b));for(const [x,y] of inside(a.P,a.b)){n++;const d=near.find(d=>inShape(d.P,x,y));if(d){k++;if(great({kind:'water',p:f.properties}))map.setFeatureState({source:'streets',sourceLayer:'water',id:d.f.id},{great:true})}}}
      if(!k){const S=fs.map(shapeOf),B=S.map(q=>q.b),m=D.filter(d=>B.some(b=>meets(b,d.b))).filter(d=>inside(d.P,d.b).some(p=>S.some(q=>inShape(q.P,...p))));const size=b=>(b[2]-b[0])*(b[3]-b[1]);if(m.reduce((t,d)=>t+size(d.b),0)>.2*B.reduce((t,b)=>t+size(b),0))k=1}
      const solo=!k;if(judged.has(id)?!solo:solo)map.setFeatureState({source:'base',sourceLayer:'water',id},{solo});judged.set(id,solo?z:true)
    }
  }
  // A lake found by search is marked with its detailed outline once that has loaded
  const o=picked;if(o?.kind==='water'&&o.hl?.water&&(o.at||o.click)){const f=map.queryRenderedFeatures(map.project(o.at||o.click),{layers:['wd-fill']})[0];if(f&&!great(o.h)){o.hl={wet:['==',['id'],f.id]};highlight()}}
}
const hidden=f=>map.getZoom()>=WET&&wetTypes(wetOn()).includes(f.properties.t)&&judged.get(f.id)===true
function wetHit(f,under){
  let q=named.get(f.id);if(!q){
    const d=shapeOf(f),river=f.properties.class==='river',a=map.project([d.b[0],d.b[3]]),e=map.project([d.b[2],d.b[1]]),lim=(v,m)=>Math.max(0,Math.min(m,v)),c=map.getContainer()
    let best=null;for(const x of map.queryRenderedFeatures([[lim(a.x,c.clientWidth),lim(a.y,c.clientHeight)],[lim(e.x,c.clientWidth),lim(e.y,c.clientHeight)]],{layers:['w-fill']})){if(['river','complex'].includes(x.properties.t)!==river||OPEN.has(x.properties.t))continue;const g=shapeOf(x),n=inside(g.P,g.b).filter(p=>inShape(d.P,...p)).length+inside(d.P,d.b).filter(p=>inShape(g.P,...p)).length;if(n&&(!best||n>best.n||n===best.n&&x.properties.n&&!best.p.n))best={n,p:x.properties}}
    let n=best?.p.n;if(!n)for(const x of map.querySourceFeatures('streets',{sourceLayer:'water_name'})){const C=x.geometry.type==='Point'?[x.geometry.coordinates]:x.geometry.type==='LineString'?x.geometry.coordinates:[];if(x.properties.name&&C.some(p=>inShape(d.P,...p))){n=x.properties.name;break}}
    q=best?{...best.p,n}:{t:river?'river':f.properties.class==='pond'?'pond':'lake',n,s:under,src:'OSM',dry:f.properties.intermittent};named.set(f.id,q);if(named.size>4000)named.clear()
  }
  return {kind:'water',p:q.s?q:{...q,s:under},id:'d'+f.id,did:f.id,f}
}
const LAYER={state:'states',county:'counties',town:'towns'},mark=(a,k,v)=>a&&map.setFeatureState({source:'admin',sourceLayer:LAYER[a.kind],id:a.id},{[k]:v})
let marked=null,hovered=null
function highlight(){
  const f=picked?.hl||{}
  for(const [id,k] of [['hl-line','roads'],['hl-line-lo','roads'],['hl-rail','rail'],['hl-rail-lo','rail'],['hl-river','river'],['hl-coast','coast'],['hl-reach','reach'],['hl-nj','reach'],['hl-water','water'],['hl-wet','wet'],['hl-wet-fill','wet'],['hl-water-fill','water']])map.setFilter(id,f[k]||NONE)
  map.setFilter('hl-hw',picked?.hw||NONE);map.setFilter('thl',picked?.towns?.length?['in',['id'],['literal',picked.towns]]:NONE)
  mark(marked,'sel',false);marked=picked?.area||null;mark(marked,'sel',true)
  spot=picked?.pt?{type:'FeatureCollection',features:[{type:'Feature',properties:{},geometry:{type:'Point',coordinates:picked.pt}}]}:EMPTY;map.getSource('spot')?.setData(spot)
  strand=picked?.strand||EMPTY;map.getSource('strand')?.setData(strand)
}

// ---- Picking
const HIT=[['pins','pin'],['hn-t','road'],['hn-i','road'],['hn-u','road'],['hn-s','road'],['r-t','road'],['r-i','road'],['r-u','road'],['r-s','road'],['r-t-lo','road'],['r-i-lo','road'],['r-u-lo','road'],['r-s-lo','road'],['h-i','road'],['h-u','road'],['h-s','road'],['t-amtrak','rail'],['t-sys','rail'],['t-class1','rail'],['t-short','rail'],['t-amtrak-lo','rail'],['t-sys-lo','rail'],['t-class1-lo','rail'],['t-short-lo','rail'],['st-case','street'],['coast','coast'],['wd-fill','water'],['w-fill','water'],['reach','flow'],['nj','flow'],['reach-dash','flow'],['nj-dash','flow'],['rivers','river'],['f-town','town'],['f-county','county'],['land','state']]
// A stored highway piece that the live layer has replaced is invisible, so it cannot be clicked up close
const drawn=f=>!roadLive||f.sourceLayer!=='roads'||f.layer.id.startsWith('r-t-')||map.getZoom()<FULL||f.layer.id==='r-s'&&['42','15'].includes(f.properties.s)&&String(f.properties.r||'').length>=4
function liveRoad(f,under){
  const k=f.layer.id.split('-')[1],p=f.properties;if(f.layer.id.startsWith('h-'))return {k,n:{i:'Interstate highway',u:'U.S. route',s:'State route'}[k],bare:true,live:true,s:k==='s'?under:undefined}
  const L=routesOn(p,under);if(k==='t')return {k,n:p.name,s:under,live:true,also:L.map(x=>x.n)};const x=L.find(x=>x.k===k);return x&&{...x,live:true,also:L.filter(y=>y!==x).map(y=>y.n)}
}
const EXACT=new Set(['wd-fill','w-fill','f-town','f-county','land'])
function hit(p,pad){
  const seen=id=>(map.getLayoutProperty(id,'visibility')||'visible')!=='none',live=HIT.map(a=>a[0]).filter(id=>map.getLayer(id)&&seen(id)),box=[[p.x-pad,p.y-pad],[p.x+pad,p.y+pad]]
  const under=map.queryRenderedFeatures(p,{layers:['land']})[0]?.properties.s,masked=sel.size>0&&sel.size<51&&!sel.has(under)
  if(seen('r-chk')){const f=map.queryRenderedFeatures(box,{layers:['r-chk']})[0];if(f)return {kind:'road',p:f.properties,id:f.id,f}}
  const edge=()=>{const f=seen('coast')&&map.queryRenderedFeatures(box,{layers:['coast']})[0];return f?{kind:'coast',p:f.properties,id:f.id,f}:null}
  if(masked)return edge()||(under?{kind:'state',p:{s:under},id:+under}:null)
  const near=map.queryRenderedFeatures(box,{layers:live.filter(x=>!EXACT.has(x))}),at=map.queryRenderedFeatures(p,{layers:live.filter(x=>EXACT.has(x))})
  const spot=map.unproject(p),here=[spot.lng,spot.lat],close=fs=>fs.length<2?fs[0]:fs.map(f=>[nearest(strips(f.geometry),here).d,f]).sort((a,b)=>a[0]-b[0])[0][1]
  for(const [id,kind] of HIT){const fs=(EXACT.has(id)?at:near).filter(f=>f.layer.id===id&&drawn(f)&&!(id==='w-fill'&&(OPEN.has(f.properties.t)||hidden(f)))),f=kind==='street'||id.startsWith('h-')?close(fs):fs.find(f=>!f.properties.c)||fs[0];if(f&&f.source==='streets'&&kind==='road'){const p=liveRoad(f,under);if(p)return {kind,p,id:f.id,f};continue}if(f&&id==='wd-fill')return wetHit(f,under);if(f)return {kind,p:kind==='street'?{k:f.properties.ramp?4:CLASS[f.properties.class]??3,s:under}:f.properties,id:f.id,f}}
  return null
}
const same=h=>LAYER[h.kind]||h.kind==='water'?h.kind+h.id:h.kind+'|'+(h.p.n||h.id||'')+'|'+(h.p.k||h.p.o||'')+'|'+(h.p.g||h.p.s||'')
let asking=0,resting,shown=null,clicks=0
function hoverRoad(h,at,done){
  if(shown&&nearest(shown.lines,at).d<7&&shown.cls===h.f.properties.class)return done(shown)
  const no=++asking;clearTimeout(resting);mark(hovered,'hov',false);hovered=null;hover.k='road';shown=null
  const here=nearest(strips(h.f.geometry),at);map.getSource('hov')?.setData(here.line?drawing(stretch(here)):EMPTY);done(h)
  resting=setTimeout(()=>resolve(h,at,6).then(r=>{if(no!==asking)return;shown={...r,cls:h.f.properties.class};map.getSource('hov')?.setData(r.lines.length?drawing(r.lines):EMPTY);done(shown)}).catch(()=>{}),90)
}
function hover(h){
  if(hover.k==='road'){asking++;clearTimeout(resting);shown=null}
  const k=h?same(h):'';if(k===hover.k)return;hover.k=k
  mark(hovered,'hov',false);hovered=h&&LAYER[h.kind]?{kind:h.kind,id:h.kind==='state'?+h.p.s:h.id}:null;mark(hovered,'hov',true)
  let fs=[];if(h?.f&&!hovered&&h.kind!=='pin'){const q=map.queryRenderedFeatures({layers:[great(h)?'coast':h.f.layer.id]});fs=q.filter(f=>great(h)?f.properties.n===h.p.n:h.did?f.id===h.did:same({kind:h.kind,p:h.p.live?liveRoad(f,h.p.s)||{}:f.properties,id:f.id})===k).slice(0,400).map(f=>({type:'Feature',properties:{},geometry:f.geometry}))}
  map.getSource('hov')?.setData(fs.length?{type:'FeatureCollection',features:fs}:EMPTY)
}

// ---- One road only. Away from street level the drawn tiles join all roads of a class into one shape without names, so the road under
// the pointer is looked up in the full-detail tile for that spot, then followed by name into the next tiles.
// Read the named roads out of one vector tile: [{p:properties, g:[[lng,lat]...][]}]
function namedRoads(buf,z,x,y){
  const b=new Uint8Array(buf),T=new TextDecoder(),out=[],n2=2**z;let at=0
  const v=()=>{let r=0,m=1,c;do{c=b[at++];r+=(c&127)*m;m*=128}while(c&128);return r},skip=t=>{if(t===0)v();else if(t===1)at+=8;else if(t===2){const n=v();at+=n}else at+=4}
  const each=(end,f)=>{while(at<end){const k=v();if(f(k>>3,k&7)!==true)skip(k&7)}},str=()=>{const n=v(),s=T.decode(b.subarray(at,at+n));at+=n;return s}
  each(b.length,(f,t)=>{if(f!==3)return;const end=v()+at,start=at;let name='';each(end,f=>{if(f===1){name=str();return true}});at=start
    if(name!=='transportation_name'){at=end;return true}
    const keys=[],vals=[],feats=[];let ext=4096
    each(end,f=>{if(f===3){keys.push(str());return true}if(f===5){ext=v();return true}if(f===4){const e=v()+at;let q=null;each(e,(f,t)=>{if(f===1){q=str();return true}if(f===4||f===5){q=v();return true}if(f===6){const u=v();q=u%2?-(u+1)/2:u/2;return true}if(f===7){q=!!v();return true}});vals.push(q);return true}if(f===2){const e=v()+at;feats.push([at,e]);at=e;return true}})
    for(const [s,e] of feats){at=s;let tags=[],type=0,geom=null;each(e,f=>{if(f===2){const q=v()+at;while(at<q)tags.push(v());return true}if(f===3){type=v();return true}if(f===4){geom=[v()+at];geom.unshift(at);at=geom[1];return true}});if(type!==2||!geom)continue
      const p={};for(let i=0;i<tags.length;i+=2)p[keys[tags[i]]]=vals[tags[i+1]]
      const g=[];let X=0,Y=0,l;at=geom[0];const zz=()=>{const u=v();return u%2?-(u+1)/2:u/2};while(at<geom[1]){const c=v(),n=c>>3;if((c&7)===7)continue;for(let i=0;i<n;i++){X+=zz();Y+=zz();if((c&7)===1){l=[];g.push(l)}const my=Math.PI*(1-2*(y+Y/ext)/n2);l.push([(x+X/ext)/n2*360-180,Math.atan(Math.sinh(my))*180/Math.PI])}}
      out.push({p,g})}
    at=end;return true})
  return out
}
const detail=new Map()
function detailTile(x,y){
  const k=x+'/'+y;let p=detail.get(k);if(p)return p
  const u=map.getSource('streets')?.tiles?.[0];if(!u)return Promise.resolve([])
  p=fetch(u.replace('{z}',14).replace('{x}',x).replace('{y}',y),{signal:AbortSignal.timeout(8000)}).then(r=>{if(r.ok)return r.arrayBuffer();if(r.status===404)return new ArrayBuffer(0);throw Error('names '+r.status)}).then(b=>namedRoads(b,14,x,y).filter(r=>RC.includes(r.p.class)));p.catch(()=>detail.delete(k))
  detail.set(k,p);while(detail.size>60)detail.delete(detail.keys().next().value);return p
}
const strips=g=>g.type==='LineString'?[g.coordinates]:g.type==='MultiLineString'?g.coordinates:[]
const flat=c=>{const s=512*2**map.getZoom();return [(c[0]+180)/360*s,(1-Math.asinh(Math.tan(c[1]*Math.PI/180))/Math.PI)/2*s]}
// Nearest spot on a set of lines to a point, in screen pixels: {d, line, i, t}
function nearest(lines,at){
  const [X,Y]=flat(at),b={d:1e9};for(const l of lines){let p=flat(l[0]);for(let i=1;i<l.length;i++){const q=flat(l[i]),dx=q[0]-p[0],dy=q[1]-p[1],t=Math.max(0,Math.min(1,((X-p[0])*dx+(Y-p[1])*dy)/(dx*dx+dy*dy||1))),d=Math.hypot(X-p[0]-t*dx,Y-p[1]-t*dy);if(d<b.d)Object.assign(b,{d,line:l,i,t});p=q}}
  return b
}
// A road without a name has no known ends, so only the stretch beside the pointer is marked
function stretch(n,reach=70){
  const {line:l,i,t}=n,mid=[l[i-1][0]+(l[i][0]-l[i-1][0])*t,l[i-1][1]+(l[i][1]-l[i-1][1])*t],walk=(k,step)=>{const o=[];let left=reach,p=mid;for(;l[k]&&left>0;k+=step){const a=flat(p),b=flat(l[k]),d=Math.hypot(b[0]-a[0],b[1]-a[1]);if(d>left){o.push([p[0]+(l[k][0]-p[0])*left/d,p[1]+(l[k][1]-p[1])*left/d]);break}o.push(l[k]);left-=d;p=l[k]}return o}
  return [[...walk(i-1,-1).reverse(),mid,...walk(i,1)]]
}
const drawing=lines=>({type:'FeatureCollection',features:[{type:'Feature',properties:{},geometry:{type:'MultiLineString',coordinates:lines}}]})
const spanOf=c=>{const a=[1e9,1e9,-1e9,-1e9];for(const q of c){if(q[0]<a[0])a[0]=q[0];if(q[1]<a[1])a[1]=q[1];if(q[0]>a[2])a[2]=q[0];if(q[1]>a[3])a[3]=q[1]}return a}
const tileOf=c=>{const n=2**14;return [Math.floor((c[0]+180)/360*n),Math.floor((1-Math.asinh(Math.tan(c[1]*Math.PI/180))/Math.PI)/2*n)]}
// All pieces of one named road that connect to the piece pointed at, reading at most `most` tiles
async function wholeRoad(p,first,at,most){
  const key=p.name?'name':'ref',gap=.0004,got=[{c:first,b:spanOf(first)}],used=new Set,start=tileOf(at),todo=[start],asked=new Set([start.join()]);let rest=[]
  const near=(p,c)=>{for(let i=1;i<c.length;i++){const [x,y]=c[i-1],dx=c[i][0]-x,dy=c[i][1]-y,t=Math.max(0,Math.min(1,((p[0]-x)*dx+(p[1]-y)*dy)/(dx*dx+dy*dy||1)));if(Math.hypot(p[0]-x-t*dx,p[1]-y-t*dy)<gap)return true}return false}
  let from=0
  while(todo.length&&used.size<most){
    const next=todo.splice(0,Math.min(4,most-used.size));for(const t of next)used.add(t.join())
    for(const R of await Promise.all(next.map(t=>detailTile(...t).catch(()=>[]))))for(const r of R)if(r.p[key]===p[key])for(const c of r.g)if(c!==first)rest.push({c,b:spanOf(c)})
    from=0;for(let i=from;i<got.length&&got.length<4000;i++){const g=got[i],keep=[];for(const r of rest){const apart=r.b[0]>g.b[2]+gap||r.b[2]<g.b[0]-gap||r.b[1]>g.b[3]+gap||r.b[3]<g.b[1]-gap;if(!apart&&(near(r.c[0],g.c)||near(r.c.at(-1),g.c)||near(g.c[0],r.c)||near(g.c.at(-1),r.c)))got.push(r);else keep.push(r)}rest=keep}
    for(const g of got)for(const e of [g.c[0],g.c.at(-1)]){const t=tileOf(e),k=t.join();if(!asked.has(k)){asked.add(k);todo.push(t)}}
  }
  return got.map(g=>g.c)
}
// Work out which single road is under the pointer: its name, kind and shape
async function resolve(h,at,most){
  const c=h.f.properties.class,here=nearest(strips(h.f.geometry),at),plain={...h,lines:here.line?stretch(here):[],sure:true};if(!here.line)return plain
  if(h.f.properties.ramp)return plain
  let best=null;for(const r of await detailTile(...tileOf(at)).catch(()=>[])){if(r.p.class!==c||h.p.bare&&!routesOn(r.p,h.p.s).some(x=>x.k===h.p.k))continue;const n=nearest(r.g,at);if(n.d<14&&(!best||n.d<best.n.d))best={r,n}}
  if(!best)return plain
  const q=best.r.p,lines=await wholeRoad(q,best.n.line,at,most),k=h.p.bare?routesOn(q,h.p.s):0,x=k&&k.find(x=>x.k===h.p.k)
  return {...h,p:x?{...x,live:true,also:k.filter(y=>y!==x).map(y=>y.n)}:{...h.p,n:q.name||routesOn(q,h.p.s)[0]?.n||q.ref},lines,sure:true}
}
const single=h=>h&&(h.kind==='street'||h.p.bare)

// ---- Info cards
const area=km=>{const q=km*.386102;return q>=10?fmt(Math.round(q))+' sq mi':q>=1?q.toFixed(1)+' sq mi':q*640<1?(q*640).toPrecision(2)+' acres':fmt(Math.round(q*640))+' acres'}
const stateName=s=>SN[s]?.n||'',MCD=new Set(['09','17','18','20','23','25','26','27','29','31','33','34','36','38','39','42','44','46','50','55']),countyName=co=>arch.counties[co]||''
const ZOOM={water:p=>p.t==='river'?'river':['bay','estuary','sea'].includes(p.t)?'bay':TN[p.t]?.toLowerCase()||'lake',coast:()=>'coastline',flow:()=>'stream',river:()=>'river',road:()=>'route',rail:()=>'route',street:()=>'road',pin:()=>'location'}
function describe(h){
  const p=h.p,o={title:p.n,sub:'',rows:[],note:'',kind:h.kind,h}
  const pop=q=>[['Population (2023 est.)',q.p?fmt(q.p):'—'],['Land area',q.a!=null?(q.a<100?q.a.toFixed(1):fmt(Math.round(q.a)))+' sq mi':'—'],['Density',q.p&&q.a?fmt(Math.round(q.p/q.a))+' / sq mi':'—']]
  if(h.kind==='water'){o.title=p.n||'Unnamed '+(TN[p.t]||'water').toLowerCase();o.sub=TN[p.t]+' · '+stateName(p.s);o.rows=[['Type',TN[p.t]||'Water'],['Surface area',area(p.km)]];if(p.g)o.rows.push(['GNIS',p.g]);o.note=p.src==='NWI'?'USFWS National Wetlands Inventory open water. The name is inferred from a GNIS point. The outline may show only part of the waterbody.':p.src==='Natural Earth'?'Generalized national outline.':'Source: '+(SRC[p.src]||p.src||'USGS NHD')+'. Area is approximate and can extend past the state line.'+(p.sp?' The name is inferred from a GNIS point inside an unnamed outline.':'');o.hl=great(h)?(o.sub='One of the Great Lakes',{coast:['==',G('n'),p.n]}):h.did?{wet:['==',['id'],h.did]}:{water:['==',['id'],h.id]}
    if(h.did){if(p.km==null)o.rows=o.rows.filter(r=>r[0]!=='Surface area');if(p.dry)o.rows.push(['Water','Seasonal']);o.note='Shape: © OpenStreetMap contributors, via OpenFreeMap.'+(p.src==='OSM'?'':' Name and size: '+(SRC[p.src]||'USGS NHD')+'. Size is approximate.')}}
  else if(h.kind==='coast'){const mi=arch.shore.miles[p.s],lake=p.k==='l';o.sub=SHORE[p.k]+' · '+stateName(p.s);o.rows=[['Shore of',stateName(p.s)]];if(p.n==='Gulf of America')o.rows.push(['Also called','Gulf of Mexico']);if(mi)o.rows.push(['All '+stateName(p.s)+' shoreline',fmt(mi)+' mi'])
    o.note='Shoreline: US Census Bureau. Water names: USGS and Natural Earth. Length: NOAA, for the whole state, following every bay, island and tidal river.';o.hl={coast:['all',['==',G('n'),p.n],['==',G('s'),p.s]]};o.box=arch.shore.box[p.s+'|'+p.n]}
  else if(h.kind==='pin'){o.sub='Name location · '+(p.l?'mapped shoreline':'shoreline unverified');o.rows=[['Type',TN[p.t]],['State',stateName(p.s)]];o.note='Source: '+(SRC[p.src]||p.src)+(p.ref?' '+p.ref:'')+(p.l?'':'. This marks a recorded name. It is not a verified outline.')}
  else if(h.kind==='flow'||h.kind==='river'){
    const arth=p.n==='Arthur Kill';o.title=p.n||'Unnamed '+(h.kind==='river'||p.c===0||p.c===1?'stream':'waterway');const s=arth?'Tidal strait':h.kind==='river'?(p.i?'Intermittent ':'')+(/River$/.test(p.n||'')?'river':'stream'):FLOW[p.c]||'Mapped waterway';o.sub=s[0].toUpperCase()+s.slice(1)+(p.o?' · stream order '+p.o:'')
    o.rows=p.n?[]:[['State',stateName(p.s)]];if(h.id&&h.kind==='flow'&&p.s!=='34'&&arch.detail==='full')o.rows.push(['USGS reach',h.id]);o.gnis=p.g
    o.note=p.s==='34'&&h.kind==='flow'?'Source: '+NJS[p.src]:'Source: USGS NHD High Resolution and supplemental regional data.'
    const n=p.n?['all',['==',G('n'),p.n],['==',G('s'),p.s]]:null;o.hl=p.g?{reach:['==',G('g'),p.g],river:n||undefined}:n?{reach:n,river:n}:h.id?{reach:['==',['id'],h.id]}:{}}
  else if(h.kind==='road'&&p.live){o.sub=p.bare?'Zoom in to see its number':p.k==='s'&&p.s?stateName(p.s)+' state route':KN[p.k];o.note='Route number and shape: © OpenStreetMap contributors, via OpenFreeMap';o.also=[...new Set(p.also||[])].filter(n=>n!==p.n);if(o.also.length)o.rows=[['Shares the road with',o.also.join(', ')]]
    if(!p.bare){o.hw=p.k==='t'?['==',G('name'),p.n]:p.way?['all',bareRef,['==',G('ref'),p.way]]:['any',...SLOT.map(i=>['all',['==',slotNet(i),p.net],['==',slotRef(i),p.ref]])];o.hl={roads:['all',['==',G('k'),p.k],p.r?['==',G('r'),p.r]:['==',G('n'),p.n],...(p.s&&p.k==='s'?[['==',G('s'),p.s]]:[])]}}}
  else if(h.kind==='road'){o.sub=p.k==='s'&&p.s?stateName(p.s)+' state route':KN[p.k];o.note='Road shape: '+(p.s==='34'?'© OpenStreetMap contributors':'US Census TIGER/Line 2025');o.hl={roads:['all',['==',G('k'),p.k],p.r?['==',G('r'),p.r]:['==',G('n'),p.n],...(p.s&&p.k==='s'?[['==',G('s'),p.s]]:[])]}}
  else if(h.kind==='street'){o.title=p.n||(p.k===4?'Ramp or connector':'Unnamed road');o.sub=(p.n||p.k!==4?RK[p.k]:'No name on the map data')+(p.s?' · '+stateName(p.s):'');o.note='Source: © OpenStreetMap contributors, via OpenFreeMap.'}
  else if(h.kind==='rail'){const sy=SYS.sys.find(x=>x.id===p.sys),c1=C1[p.own];if(p.o==='class1'&&c1)o.title=p.n.replace(/ · [^·]+$/,'')+' · '+c1[0];o.color=p.o==='class1'?c1?.[1]:p.o==='amtrak'?'#1d4f91':p.c;o.sub=p.o==='class1'?(c1?.[0]||p.own)+' · Class I freight':p.o==='amtrak'?'Amtrak':sy?sy.n+' · '+sy.ty:'Short-line / regional freight railroad';if(p.osm)o.note='© OpenStreetMap contributors · way '+p.osm;o.hl={rail:['all',['==',G('n'),p.n],['==',G('o'),p.o]]}}
  else if(h.kind==='town'){const cn=countyName(p.co);o.sub=(cn?cn+', ':'')+stateName(p.s);o.tip=(p.t||'Town')+' · '+(cn?cn+', ':'')+SN[p.s].ab;o.rows=[['Type',p.t||'Town'],...pop(p)];o.area={kind:'town',id:h.id}}
  else if(h.kind==='county'){o.sub='County · '+stateName(p.s);o.rows=[...(p.k!=null?[[MCD.has(p.s)?'Towns':'Incorporated places',fmt(p.k)]]:[]),...pop(p)];if(p.wl!=null)o.rows.push(['Lakes',fmt(p.wl),1],['Reservoirs',fmt(p.wr)],['Ponds',fmt(p.wp)]);o.note=(!MCD.has(p.s)&&p.k!=null?'In '+stateName(p.s)+', towns are incorporated cities and towns; land between them is unincorporated. ':'')+'Water counts include mapped waterbodies in each county they cross. Name markers are excluded.';o.area={kind:'county',id:h.id}}
  else{const s=SN[p.s];o.title=s.n;o.sub='U.S. state';o.rows=pop(s);o.state=p.s;o.area={kind:'state',id:+p.s}}
  if(['water','flow','river','pin'].includes(h.kind))o.title=flip(o.title)
  return o
}
const bounds=fs=>{let b=null;const go=c=>{if(typeof c[0]==='number'){b=b?[Math.min(b[0],c[0]),Math.min(b[1],c[1]),Math.max(b[2],c[0]),Math.max(b[3],c[1])]:[c[0],c[1],c[0],c[1]]}else c.forEach(go)};fs.forEach(f=>go(f.geometry.coordinates));return b}
function zoomTo(o){
  if(o.state)return fit([o.state])
  if(o.box)return frame(o.box)
  const f=o.h?.f,a=o.area;let fs=o.strand?.features||[]
  if(a)fs=map.querySourceFeatures('admin',{sourceLayer:LAYER[a.kind],filter:['==',['id'],a.id]});else if(o.hl?.wet)fs=map.querySourceFeatures('streets',{sourceLayer:'water',filter:o.hl.wet});else if(o.hl?.water)fs=map.querySourceFeatures('base',{sourceLayer:'water',filter:o.hl.water});else if(o.hl?.reach){for(const [s,l] of [['streams','reach'],['nj','nj']])fs.push(...map.querySourceFeatures(s,{sourceLayer:l,filter:o.hl.reach}));if(!fs.length&&o.hl.river)fs=map.querySourceFeatures('base',{sourceLayer:'rivers',filter:o.hl.river})}
  const b=bounds(fs.length?fs:f?[f]:[]);if(b)frame(b);else if(o.at)map.flyTo({center:o.at,zoom:Math.max(13,map.getZoom())})
}
let cardNo=0
function card(o,pt){
  const no=++cardNo;picked=o?{hw:o.hw,strand:o.strand,hl:o.hl,pt,area:o.area,kind:o.kind,at:o.at,click:o.click,h:o.h}:null;highlight();const i=$('info');if(!o){i.style.display='none';return}
  o.at=pt||o.at;draw(o,i);i.scrollTop=0
  if(['road','rail','flow','river'].includes(o.kind)&&(o.kind==='road'||o.kind==='rail'||o.title.indexOf('Unnamed')))route(o).then(r=>{if(no!==cardNo||!r)return;o.rows=[...r.rows,...o.rows.filter(x=>x[0]!=='State')];o.body=r.body;o.box=r.box;picked.towns=r.ids;if(r.gnis&&!o.gnis){o.gnis=r.gnis;picked.hl={...o.hl,reach:['==',G('g'),r.gnis]};o.hl=picked.hl}draw(o,i);highlight()}).catch(e=>console.warn(e.message))
  if(o.kind==='water'&&o.h?.f){const set=new Set([o.h.p.s]),pts=[];(function go(c){typeof c[0]==='number'?pts.push(c):c.forEach(go)})(o.h.f.geometry.coordinates);const step=Math.max(1,Math.floor(pts.length/40)),W=innerWidth,H=innerHeight;for(let j=0;j<pts.length;j+=step){const q=map.project(pts[j]);if(q.x>0&&q.y>0&&q.x<W&&q.y<H){const s=map.queryRenderedFeatures(q,{layers:['land']})[0]?.properties.s;if(s)set.add(s)}}if(set.size>1){o.rows.splice(2,0,['Borders',[...set].map(s=>SN[s].ab).sort().join(', ')]);draw(o,i)}}
}
function draw(o,i){
  const z=o.kind&&(ZOOM[o.kind]?.(o.h?.p||{})||o.kind)
  i.innerHTML='<button class="x" aria-label="Close">×</button><h3>'+(o.color?'<span class="sw2" style="background:'+esc(o.color)+'"></span>':'')+esc(o.title)+'</h3><p>'+esc(o.sub)+'</p><dl>'+o.rows.map(([a,b,top])=>'<dt'+(top?' class="water-start"':'')+'>'+esc(a)+'</dt><dd'+(top?' class="water-start"':a==='States'||a==='Borders'?' style="white-space:normal"':'')+'>'+esc(b)+'</dd>').join('')+'</dl>'+(o.body||'')+(o.note?'<p class="note">'+esc(o.note)+'</p>':'')+(z?'<button class="go zm">Zoom to '+esc(z)+'</button>':'')+(o.state?' <button class="go tg">'+(sel.has(o.state)?'Remove from selection':'Add to selection')+'</button>':'')
  i.style.display='block';i.querySelector('.x').onclick=()=>card(null);const zm=i.querySelector('.zm'),tg=i.querySelector('.tg');if(zm)zm.onclick=()=>zoomTo(o)
  if(tg)tg.onclick=()=>{const s=o.state,on=!sel.has(s);if(on)sel.add(s);else sel.delete(s);selected(false);draw(o,i)}
}
// Length, states and towns along a route, from lists prepared with the tiles
async function route(o){
  const p=o.h?.p||{},all=await list('us','routes'),want=[],ab=SN[p.s]?.ab;let key=null,total=null,g=o.gnis
  if(p.bare)return null
  if(o.kind==='road'){const c=[/[iu]/.test(p.k)?p.k+'|'+p.n:'',p.live&&/ [A-Z][a-z]/.test(p.n)?'':p.k==='u'?'u|US '+p.r:p.k==='i'?'i|I-'+p.r:'',p.k==='s'||p.k==='t'?p.k+'|'+p.n+'|'+(p.s||''):p.k+'|'+p.n,...(p.k==='s'?['s|'+ab+' '+p.r+'|'+p.s,'s|Route '+p.r+'|'+p.s]:[])];key=c.find(k=>all[k]);if(key&&/^[iu]/.test(key)&&!p.live)o.title=key.slice(2)}
  else if(o.kind==='rail')key='r|'+p.o+'|'+p.n
  else{const s=p.s||o.st;if(!g){const c=map.getCenter(),q=o.click||[c.lng,c.lat],m=(await list(s)).filter(r=>r[0]==='s'&&r[1]===p.n);m.sort((a,b)=>Math.hypot(a[2]-q[0],a[3]-q[1])-Math.hypot(b[2]-q[0],b[3]-q[1]));g=m[0]?.[6]}if(!g)return null;const mine=(await list(s,'routes'))[g];if(!mine)return null;total=all['g|'+g]||[mine[0],s]}
  if(!total){if(!key||!all[key])return null;total=all[key]}
  const sts=total[1].match(/../g)||[],mi=total[0],rows=[['Length shown',mi<1?fmt(Math.max(1,Math.round(mi*5280)))+' ft':fmt(mi<10?mi:Math.round(mi))+' mi'],['States',sts.length>8?sts.length:sts.map(s=>SN[s]?.ab).sort().join(', ')]]
  const word=g?'river':'route',pickd=sts.filter(s=>sel.has(s)),ids=[];let body='<p class="note">Select the states this '+word+' crosses to list the towns it passes through.</p>'
  if(pickd.length&&pickd.length<=12){const by=new Map();for(const s of pickd){const r=(await list(s,'routes'))[g||key]||[],T=(await list(s)).filter(x=>x[0]==='t');for(const n of g?r.slice(1):r){const t=T[n];if(!t)continue;ids.push(+s*10000+n);const k=(t[5]?t[5]+', ':'')+SN[s].ab;if(!by.has(k))by.set(k,new Set);by.get(k).add(t[1])}}
    rows.push(['Towns in selected states',fmt(ids.length)]);body='<details open><summary>Towns it passes through'+(pickd.length<sts.length?' (selected states)':'')+'</summary><ul class="tl">'+[...by].sort((a,b)=>a[0].localeCompare(b[0])).map(([c,v])=>'<li><b>'+esc(c)+'</b><span>'+[...v].sort().map(esc).join(', ')+'</span></li>').join('')+'</ul></details>'}
  return {rows,body,ids,gnis:g,box:total.length>2?total.slice(2):null}
}

// ---- States
// On a phone the free area starts under the folded Layers button, whether or not a menu is open over the map right now
const pad=()=>innerWidth<700?{top:Math.round(Math.min($('top').getBoundingClientRect().top+['selb','q','layt'].reduce((t,i)=>t+$(i).getBoundingClientRect().height+10,10),innerHeight*.4)),bottom:40,left:12,right:20}:{top:24,bottom:40,left:350,right:innerWidth>900&&$('info').style.display==='block'?350:80}
function frame(b){map.fitBounds(b,{padding:pad(),duration:750,maxZoom:15.5})}
// The opening view stays centered when the screen size changes, until the map is first used
let used=false
function fit(ids){used=ids.length>0;const b=ids.map(s=>SN[s].b);map.fitBounds(b.length?[Math.min(...b.map(x=>x[0])),Math.min(...b.map(x=>x[1])),Math.max(...b.map(x=>x[2])),Math.max(...b.map(x=>x[3]))]:[-125,24.3,-66.5,49.6],{padding:pad(),duration:700,maxZoom:11})}
function pick(s,on){if(picked)card(null);if(on)sel.add(s);else sel.delete(s);selected(on)}
function selected(zoom=true){
  const ids=[...sel].sort((a,b)=>stateName(a).localeCompare(stateName(b)))
  document.querySelectorAll('#sell input').forEach(e=>e.checked=sel.has(e.value))
const dc=sel.has('11'),k=ids.length-(dc?1:0),cnt=(k?k+' state'+(k>1?'s':''):'')+(dc?(k?' + DC':'DC'):'')
  $('selc').textContent=ids.length?cnt+' selected':'None selected';$('selb').innerHTML=!ids.length?'Select states':ids.length===1?esc(stateName(ids[0])):ids.length<=3?esc(ids.map(s=>SN[s].ab).join(', '))+' <small>· '+cnt+'</small>':ids.length===51?'All 50 states + DC':cnt+' selected'
  $('markerBox').hidden=!ids.length;$('markerTitle').textContent=ids.length===1?'Water markers · '+SN[ids[0]].ab:'Water markers';$('markerOptions').hidden=!st.wk.p
  $('markerStates').innerHTML=ids.length<2||ids.length>12?'':ids.map(s=>'<label class="sw"><span>'+esc(stateName(s))+'</span><input type="checkbox" role="switch" data-marker="'+s+'" '+(st.muted.has(s)?'':'checked')+'></label>').join('')
  railUI(ids);$('q').placeholder=ids.length===1?'Search '+stateName(ids[0]):ids.length?'Search selected states':'Search places and large lakes';$('q').value='';$('res').replaceChildren()
  if(zoom&&ids.length&&ids.length<51)fit(ids);refresh()
}
function railUI(ids){
  $('locnote').style.display=ids.length?'none':'block'
  $('stsys').innerHTML=ids.length>12?'':ids.map(s=>{const sy=SYS.sys.filter(x=>x.sts.includes(s)),n=SYS.short[s]||0,row=(c,a,b,d,on)=>'<label class="sw sub"><span><i class="ico ro" style="--k:'+esc(c)+'"></i><span class="nm">'+esc(a)+'<span class="ty">'+esc(b)+'</span></span></span><input type="checkbox" role="switch" '+d+(on?' checked':'')+'></label>'
    return '<p class="sh">'+esc(stateName(s))+'</p>'+(sy.map(x=>row(x.c,x.n,x.ty,'data-sys="'+esc(x.id)+'"',sysOn(x.id))).join('')+(n?row('#8a6440',s==='34'?'Short-line and industrial freight':'Short-line freight',s==='34'?'Includes local freight tracks':n+' railroad'+(n>1?'s':''),'data-short="'+s+'"',shOn(s)):'')||'<p class="need" style="margin-left:34px">No state-specific rail lines in the data.</p>')}).join('')
  $('stsys').classList.toggle('off',!st.rs)
}

// ---- Search. One compressed list per state, read only when a search needs it
const lists=new Map(),KIND={c:'County',t:'Town',l:'Lake',r:'Reservoir',p:'Pond',x:'Name location',s:'Stream',b:'State'}
const unpack=d=>{if(!d.k)return d;let x=0,y=0,g=0;return Array.from(d.k,(k,i)=>[k,d.n[i],(x+=d.x[i])/1e4,(y+=d.y[i])/1e4,d.z[i],d.p[d.e[i]],(g+=d.i[i])||'',...(d.s?[d.s[i]]:[])])}
async function list(k,kind='search'){
  const id=kind+k
  if(!lists.has(id)){const at=arch[kind].index[k],p=!at?Promise.resolve({}):new Parts(kind,arch[kind]).getBytes(...at).then(async r=>unpack(JSON.parse(await new Response(new Blob([r.data]).stream().pipeThrough(new DecompressionStream('gzip'))).text())));p.catch(()=>lists.delete(id));lists.set(id,p);while(lists.size>14)lists.delete(lists.keys().next().value)}
  return lists.get(id)
}
let seq=0
async function search(){
  const q=$('q').value.trim().toLowerCase(),n=++seq,box=$('res');if(q.length<2){box.replaceChildren();return}
  const keys=sel.size&&sel.size<=8?[...sel]:['us'];let rows
  try{rows=(await Promise.all(keys.map(async k=>(await list(k)).map(r=>[k,r])))).flat()}catch{if(n===seq)box.textContent='Search data could not load. Try again.';return}
  if(n!==seq)return
  const out=[];for(const [k,r] of rows){const w='lrpxs'.includes(r[0]),t=(w?flip(r[1]):r[1]).toLowerCase(),i=Math.max(t.indexOf(q),w&&r[1].toLowerCase().startsWith(q)?0:-1);if(i<0&&String(r[6]||'')!==q)continue;out.push([(t===q?0:i===0?1:t[i-1]===' '?2:3)*10+'bctlrpsx'.indexOf(r[0])/10,k,r])}
  out.sort((a,b)=>a[0]-b[0]||a[2][1].length-b[2][1].length)
  box.replaceChildren(...out.slice(0,40).map(([,k,r])=>{const b=document.createElement('button'),s=document.createElement('small'),sid=k==='us'?r[7]:k;b.textContent='lrpxs'.includes(r[0])?flip(r[1]):r[1];s.textContent=[KIND[r[0]],r[5],SN[sid]?.ab].filter(Boolean).join(' · ');b.append(s);b.onclick=()=>go(r,sid);return b}))
  if(!out.length)box.textContent=sel.size?'No match in the selected state'+(sel.size>1?'s':'')+'.':'No match. Select a state to search every town, lake and stream in it.'
}
async function go(r,s){
  const [k,n,x,y,z,ex,id]=r;$('res').replaceChildren();$('q').blur();if(innerWidth<700)panel(true)
  if(k==='b'){card(describe({kind:'state',p:{s}}));fit([s]);return}
  if('lrpx'.includes(k)&&!st.w||k==='s'&&!(st.w&&st.wk.r)){st.w=true;$('tW').checked=true;if(k==='s'){st.wk.r=true;document.querySelector('[data-w=r]').checked=true}open('wx','wsub',true);refresh();summary()}
  if(k==='c'&&!st.c){st.c=$('tC').checked=true;refresh();summary()}if(k==='t'&&!st.t){st.t=$('tT').checked=true;refresh();summary()}
  map.flyTo({center:[x,y],zoom:Math.max(z,k==='s'?12:0),duration:900,offset:innerWidth<700?[0,-50]:[160,0]}) // an offset, because padding would stay on and shift every later view
  const o={title:'lrpxs'.includes(k)?flip(n):n,sub:KIND[k]+' · '+[k==='c'?'':ex,stateName(s)].filter(Boolean).join(', '),rows:[],st:s,at:[x,y]}
  if(k==='s'){o.kind='flow';o.gnis=id;o.rows=[['GNIS',id]];o.hl={reach:['==',G('g'),id],river:['all',['==',G('n'),n],['==',G('s'),s]]}}
  else if('lrp'.includes(k)&&id){o.kind='water';o.hl={water:['==',['id'],id]}}
  card(o,'ct'.includes(k)?null:[x,y])
  // Once the place is on screen, show its full card
  if(k==='s')return
  const no=cardNo;map.once('idle',()=>{if(no!==cardNo)return
    const f='lrp'.includes(k)&&id?map.querySourceFeatures('base',{sourceLayer:'water',filter:['==',['id'],id]})[0]:'ct'.includes(k)?map.querySourceFeatures('admin',{sourceLayer:k==='c'?'counties':'towns',filter:['all',['==',G('s'),s],['==',G('n'),n]]}).sort((p,q)=>(countyName(q.properties.co)===ex)-(countyName(p.properties.co)===ex))[0]:null
    if(f)card(describe({kind:k==='c'?'county':k==='t'?'town':'water',p:f.properties,id:f.id,f}))})
}

// ---- Controls
function open(b,p,v){$(b).setAttribute('aria-expanded',v);$(p).hidden=!v}
function panel(min){$('lay').classList.toggle('min',min);$('layt').setAttribute('aria-expanded',!min)}
// Try the live source again when it is wanted and did not start
function reach(v){const s=map?.getSource('streets');if(v&&s&&!s.vectorLayerIds)s.setUrl(ROADURL)}
function setLive(v){clearTimeout(roadWait);roadWait=0;if(!v)roadWait=setTimeout(()=>{if(!map.getSource('streets')?.vectorLayerIds)reach(true);else if(lost.streets?.on)setLive(false);else setLive(true)},15000);if(v!==roadLive){roadLive=v;refresh()}}
function hint(){$('tDz').hidden=!(st.d&&map&&map.getZoom()<12.5);const h=$('hint'),t=st.t&&map&&map.getZoom()<7?'Towns appear as you zoom in to a state.':(st.c||st.t)&&!sel.size?'Click a state on the map or pick it from the list above to focus on its counties and towns.':'';h.textContent=t;h.style.display=t?'block':'none'}
function summary(){$('laysum').textContent=[st.states&&'States',st.c&&'Counties',st.t&&'Towns',st.d&&'Roads',st.h&&'Highways',st.r&&'Railroads',st.w&&'Hydrography'].filter(Boolean).join(' · ')}
function controls(){
  $('sell').innerHTML=Object.entries(SN).sort((a,b)=>a[1].n.localeCompare(b[1].n)).map(([s,x])=>'<li><label><input type="checkbox" value="'+s+'">'+esc(x.n)+'<span class="ab">'+x.ab+'</span></label></li>').join('')
  $('sell').onchange=e=>pick(e.target.value,e.target.checked)
  const menu=v=>{$('selp').hidden=!v;$('selb').setAttribute('aria-expanded',v)};$('selb').onclick=()=>menu($('selp').hidden);document.addEventListener('pointerdown',e=>{if(!$('selw').contains(e.target))menu(false)})
  $('selall').onclick=()=>{Object.keys(SN).forEach(s=>sel.add(s));selected(false)};$('selclr').onclick=()=>{card(null);sel.clear();selected(false);fit([])}
  let min=innerWidth<700;try{const v=localStorage.getItem('layMin');if(v!==null)min=v==='1'}catch{}
  $('layt').onclick=()=>{const m=!$('lay').classList.contains('min');panel(m);try{localStorage.setItem('layMin',m?'1':'0')}catch{}};panel(min)
  for(const [b,p] of [['hx','hsub'],['rx','rsub'],['wx','wsub'],['c1x','c1sub']])$(b).onclick=()=>open(b,p,$(p).hidden)
  const dim=()=>{$('hsub').classList.toggle('off',!st.h);$('rsub').classList.toggle('off',!st.r);$('wsub').classList.toggle('off',!st.w);$('rnat').classList.toggle('off',!st.rn);$('stsys').classList.toggle('off',!st.rs);$('c1sub').classList.toggle('off',!st.rk.class1);$('tLw').classList.toggle('off',!(st.states||st.c||st.t));$('markerOptions').hidden=!st.wk.p}
  const done=()=>{dim();const k=picked?.area?.kind||picked?.kind;if(k==='county'&&!st.c||k==='town'&&!st.t||k==='road'&&!st.h||k==='street'&&!st.d||k==='rail'&&!st.r||['water','flow','river','pin'].includes(k)&&!st.w||k==='coast'&&!(st.w&&st.wk.o))card(null);refresh();summary()}
  const on=(id,f)=>$(id).onchange=e=>{f(e.target.checked);done()},all=(o,q)=>{if(!Object.values(o).some(Boolean))document.querySelectorAll(q).forEach(x=>{x.checked=true;o[x.dataset.k||x.dataset.c1||x.dataset.o||x.dataset.w]=true})},up=(k,id)=>{if(!st[k])st[k]=$(id).checked=true}
  on('tState',v=>st.states=v);on('tC',v=>st.c=v);on('tT',v=>st.t=v);on('tL',v=>st.l=v);on('tN',v=>{st.num=v;if(v)up('h','tH')})
  on('tD',v=>{st.d=v;reach(v)})
  on('tH',v=>{st.h=v;reach(v);if(v)all(st.hk,'input[data-k]');open('hx','hsub',v)});on('tR',v=>{st.r=v;open('rx','rsub',v)});on('tW',v=>{st.w=v;reach(v);if(v)all(st.wk,'input[data-w]');open('wx','wsub',v)})
  on('tRn',v=>{st.rn=v;if(v)up('r','tR')});on('tRs',v=>{st.rs=v;if(v)up('r','tR')})
  $('layb').addEventListener('change',e=>{const d=e.target.dataset,v=e.target.checked,rail=()=>{if(v){up('rn','tRn');up('r','tR')}}
    if(d.k){st.hk[d.k]=v;if(v)up('h','tH')}
    else if(d.o){st.rk[d.o]=v;rail();if(d.o==='class1'){if(v)all(st.c1,'input[data-c1]');open('c1x','c1sub',v)}}
    else if(d.c1){st.c1[d.c1]=v;if(v&&!st.rk.class1)st.rk.class1=$('tRclass1').checked=true;rail()}
    else if(d.w){st.wk[d.w]=v;if(v)up('w','tW')}
    else if(d.sys||d.short){if(d.sys){st.sys[d.sys]=v;document.querySelectorAll('#stsys input[data-sys]').forEach(x=>{if(x.dataset.sys===d.sys)x.checked=v})}else st.short[d.short]=v;if(v){up('rs','tRs');up('r','tR')}}
    else if(d.marker){if(v)st.muted.delete(d.marker);else st.muted.add(d.marker)}else return;done()})
  addEventListener('keydown',e=>{if(e.key==='Escape'){if(!$('selp').hidden){menu(false);$('selb').focus()}else if($('res').childNodes.length)$('res').replaceChildren();else card(null)}})
  dim()
  let t;$('q').oninput=()=>{clearTimeout(t);t=setTimeout(search,160)};$('q').onfocus=()=>list(sel.size===1?[...sel][0]:'us').catch(()=>{})
  $('zi').onclick=()=>map.zoomIn();$('zo').onclick=()=>map.zoomOut();$('zr').onclick=()=>{card(null);fit(sel.size<51?[...sel]:[])}
  $('styles').onchange=e=>setStyle(e.target.value)
  $('styles').addEventListener('toggle',()=>{if($('styles').open)for(const k in LIVE)if(k!==mode)reachable(k)})
  addEventListener('online',()=>{if(satellite)setStyle(mode)})
  $('src').onclick=()=>$('src').classList.toggle('open')
  summary()
}
function restyle(){hover(null);map.setStyle(style());map.once('styledata',()=>{icons();refresh()})}

// ---- Map style. Classic uses the stored tiles. The imagery styles draw a stored wide view at once and add online detail over it
const blocked={};let gotImage=false,turn=0,back
const NOTES={esri:'Not available on this page. Works in the PC version.',s2:'EOX cloudless 2016 · Wide view on this page'}
addEventListener('securitypolicyviolation',e=>{for(const k in LIVE)if(e.blockedURI.includes(LIVE[k].host)){blocked[k]=true;$('note-'+k).textContent=NOTES[k]}})
const reachable=k=>blocked[k]?Promise.resolve(false):fetch(LIVE[k].probe,{signal:AbortSignal.timeout(10000)}).then(r=>r.ok,()=>false)
const BLANK=Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4XmNgYGBgAAAABQABGWkDzwAAAABJRU5ErkJggg=='),c=>c.charCodeAt(0))
const backdrop=()=>back||=load('tiles/backdrop.bin').then(({b})=>{const n=new DataView(b).getUint32(0,true);return {b,at:4+n,index:JSON.parse(new TextDecoder().decode(new Uint8Array(b,4,n)))}}).catch(e=>{back=null;throw e})
async function storedImage(key){const f=await backdrop(),t=f.index[key];return {data:t?f.b.slice(f.at+t[0],f.at+t[0]+t[1]):BLANK.slice().buffer}}
function say(t,retry,ms){const e=$('satStatus');clearTimeout(say.t);e.hidden=!t;e.textContent=t||'';if(retry){const b=document.createElement('button');b.textContent='Retry';b.onclick=()=>setStyle(retry);e.append(' ',b)}if(ms)say.t=setTimeout(()=>e.hidden=true,ms)}
function useStyle(m,on){
  if(m===mode&&on===live)return
  mode=m;live=on;satellite=m!=='classic';gotImage=false;document.querySelector('[name=basemap][value='+m+']').checked=true
  $('currentStyle').textContent={classic:'Classic',esri:'Satellite',s2:'Sentinel-2'}[m];document.body.classList.toggle('satellite',satellite);$('cr-esri').hidden=!(m==='esri'&&on);map.setMaxZoom(m==='esri'&&on?20:18);restyle()
}
async function setStyle(m){
  const n=++turn;if(m==='classic'){say('');useStyle(m,false);return}
  const same=m===mode&&live;if(!same)useStyle(m,false);if(!blocked[m])say('Loading '+LIVE[m].name+' imagery…')
  const ok=await reachable(m);if(n!==turn)return
  if(ok){if(same)map.getSource('live')?.reload?.();useStyle(m,true);map.once('idle',()=>{if(n===turn)say('')});return}
  if(m==='esri'){ // the other imagery takes over
    await setStyle('s2');if(turn!==n+1)return
    const why=blocked.esri?'Esri images are not allowed on this page.':'Esri imagery is unavailable.';say(why+(live?' Showing Sentinel-2.':' Showing the stored Sentinel-2 wide view.'),blocked.esri?false:'esri',9000);return}
  useStyle('s2',false)
  if(blocked.s2)say('Showing the stored wide view. Close-up imagery works in the PC version.',false,9000)
  else say('Online imagery unavailable. Showing the stored wide view.','s2',9000)
}
function icons(){
  const draw=(name,w,h,f)=>{if(map.hasImage(name))return;const s=2,c=document.createElement('canvas');c.width=w*s;c.height=h*s;const g=c.getContext('2d');g.scale(s,s);f(g,w,h);map.addImage(name,g.getImageData(0,0,w*s,h*s),{pixelRatio:s,stretchX:[[7*s,(w-7)*s]],stretchY:[[7*s,(h-7)*s]],content:[4*s,3*s,(w-4)*s,(h-3)*s]})}
  const box=(fill,line,r)=>(g,w,h)=>{g.beginPath();g.roundRect(1,1,w-2,h-2,r);g.fillStyle=fill;g.fill();g.strokeStyle=line;g.lineWidth=1.4;g.stroke()}
  draw('sh-i',20,18,box('#2b56b0','#fff',5));draw('sh-u',20,18,box('#fff','#3a3f46',4));draw('sh-s',20,18,box('#fff','#b9892a',8))
}
function scale(){const y=map.getCenter().lat,m=40075016.7*Math.cos(y*Math.PI/180)/2**(map.getZoom()+9),mi=m*90/1609.344,ft=mi<.2,v=ft?mi*5280:mi,p=10**Math.floor(Math.log10(v)),n=[5,2,1].find(k=>k*p<=v)*p;$('scale').firstElementChild.textContent=fmt(n)+(ft?' ft':' mi');$('scale').lastElementChild.style.width=n*(ft?.3048:1609.344)/m+'px'}

// ---- Recovery. A tile read that fails is tried again until it works or is no longer needed, so what is on screen stays there
const waiting=new Set(),naps=new Set(),fonts=new Map();let notice=false
const nap=(ms,signal)=>new Promise((yes,no)=>{const end=f=>()=>{clearTimeout(t);naps.delete(go);signal?.removeEventListener('abort',stop);f()},go=end(yes),stop=end(()=>no(new DOMException('','AbortError'))),t=setTimeout(go,ms);naps.add(go);signal?.addEventListener('abort',stop)})
function trouble(me,status){waiting.add(me);if(notice)return;notice=true
  toast(status===0&&local?'The map program has stopped. Open USA Map again and this window will carry on.':status===0&&!navigator.onLine?'No internet connection. The map will carry on when it is back.':status===429||status===403?'The map website is limiting requests for a moment. The map will carry on by itself.':'Some map data is not loading. Trying again…',1e9)}
function settled(me){if(waiting.delete(me)&&!waiting.size&&notice){notice=false;$('toast').style.display='none'}}
// Roads and online imagery come straight from outside services. The map gives up on a piece that fails there, so the
// missing pieces are noted, one of them is tried again with growing pauses, and once it answers the rest are reloaded.
const lost={}
const missing=id=>{const T=lost[id],m=map.style?.tileManagers||map.style?.sourceCaches,s=m?.[id];if(!T||!s)return null;if(!s.used)return T.last&&!T.gone.has(T.last.key)?[T.last]:null;return s.getIds().map(i=>s.getTileByID(i)).filter(t=>t?.state==='errored'&&!T.gone.has(t.tileID.canonical.key)).map(t=>t.tileID.canonical)}
async function mend(id){
  const T=lost[id];if(T.on)return;T.on=true
  try{
    for(;;){
      await nap(Math.min(30000,2000*2**T.n));T.n++
      if(!map.getSource(id)){return}
      const c=missing(id)?.[0];if(!c){T.n=0;break}
      const url=(map.getSource(id).tiles||[])[0]?.replace('{z}',c.z).replace('{x}',c.x).replace('{y}',c.y);if(!url)continue
      const ok=await fetch(url,{signal:AbortSignal.timeout(20000)}).then(r=>{if(r.status===404||r.status===410)T.gone.add(c.key);return r.ok},()=>false);if(!ok)continue
      T.last=null;const all=missing(id),m=(map.style.tileManagers||map.style.sourceCaches)[id]
      if(all?.length){if(id==='live'){for(const i of m.getIds())if(m.getTileByID(i)?.state==='errored')m._reloadTile(i,'loading')}else map.refreshTiles(id,all.map(({z,x,y})=>({z,x,y})))}
      if(id==='live')say('');else setLive(true)
      T.healed=Date.now()
    }
  }finally{T.on=false}
  if(id==='streets')setLive(true)
}
function mourn(id,tile){const T=lost[id]||={n:0,on:false,gone:new Set,healed:0};T.last=tile.tileID.canonical;if(!T.on)T.n=0;mend(id).catch(e=>console.warn(e.message))}
async function insist(read,signal){
  const me={}
  try{for(let n=0;;n++){
    try{return await read()}catch(e){if(e.fatal||signal?.aborted)throw e}
    if(n>1)trouble(me)
    await nap(Math.min(8000,500*2**n),signal)
  }}finally{settled(me)}
}
// The archive reader keeps failed index reads in its cache, so drop that archive's entries after a failure
function forget(c,name){for(const m of [c.cache,c.pendingFetches])for(const k of [...m.keys()])if(k===name||k.startsWith(name+'|'))m.delete(k)}
function font(name){let p=fonts.get(name);if(!p){p=load('fonts/'+name+'.bin').then(g=>g.b);fonts.set(name,p);p.catch(()=>fonts.delete(name))}return p}

// ---- Start
async function start(){
  arch=await get('archives.json',{cache:'no-cache'}).then(r=>r.json());SN=arch.states;SYS=arch.systems
  await openStore();const files={},src={};for(const n of ['admin','coast','base','overview','nj','streams'])files[n]=new pmtiles.PMTiles(src[n]=new Parts(n,arch[n]),new pmtiles.SharedPromiseCache(phone?60:120))
  maplibregl.addProtocol('us',async(req,ctl)=>{const [,n,z,x,y]=req.url.match(/^us:\/\/(\w+)\/(\d+)\/(\d+)\/(\d+)/),t=await insist(()=>files[n].getZxy(+z,+x,+y,ctl.signal).catch(async e=>{if(!ctl.signal.aborted&&e.name!=='AbortError'){forget(files[n].cache,n);if(!e.fatal)await src[n].drop()}throw e}),ctl.signal);return {data:t?t.data:new ArrayBuffer(0)}})
  maplibregl.addProtocol('us-sat',(req,ctl)=>insist(()=>storedImage(req.url.slice(9)),ctl.signal))
  maplibregl.addProtocol('us-font',async req=>{const [,f,r]=req.url.match(/^us-font:\/\/([^/]+)\/([\d-]+)/),ok=['0-255','256-511','512-767','8192-8447'].includes(r);return {data:ok?(await font(decodeURIComponent(f).replace(/ /g,'-')+'-'+r)).slice(0):new ArrayBuffer(0)}})
  map=new maplibregl.Map({container:'map',style:style(),bounds:[-125,24.3,-66.5,49.6],fitBoundsOptions:{padding:pad()},minZoom:2,maxZoom:18,attributionControl:false,dragRotate:false,pitchWithRotate:false,touchPitch:false,fadeDuration:0,maxTileCacheSize:phone?24:80,pixelRatio:Math.min(devicePixelRatio||1,2),cancelPendingTileRequestsWhileZooming:true})
  load('tiles/border.json').then(g=>{foreign=JSON.parse(new TextDecoder().decode(g.b));map.getSource('abroad')?.setData(foreign)}).catch(e=>console.warn(e.message));map.touchZoomRotate.disableRotation();map.keyboard.disableRotation()
  for(const k of ['pointerdown','wheel','keydown'])addEventListener(k,()=>used=true,{capture:true,passive:true})
  map.on('resize',()=>{if(!used)map.fitBounds([-125,24.3,-66.5,49.6],{padding:pad(),duration:0})})
  controls()
  map.on('style.load',()=>{judged.clear();away.clear();awayFor='';icons();refresh();scale()})
  map.once('load',()=>{(async()=>{const M=2**20;await src.admin.hold(phone?1.7*M:2.7*M);await src.coast.hold(phone?8e5:16e5);await src.overview.hold(1e9);await src.base.hold(phone?1.3*M:3.6*M)})().catch(e=>console.warn(e.message));$('load').remove();for(const f of [...BOLD,...MED,...ITA])font(f+'-0-255').catch(()=>{})})
  map.on('sourcedata',e=>{if(e.sourceId==='streets'&&!roadLive&&!roadWait&&map.getSource('streets')?.vectorLayerIds)setLive(true);else if(e.sourceId==='streets'&&e.sourceDataType==='metadata')setLive(true)})
  map.on('data',e=>{if(e.sourceId==='live'&&e.tile)gotImage=true})
  map.on('idle',judge);map.on('move',scale);map.on('moveend',hint)
  map.on('error',e=>{if(e.error?.name==='AbortError')return;console.warn(e.error?.message||e);if(e.sourceId==='live'){if(live&&e.error?.status!==404&&e.tile)mourn('live',e.tile);if(live&&e.error?.status!==404)say(gotImage?'Some imagery is unavailable.':'Online imagery unavailable. Showing the stored wide view.',mode,9000)}else if(e.sourceId==='streets'){if(e.error?.status===404)return;setLive(false);if(e.tile)mourn('streets',e.tile);if(st.d||st.h||st.w)toast(st.w&&!st.d&&!st.h?'Showing the stored water until the detailed shapes load again.':st.d?'Some roads did not load. Trying again…':'Showing the stored highways until the detailed ones load again.')}else toast(e.error?.message?.includes(' 404')?'The map has been updated. Reload this page to carry on.':'Some map data could not load. Move the map to try again.',9000)})
  for(const [t,k] of [[window,'online'],[window,'focus'],[document,'visibilitychange']])t.addEventListener(k,()=>{if(!document.hidden)for(const go of [...naps])go()})
  map.on('click',e=>{
    if(e.originalEvent.detail>1)return // second half of a double-click zoom
    const h=hit(e.point,map.getZoom()<5?2:phone?11:6);const turn=++clicks;if(!h){card(null);return}
    // Clicking a state selects it, clicking it again clears it. The map stays where it is.
    if(h.kind==='state'){const s=h.p.s,on=!sel.has(s);if(on)sel.add(s);else sel.delete(s);card(null);selected(false);if(on)card(describe(h));return}
    const at=[e.lngLat.lng,e.lngLat.lat]
    if(single(h)){resolve(h,at,24).catch(()=>h).then(r=>{if(turn!==clicks)return;const o=describe(r);if(r.kind==='street'&&r.lines)o.strand=drawing(r.lines);o.click=at;card(o,null)});return}
    const o=describe(h);o.click=at;card(o,h.kind==='pin'||h.kind==='flow'&&!o.hl?.reach?[e.lngLat.lng,e.lngLat.lat]:null)
  })
  if(!phone){let q;map.on('mousemove',e=>{cancelAnimationFrame(q);q=requestAnimationFrame(()=>{const t=$('tip'),h=map.isMoving()?null:hit(e.point,5);map.getCanvas().style.cursor=h?'pointer':'';if(!h){hover(h);t.style.display='none';return}const say=h=>{const o=describe(h);t.innerHTML=single(h)&&!h.sure?esc(o.sub):esc(o.title)+'<small>'+esc(o.tip||o.sub)+'</small>'};if(single(h))hoverRoad(h,[e.lngLat.lng,e.lngLat.lat],say);else{hover(h);say(h)}t.style.display='block';t.style.left=Math.min(e.point.x+14,innerWidth-t.offsetWidth-8)+'px';t.style.top=Math.min(e.point.y+14,innerHeight-t.offsetHeight-8)+'px'})});for(const x of ['mouseout','movestart'])map.on(x,()=>{$('tip').style.display='none';hover(null)})}
  matchMedia('(prefers-color-scheme:dark)').addEventListener('change',restyle);new MutationObserver(restyle).observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']})
}
start().catch(e=>{console.error(e);const l=$('load');if(l)l.textContent=/webgl/i.test(String(e?.message||e))?'This browser cannot draw the map because its graphics (WebGL) are switched off. Turn on hardware acceleration or try another browser.':'The map could not start. Check your connection and reload the page.'})
/* TEST */
}
