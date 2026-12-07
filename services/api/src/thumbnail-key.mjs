import {createHash} from 'node:crypto';

// Change the version when the frame selection algorithm changes.
export const thumbnailKey=video=>createHash('sha256').update(JSON.stringify([
  3,video.id,video.filename,String(video.sizeBytes),video.uploadedAt
])).digest('hex');
