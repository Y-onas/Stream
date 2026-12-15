export function rememberCataloguePosition(event){
 const link=event.currentTarget;
 const card=link.closest('[data-video-card]');
 const catalogue=link.closest('[data-catalogue-count]');
 if(!card||!catalogue)return;

 const rail=card.closest('.rail');
 const bounds=card.getBoundingClientRect();
 const cataloguePosition={
  route:location.pathname+location.search,
  videoId:card.dataset.videoCard,
  rail:rail?.getAttribute('aria-label')??null,
  top:bounds.top,
  left:rail?bounds.left-rail.getBoundingClientRect().left:0,
  scrollY:window.scrollY,
  scrollLeft:rail?.scrollLeft??0,
  count:Number(catalogue.dataset.catalogueCount)
 };
 // The catalogue renders asynchronously after Back. Restore once the cards
 // are ready, when the browser can reach the saved scroll position.
 history.scrollRestoration='manual';
 history.replaceState({...history.state,cataloguePosition},'');
}

export function restoreCataloguePosition(catalogue,position){
 const rail=position.rail
  ?Array.from(catalogue.querySelectorAll('.rail')).find(element=>element.getAttribute('aria-label')===position.rail)
  :null;
 const section=position.rail?rail:catalogue.querySelector('.latest-section');
 const card=section?.querySelector(`[data-video-card="${CSS.escape(position.videoId)}"]`);

 if(rail){
  const left=card
   ?rail.scrollLeft+card.getBoundingClientRect().left-rail.getBoundingClientRect().left-position.left
   :position.scrollLeft;
  rail.scrollTo({left,behavior:'instant'});
 }
 const top=card?window.scrollY+card.getBoundingClientRect().top-position.top:position.scrollY;
 window.scrollTo({top,behavior:'instant'});
}
