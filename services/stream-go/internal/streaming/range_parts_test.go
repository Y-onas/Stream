package streaming

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"
)

func viewerHandler(t *testing.T, size int, fetch getPart) *Handler {
	t.Helper()
	h := growingHandler(t, providerFunc(func(context.Context) (File, PartReader, error) {
		doc := testDoc()
		doc.Size = int64(size)
		return fileInfo(7, doc), &telegramReader{doc: doc, get: fetch, timeout: 5 * time.Second}, nil
	}))
	h.opts.ChunkSize = 128 * 1024
	h.opts.ParallelReads = true
	h.opts.RequestTimeout = 10 * time.Second
	return h
}

type timedResponse struct {
	*httptest.ResponseRecorder
	start           time.Time
	first, firstMiB time.Duration
}

func (w *timedResponse) Write(data []byte) (int, error) {
	if w.Body.Len() == 0 {
		w.first = time.Since(w.start)
	}
	n, err := w.ResponseRecorder.Write(data)
	if w.firstMiB == 0 && w.Body.Len() >= TelegramWindow {
		w.firstMiB = time.Since(w.start)
	}
	return n, err
}

func TestViewerDeliveryTiming(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		data := bytes.Repeat(fixture(), 4)[:8*TelegramWindow]
		var previous timedResponse
		var previousDuration time.Duration
		for _, depth := range []int{1, 2, 4} {
			var active, peak atomic.Int32
			var transferred atomic.Int64
			h := viewerHandler(t, len(data), func(ctx context.Context, _ int, req *tg.UploadGetFileRequest) (tg.UploadFileClass, error) {
				n := active.Add(1)
				defer active.Add(-1)
				peak.CompareAndSwap(n-1, n)
				// Synthetic independent connections, each 80 ms RTT and 8 MiB/s.
				time.Sleep(80*time.Millisecond + time.Second*time.Duration(req.Limit)/(8*TelegramWindow))
				transferred.Add(int64(req.Limit))
				return &tg.UploadFile{Bytes: data[req.Offset : req.Offset+int64(req.Limit)]}, ctx.Err()
			})
			if depth == 1 {
				h.opts.ChunkSize = 256 * 1024
				h.opts.ParallelReads = false
			}
			h.opts.CanBoost = func() bool { return depth == 4 }
			h.opts.DurationSeconds = 4
			w := timedResponse{ResponseRecorder: httptest.NewRecorder(), start: time.Now()}
			h.ServeHTTP(&w, httptest.NewRequest("GET", "http://127.0.0.1:8080/media/stream/7", nil))
			elapsed := time.Since(w.start)
			t.Logf("depth=%d first write=%v first MiB=%v 8 MiB=%v peak reads=%d", depth, w.first, w.firstMiB, elapsed, peak.Load())
			if !bytes.Equal(w.Body.Bytes(), data) || transferred.Load() != int64(len(data)) {
				t.Fatal("corrupt or duplicate bytes")
			}
			if int(peak.Load()) != depth || (depth > 1 && (w.first > previous.first || w.firstMiB > previous.firstMiB || elapsed >= previousDuration)) {
				t.Fatal("unexpected delivery time or parallelism")
			}
			previous, previousDuration = w, elapsed
		}
	})
}

func TestViewerSeekDeliveryTiming(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const start = 4 * TelegramWindow
		data := bytes.Repeat(fixture(), 4)[:8*TelegramWindow]
		for _, size := range []int{TelegramWindow / 2, 2 * TelegramWindow} {
			value := fmt.Sprintf("bytes=%d-%d", start, start+size-1)
			var baseline time.Duration
			for _, parallel := range []bool{false, true} {
				var transferred atomic.Int64
				h := viewerHandler(t, len(data), func(ctx context.Context, _ int, req *tg.UploadGetFileRequest) (tg.UploadFileClass, error) {
					time.Sleep(150*time.Millisecond + time.Second*time.Duration(req.Limit)/(2*TelegramWindow))
					transferred.Add(int64(req.Limit))
					return &tg.UploadFile{Bytes: data[req.Offset : req.Offset+int64(req.Limit)]}, ctx.Err()
				})
				// Compare with serial small ranges and two reads for large ranges.
				h.opts.ParallelReads = parallel || size >= TelegramWindow
				h.opts.CanBoost = func() bool { return parallel }
				before := time.Now()
				w := call(h, "GET", value)
				elapsed := time.Since(before)
				t.Logf("%d KiB seek, acceleration=%v: %v", size/1024, parallel, elapsed)
				if w.Code != 206 || !bytes.Equal(w.Body.Bytes(), data[start:start+size]) || transferred.Load() != int64(size) {
					t.Fatal("wrong seek response or extra Telegram bytes")
				}
				if !parallel {
					baseline = elapsed
				} else if elapsed >= baseline {
					t.Errorf("no reduction in delivery time for %s", value)
				}
			}
		}
	})
}

func TestOpeningSeekBoundsSpeculativeReads(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		gate := make(chan struct{})
		var requested atomic.Int64
		h := viewerHandler(t, 8*TelegramWindow, func(ctx context.Context, _ int, req *tg.UploadGetFileRequest) (tg.UploadFileClass, error) {
			requested.Add(int64(req.Limit))
			if req.Offset >= 256*1024 {
				<-gate
			}
			return &tg.UploadFile{Bytes: make([]byte, req.Limit)}, ctx.Err()
		})
		h.opts.CanBoost = func() bool { return true }
		done := make(chan struct{})
		go func() {
			defer close(done)
			call(h, "GET", "bytes=0-")
		}()
		synctest.Wait()
		if got := requested.Load(); got != 2*TelegramWindow {
			t.Errorf("requested %d bytes while blocked after the initial pair", got)
		}
		close(gate)
		<-done
	})
}

func TestAdaptiveReadDepth(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		busy := false
		p := rangeParts{span: ByteRange{Start: 8 * TelegramWindow}, fileSize: 200 * TelegramWindow, small: 128 * 1024, started: time.Now(), duration: 200, canBoost: func() bool { return !busy }}
		check := func(mib int64, want int) {
			t.Helper()
			if got := p.depth(p.span.Start + mib*TelegramWindow); got != want {
				t.Fatalf("delivered %d MiB: depth %d, want %d", mib, got, want)
			}
		}
		check(0, 2)
		check(1, 4)
		check(2, 4)
		busy = true
		check(1, 2)
		check(2, 2)
		busy = false
		check(3, 4)
		check(121, 2)
		time.Sleep(112 * time.Second)
		check(122, 4)
		check(143, 2)
		p.duration = 0
		check(2, 4)
		check(17, 2)
	})
}

func TestViewerRangeOrderAndRecovery(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		data := bytes.Repeat(fixture(), 3)
		for _, value := range []string{"bytes=0-1", "bytes=131061-131073", "bytes=1048575-1572862", "bytes=800003-4987365", "bytes=-3512480", "bytes=1048575-"} {
			var reads atomic.Int32
			h := viewerHandler(t, len(data), func(ctx context.Context, dc int, req *tg.UploadGetFileRequest) (tg.UploadFileClass, error) {
				reads.Add(1)
				if req.Offset >= TelegramWindow && dc != 8 {
					return nil, tgerr.New(303, "FILE_MIGRATE_8")
				}
				if req.Offset == TelegramWindow {
					time.Sleep(100 * time.Millisecond)
				}
				return &tg.UploadFile{Bytes: data[req.Offset:min(int64(len(data)), req.Offset+int64(req.Limit))]}, ctx.Err()
			})
			h.opts.CanBoost = func() bool { return true }
			if call(h, "HEAD", value).Code != 200 || reads.Load() != 0 {
				t.Fatal("HEAD consumed media")
			}
			r := httptest.NewRequest("GET", "http://127.0.0.1:8080/media/stream/7", nil)
			r.Header.Set("Range", value)
			w := httptest.NewRecorder()
			reports := 0
			h.opts.OnSourceReady = func() {
				reports++
				if !w.Flushed || w.Body.Len() == 0 {
					t.Fatal("recovery blocked first flush")
				}
			}
			h.ServeHTTP(w, r)
			span, err := ParseRange(value, int64(len(data)))
			if err != nil || w.Code != 206 || reports != 1 || !bytes.Equal(w.Body.Bytes(), data[span.Start:span.End+1]) {
				t.Fatal("wrong range or recovery count", value)
			}
			if value == "bytes=0-1" && reads.Load() != 1 {
				t.Fatal("tiny probe read ahead")
			}
		}
	})
}

func TestViewerSeekCancelsAllBoostedReads(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		var started, stopped atomic.Int32
		h := viewerHandler(t, 8*TelegramWindow, func(ctx context.Context, _ int, req *tg.UploadGetFileRequest) (tg.UploadFileClass, error) {
			if req.Offset < 2*TelegramWindow {
				return &tg.UploadFile{Bytes: make([]byte, req.Limit)}, nil
			}
			started.Add(1)
			<-ctx.Done()
			stopped.Add(1)
			return nil, ctx.Err()
		})
		h.opts.CanBoost = func() bool { return true }
		w := httptest.NewRecorder()
		go func() {
			defer func() {
				if recover() != http.ErrAbortHandler {
					t.Error("expected stream abort")
				}
			}()
			h.ServeHTTP(w, httptest.NewRequest("GET", "http://127.0.0.1:8080/media/stream/7", nil).WithContext(ctx))
		}()
		synctest.Wait()
		if started.Load() != 4 || w.Body.Len() != 2*TelegramWindow {
			t.Fatal("expected four reads after initial delivery")
		}
		cancel()
		synctest.Wait()
		if stopped.Load() != 4 || w.Body.Len() != 2*TelegramWindow {
			t.Fatal("orphaned read or extra bytes after seek")
		}
	})
}

func TestViewerOpeningFailureStopsSecondRequest(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		started := make(chan struct{})
		stopped := make(chan struct{})
		h := viewerHandler(t, 3*TelegramWindow, func(ctx context.Context, _ int, req *tg.UploadGetFileRequest) (tg.UploadFileClass, error) {
			if req.Offset == 0 {
				<-started
				return nil, tgerr.New(420, "FLOOD_WAIT_30")
			}
			close(started)
			<-ctx.Done()
			close(stopped)
			return nil, ctx.Err()
		})
		h.opts.OnSourceReady = func() { t.Fatal("failed source was marked healthy") }
		var failure error
		h.opts.OnSourceError = func(err error) {
			failure = err
			<-stopped
		}
		before := time.Now()
		w := call(h, "GET", "bytes=0-")
		if w.Code != 503 || failure != ErrRateLimited || time.Since(before) != 0 {
			t.Fatalf("failed opening did not cancel immediately: status=%d error=%v", w.Code, failure)
		}
	})
}
