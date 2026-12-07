import {useCallback,useEffect,useRef,useState} from 'react';

const fullscreenElement=()=>document.fullscreenElement||document.webkitFullscreenElement;

export function usePlayerFullscreen(){
 const [mode,setMode]=useState(null),[portrait,setPortrait]=useState(false);
 const frame=useRef(null),requesting=useRef(false),returnFocus=useRef(null);
 const connect=useCallback(element=>{
  frame.current=element;
  if(!element)setMode(null);
 },[]);

 useEffect(()=>{
  function sync(){
   if(frame.current&&fullscreenElement()===frame.current)setMode('native');
   else setMode(previous=>previous==='native'?null:previous);
  }
  document.addEventListener('fullscreenchange',sync);
  document.addEventListener('webkitfullscreenchange',sync);
  return()=>{
   document.removeEventListener('fullscreenchange',sync);
   document.removeEventListener('webkitfullscreenchange',sync);
  };
 },[]);

 useEffect(()=>{
  if(mode!=='native'||fullscreenElement()!==frame.current)return;
  // The player still lays out the selected orientation when the OS denies a lock.
  const orientation=window.screen.orientation;
  void orientation?.lock?.(portrait?'portrait':'landscape').catch(()=>{});
 },[mode,portrait]);

 useEffect(()=>{
  const element=frame.current;
  if(mode!=='viewport'||!element)return;
  // Keep keyboard focus and screen readers inside the player in viewport mode.
  const background=[];
  for(let node=element;node.parentElement&&node!==document.body;node=node.parentElement){
   for(const sibling of node.parentElement.children){
    if(sibling!==node&&sibling instanceof HTMLElement&&!sibling.inert){
     sibling.inert=true;
     background.push(sibling);
    }
   }
  }
  element.focus({preventScroll:true});
  const escape=event=>{if(event.key==='Escape'&&!event.defaultPrevented)setMode(null);};
  window.addEventListener('keydown',escape);
  return()=>{
   window.removeEventListener('keydown',escape);
   for(const sibling of background)sibling.inert=false;
   returnFocus.current?.focus({preventScroll:true});
  };
 },[mode]);

 async function toggleFullscreen(){
  const element=frame.current;
  if(!element||requesting.current)return;
  if(mode==='viewport'){setMode(null);return;}
  if(fullscreenElement()===element){
   try{await (document.exitFullscreen||document.webkitExitFullscreen)?.call(document);}catch{/* The browser can still exit fullscreen itself. */}
   return;
  }
  setPortrait(false);
  returnFocus.current=document.activeElement;
  requesting.current=true;
  try{
   const request=(document.fullscreenEnabled!==false?element.requestFullscreen:null)
    ||(document.webkitFullscreenEnabled?element.webkitRequestFullscreen:null);
   if(request){
    await request.call(element);
    return;
   }
  }catch{/* Use the viewport when video-only or native fullscreen is unavailable. */}
  finally{requesting.current=false;}
  if(frame.current===element)setMode('viewport');
 }

 return {connect,mode,portrait,toggleFullscreen,togglePortrait:()=>setPortrait(value=>!value)};
}
