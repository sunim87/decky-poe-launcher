const fs = require('node:fs');
const {JSDOM} = require('jsdom');
const React = require('react');
const {createRoot} = require('react-dom/client');
const {transformSync} = require('esbuild');
const assert = require('node:assert/strict');
const dom = new JSDOM('<div id="root"></div>');
global.window=dom.window;global.document=dom.window.document;global.navigator=dom.window.navigator;
const calls=[];let installed=false;let registered=false;let toolsInstalled=false;let wizardApp=0;const id=0x90000001;
const expected={name:'POE2 Launcher',exe:'/bin/bash',home:'"/home/deck/Applications/POE2-Launcher"',options:'/bin/bash /home/deck/Applications/POE2-Launcher/launch-poe2.sh --steam-command %command%'};
let entry, saves=0;
global.App={m_CurrentUser:{strSteamID:'76561197960265851'}};
global.appStore={GetAppOverviewByAppID:()=>registered?{}:null};
global.SteamClient={
 URL:{ExecuteSteamURL:url=>{calls.push(url);wizardApp=3658110}},
 Installs:{GetInstallManagerInfo:async()=>({eInstallState:wizardApp?7:0,rgAppIDs:wizardApp?[{nAppID:wizardApp}]:[]}),
 SetCreateShortcuts:()=>{},ContinueInstall:()=>{toolsInstalled=true;calls.push('tools-ready')}},
 Apps:{
  AddShortcut:async()=>{calls.push('add');entry={name:'bash',exe:'/bin/bash',home:'',options:''};registered=true;return id|0},
  RemoveShortcut:()=>{calls.push('remove');registered=false},
  SetShortcutName(i,v){assert.equal(i,id);entry.name=v},SetShortcutExe(i,v){assert.equal(i,id);entry.exe=v},
  SetShortcutStartDir(i,v){assert.equal(i,id);entry.home=v},SetShortcutLaunchOptions(i,v){assert.equal(i,id);entry.options=v},
  SetShortcutIcon(){assert(installed);calls.push('icon')},
  ClearCustomArtworkForApp:async()=>{},SetCustomArtworkForApp:async(_id,_data,_format,type)=>calls.push('art'+type),SetCustomLogoPositionForApp:async()=>{}
}};
const backend={
 installation_dependencies:()=>({ok:true,library:'/home/deck/.local/share/Steam',dependencies:[{appid:3658110,name:'Proton',installed:toolsInstalled},{appid:1628350,name:'sniper',installed:toolsInstalled}]}),
 status:()=>({ok:true,installed,registered,managed:installed,appid:installed?id:undefined}),
 prepare_install:()=>{assert(toolsInstalled);calls.push('prepare');return {ok:true,...expected,existing:registered?id:null,icon:'icon.png'}},
 finish_install:([,i])=>{
  assert.equal(i,id);assert.deepEqual(entry,expected,'실행 옵션과 이름을 먼저 등록해야 합니다.');
  if (++saves<3) return {ok:false,pending:true,error:'저장 중'};
  installed=true;calls.push('finish');return {ok:true}
 },
 prepare_remove:()=>({ok:true,appid:id}),
 finish_remove:()=>{installed=false;calls.push('clean');return {ok:true}},
 artwork:([name])=>({ok:true,type:{capsule:0,hero:1,logo:2,wide:3}[name],data:'fixture'})
};
const api={callable:(name)=>async(...args)=>backend[name](args),definePlugin:f=>f,toaster:{toast(){}},useQuickAccessVisible:()=>true};
const ui={PanelSection:({children})=>React.createElement('section',null,children),PanelSectionRow:({children})=>React.createElement('div',null,children),ButtonItem:({children,onClick,disabled})=>React.createElement('button',{onClick,disabled},children),staticClasses:{Title:'title'}};
ui.Focusable=ui.PanelSectionRow;
ui.DialogButton=ui.ButtonItem;
const code=transformSync(fs.readFileSync('src/index.tsx','utf8'),{loader:'tsx',format:'cjs',jsx:'automatic'}).code;
const output={exports:{}};
const dependencyModule={exports:{}};
new Function('module','exports',transformSync(fs.readFileSync('src/dependencies.ts','utf8'),{loader:'ts',format:'cjs'}).code)(dependencyModule,dependencyModule.exports);
const overlay={PriceSettings:()=>React.createElement('div',null,'시세 설정'),refreshOverlay(){},startOverlay:()=>()=>{}};
new Function('require','module','exports',code)(name=>name==='./priceCheck'?overlay:name==='./dependencies'?dependencyModule.exports:name==='@decky/api'?api:name==='@decky/ui'?ui:name==='react-icons/fa'?{FaDragon:()=>null,FaBalanceScale:()=>null,FaCog:()=>null}:require(name),output,output.exports);
const plugin=output.exports.default();
const container=document.getElementById('root');
let root=createRoot(container);root.render(plugin.content);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function wait(text){for(let i=0;i<80;i++){if(document.body.textContent.includes(text))return;await sleep(100)}throw Error(document.body.textContent)}
const button=text=>[...container.querySelectorAll('button')].find(b=>b.textContent.includes(text));
const install=()=>button('런처 설치').click();
const uninstall=()=>button('런처 및 라이브러리 제거').click();
(async()=>{
 await wait('런처 설치');await sleep(100);
 install();await wait('Proton 설치를 Steam에 요청하는 중');
 root.unmount();
 root=createRoot(container);root.render(plugin.content);
 await wait('작업 중…');
 assert.equal(button('작업 중').disabled,true);
 assert.equal(button('시세 조회').disabled,true);
 await wait('설치 완료.');
 assert(container.textContent.includes('설치됨'));
 assert(!container.querySelector('svg') && !container.textContent.includes('Path of Exile'));
 assert.equal(button('런처 및 라이브러리 제거').disabled,false);
 root.unmount();
 root=createRoot(container);root.render(plugin.content);
 await wait('시세 설정');
 assert(!button('런처 설치'));
 button('런처 관리').click();await wait('런처 설치/복구');
 button('시세 조회').click();await wait('시세 설정');
 button('런처 관리').click();await wait('런처 설치/복구');
 assert.equal(calls.filter(x=>x==='add').length,1);
 assert(calls.indexOf('tools-ready')<calls.indexOf('prepare'));
 assert.deepEqual(calls.filter(call=>call.startsWith('steam://')),['steam://install/3658110']);
 assert.deepEqual(calls.filter(x=>x.startsWith('art')),['art0','art1','art2','art3']);
 assert(calls.includes('icon'));
 assert.equal(saves,3);
 assert(calls.indexOf('finish')<calls.indexOf('icon'));
 uninstall();await wait('런처·라이브러리 제거 완료');
 assert(calls.includes('remove'));assert(calls.includes('clean'));assert.equal(installed,false);
 // Only the backend can select an interrupted shortcut for repair. Do not create a duplicate.
 registered=true;entry={name:'bash',exe:'/bin/bash',home:expected.home,options:''};
 install();await wait('설치 완료.');
 assert.deepEqual(entry,expected);assert.equal(calls.filter(x=>x==='add').length,1);
 // A permanent ownership error must not be retried or get artwork.
 const icons=calls.filter(x=>x==='icon').length;
 let rejected=0;backend.finish_install=()=>{rejected++;return {ok:false,error:'등록 중 바로가기가 변경됐습니다.'}};
 install();await wait('등록 중 바로가기가 변경됐습니다.');
 assert.equal(rejected,1);assert.equal(calls.filter(x=>x==='icon').length,icons);
 // A collision must be rejected before even the first setter.
 const foreign={name:'Other',exe:'/bin/other'};entry={...foreign};
 backend.status=()=>({ok:true,installed:false,registered:false});
 backend.prepare_install=()=>({ok:true,...expected,occupiedIds:[id]});
 SteamClient.Apps.AddShortcut=async()=>id|0;
 install();await wait('이미 사용 중인 바로가기 ID입니다.');
 assert.deepEqual(entry,foreign);assert.equal(rejected,1);
 // A stale ID is live in Steam but the corresponding saved shortcut is no longer ours.
 const before = calls.slice();
 registered=true;
 backend.status=()=>({ok:true,installed:true,registered:false,managed:true,appid:id});
 backend.prepare_remove=()=>({ok:true,appid:id,registered:false});
 install();
 await wait('Steam 바로가기와 저장 기록이 다릅니다.');
 assert.deepEqual(calls,before);
 uninstall();
 await sleep(150);
 assert.deepEqual(calls,before);
 // A running launcher must block repair before files are swapped.
 backend.status=()=>({ok:true,installed:true,registered:true,managed:true,appid:id});
 global.appStore.GetAppOverviewByAppID=()=>({BIsRunning:()=>true});
 install();
 await wait('게임과 런처를 모두 종료하세요.');
 assert.deepEqual(calls,before);

 // A different user may have an unrelated shortcut with the same numeric ID.
 const switchUser=()=>{App.m_CurrentUser.strSteamID=String(BigInt(App.m_CurrentUser.strSteamID)+1n)};
 const remove=uninstall;
 const repair=install;
 const changeNotice='Steam 계정이 변경됐습니다.';
 const overview={bIsRunning:false};
 global.appStore.GetAppOverviewByAppID=()=>registered?overview:null;
 const actions=[];
 const prepareRemove=()=>({ok:true,appid:id,registered:true});
 SteamClient.Apps.ClearCustomArtworkForApp=async(_id,type)=>{actions.push('clear'+type)};
 backend.prepare_remove=()=>{switchUser();return prepareRemove()};
 remove();await wait(changeNotice);
 assert.deepEqual(actions,[]);assert.deepEqual(calls,before);

 backend.prepare_remove=prepareRemove;
 SteamClient.Apps.ClearCustomArtworkForApp=async(_id,type)=>{actions.push('clear'+type);overview.bIsRunning=true};
 remove();await wait('게임과 런처를 모두 종료하세요.');
 assert.deepEqual(actions,['clear0']);assert.deepEqual(calls,before);
 overview.bIsRunning=false;
 SteamClient.Apps.ClearCustomArtworkForApp=async(_id,type)=>{actions.push('clear'+type)};
 SteamClient.Apps.RemoveShortcut=async()=>{throw Error('제거 요청 실패')};
 remove();await wait('제거 요청 실패');
 assert.deepEqual(calls,before);
 backend.prepare_install=()=>({ok:true,...expected,existing:id,icon:'icon.png'});
 SteamClient.Apps.SetShortcutExe=async()=>{actions.push('setExe');switchUser()};
 SteamClient.Apps.SetShortcutStartDir=async()=>actions.push('setDir');
 repair();await wait(changeNotice);
 assert.equal(actions.at(-1),'setExe');assert.equal(rejected,1);
 SteamClient.Apps.SetShortcutExe=async()=>{};
 backend.finish_install=()=>({ok:true});
 SteamClient.Apps.SetShortcutIcon=async()=>{throw Error('아이콘 등록 실패')};
 repair();await wait('아이콘 등록 실패');
 SteamClient.Apps.SetShortcutIcon=async()=>{};
 backend.artwork=()=>{switchUser();return {ok:true,type:0,data:'fixture'}};
 repair();await wait(changeNotice);
 assert.equal(actions.at(-1),'setDir');assert.deepEqual(calls,before);

 // Successful RPCs alone are not enough when the refreshed library disagrees.
 let toasts=0;api.toaster.toast=()=>{toasts++};
 backend.artwork=()=>({ok:true,type:0,data:'fixture'});
 const savedLogo=SteamClient.Apps.SetCustomLogoPositionForApp;
 SteamClient.Apps.SetCustomLogoPositionForApp=async()=>{
  backend.status=()=>({ok:true,installed:true,registered:false,managed:true,appid:id});
 };
 repair();await wait('설치 상태가 일치하지 않습니다.');
 assert.equal(toasts,0);
 SteamClient.Apps.SetCustomLogoPositionForApp=savedLogo;
 registered=false;
 backend.prepare_remove=()=>({ok:true,appid:id,registered:false});
 remove();await wait('제거 상태가 일치하지 않습니다.');
 assert.equal(toasts,0);

 // Do not keep a previous account's remove action after a failed status read.
 backend.status=()=>({ok:false,error:'상태 조회 실패'});
 remove();await wait('상태 조회 실패');
 assert.equal(calls.at(-1),'clean');assert.equal(toasts,0);
 assert.equal(button('런처 및 라이브러리 제거'),undefined);
 assert(!container.textContent.includes('설치됨'));
 // Steam may switch accounts while it creates the shortcut. Only the first account may finish it.
 const own=App.m_CurrentUser.strSteamID, guest=String(BigInt(own)+1n), accountOf=id=>String(BigInt(id)&0xffffffffn);
 const library={[own]:[],[guest]:[]}, asked=[];
 const here=()=>library[App.m_CurrentUser.strSteamID];
 const bare=()=>({appid:id,name:'bash',exe:'/bin/bash',home:'',options:''});
 const finished=user=>library[user===accountOf(own)?own:guest].find(e=>e.name===expected.name);
 global.appStore.GetAppOverviewByAppID=appid=>here().some(e=>e.appid===appid)?{}:null;
 backend.status=([user])=>({ok:true,installed:!!finished(user),registered:!!finished(user),managed:!!finished(user),appid:finished(user)?.appid});
 backend.prepare_install=([user,created])=>{
  asked.push([user,created]);
  const entries=library[user===accountOf(own)?own:guest];
  return {ok:true,...expected,icon:'icon.png',existing:entries.find(e=>e.name===expected.name||e.appid===created)?.appid??null,occupiedIds:entries.map(e=>e.appid)};
 };
 backend.finish_install=()=>({ok:true});
 backend.artwork=()=>({ok:true,type:0,data:'fixture'});
 const edit=(i,change)=>Object.assign(here().find(e=>e.appid===i),change);
 Object.assign(SteamClient.Apps,{
  AddShortcut:async()=>{asked.push('add');here().push(bare());if(asked.filter(x=>x==='add').length===1)App.m_CurrentUser.strSteamID=guest;return id|0},
  SetShortcutExe:(i,exe)=>edit(i,{exe}),SetShortcutStartDir:(i,home)=>edit(i,{home}),
  SetShortcutLaunchOptions:(i,options)=>edit(i,{options}),SetShortcutName:(i,name)=>edit(i,{name}),SetShortcutIcon(){},
  ClearCustomArtworkForApp(){},SetCustomArtworkForApp(){},
 });
 const remount=async()=>{root.unmount();root=createRoot(container);root.render(plugin.content);await sleep(150);
  if(!button('런처 설치')){button('런처 관리').click();await sleep(150)}};
 await remount();
 install();await wait(changeNotice);await sleep(150);
 assert.deepEqual(library,{[own]:[bare()],[guest]:[]});
 // The other account gets its own shortcut and is never told about the first one.
 install();await wait('설치 완료.');await sleep(150);
 assert.equal(library[guest].length,1);assert.deepEqual(library[own],[bare()]);
 assert(asked.filter(Array.isArray).every(([user,created])=>created===undefined));
 // Back on the first account, its entry is completed instead of adding a second one.
 App.m_CurrentUser.strSteamID=own;await remount();
 install();await sleep(300);await wait('설치 완료.');
 assert.deepEqual(asked.at(-1),[accountOf(own),id]);
 assert.equal(asked.filter(x=>x==='add').length,2);
 assert.deepEqual(library,{[own]:[{appid:id,...expected}],[guest]:[{appid:id,...expected}]});
 // The finished entry is forgotten.
 install();await sleep(300);await wait('설치 완료.');
 assert.deepEqual(asked.at(-1),[accountOf(own),undefined]);
 // Until Steam has saved an interrupted entry, neither repair nor duplicate it.
 library[own]=[];asked.length=0;
 install();await wait(changeNotice);
 App.m_CurrentUser.strSteamID=own;await remount();
 const reply=backend.prepare_install;
 backend.prepare_install=args=>({...reply(args),existing:null,occupiedIds:[]});
 install();await wait('Steam이 이전 바로가기를 저장하는 중입니다.');await sleep(150);
 assert.equal(library[own].length,1);
 // An incomplete reply must not reach Steam.
 backend.prepare_install=args=>({...reply(args),exe:undefined});
 install();await wait('설치 준비 정보를 확인할 수 없습니다.');
 assert.deepEqual(library[own],[bare()]);
 root.unmount();console.log('Frontend install/register/5-artwork/remove and stale/running entry checks passed');
})().catch(e=>{console.error(e);process.exitCode=1});
