package streaming

import "context"

type partResult struct {
	data []byte
	err  error
}

// One viewer range owns two independent readers at most. The HTTP writer
// requests the next part only after draining the previous one, so a blocked
// client cannot cause unbounded Telegram reads.
type rangeParts struct {
	ctx           context.Context
	fileSize      int64
	span          ByteRange
	small, steady int
	reader, spare PartReader
	pending       <-chan partResult
}

func newRangeParts(ctx context.Context, reader PartReader, fileSize int64, span ByteRange, opts HTTPOptions) *rangeParts {
	p := &rangeParts{ctx: ctx, reader: reader, fileSize: fileSize, span: span, small: opts.ChunkSize, steady: opts.SteadyChunkSize}
	if span.Length() < TelegramWindow {
		p.steady = p.small
	} else if opts.ParallelReads {
		if r, ok := reader.(*telegramReader); ok {
			// Part refreshes expired references and handles DC migration by
			// replacing r.doc. Fork before either read so neither reader
			// can mutate the other's state.
			other := *r
			p.spare = &other
		}
	}
	return p
}

func (p *rangeParts) size(pos int64) int {
	remaining := p.span.End - pos + 1
	// Even a seek just before a window boundary starts with two small
	// requests. Together the initial pair requests at most 256 KiB.
	if pos == p.span.Start || (p.spare != nil && pos-p.span.Start <= int64(p.small)) {
		return partSizeForLength(p.small, remaining)
	}
	size := max(p.small, p.steady)
	// Grow only at aligned offsets and step down again near a range end.
	for size > p.small && (pos%int64(size) != 0 || int64(size) > remaining) {
		size /= 2
	}
	return partSizeForLength(size, remaining)
}

func (p *rangeParts) start(pos int64, size int) <-chan partResult {
	out := make(chan partResult, 1)
	reader := p.reader
	p.reader, p.spare = p.spare, reader
	go func() {
		data, err := ReadChunk(p.ctx, reader, p.fileSize, pos, p.span.End, size)
		// Cancellation or an earlier error can leave this result unread.
		out <- partResult{data, err}
	}()
	return out
}

func (p *rangeParts) next(pos int64) ([]byte, error) {
	size := p.size(pos)
	if p.spare == nil {
		return ReadChunk(p.ctx, p.reader, p.fileSize, pos, p.span.End, size)
	}
	ready := p.pending
	if ready == nil {
		ready = p.start(pos, size)
	} else {
		// Do not send another request after an already reported rate limit
		// or other error in the part that finished ahead of the writer.
		select {
		case result := <-ready:
			if result.err != nil {
				return nil, result.err
			}
			p.queueFollowing(pos, size)
			return result.data, nil
		default:
		}
	}
	p.queueFollowing(pos, size)
	result := <-ready
	return result.data, result.err
}

func (p *rangeParts) queueFollowing(pos int64, size int) {
	p.pending = nil
	// ReadChunk trims the leading bytes of an unaligned HTTP range.
	step := int64(size) - pos%int64(size)
	if step <= p.span.End-pos {
		p.pending = p.start(pos+step, p.size(pos+step))
	}
}
