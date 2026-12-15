package streaming

import (
	"bytes"
	"context"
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
		for _, parallel := range []bool{false, true} {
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
			if !parallel {
				h.opts.ChunkSize = 256 * 1024
				h.opts.ParallelReads = false
			}
			w := timedResponse{ResponseRecorder: httptest.NewRecorder(), start: time.Now()}
			h.ServeHTTP(&w, httptest.NewRequest("GET", "http://127.0.0.1:8080/media/stream/7", nil))
			elapsed := time.Since(w.start)
			t.Logf("parallel=%v first write=%v first MiB=%v 8 MiB=%v peak reads=%d", parallel, w.first, w.firstMiB, elapsed, peak.Load())
			if !bytes.Equal(w.Body.Bytes(), data) || transferred.Load() != int64(len(data)) {
				t.Fatal("corrupt or duplicate bytes")
			}
			if !parallel {
				previous, previousDuration = w, elapsed
			} else if peak.Load() != 2 || w.first >= previous.first || w.firstMiB >= previous.firstMiB || elapsed >= previousDuration {
				t.Fatal("expected earlier delivery with two bounded reads")
			}
		}
	})
}

func TestViewerRangeOrderAndRecovery(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		data := bytes.Repeat(fixture(), 3)
		for _, value := range []string{"bytes=0-1", "bytes=131061-131073", "bytes=800003-4987365", "bytes=-3512480", "bytes=1048575-"} {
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

func TestViewerSeekCancelsBothReads(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		var started, stopped atomic.Int32
		h := viewerHandler(t, 8*TelegramWindow, func(ctx context.Context, _ int, req *tg.UploadGetFileRequest) (tg.UploadFileClass, error) {
			if req.Offset == 0 {
				return &tg.UploadFile{Bytes: make([]byte, req.Limit)}, nil
			}
			started.Add(1)
			<-ctx.Done()
			stopped.Add(1)
			return nil, ctx.Err()
		})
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
		if started.Load() != 2 || w.Body.Len() != 128*1024 {
			t.Fatal("expected two reads after initial delivery")
		}
		cancel()
		synctest.Wait()
		if stopped.Load() != 2 || w.Body.Len() != 128*1024 {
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
