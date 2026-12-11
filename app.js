const DB_NAME = 'xChromePlayer';
const DB_VERSION = 1;
const VIDEO_EXTENSIONS = new Set(['mp4','m4v','webm','ogv','ogg','mov','mkv','avi','wmv','3gp','mpeg','mpg','ts','m2ts']);
const state = {
  videos: [], recent: [], settings: { autoplay: false, shuffle: false, resume: true },
  directoryHandle: null, currentId: null, queue: [], queueIndex: -1, filter: 'all',
  currentView: 'home', search: '', objectUrl: null, scanBusy: false
};
const $ = id => document.getElementById(id);
let db;

function openDatabase() {
  return new Promise((resolve,reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const d = request.result;
      if (!d.objectStoreNames.contains('settings')) d.createObjectStore('settings',{keyPath:'key'});
      if (!d.objectStoreNames.contains('videos')) d.createObjectStore('videos',{keyPath:'id'});
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
function store(name,mode='readonly') { return db.transaction(name,mode).objectStore(name); }
function getRecord(name,key) {
  return new Promise((resolve,reject) => { const r=store(name).get(key); r.onsuccess=()=>resolve(r.result); r.onerror=()=>reject(r.error); });
}
function getAll(name) {
  return new Promise((resolve,reject) => { const r=store(name).getAll(); r.onsuccess=()=>resolve(r.result||[]); r.onerror=()=>reject(r.error); });
}
function putRecord(name,value) {
  return new Promise((resolve,reject) => { const tx=db.transaction(name,'readwrite'); tx.objectStore(name).put(value); tx.oncomplete=()=>resolve(); tx.onerror=()=>reject(tx.error); });
}
function deleteAll(name) {
  return new Promise((resolve,reject) => { const tx=db.transaction(name,'readwrite'); tx.objectStore(name).clear(); tx.oncomplete=resolve; tx.onerror=()=>reject(tx.error); });
}
function formatDuration(seconds) {
  if (!Number.isFinite(seconds)||seconds<=0) return '';
  const s=Math.floor(seconds),h=Math.floor(s/3600),m=Math.floor((s%3600)/60),r=s%60;
  return h ? h+':'+String(m).padStart(2,'0')+':'+String(r).padStart(2,'0') : m+':'+String(r).padStart(2,'0');
}
function formatSize(bytes) {
  if (!bytes) return 'Local video';
  const gb=bytes/1073741824;
  return gb>=1 ? gb.toFixed(1)+' GB' : Math.round(bytes/1048576)+' MB';
}
function safeText(value) { return String(value||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function extension(name) { return name.includes('.') ? name.split('.').pop().toLowerCase() : ''; }
function videoId(path,file) { return path+'|'+file.name+'|'+file.size+'|'+file.lastModified; }

async function chooseFolder() {
  if (!window.showDirectoryPicker) {
    alert('Folder access is not available in this version of Chrome. Please update Chrome and try again.');
    return;
  }
  try {
    const handle=await window.showDirectoryPicker({id:'xChromePlayerMedia',mode:'read'});
    state.directoryHandle=handle;
    await putRecord('settings',{key:'directoryHandle',value:handle});
    await scanLibrary();
  } catch (error) {
    if (error.name!=='AbortError') setStatus('Could not open folder: '+error.message);
  }
}
async function hasFolderPermission(handle,request=false) {
  if (!handle) return false;
  try {
    let permission=await handle.queryPermission({mode:'read'});
    if (permission==='granted') return true;
    if (request) permission=await handle.requestPermission({mode:'read'});
    return permission==='granted';
  } catch { return false; }
}
async function scanLibrary() {
  if (!state.directoryHandle||state.scanBusy) return;
  state.scanBusy=true; setStatus('Scanning your media folder…');
  $('folder-status').textContent='Scanning folder';
  try {
    const old=state.videos;
    const oldById=new Map(old.map(v=>[v.id,v]));
    const saved=await getAll('videos');
    for (const v of saved) oldById.set(v.id,v);
    const found=[];
    async function walk(dir,relative='') {
      for await (const [name,entry] of dir.entries()) {
        if (entry.kind==='directory') {
          await walk(entry,relative?relative+'/'+name:name);
        } else if (VIDEO_EXTENSIONS.has(extension(name))) {
          const file=await entry.getFile();
          const path=relative?relative+'/'+name:name;
          const id=videoId(path,file);
          const previous=oldById.get(id)||{};
          found.push({id,name,path,size:file.size,lastModified:file.lastModified,handle:entry,duration:previous.duration||0,position:previous.position||0,lastPlayed:previous.lastPlayed||0,thumbnail:previous.thumbnail||''});
        }
      }
    }
    await walk(state.directoryHandle);
    found.sort((a,b)=>a.path.localeCompare(b.path,undefined,{numeric:true,sensitivity:'base'}));
    await deleteAll('videos');
    for (const video of found) await putRecord('videos',video);
    state.videos=found;
    $('folder-status').textContent=state.directoryHandle.name;
    $('video-count').textContent=found.length+' video'+(found.length===1?'':'s');
    $('settings-folder').textContent=state.directoryHandle.name;
    $('settings-scan').textContent=found.length+' videos found';
    setStatus('Library ready · '+found.length+' videos');
    renderAll();
    generateMissingThumbnails(found);
  } catch(error) {
    setStatus('Folder scan failed: '+error.message);
    $('folder-status').textContent='Folder needs permission';
  } finally { state.scanBusy=false; }
}
async function generateMissingThumbnails(videos) {
  for (const video of videos) {
    if (video.thumbnail) continue;
    try {
      const file=await video.handle.getFile();
      const thumb=await createThumbnail(file);
      if (thumb) { video.thumbnail=thumb; await putRecord('videos',video); renderAll(); }
    } catch {}
  }
}
function createThumbnail(file) {
  return new Promise(resolve=>{
    const url=URL.createObjectURL(file),v=document.createElement('video');
    v.muted=true;v.preload='metadata';v.src=url;
    const finish=value=>{URL.revokeObjectURL(url);v.removeAttribute('src');v.load();resolve(value);};
    const timer=setTimeout(()=>finish(''),9000);
    v.onloadeddata=()=>{try{v.currentTime=Math.min(2,Math.max(.1,(v.duration||2)*.08));}catch{}};
    v.onseeked=()=>{clearTimeout(timer);try{const c=document.createElement('canvas');c.width=320;c.height=180;c.getContext('2d').drawImage(v,0,0,320,180);finish(c.toDataURL('image/jpeg',.68));}catch{finish('');}};
    v.onerror=()=>{clearTimeout(timer);finish('');};
  });
}
function setStatus(message) { $('footer-status').textContent=message; }
function filteredVideos() {
  let list=[...state.videos];
  if (state.search) list=list.filter(v=>(v.name+' '+v.path).toLowerCase().includes(state.search));
  if (state.filter==='unwatched') list=list.filter(v=>!v.lastPlayed);
  if (state.filter==='watched') list=list.filter(v=>v.lastPlayed);
  return list;
}
function card(video) {
  const poster=video.thumbnail?'<img loading="lazy" src="'+video.thumbnail+'" alt="">':'<div class="poster-placeholder">▶</div>';
  const duration=video.duration?'<span class="duration">'+formatDuration(video.duration)+'</span>':'';
  const meta=video.lastPlayed?'Played '+new Date(video.lastPlayed).toLocaleDateString():formatSize(video.size);
  return '<article class="video-card" data-video="'+safeText(video.id)+'"><div class="poster">'+poster+duration+'<div class="poster-play">▶</div></div><h3 title="'+safeText(video.name)+'">'+safeText(video.name)+'</h3><p>'+safeText(meta)+'</p></article>';
}
function fillGrid(id,list,emptyId) {
  $(id).innerHTML=list.map(card).join('');
  if (emptyId) $(emptyId).hidden=list.length>0;
}
function renderAll() {
  const recent=[...state.videos].filter(v=>v.lastPlayed).sort((a,b)=>b.lastPlayed-a.lastPlayed);
  state.recent=recent;
  const continueList=recent.filter(v=>v.position>5&&(!v.duration||v.position<v.duration-20)).slice(0,6);
  $('continue-section').hidden=continueList.length===0;
  fillGrid('continue-grid',continueList);
  const featured=recent[0]||state.videos.slice().sort((a,b)=>a.path.localeCompare(b.path,undefined,{numeric:true,sensitivity:'base'}))[0];
  if(featured){$('hero-title').textContent=featured.name;$('hero-description').textContent='Ready when you are · '+formatSize(featured.size);$('hero-action').textContent='▶  Play video';$('hero-action').dataset.playId=featured.id;}
  else{$('hero-title').textContent='Your next favorite watch is waiting.';$('hero-description').textContent='Connect your video folder to build your personal library.';$('hero-action').textContent='Choose a folder';delete $('hero-action').dataset.playId;}
  const home=state.videos.slice().sort((a,b)=>b.lastModified-a.lastModified).filter(v=>!state.search||(v.name+' '+v.path).toLowerCase().includes(state.search)).slice(0,12);
  fillGrid('home-grid',home,'home-empty');
  const library=filteredVideos();
  fillGrid('library-grid',library,'library-empty');
  $('library-subtitle').textContent=state.videos.length+' videos in your collection';
  fillGrid('recent-grid',recent.filter(v=>!state.search||(v.name+' '+v.path).toLowerCase().includes(state.search)),'recent-empty');
  $('autoplay-setting').checked=!!state.settings.autoplay;
  $('shuffle-setting').checked=!!state.settings.shuffle;
  $('resume-setting').checked=state.settings.resume!==false;
  $('player-shuffle').classList.toggle('active',!!state.settings.shuffle);
  $('player-shuffle').style.color=state.settings.shuffle?'var(--bright)':'var(--muted)';
}
function showView(view) {
  state.currentView=view;
  document.querySelectorAll('.view').forEach(el=>el.classList.toggle('active',el.id==='view-'+view));
  $('player-view').classList.remove('active');
  document.querySelectorAll('[data-view]').forEach(el=>el.classList.toggle('active',el.dataset.view===view&&el.classList.contains('nav-item')));
  $('page-heading').textContent=({home:'Home',library:'Your library',recent:'Recently played',settings:'Settings'})[view]||'Home';
  renderAll();
}
function shuffled(items,currentId) {
  const list=items.filter(v=>v.id!==currentId);
  for(let i=list.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[list[i],list[j]]=[list[j],list[i]];}
  const current=items.find(v=>v.id===currentId);
  return current?[current,...list]:list;
}
function makeQueue(startId) {
  const all=[...state.videos];
  if(state.settings.shuffle) state.queue=shuffled(all,startId);
  else {
    all.sort((a,b)=>a.path.localeCompare(b.path,undefined,{numeric:true,sensitivity:'base'}));
    const index=all.findIndex(v=>v.id===startId);
    state.queue=index<0?all:[...all.slice(index),...all.slice(0,index)];
  }
  state.queueIndex=0;
}
async function playVideo(id,options={}) {
  const video=state.videos.find(v=>v.id===id);
  if(!video)return;
  if(!options.fromQueue) makeQueue(id);
  else {
    const index=state.queue.findIndex(v=>v.id===id);
    if(index>=0)state.queueIndex=index;
  }
  state.currentId=id;
  const permission=await hasFolderPermission(state.directoryHandle,true);
  if(!permission){showNotice('Folder access is needed. Choose your media folder again.');return;}
  try {
    const file=await video.handle.getFile();
    if(state.objectUrl)URL.revokeObjectURL(state.objectUrl);
    state.objectUrl=URL.createObjectURL(file);
    const player=$('video-player');
    player.src=state.objectUrl;player.load();
    $('player-title').textContent=video.name;
    $('player-meta').textContent=formatSize(video.size)+' · '+video.path;
    $('playback-notice').hidden=true;
    document.querySelectorAll('.view').forEach(el=>el.classList.remove('active'));
    $('player-view').classList.add('active');
    $('page-heading').textContent='Now playing';
    renderQueue();
    player.onloadedmetadata=()=>{
      if(state.settings.resume&&video.position>5&&(!video.duration||video.position<video.duration-20))player.currentTime=video.position;
      if(options.autoplay!==false) player.play().catch(()=>showNotice('Press Play to begin. Chrome is waiting for a playback interaction.'));
    };
    video.lastPlayed=Date.now();video.duration=Number.isFinite(player.duration)?player.duration:video.duration;
    await putRecord('videos',video);
    renderAll();
  } catch(error) { showNotice('Unable to play this file: '+error.message); }
}
function showNotice(message) { $('playback-notice').textContent=message;$('playback-notice').hidden=false; }
function renderQueue() {
  const upcoming=state.queue.slice(state.queueIndex+1,state.queueIndex+9);
  $('queue-list').innerHTML=upcoming.map(v=>'<div class="queue-item" data-queue="'+safeText(v.id)+'"><div class="queue-thumb">'+(v.thumbnail?'<img src="'+v.thumbnail+'" alt="">':'▶')+'</div><div><strong>'+safeText(v.name)+'</strong><small>'+formatSize(v.size)+'</small></div></div>').join('')||'<p class="muted">You are all caught up.</p>';
}
async function playNext() {
  if(!state.queue.length)return;
  if(state.settings.shuffle){
    const remaining=state.videos.filter(v=>v.id!==state.currentId);
    if(!remaining.length)return;
    const next=remaining[Math.floor(Math.random()*remaining.length)];
    state.queue=[state.videos.find(v=>v.id===state.currentId),...shuffled(remaining,next.id)];
    state.queueIndex=1;
    await playVideo(next.id,{fromQueue:true});
    return;
  }
  const nextIndex=state.queueIndex+1;
  if(nextIndex>=state.queue.length)return;
  state.queueIndex=nextIndex;
  await playVideo(state.queue[nextIndex].id,{fromQueue:true});
}
async function savePosition() {
  const video=state.videos.find(v=>v.id===state.currentId);
  const player=$('video-player');
  if(!video||!Number.isFinite(player.currentTime))return;
  video.position=player.currentTime;
  if(Number.isFinite(player.duration)&&player.duration>0)video.duration=player.duration;
  await putRecord('videos',video);
}
async function setSetting(key,value) {
  state.settings[key]=value;
  await putRecord('settings',{key:'preferences',value:state.settings});
  renderAll();
  if(key==='shuffle'&&state.currentId)makeQueue(state.currentId);
}
function startupAutoplay() {
  if(!state.settings.autoplay||!state.videos.length)return;
  let candidate;
  if(state.settings.shuffle)candidate=state.videos[Math.floor(Math.random()*state.videos.length)];
  else candidate=state.videos.slice().sort((a,b)=>a.path.localeCompare(b.path,undefined,{numeric:true,sensitivity:'base'}))[0];
  if(candidate)playVideo(candidate.id,{autoplay:true});
}
async function restore() {
  db=await openDatabase();
  const pref=await getRecord('settings','preferences');
  if(pref&&pref.value)state.settings={...state.settings,...pref.value};
  const dir=await getRecord('settings','directoryHandle');
  if(dir&&dir.value){
    state.directoryHandle=dir.value;
    if(await hasFolderPermission(state.directoryHandle,false))await scanLibrary();
    else {
      $('folder-status').textContent='Permission needed';
      $('video-count').textContent='Reconnect your media folder';
      $('settings-folder').textContent=state.directoryHandle.name+' (permission needed)';
      setStatus('Select your media folder to reconnect');
    }
  }
  state.videos=await getAll('videos');
  renderAll();
  if(state.directoryHandle&&await hasFolderPermission(state.directoryHandle,false))startupAutoplay();
}
function wireEvents() {
  document.querySelectorAll('[data-view]').forEach(el=>el.addEventListener('click',()=>showView(el.dataset.view)));
  ['choose-folder','choose-folder-top','empty-choose','library-choose','change-folder'].forEach(id=>$(id).addEventListener('click',chooseFolder));
  $('hero-action').addEventListener('click',()=>{const id=$('hero-action').dataset.playId;if(id)playVideo(id);else chooseFolder();});
  $('rescan-button').addEventListener('click',scanLibrary);
  $('settings-rescan').addEventListener('click',scanLibrary);
  $('autoplay-setting').addEventListener('change',e=>setSetting('autoplay',e.target.checked));
  $('shuffle-setting').addEventListener('change',e=>setSetting('shuffle',e.target.checked));
  $('resume-setting').addEventListener('change',e=>setSetting('resume',e.target.checked));
  $('search-input').addEventListener('input',e=>{state.search=e.target.value.trim().toLowerCase();renderAll();});
  document.querySelectorAll('.filter-pill').forEach(el=>el.addEventListener('click',()=>{state.filter=el.dataset.filter;document.querySelectorAll('.filter-pill').forEach(p=>p.classList.toggle('active',p===el));renderAll();}));
  document.body.addEventListener('click',e=>{
    const cardEl=e.target.closest('[data-video]');
    if(cardEl)playVideo(cardEl.dataset.video);
    const queueEl=e.target.closest('[data-queue]');
    if(queueEl)playVideo(queueEl.dataset.queue,{fromQueue:true});
  });
  $('back-from-player').addEventListener('click',()=>{savePosition();showView('library');});
  $('player-next').addEventListener('click',playNext);
  $('player-shuffle').addEventListener('click',()=>setSetting('shuffle',!state.settings.shuffle));
  $('video-player').addEventListener('timeupdate',()=>{const p=$('video-player');const v=state.videos.find(x=>x.id===state.currentId);if(v&&p.currentTime>0&&Math.floor(p.currentTime)%10===0&&!v._lastSavedAt){v._lastSavedAt=p.currentTime;savePosition();}else if(v&&Math.floor(p.currentTime)%10!==0)v._lastSavedAt=0;});
  $('video-player').addEventListener('ended',playNext);
  $('video-player').addEventListener('loadedmetadata',()=>{const v=state.videos.find(x=>x.id===state.currentId);if(v&&Number.isFinite($('video-player').duration)){v.duration=$('video-player').duration;putRecord('videos',v);}});
  window.addEventListener('beforeunload',()=>{savePosition();if(state.objectUrl)URL.revokeObjectURL(state.objectUrl);});
}
restore().then(wireEvents).catch(error=>{console.error(error);setStatus('Startup error: '+error.message);});