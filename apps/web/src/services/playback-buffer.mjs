// Only count contiguous data at the playhead. An old range from before a
// seek, or a later range beyond a gap, can't keep the current frame playing.
export function bufferedSeconds(element){
 const ranges=element.buffered,position=element.currentTime;
 for(let i=0;i<(ranges?.length??0);i++){
  if(ranges.start(i)<=position+.05&&ranges.end(i)>position)return ranges.end(i)-position;
 }
 return 0;
}
