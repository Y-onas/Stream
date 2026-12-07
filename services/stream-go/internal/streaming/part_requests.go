package streaming

import (
	"context"
	"sync"
	"time"

	"github.com/gotd/td/tg"
)

type partKey struct {
	documentID, accessHash, offset int64
	reference                      string
	dc, limit                      int
	precise, cdn                   bool
}

type pendingPart struct {
	done    chan struct{}
	cancel  context.CancelFunc
	waiters int
	result  tg.UploadFileClass
	err     error
}

// partRequests joins only outstanding RPCs. A completed part is removed before
// waking its current readers. Later requests always fetch from Telegram again.
type partRequests struct {
	lifetime context.Context
	mu       sync.Mutex
	pending  map[partKey]*pendingPart
}

func (p *partRequests) get(ctx context.Context, dc int, request *tg.UploadGetFileRequest, timeout time.Duration, fetch getPart) (tg.UploadFileClass, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := p.lifetime.Err(); err != nil {
		return nil, err
	}
	location, ok := request.Location.(*tg.InputDocumentFileLocation)
	if !ok || location.ThumbSize != "" {
		return fetch(ctx, dc, request)
	}
	key := partKey{
		documentID: location.ID, accessHash: location.AccessHash, reference: string(location.FileReference),
		offset: request.Offset, limit: request.Limit, dc: dc, precise: request.Precise, cdn: request.CDNSupported,
	}
	p.mu.Lock()
	call, exists := p.pending[key]
	if !exists {
		if p.pending == nil {
			p.pending = make(map[partKey]*pendingPart)
		}
		work, cancel := context.WithTimeout(p.lifetime, timeout)
		call = &pendingPart{done: make(chan struct{}), cancel: cancel}
		p.pending[key] = call
		go p.read(work, key, call, dc, request, fetch)
	}
	call.waiters++
	p.mu.Unlock()

	defer p.leave(key, call)
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-p.lifetime.Done():
		return nil, p.lifetime.Err()
	case <-call.done:
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		// Readers only slice and write these bytes. They never modify them.
		return call.result, call.err
	}
}

func (p *partRequests) read(ctx context.Context, key partKey, call *pendingPart, dc int, request *tg.UploadGetFileRequest, fetch getPart) {
	defer call.cancel()
	call.result, call.err = fetch(ctx, dc, request)
	p.mu.Lock()
	if p.pending[key] == call {
		delete(p.pending, key)
	}
	close(call.done)
	p.mu.Unlock()
}

func (p *partRequests) leave(key partKey, call *pendingPart) {
	p.mu.Lock()
	defer p.mu.Unlock()
	call.waiters--
	if call.waiters == 0 && p.pending[key] == call {
		delete(p.pending, key)
		call.cancel()
	}
}
