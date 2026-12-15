import {useEffect,useState} from 'react';
// Keep the full catalogue URL so the video can restore its selected sort.
const currentRoute=()=>location.pathname+location.search;
export function navigate(path){history.pushState({from:currentRoute()},'',path);dispatchEvent(new PopStateEvent('popstate'));scrollTo({top:0,behavior:'instant'});}
export function useLocation(){const [route,setRoute]=useState(currentRoute);useEffect(()=>{const update=()=>setRoute(currentRoute());addEventListener('popstate',update);return()=>removeEventListener('popstate',update);},[]);return route;}
export function useRoute(){return useLocation().split('?')[0];}
export function replaceSearchParam(name,value){
 const params=new URLSearchParams(location.search);if(value)params.set(name,value);else params.delete(name);
 const query=params.toString();history.replaceState(history.state,'',location.pathname+(query?'?'+query:'')+location.hash);
 dispatchEvent(new PopStateEvent('popstate'));
}
export function Link({to,back=false,onClick,children,...props}){
 return <a href={to} {...props} onClick={event=>{
  if(event.defaultPrevented||event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
  onClick?.(event);
  if(event.defaultPrevented)return;
  event.preventDefault();
  if(back)history.back();
  else navigate(to);
 }}>{children}</a>;
}
