import {useEffect,useRef,useState} from 'react';
import {Icon} from './Icons';
import {useAccount} from '../hooks/useAccount';
import {loadThumbnail} from '../services/thumbnail-loader.mjs';

export function VideoThumbnail({video,landscape=false}){
  const account=useAccount(),membership=account.membership,locked=video.accessType==='VIP'&&(!account.user||!membership||Date.parse(membership.expiresAt)<=Date.now());
  const url=video.thumbnailUrl||`/api/videos/${encodeURIComponent(video.id)}/thumbnail`;
  const container=useRef(null),[image,setImage]=useState(null),[failedArtwork,setFailedArtwork]=useState(null);
  const artwork=video.artwork&&video.artwork!==failedArtwork?video.artwork:null;
  const generated=image?.url===url?image.objectURL:null;
  useEffect(()=>{
    setImage(null);
    if(artwork)return;
    const abort=new AbortController();let objectURL,observer;
    const load=async()=>{
      const bytes=await loadThumbnail(url,abort.signal);
      if(!bytes||abort.signal.aborted)return;
      objectURL=URL.createObjectURL(bytes);
      setImage({url,objectURL});
    };
    if(typeof IntersectionObserver==='function'){
      observer=new IntersectionObserver(entries=>{
        if(entries.some(entry=>entry.isIntersecting)){observer.disconnect();void load();}
      },{rootMargin:'120px'});
      observer.observe(container.current);
    }else void load();
    return()=>{abort.abort();observer?.disconnect();if(objectURL)URL.revokeObjectURL(objectURL);};
  },[url,artwork]);
  return <div ref={container} className={`video-thumbnail ${locked?'vip-locked':''}`}>
    {artwork||generated?<img src={artwork||generated} alt="" loading="lazy" onError={()=>artwork?setFailedArtwork(artwork):setImage(null)}/>:
      <div className="missing-art"><Icon name="video" size={landscape?45:36}/><span>Habeshan <i>HUB</i></span><small>No preview available</small></div>}
  </div>;
}
