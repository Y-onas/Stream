package streaming

import (
	"context"
	"sync/atomic"
	"time"
)

type partResult struct {
	data []byte
	err  error
}

const openingWindow = 2 * TelegramWindow

// Each slot has its own mutable Telegram reference. Reuse a slot only after
// its result was consumed and the HTTP writer drained that part.
type readSlot struct {
	reader telegramReader
	result chan partResult
}

type rangeParts struct {
	ctx           context.Context
	fileSize      int64
	span          ByteRange
	small, steady int
	reader        PartReader
	slots         []readSlot
	head, queued  int
	cursor        int64
	failed        atomic.Bool
	started       time.Time
	duration      float64
	canBoost      func() bool
	boosting      bool
}

func newRangeParts(ctx context.Context, reader PartReader, fileSize int64, span ByteRange, opts HTTPOptions) *rangeParts {
	p := &rangeParts{ctx: ctx, reader: reader, fileSize: fileSize, span: span, small: opts.ChunkSize, steady: opts.SteadyChunkSize}
	if span.Length() < TelegramWindow {
		p.steady = p.small
	}
	// A bounded seek can still require several round trips. Overlap them
	// using the same aligned parts the sequential reader would request.
	if opts.ParallelReads && span.Length() >= 2*int64(p.small) {
		if r, ok := reader.(*telegramReader); ok {
			// Part refreshes expired references and handles DC migration by
			// replacing r.doc. Fork before either read so neither reader
			// can mutate the other's state.
			p.cursor = span.Start
			p.started = time.Now()
			p.duration, p.canBoost = opts.DurationSeconds, opts.CanBoost
			p.slots = make([]readSlot, 4)
			for i := range p.slots {
				p.slots[i] = readSlot{reader: *r, result: make(chan partResult, 1)}
			}
		}
	}
	return p
}

func (p *rangeParts) size(pos int64) int {
	remaining := p.span.End - pos + 1
	// Even a seek just before a window boundary starts with two small
	// requests. Together the initial pair requests at most 256 KiB.
	if pos == p.span.Start || (p.slots != nil && pos-p.span.Start <= int64(p.small)) {
		return partSizeForLength(p.small, remaining)
	}
	size := max(p.small, p.steady)
	// Grow only at aligned offsets and step down again near a range end.
	for size > p.small && (pos%int64(size) != 0 || int64(size) > remaining) {
		size /= 2
	}
	return partSizeForLength(size, remaining)
}

// Estimate how much media this response has delivered beyond 1x playback.
// The browser knows the exact buffered intervals and controls backpressure.
// Hysteresis keeps the request depth steady around a target.
func (p *rangeParts) depth(pos int64) int {
	sent := pos - p.span.Start
	// Keep the initial pair small in case the browser immediately seeks again.
	if sent < 2*int64(p.small) || p.canBoost == nil || !p.canBoost() {
		return 2
	}
	if sent < openingWindow {
		return 4 // next limits additional reads to the opening window.
	}
	if p.duration <= 0 {
		// Unknown bitrate: accelerate just the opening of this range.
		if sent < 16*TelegramWindow {
			return 4
		}
		return 2
	}
	elapsed := time.Since(p.started).Seconds()
	media := float64(sent) / float64(p.fileSize) * p.duration
	goal := 30.0
	if media >= 4*elapsed {
		goal = 120
	} else if media >= 2*elapsed {
		goal = 60
	}
	ahead := media - elapsed
	if ahead < goal/2 {
		p.boosting = true
	} else if ahead >= goal {
		p.boosting = false
	}
	if p.boosting {
		return 4
	}
	return 2
}

func (p *rangeParts) start(slot *readSlot, pos int64, size int) {
	go func() {
		data, err := ReadChunk(p.ctx, &slot.reader, p.fileSize, pos, p.span.End, size)
		if err != nil {
			p.failed.Store(true)
		}
		// Cancellation or an earlier error can leave this result unread.
		slot.result <- partResult{data, err}
	}()
}

func (p *rangeParts) next(pos int64) ([]byte, error) {
	if p.slots == nil {
		return ReadChunk(p.ctx, p.reader, p.fileSize, pos, p.span.End, p.size(pos))
	}
	// Refill in byte order. A completed error (including FLOOD_WAIT)
	// stops new work while any preceding parts finish in order.
	depth := p.depth(pos)
	for p.queued < depth && p.cursor <= p.span.End && !p.failed.Load() {
		size := p.size(p.cursor)
		step := int64(size) - p.cursor%int64(size)
		// During startup overlap small reads, but don't speculate past the
		// opening window with a third or fourth read. Keep the normal pair
		// moving even when a seek isn't aligned to a Telegram boundary.
		if p.queued >= 2 && pos-p.span.Start < openingWindow && p.cursor-p.span.Start+step > openingWindow {
			break
		}
		slot := &p.slots[(p.head+p.queued)%len(p.slots)]
		p.start(slot, p.cursor, size)
		p.queued++
		p.cursor += min(step, p.span.End-p.cursor+1)
	}
	if p.queued == 0 {
		return nil, ErrRange
	}
	result := <-p.slots[p.head].result
	p.head = (p.head + 1) % len(p.slots)
	p.queued--
	return result.data, result.err
}
