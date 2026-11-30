import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import type { IpcRenderer } from "electron";
import { createDesktopBridge } from "../../../apps/desktop/src/preload/bridge.js";
import { DESKTOP_IPC_CHANNELS } from "../../../apps/desktop/src/preload/contract.js";
import { runRendererBrowserScenario } from "./renderer-browser-fixture.js";

test("桌面终端直接输入、长粘贴和推送水位随主题及可见性保持一致", { timeout: 120_000 }, async () => {
  const result = await runRendererBrowserScenario(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { TerminalPanelController } from './apps/desktop/src/renderer/workbar-panels/TerminalPanelController.tsx';
    import { readTerminalTheme } from './apps/desktop/src/renderer/workbar-panels/terminal-theme.ts';
    import './apps/desktop/src/renderer/workbar-panels/TerminalOutputView.css';
    import './apps/desktop/src/renderer/workbar-panels/ToolPanels.css';
    const assert = (value, message) => { if (!value) throw new Error(message); };
    const wait = async (condition, message) => {
      for (let count = 0; count < 1000; count++) {
        if (condition()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error(message + ': ' + document.body.innerText);
    };
    const style = document.createElement('style');
    style.textContent = ':root { --surface-raised: #fff; --ink: #262626; --ink-secondary:#606068; --ink-tertiary:#7c7c85; --line:#eee; --line-strong:#ccc; --surface-muted:#f5f5f5; --surface-strong:#ebebeb; --accent:#467bbd; --accent-soft:#eaf2fc; --danger:#a34235; --warning:#9b661d; --color-text-red:light-dark(#76000c,#ffaea7); --color-text-green:#00490b; --color-text-yellow:#4b3900; --color-text-blue:#003978; --color-text-purple:#5c0e6c; --color-text-cyan:#004351; color-scheme:light; } #app { height:420px; width:700px; } .tool-panel { height:100%; }';
    document.head.append(style);
    Object.defineProperty(navigator,'platform',{configurable:true,value:'Win32'});
    const root = createRoot(document.getElementById('app'));
    let listener, disconnected, disposed = false, ownStream;
    let sequence = 2, snapshot = '\\x1b[?2004hSNAPSHOT\\r\\nBEFORE_REPLY\\r\\n';
    const terminal = () => ({terminalId:'pty',sessionId:'session',title:'Shell',status:'running',sequence,capability:'pty',resizeSupported:true,cwd:'/workspace'});
    const frame = (seq, data) => ({type:'terminal.event',terminalId:'pty',sessionId:'session',resourceEpoch:'epoch',streamId:ownStream,sequence:seq,at:1791331200000,kind:'output',data});
    const requests = [], inputs = [], focusEvents = [], clipboardActions = [];
    let inFlight = 0, maximumFlight = 0, failInput = false;
    window.pico = {
      terminalFrames: { setFocused(value){focusEvents.push(value);}, clipboard(action){clipboardActions.push(action);if(action==='paste')paste('NATIVE_PASTE');}, subscribe(next, close) { listener=next; disconnected=close; return {dispose(){disposed=true;}}; } },
      runtime: {
        'runtime.ping': async () => ({ok:true,value:{capabilities:['terminal-stream-v1']}}),
        'terminal.list': async () => ({ok:true,value:{terminals:[]}}),
        'terminal.create': async (params) => {
          ownStream=params.streamId;
          assert(typeof ownStream==='string','create stream identifies view');
          assert(listener, 'subscription precedes create');
          listener(frame(1,'SNAPSHOT\\r\\n'));
          listener(frame(2,'BEFORE_REPLY\\r\\n'));
          return {ok:true,value:{terminal:terminal(),resourceEpoch:'epoch',sequence:1,snapshot:'\\x1b[?2004hSNAPSHOT\\r\\n',truncated:false}};
        },
        'terminal.attach': async (params) => {
          assert(params.streamId===ownStream,'attach retains view stream');
          requests.push('attach');
          const value={terminal:terminal(),resourceEpoch:'epoch',sequence,snapshot,truncated:false};
          await new Promise(resolve=>setTimeout(resolve,40));
          return {ok:true,value};
        },
        'terminal.input': async (value) => {
          inputs.push(value.data);
          maximumFlight=Math.max(maximumFlight,++inFlight);
          await new Promise(resolve=>setTimeout(resolve,3));
          inFlight--;
          return failInput ? {ok:false,error:{code:'DESKTOP_IPC_FAILED',message:'outcome unknown',retryable:false,outcome:'unknown'}} : {ok:true,value:{}};
        },
        'terminal.resize': async () => ({ok:true,value:{}}),
        'terminal.detach': async (params) => { assert(params.streamId===ownStream,'detach only releases own stream'); requests.push('detach'); return {ok:true,value:{}}; },
      },
    };
    let active=true, readOnly=false;
    const render = () => root.render(<div style={{height:'100%',display:active?'block':'none'}}><TerminalPanelController workspacePath='/workspace' sessionId='session' instanceId='terminal-test' active={active} readOnly={readOnly}/></div>);
    const text = () => document.querySelector('.xterm-accessibility-tree')?.textContent ?? '';
    const key = (name, options={}) => {
      const textarea=document.querySelector('.xterm-helper-textarea');
      const keyCode = ({ArrowUp:38,Backspace:8,Enter:13})[name] ?? name.toUpperCase().charCodeAt(0);
      textarea.dispatchEvent(new KeyboardEvent('keydown',{key:name,keyCode,which:keyCode,bubbles:true,cancelable:true,...options}));
      textarea.dispatchEvent(new KeyboardEvent('keyup',{key:name,keyCode,which:keyCode,bubbles:true,cancelable:true,...options}));
    };
    const paste = data => {
      const clipboardData=new DataTransfer(); clipboardData.setData('text/plain',data);
      document.querySelector('.xterm-helper-textarea').dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}));
    };
    const emit = (data, gap=1) => { sequence+=gap; snapshot+=data; listener(frame(sequence,data)); };
    (async()=>{
      render();
      await wait(()=>text().includes('BEFORE_REPLY'),'buffered frame shown');
      assert(text().split('SNAPSHOT').length===2,'snapshot frame duplicate filtered');
      listener({...frame(sequence+1,'FOREIGN_STREAM'),streamId:'other-view'});
      await new Promise(resolve=>setTimeout(resolve,20));
      assert(!text().includes('FOREIGN_STREAM'),'other view stream is ignored');
      const textarea=document.querySelector('.xterm-helper-textarea');
      assert(document.activeElement===textarea,'focus follows fit');
      assert(!document.querySelector('input[name="workbar-terminal-command"]'),'extra input removed');
      assert(getComputedStyle(document.querySelector('.tool-panel--terminal')).backgroundColor==='rgb(255, 255, 255)','panel inherits app background');
      assert(readTerminalTheme(document.querySelector('.tool-panel--terminal')).red==='rgba(118, 0, 12, 1)','ANSI resolves computed light-dark color');
      key('a'); key('ArrowUp'); key('Backspace'); key('Enter'); key('c',{ctrlKey:true});
      await wait(()=>inputs.length===5 && inFlight===0,'raw keyboard sent '+JSON.stringify(inputs));
      assert(inputs.join('')==='a\\x1b[A\\x7f\\r\\x03','keyboard preserved without appended CR: '+JSON.stringify(inputs));
      key('v',{ctrlKey:true,shiftKey:true});
      await wait(()=>inputs.length===6 && inFlight===0,'native clipboard paste sent');
      assert(clipboardActions.join(',')==='paste' && inputs[5]==='\\x1b[200~NATIVE_PASTE\\x1b[201~','Windows clipboard shortcut uses native paste');
      const beforePaste=inputs.length;
      const long='🦊'.repeat(18000);
      paste(long);
      await wait(()=>inputs.slice(beforePaste).join('').endsWith('\\x1b[201~') && inFlight===0,'long paste completed');
      assert(inputs.slice(beforePaste).join('')==='\\x1b[200~'+long+'\\x1b[201~','long paste preserves bracketed raw text');
      assert(inputs.slice(beforePaste).every(data=>new TextEncoder().encode(data).byteLength<=16384),'paste split into UTF8 bounded chunks');
      assert(maximumFlight===1,'input serialized');
      document.documentElement.style.setProperty('--surface-raised','#f3f4f5');
      document.documentElement.style.setProperty('--ink','#17324d');
      await wait(()=>getComputedStyle(document.querySelector('.xterm-viewport')).backgroundColor==='rgb(243, 244, 245)','theme updates xterm options');
      assert(document.querySelector('.xterm-helper-textarea')===textarea && text().includes('BEFORE_REPLY'),'theme preserves terminal instance and output');
      const other=document.createElement('input');document.body.append(other);other.focus();
      active=false;render();await new Promise(resolve=>setTimeout(resolve,40));
      const stopped=inputs.length; key('h');paste('hidden');
      assert(document.activeElement===other,'hidden terminal does not steal focus');
      assert(focusEvents.at(-1)===false,'native terminal menu scope released on blur');
      emit('PUSHED_WHILE_HIDDEN\\r\\n');
      await new Promise(resolve=>setTimeout(resolve,40));
      assert(inputs.length===stopped,'hidden terminal blocks input');
      active=true;render();
      await wait(()=>document.activeElement===textarea&&text().includes('PUSHED_WHILE_HIDDEN'),'restored terminal retains hidden output and focuses');
      assert(requests.length===0&&document.querySelector('.xterm-helper-textarea')===textarea,'normal tab switch preserves terminal without replaying snapshot');
      readOnly=true;render();await new Promise(resolve=>setTimeout(resolve,40));key('r');paste('readonly');
      assert(inputs.length===stopped,'readonly blocks input');
      readOnly=false;render();await new Promise(resolve=>setTimeout(resolve,40));
      emit('GAP_RECOVERED\\r\\n',2);
      await wait(()=>requests.length===1 && text().includes('GAP_RECOVERED'),'sequence gap recovers snapshot');
      disconnected(); key('d');
      await wait(()=>requests.length===2,'disconnect reconnects through attach');
      await new Promise(resolve=>setTimeout(resolve,60));
      assert(inputs.length===stopped,'disconnect blocks input before snapshot returns');
      failInput=true; key('u');key('z');
      await wait(()=>document.body.innerText.includes('输入未重发'),'unknown result reported');
      assert(inputs.length===stopped+1,'unknown result and queued data never replay');
      failInput=false;
      const connect=[...document.querySelectorAll('button')].find(button=>button.textContent.includes('连接'));
      assert(connect,'unknown result requires explicit reconnection');connect.click();
      await wait(()=>requests.length===3 && ![...document.querySelectorAll('button')].some(button=>button.textContent.includes('连接')),'manual reconnect completes');
      listener({type:'terminal.event',terminalId:'pty',sessionId:'session',resourceEpoch:'epoch',streamId:ownStream,sequence:++sequence,at:1791331200000,kind:'status',status:'exited',exitCode:0});
      await wait(()=>document.body.innerText.includes('已退出'),'status frame consumes sequence');
      key('x'); assert(inputs.length===stopped+1,'exited terminal blocks input');
      root.unmount();await new Promise(resolve=>setTimeout(resolve,10));
      assert(disposed && requests.includes('detach'),'unmount releases listener and attachment');
      await fetch('/result',{method:'POST',body:'PASS'});
    })().catch(async error=>fetch('/result',{method:'POST',body:'FAIL: '+error.stack}));
  `);
  assert.equal(result, "PASS", result);
});

test("桌面终端对旧 Host 明确提示更新并阻止创建", { timeout: 120_000 }, async () => {
  const result = await runRendererBrowserScenario(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { TerminalPanelController } from './apps/desktop/src/renderer/workbar-panels/TerminalPanelController.tsx';
    let mutations=0;
    window.pico={
      terminalFrames:{subscribe(){return{dispose(){}}},setFocused(){},clipboard(){}},
      runtime:{
        'runtime.ping':async()=>({ok:true,value:{capabilities:[]}}),
        'terminal.create':async()=>{mutations++;throw new Error('unexpected create');},
        'terminal.list':async()=>{throw new Error('unexpected list');},
      },
    };
    const root=createRoot(document.getElementById('app'));
    root.render(<TerminalPanelController workspacePath='/workspace' sessionId='session' instanceId='old-host' active={true} readOnly={false}/>);
    (async()=>{
      for(let i=0;i<100&&!document.querySelector('[role="alert"]');i++)await new Promise(resolve=>setTimeout(resolve,10));
      if(!document.body.textContent.includes('请更新 Pico'))throw new Error(document.body.textContent);
      const retry=[...document.querySelectorAll('button')].find(button=>button.textContent.includes('重试'));
      if(!retry)throw new Error('retry missing');
      retry.click();
      await new Promise(resolve=>setTimeout(resolve,30));
      if(mutations)throw new Error('old host received create');
      root.unmount();
      await fetch('/result',{method:'POST',body:'PASS'});
    })().catch(async error=>fetch('/result',{method:'POST',body:'FAIL: '+error.stack}));
  `);
  assert.equal(result, "PASS", result);
});

test("桌面 preload 校验终端推送并释放原生键盘及事件监听", () => {
  const ipc = new EventEmitter();
  const sent: unknown[][] = [];
  Object.assign(ipc, {
    send: (...args: unknown[]) => sent.push(args),
    invoke: async () => undefined,
  });
  const bridge = createDesktopBridge(ipc as unknown as IpcRenderer);
  const frames: unknown[] = [];
  let disconnected = 0;
  const subscription = bridge.terminalFrames.subscribe(
    (frame) => frames.push(frame),
    () => disconnected++,
  );
  const frame = {
    type: "terminal.event",
    terminalId: "pty",
    sessionId: "session",
    resourceEpoch: "epoch",
    sequence: 1,
    at: 1,
    kind: "output",
    data: "raw",
  };
  ipc.emit(DESKTOP_IPC_CHANNELS.terminalFrame, {}, { ...frame, at: "invalid" });
  ipc.emit(DESKTOP_IPC_CHANNELS.terminalFrame, {}, frame);
  ipc.emit(DESKTOP_IPC_CHANNELS.terminalDisconnected, {});
  bridge.terminalFrames.setFocused(true);
  bridge.terminalFrames.clipboard("paste");
  bridge.terminalFrames.clipboard("quit" as "copy");
  bridge.terminalFrames.setFocused(false);
  assert.deepEqual(frames, [frame]);
  assert.equal(disconnected, 1);
  assert.deepEqual(sent, [
    [DESKTOP_IPC_CHANNELS.terminalKeyboardFocus, true],
    [DESKTOP_IPC_CHANNELS.terminalClipboard, "paste"],
    [DESKTOP_IPC_CHANNELS.terminalKeyboardFocus, false],
  ]);
  subscription.dispose();
  assert.equal(ipc.listenerCount(DESKTOP_IPC_CHANNELS.terminalFrame), 0);
  assert.equal(ipc.listenerCount(DESKTOP_IPC_CHANNELS.terminalDisconnected), 0);
});

test("桌面终端释放视图关闭后迟到的 attach 响应", { timeout: 120_000 }, async () => {
  const result = await runRendererBrowserScenario(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { TerminalPanelController, listWorkbarTerminalBindings } from './apps/desktop/src/renderer/workbar-panels/TerminalPanelController.tsx';
    import './apps/desktop/src/renderer/workbar-panels/TerminalOutputView.css';
    let complete, attachParams;
    const detached=[];
    const terminal={terminalId:'pending',sessionId:'session',title:'Shell',status:'running',sequence:1,capability:'pty',resizeSupported:true};
    window.pico={
      terminalFrames:{subscribe(){return{dispose(){}}},setFocused(){},clipboard(){}},
      runtime:{
        'runtime.ping':async()=>({ok:true,value:{capabilities:['terminal-stream-v1']}}),
        'terminal.list':async()=>({ok:true,value:{terminals:[terminal]}}),
        'terminal.create':async()=>({ok:true,value:{terminal,resourceEpoch:'epoch',sequence:1,snapshot:'prompt',truncated:false}}),
        'terminal.attach':params=>{attachParams=params;return new Promise(resolve=>{complete=resolve;});},
        'terminal.detach':async params=>{detached.push(params);return{ok:true,value:{}};},
      },
    };
    const scope={workspacePath:'/workspace',sessionId:'session',instanceId:'pending-attach'};
    const root=createRoot(document.getElementById('app'));
    root.render(<TerminalPanelController {...scope} active={true} readOnly={false}/>);
    (async()=>{
      for(let i=0;i<100&&!listWorkbarTerminalBindings(scope).length;i++)await new Promise(resolve=>setTimeout(resolve,10));
      if(!listWorkbarTerminalBindings(scope).length)throw new Error('binding not created');
      root.unmount();
      detached.length=0;
      const nextRoot=createRoot(document.getElementById('app'));
      nextRoot.render(<TerminalPanelController {...scope} active={true} readOnly={true}/>);
      for(let i=0;i<100&&!complete;i++)await new Promise(resolve=>setTimeout(resolve,10));
      if(!complete)throw new Error('attach not started');
      nextRoot.unmount();
      complete({ok:true,value:{terminal,resourceEpoch:'late-epoch',sequence:1,snapshot:'prompt',truncated:false}});
      for(let i=0;i<100&&!detached.length;i++)await new Promise(resolve=>setTimeout(resolve,10));
      if(detached.length!==1||detached[0].streamId!==attachParams.streamId||detached[0].resourceEpoch!=='late-epoch')throw new Error('late attach was not released: '+JSON.stringify(detached));
      await fetch('/result',{method:'POST',body:'PASS'});
    })().catch(async error=>fetch('/result',{method:'POST',body:'FAIL: '+error.stack}));
  `);
  assert.equal(result, "PASS", result);
});

test("桌面终端在 StrictMode 只创建一个 Shell 并保留响应前输出", { timeout: 120_000 }, async () => {
  const result = await runRendererBrowserScenario(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { TerminalPanelController } from './apps/desktop/src/renderer/workbar-panels/TerminalPanelController.tsx';
    import './apps/desktop/src/renderer/workbar-panels/TerminalOutputView.css';
    const style=document.createElement('style');
    style.textContent=':root{--surface-raised:#fff;--ink:#111;}#app{height:400px;width:700px}.tool-panel{height:100%}.tool-panel__terminal-viewport{height:300px}';
    document.head.append(style);
    const wait=async(condition,message)=>{
      for(let index=0;index<200;index++){
        if(condition())return;
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      throw new Error(message+': '+document.body.innerText);
    };
    let listener;
    const creates=[], replies=[];
    const terminal=id=>({terminalId:id,sessionId:'session',title:id,status:'running',sequence:1,capability:'pty',resizeSupported:false});
    window.pico={
      terminalFrames:{setFocused(){},clipboard(){},subscribe(next){listener=next;return{dispose(){}}}},
      runtime:{
        'runtime.ping':async()=>({ok:true,value:{capabilities:['terminal-stream-v1']}}),
        'terminal.list':async()=>({ok:true,value:{terminals:[]}}),
        'terminal.create':params=>{creates.push(params);return new Promise(resolve=>replies.push(resolve));},
        'terminal.detach':async()=>({ok:true,value:{}}),
      },
    };
    const reply=(index,id)=>replies[index]({ok:true,value:{terminal:terminal(id),resourceEpoch:'epoch-'+id,sequence:1,snapshot:id+' SNAPSHOT',truncated:false}});
    const root=createRoot(document.getElementById('app'));
    root.render(<React.StrictMode><TerminalPanelController workspacePath='/workspace' sessionId='session' instanceId='serialized-create' active={true} readOnly={false}/></React.StrictMode>);
    (async()=>{
      await wait(()=>replies.length===1,'initial create started');
      listener({type:'terminal.event',terminalId:'first',sessionId:'session',streamId:creates[0].streamId,resourceEpoch:'epoch-first',sequence:2,at:1,kind:'output',data:' EARLY_OUTPUT'});
      reply(0,'first');
      await wait(()=>document.querySelector('.xterm-accessibility-tree')?.textContent.includes('EARLY_OUTPUT'),'early frame displayed');
      await new Promise(resolve=>setTimeout(resolve,30));
      if(creates.length!==1)throw new Error('duplicate create: '+creates.length);
      if(document.querySelector('button[aria-label="新建终端"]'))throw new Error('inner create still exposed');
      root.unmount();
      await fetch('/result',{method:'POST',body:'PASS'});
    })().catch(error=>fetch('/result',{method:'POST',body:'FAIL: '+error.stack}));
  `);
  assert.equal(result, "PASS", result);
});

test("桌面终端显式关闭会停止迟到 create 且不继续迟到 list", { timeout: 120_000 }, async () => {
  const result = await runRendererBrowserScenario(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { TerminalPanelController, listWorkbarTerminalBindings, stopWorkbarTerminalInstance } from './apps/desktop/src/renderer/workbar-panels/TerminalPanelController.tsx';
    const wait=async(condition,message)=>{
      for(let index=0;index<200;index++){
        if(condition())return;
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      throw new Error(message);
    };
    let createReply,listReply,createParams;
    let createCount=0,delayList=false;
    const detached=[],stopped=[];
    const terminal={terminalId:'late-created',sessionId:'session',title:'Shell',status:'running',sequence:1,capability:'pty',resizeSupported:false};
    window.pico={
      terminalFrames:{setFocused(){},clipboard(){},subscribe(){return{dispose(){}}}},
      runtime:{
        'runtime.ping':async()=>({ok:true,value:{capabilities:['terminal-stream-v1']}}),
        'terminal.list':()=>delayList?new Promise(resolve=>{listReply=resolve;}):Promise.resolve({ok:true,value:{terminals:[]}}),
        'terminal.create':params=>{createCount++;createParams=params;return new Promise(resolve=>{createReply=resolve;});},
        'terminal.detach':async params=>{detached.push(params);return{ok:true,value:{}};},
        'terminal.stop':async params=>{stopped.push(params);return{ok:true,value:{terminal:{...terminal,status:'exited'}}};},
      },
    };
    (async()=>{
      const root=createRoot(document.getElementById('app'));
      root.render(<TerminalPanelController workspacePath='/workspace' sessionId='session' instanceId='late-create' active={true} readOnly={false}/>);
      await wait(()=>createReply,'create started');
      let closeFinished=false;
      const closing=stopWorkbarTerminalInstance(window.pico.runtime,{workspacePath:'/workspace',sessionId:'session',instanceId:'late-create'}).then(count=>{if(count!==1)throw new Error('late shell not stopped');closeFinished=true;});
      await new Promise(resolve=>setTimeout(resolve,20));
      if(closeFinished)throw new Error('close did not wait for pending create');
      root.unmount();
      createReply({ok:true,value:{terminal,resourceEpoch:'late-epoch',sequence:1,snapshot:'prompt',truncated:false}});
      await wait(()=>detached.length===1,'late create released');
      await closing;
      if(detached[0].streamId!==createParams.streamId||detached[0].terminalId!=='late-created'||detached[0].resourceEpoch!=='late-epoch')throw new Error('wrong stream released');
      if(stopped.length!==1||stopped[0].terminalId!=='late-created'||stopped[0].resourceEpoch!=='late-epoch')throw new Error('orphan shell not stopped');
      if(listWorkbarTerminalBindings({workspacePath:'/workspace',sessionId:'session',instanceId:'late-create'}).length)throw new Error('closed view gained terminal binding');
      delayList=true;
      const element=document.createElement('div');document.body.append(element);
      const nextRoot=createRoot(element);
      nextRoot.render(<TerminalPanelController workspacePath='/workspace' sessionId='session' instanceId='late-list' active={true} readOnly={false}/>);
      await wait(()=>listReply,'list started');
      await stopWorkbarTerminalInstance(window.pico.runtime,{workspacePath:'/workspace',sessionId:'session',instanceId:'late-list'});
      nextRoot.unmount();
      listReply({ok:true,value:{terminals:[]}});
      await new Promise(resolve=>setTimeout(resolve,50));
      if(createCount!==1)throw new Error('closed list continued to create');
      await fetch('/result',{method:'POST',body:'PASS'});
    })().catch(error=>fetch('/result',{method:'POST',body:'FAIL: '+error.stack}));
  `);
  assert.equal(result, "PASS", result);
});

test("桌面终端标签隔离 Shell 并在关闭失败后保留绑定重试", { timeout: 120_000 }, async () => {
  const result = await runRendererBrowserScenario(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { TerminalPanelController, listWorkbarTerminalBindings, stopWorkbarTerminalInstance } from './apps/desktop/src/renderer/workbar-panels/TerminalPanelController.tsx';
    import './apps/desktop/src/renderer/workbar-panels/TerminalOutputView.css';
    const assert=(value,message)=>{if(!value)throw new Error(message);};
    const wait=async(condition,message)=>{
      for(let index=0;index<200;index++){
        if(condition())return;
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      throw new Error(message+': '+document.body.innerText);
    };
    const style=document.createElement('style');
    style.textContent=':root{--surface-raised:#fff;--ink:#111;}#app{display:flex;height:400px;width:900px}.mount{width:400px;height:100%}.tool-panel{height:100%}';
    document.head.append(style);
    const shell=id=>({terminalId:id,sessionId:'session',title:id,status:'running',sequence:1,capability:'pty',resizeSupported:false});
    const shells=new Map([['foreign',shell('foreign')]]);
    const attached=[],stopped=[],detached=[];
    let created=0,failStop=true;
    window.pico={
      terminalFrames:{setFocused(){},clipboard(){},subscribe(){return{dispose(){}}}},
      runtime:{
        'runtime.ping':async()=>({ok:true,value:{capabilities:['terminal-stream-v1']}}),
        'terminal.list':async()=>({ok:true,value:{terminals:[...shells.values()]}}),
        'terminal.create':async()=>{
          const terminal=shell('own-'+ ++created);shells.set(terminal.terminalId,terminal);
          return{ok:true,value:{terminal,resourceEpoch:'epoch',sequence:1,snapshot:terminal.terminalId+' prompt',truncated:false}};
        },
        'terminal.attach':async params=>{
          attached.push(params.terminalId);
          return{ok:true,value:{terminal:shells.get(params.terminalId),resourceEpoch:'epoch',sequence:1,snapshot:params.terminalId+' prompt',truncated:false}};
        },
        'terminal.detach':async params=>{detached.push(params);return{ok:true,value:{}};},
        'terminal.stop':async params=>{
          stopped.push(params.terminalId);
          if(failStop)return{ok:false,error:{code:'INTERNAL',message:'stop failed',retryable:true}};
          const terminal={...shells.get(params.terminalId),status:'exited'};shells.set(params.terminalId,terminal);
          return{ok:true,value:{terminal}};
        },
      },
    };
    const scope=id=>({workspacePath:'/workspace',sessionId:'session',instanceId:id});
    const mount=()=>{const element=document.createElement('div');element.className='mount';document.getElementById('app').append(element);return element;};
    const firstElement=mount(),secondElement=mount(),emptyElement=mount();
    const firstRoot=createRoot(firstElement),secondRoot=createRoot(secondElement),emptyRoot=createRoot(emptyElement);
    firstRoot.render(<TerminalPanelController {...scope('first')} terminalTitle='workspace / 1' active={true} readOnly={false}/>);
    secondRoot.render(<TerminalPanelController {...scope('second')} terminalTitle='workspace / 2' active={true} readOnly={false}/>);
    emptyRoot.render(<TerminalPanelController {...scope('unbound-readonly')} active={true} readOnly={true}/>);
    (async()=>{
      await wait(()=>firstElement.textContent.includes('own-1 prompt')&&secondElement.textContent.includes('own-2 prompt'),'two shells ready');
      assert(created===2,'one shell per writable tab');
      assert(!attached.includes('foreign')&&!emptyElement.querySelector('.xterm'),'unbound readonly tab cannot select another shell');
      assert(!firstElement.textContent.includes('own-2 prompt')&&!secondElement.textContent.includes('own-1 prompt'),'output isolated');
      assert(firstElement.querySelector('[aria-label="workspace / 1 输出"]'),'readable tab title reaches terminal');
      const firstBinding=listWorkbarTerminalBindings(scope('first'))[0];
      const secondBinding=listWorkbarTerminalBindings(scope('second'))[0];
      assert(firstBinding.terminalId!==secondBinding.terminalId,'bindings differ');
      const failed=await stopWorkbarTerminalInstance(window.pico.runtime,scope('first')).then(()=>false,()=>true);
      assert(failed&&listWorkbarTerminalBindings(scope('first'))[0]?.terminalId===firstBinding.terminalId,'failed close retains binding');
      assert(listWorkbarTerminalBindings(scope('second'))[0]?.terminalId===secondBinding.terminalId,'failed close does not affect other tab');
      failStop=false;
      assert(await stopWorkbarTerminalInstance(window.pico.runtime,scope('first'))===1,'close retries successfully');
      assert(stopped.every(id=>id===firstBinding.terminalId),'only closing tab shell stopped');
      firstRoot.unmount();
      secondRoot.unmount();
      assert(listWorkbarTerminalBindings(scope('second'))[0]?.terminalId===secondBinding.terminalId,'ordinary unmount retains shell');
      const restoredRoot=createRoot(secondElement);
      restoredRoot.render(<TerminalPanelController {...scope('second')} terminalTitle='workspace / 2' active={true} readOnly={true}/>);
      await wait(()=>attached.includes(secondBinding.terminalId)&&secondElement.textContent.includes(secondBinding.terminalId+' prompt'),'same tab reattaches its own binding');
      assert(created===2,'remount does not create another shell');
      restoredRoot.unmount();emptyRoot.unmount();
      assert(detached.length>0,'view detach still released');
      await fetch('/result',{method:'POST',body:'PASS'});
    })().catch(error=>fetch('/result',{method:'POST',body:'FAIL: '+error.stack}));
  `);
  assert.equal(result, "PASS", result);
});
